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

  // FIX: Use SELECT ... FOR UPDATE to prevent concurrent refresh race condition.
  // Two simultaneous requests for the same token would both pass the revoked_at
  // IS NULL check before either committed. The FOR UPDATE lock ensures only one
  // request proceeds; the second sees the revoked record and is rejected.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query(
      `SELECT id, user_id, revoked_at, expires_at
       FROM refresh_tokens
       WHERE token_hash = $1 AND user_id = $2
       FOR UPDATE`,
      [tokenHash, payload.sub]
    );

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      throw new UnauthorizedError('Refresh token not found');
    }

    const record = result.rows[0];

    if (record.revoked_at !== null) {
      // Token reuse detected — revoke all tokens for this user
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
        [payload.sub]
      );
      await client.query('COMMIT');
      throw new UnauthorizedError('Refresh token has been revoked');
    }

    if (new Date(record.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      throw new UnauthorizedError('Refresh token has expired');
    }

    // Rotate: revoke old token
    await client.query(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = $1',
      [record.id]
    );

    const userResult = await client.query('SELECT email FROM users WHERE id = $1', [payload.sub]);
    if (userResult.rows.length === 0) {
      await client.query('ROLLBACK');
      throw new NotFoundError('User', payload.sub);
    }

    // Issue new pair inside transaction
    const jti = generateJti();
    const accessToken = signAccessToken(payload.sub, userResult.rows[0].email);
    const refreshToken = signRefreshToken(payload.sub, jti);
    const newTokenHash = hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_EXPIRY_MS);

    await client.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
      [payload.sub, newTokenHash, expiresAt]
    );

    await client.query('COMMIT');
    return { accessToken, refreshToken };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function logout(userId: string, rawRefreshToken?: string): Promise<void> {
  if (rawRefreshToken) {
    const tokenHash = hashToken(rawRefreshToken);
    await pool.query(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND user_id = $2',
      [tokenHash, userId]
    );
  } else {
    await revokeAllUserTokens(userId);
  }

  const redis = await getRedis();
  await redis.del(`session:${userId}`);
}

export async function getProfile(userId: string): Promise<UserRecord> {
  const result = await pool.query(
    'SELECT id, email, display_name, avatar_url, created_at FROM users WHERE id = $1',
    [userId]
  );
  if (result.rows.length === 0) throw new NotFoundError('User', userId);
  return result.rows[0] as UserRecord;
}

export async function updateProfile(
  userId: string,
  updates: { displayName?: string; avatarUrl?: string | null }
): Promise<UserRecord> {
  const fields: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (updates.displayName !== undefined) {
    if (!updates.displayName.trim()) throw new ValidationError('displayName cannot be empty');
    fields.push(`display_name = $${idx++}`);
    values.push(updates.displayName.trim());
  }
  if ('avatarUrl' in updates) {
    fields.push(`avatar_url = $${idx++}`);
    values.push(updates.avatarUrl ?? null);
  }

  if (fields.length === 0) throw new ValidationError('No fields to update');
  fields.push(`updated_at = NOW()`);
  values.push(userId);

  const result = await pool.query(
    `UPDATE users SET ${fields.join(', ')} WHERE id = $${idx}
     RETURNING id, email, display_name, avatar_url, created_at`,
    values
  );
  return result.rows[0] as UserRecord;
}

export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string
): Promise<void> {
  if (newPassword.length < 8) {
    throw new ValidationError('New password must be at least 8 characters');
  }

  const result = await pool.query(
    'SELECT password_hash FROM users WHERE id = $1',
    [userId]
  );
  if (result.rows.length === 0) throw new NotFoundError('User', userId);

  const valid = await bcrypt.compare(currentPassword, result.rows[0].password_hash);
  if (!valid) throw new UnauthorizedError('Current password is incorrect');

  const newHash = await bcrypt.hash(newPassword, 12);
  await pool.query(
    'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
    [newHash, userId]
  );

  // Revoke all refresh tokens to force re-login everywhere
  await revokeAllUserTokens(userId);
}

async function issueTokens(userId: string, email: string): Promise<AuthTokens> {
  const jti = generateJti();
  const accessToken = signAccessToken(userId, email);
  const refreshToken = signRefreshToken(userId, jti);
  const tokenHash = hashToken(refreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_EXPIRY_MS);

  await pool.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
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
