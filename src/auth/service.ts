import bcrypt from 'bcryptjs';
import { pool } from '../shared/db';
import { getRedis } from '../shared/redis';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  hashToken,
  generateJti,
  REFRESH_EXPIRY_MS,
} from './tokens';
import {
  UnauthorizedError,
  ConflictError,
  ValidationError,
  NotFoundError,
} from '../shared/errors';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export interface UserRecord {
  id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  created_at: Date;
}

export async function register(
  email: string,
  password: string,
  displayName: string
): Promise<{ user: UserRecord; tokens: AuthTokens }> {
  if (!email || !password || !displayName) {
    throw new ValidationError('email, password, and displayName are required');
  }
  if (password.length < 8) {
    throw new ValidationError('password must be at least 8 characters');
  }

  const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase()]);
  if (existing.rows.length > 0) {
    throw new ConflictError('A user with that email already exists');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const result = await pool.query(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1, $2, $3)
     RETURNING id, email, display_name, avatar_url, created_at`,
    [email.toLowerCase(), passwordHash, displayName]
  );

  const user: UserRecord = result.rows[0];
  const tokens = await issueTokens(user.id, user.email);
  return { user, tokens };
}

export async function login(
  email: string,
  password: string
): Promise<{ user: UserRecord; tokens: AuthTokens }> {
  const result = await pool.query(
    'SELECT id, email, password_hash, display_name, avatar_url, created_at FROM users WHERE email = $1',
    [email.toLowerCase()]
  );
  if (result.rows.length === 0) {
    throw new UnauthorizedError('Invalid email or password');
  }

  const user = result.rows[0];
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    throw new UnauthorizedError('Invalid email or password');
  }

  const tokens = await issueTokens(user.id, user.email);
  return {
    user: {
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      avatar_url: user.avatar_url,
      created_at: user.created_at,
    },
    tokens,
  };
}

export async function refreshTokens(rawRefreshToken: string): Promise<AuthTokens> {
  const payload = verifyRefreshToken(rawRefreshToken);
  if (!payload) {
    throw new UnauthorizedError('Invalid or expired refresh token');
  }

  const tokenHash = hashToken(rawRefreshToken);

  // Check token exists and is not revoked
  const result = await pool.query(
    `SELECT id, user_id, revoked_at, expires_at
     FROM refresh_tokens
     WHERE token_hash = $1 AND user_id = $2`,
    [tokenHash, payload.sub]
  );

  if (result.rows.length === 0) {
    throw new UnauthorizedError('Refresh token not found');
  }

  const record = result.rows[0];

  if (record.revoked_at !== null) {
    // Token reuse detected — revoke all tokens for this user
    await revokeAllUserTokens(payload.sub);
    throw new UnauthorizedError('Refresh token has been revoked');
  }

  if (new Date(record.expires_at) < new Date()) {
    throw new UnauthorizedError('Refresh token has expired');
  }

  // Rotate: revoke old token, issue new pair
  await pool.query(
    'UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1',
    [record.id]
  );

  const userResult = await pool.query('SELECT email FROM users WHERE id = $1', [payload.sub]);
  if (userResult.rows.length === 0) {
    throw new NotFoundError('User', payload.sub);
  }

  return issueTokens(payload.sub, userResult.rows[0].email);
}

export async function logout(userId: string, rawRefreshToken?: string): Promise<void> {
  if (rawRefreshToken) {
    const tokenHash = hashToken(rawRefreshToken);
    await pool.query(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND user_id = $2',
      [tokenHash, userId]
    );
  } else {
    // Logout all sessions
    await revokeAllUserTokens(userId);
  }

  // Invalidate any cached session data
  const redis = await getRedis();
  await redis.del(`session:${userId}`);
}

async function issueTokens(userId: string, email: string): Promise<AuthTokens> {
  const jti = generateJti();
  const accessToken = signAccessToken(userId, email);
  const refreshToken = signRefreshToken(userId, jti);
  const tokenHash = hashToken(refreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_EXPIRY_MS);

  await pool.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)`,
    [userId, tokenHash, expiresAt]
  );

  return { accessToken, refreshToken };
}

async function revokeAllUserTokens(userId: string): Promise<void> {
  await pool.query(
    'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId]
  );
}

// helper: revokeAllUserTokens called on reuse detection to invalidate all sessions

// fix: email.toLowerCase() applied before both INSERT and SELECT queries

// BUG: two simultaneous refreshToken calls for the same token both pass the
// revoked_at IS NULL check before either commits its UPDATE SET revoked_at.
