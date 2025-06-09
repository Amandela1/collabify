import { getRedis } from '../shared/redis';
import { RateLimitError } from '../shared/errors';
import { Request, Response, NextFunction } from 'express';

export interface RateLimitConfig {
  windowMs: number;       // Window size in milliseconds
  maxRequests: number;    // Max requests per window
  keyPrefix?: string;     // Redis key prefix
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
  retryAfterMs: number;
}

/**
 * Sliding window rate limiter using Redis sorted sets.
 * Each request is stored as a member with score = timestamp.
 * Stale entries (outside window) are pruned on each check.
 */
export async function checkRateLimit(
  identifier: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  const redis = await getRedis();
  const now = Date.now();
  const windowStart = now - config.windowMs;
  const key = `${config.keyPrefix || 'rl'}:${identifier}`;

  // Use pipeline for atomic operations
  const pipeline = redis.multi();

  // Remove entries outside the current window
  pipeline.zRemRangeByScore(key, '-inf', windowStart.toString());

  // Count entries in window BEFORE adding the current request
  pipeline.zCard(key);

  // Add current request
  pipeline.zAdd(key, { score: now, value: `${now}-${Math.random()}` });

  // Set TTL slightly longer than window to auto-cleanup
  pipeline.expire(key, Math.ceil(config.windowMs / 1000) + 1);

  const results = await pipeline.exec();

  // Count is from zCard (index 1) — count before adding this request
  const count = (results[1] as number) ?? 0;

  if (count >= config.maxRequests) {
    // FIX: resetAtMs was computed as `now + windowMs`, which overstates the
    // actual wait time. The correct value is `oldestEntryTimestamp + windowMs`:
    // the window resets when the oldest entry slides out of scope.
    // We must query the oldest entry AFTER the pipeline to get the accurate timestamp.
    const oldest = await redis.zRange(key, 0, 0, { REV: false });
    const oldestScore = oldest.length > 0
      ? await redis.zScore(key, oldest[0]) ?? now
      : now;

    const resetAtMs = Math.floor(oldestScore) + config.windowMs;
    const retryAfterMs = Math.max(0, resetAtMs - now);

    return { allowed: false, remaining: 0, resetAtMs, retryAfterMs };
  }

  return {
    allowed: true,
    remaining: config.maxRequests - count - 1,
    // Use now + windowMs for non-blocked responses (window slides with each request)
    resetAtMs: now + config.windowMs,
    retryAfterMs: 0,
  };
}

/**
 * Express middleware factory for IP-based rate limiting.
 */
export function rateLimitMiddleware(config: RateLimitConfig) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const identifier = `${req.ip}:${req.path}`;

    try {
      const result = await checkRateLimit(identifier, config);

      res.setHeader('X-RateLimit-Limit', config.maxRequests);
      res.setHeader('X-RateLimit-Remaining', result.remaining);
      res.setHeader('X-RateLimit-Reset', Math.ceil(result.resetAtMs / 1000));

      if (!result.allowed) {
        res.setHeader('Retry-After', Math.ceil(result.retryAfterMs / 1000));
        next(new RateLimitError(result.retryAfterMs));
        return;
      }

      next();
    } catch (err) {
      // Redis unavailability: fail open to avoid blocking legitimate traffic
      console.error('[ratelimit] Redis error, failing open:', err);
      next();
    }
  };
}

/**
 * Per-user rate limiter (post-authentication).
 */
export function userRateLimitMiddleware(config: RateLimitConfig) {
  return async (req: Request & { user?: { id: string } }, res: Response, next: NextFunction): Promise<void> => {
    const userId = req.user?.id ?? req.ip ?? 'anon';

    try {
      const result = await checkRateLimit(userId, config);

      res.setHeader('X-RateLimit-Limit', config.maxRequests);
      res.setHeader('X-RateLimit-Remaining', result.remaining);
      res.setHeader('X-RateLimit-Reset', Math.ceil(result.resetAtMs / 1000));

      if (!result.allowed) {
        res.setHeader('Retry-After', Math.ceil(result.retryAfterMs / 1000));
        next(new RateLimitError(result.retryAfterMs));
        return;
      }

      next();
    } catch (err) {
      console.error('[ratelimit] Redis error, failing open:', err);
      next();
    }
  };
}
