import { Pool } from 'pg';
import { register, login, refreshTokens, logout } from '../../src/auth/service';
import { hashToken } from '../../src/auth/tokens';
import { UnauthorizedError, ConflictError, ValidationError } from '../../src/shared/errors';

// ─── Test DB setup ────────────────────────────────────────────────────────────

jest.mock('../../src/shared/db', () => {
  const { Pool } = require('pg');
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'collabify_test',
    user: process.env.DB_USER || 'collabify',
    password: process.env.DB_PASSWORD || 'collabify',
    port: parseInt(process.env.DB_PORT || '5432'),
  });
  // Minimal searchDb stub
  const searchDb = {
    exec: jest.fn(),
    prepare: jest.fn().mockReturnValue({ run: jest.fn(), all: jest.fn().mockReturnValue([]) }),
    transaction: jest.fn().mockReturnValue(() => {}),
    close: jest.fn(),
  };
  return { pool, searchDb, initDb: jest.fn(), closeDb: jest.fn() };
});

jest.mock('../../src/shared/redis', () => ({
  getRedis: jest.fn().mockResolvedValue({
    del: jest.fn().mockResolvedValue(1),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
  }),
  getSubscriber: jest.fn(),
  getPublisher: jest.fn(),
  closeRedis: jest.fn(),
}));

const { pool } = require('../../src/shared/db');

beforeAll(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      avatar_url TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
});

afterAll(async () => {
  await pool.query('DROP TABLE IF EXISTS refresh_tokens CASCADE; DROP TABLE IF EXISTS users CASCADE;');
  await pool.end();
});

beforeEach(async () => {
  await pool.query('DELETE FROM refresh_tokens; DELETE FROM users;');
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('auth: register', () => {
  it('creates a user and returns tokens', async () => {
    const { user, tokens } = await register('alice@example.com', 'password123', 'Alice');
    expect(user.email).toBe('alice@example.com');
    expect(user.display_name).toBe('Alice');
    expect(tokens.accessToken).toBeTruthy();
    expect(tokens.refreshToken).toBeTruthy();
  });

  it('rejects duplicate email', async () => {
    await register('alice@example.com', 'password123', 'Alice');
    await expect(register('alice@example.com', 'password456', 'Alice2')).rejects.toThrow(ConflictError);
  });

  it('rejects short password', async () => {
    await expect(register('bob@example.com', 'short', 'Bob')).rejects.toThrow(ValidationError);
  });

  it('normalises email to lowercase', async () => {
    const { user } = await register('ALICE@EXAMPLE.COM', 'password123', 'Alice');
    expect(user.email).toBe('alice@example.com');
  });
});

describe('auth: login', () => {
  beforeEach(async () => {
    await register('alice@example.com', 'password123', 'Alice');
  });

  it('returns tokens on correct credentials', async () => {
    const { tokens } = await login('alice@example.com', 'password123');
    expect(tokens.accessToken).toBeTruthy();
    expect(tokens.refreshToken).toBeTruthy();
  });

  it('rejects wrong password', async () => {
    await expect(login('alice@example.com', 'wrongpassword')).rejects.toThrow(UnauthorizedError);
  });

  it('rejects unknown email', async () => {
    await expect(login('nobody@example.com', 'password123')).rejects.toThrow(UnauthorizedError);
  });
});

describe('auth: refreshTokens', () => {
  it('returns new token pair on valid refresh token', async () => {
    const { tokens: original } = await register('alice@example.com', 'password123', 'Alice');
    const newTokens = await refreshTokens(original.refreshToken);
    expect(newTokens.accessToken).toBeTruthy();
    expect(newTokens.refreshToken).toBeTruthy();
    expect(newTokens.refreshToken).not.toBe(original.refreshToken);
  });

  it('rejects already-used refresh token (rotation)', async () => {
    const { tokens } = await register('alice@example.com', 'password123', 'Alice');
    await refreshTokens(tokens.refreshToken);
    // Second use of the same token must fail
    await expect(refreshTokens(tokens.refreshToken)).rejects.toThrow(UnauthorizedError);
  });

  it('rejects invalid refresh token string', async () => {
    await expect(refreshTokens('not-a-real-token')).rejects.toThrow(UnauthorizedError);
  });

  it('revokes all tokens on reuse detection', async () => {
    const { user, tokens } = await register('alice@example.com', 'password123', 'Alice');
    // Use token once
    const rotated = await refreshTokens(tokens.refreshToken);
    // Reuse original — should revoke all
    await expect(refreshTokens(tokens.refreshToken)).rejects.toThrow(UnauthorizedError);
    // Rotated token should also now be invalid
    await expect(refreshTokens(rotated.refreshToken)).rejects.toThrow(UnauthorizedError);
  });
});

describe('auth: logout', () => {
  it('revokes the provided refresh token', async () => {
    const { user, tokens } = await register('alice@example.com', 'password123', 'Alice');
    await logout(user.id, tokens.refreshToken);
    await expect(refreshTokens(tokens.refreshToken)).rejects.toThrow(UnauthorizedError);
  });

  it('logout without token revokes all sessions', async () => {
    const { user, tokens: t1 } = await register('alice@example.com', 'password123', 'Alice');
    const t2 = await refreshTokens(t1.refreshToken);
    await logout(user.id); // no specific token
    await expect(refreshTokens(t2.refreshToken)).rejects.toThrow(UnauthorizedError);
  });
});

// test: two simultaneous refresh calls — second must be rejected after rotation
