import {
  setPreference,
  isChannelEnabled,
  dispatchNotification,
  listNotifications,
  markRead,
  markAllRead,
  buildDigest,
} from '../../src/notifications/service';

jest.mock('../../src/shared/redis', () => ({ getRedis: jest.fn(), getSubscriber: jest.fn(), getPublisher: jest.fn() }));

jest.mock('../../src/shared/db', () => {
  const { Pool } = require('pg');
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'collabify_test',
    user: process.env.DB_USER || 'collabify',
    password: process.env.DB_PASSWORD || 'collabify',
    port: parseInt(process.env.DB_PORT || '5432'),
  });
  const searchDb = { exec: jest.fn(), prepare: jest.fn(() => ({ run: jest.fn(), all: jest.fn(() => []) })), transaction: jest.fn(() => () => {}), close: jest.fn() };
  return { pool, searchDb };
});

const { pool } = require('../../src/shared/db');

async function createUser(email: string): Promise<string> {
  const r = await pool.query(`INSERT INTO users (email,password_hash,display_name) VALUES ($1,'h',$2) RETURNING id`, [email, email.split('@')[0]]);
  return r.rows[0].id;
}

beforeAll(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, avatar_url TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS workspaces (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, owner_id UUID NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS workspace_members (workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL, joined_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (workspace_id, user_id));
    CREATE TABLE IF NOT EXISTS notification_preferences (user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, event_type TEXT NOT NULL, channel TEXT NOT NULL CHECK (channel IN ('in_app','email')), enabled BOOLEAN NOT NULL DEFAULT true, PRIMARY KEY (user_id, workspace_id, event_type, channel));
    CREATE TABLE IF NOT EXISTS notifications (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, event_type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, read_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW());
  `);
});

afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS notifications, notification_preferences, workspace_members, workspaces, users CASCADE;`);
  await pool.end();
});

let userId: string;
let userId2: string;
let wsId: string;

beforeEach(async () => {
  await pool.query('DELETE FROM notifications; DELETE FROM notification_preferences; DELETE FROM workspace_members; DELETE FROM workspaces; DELETE FROM users;');
  userId = await createUser('user@test.com');
  userId2 = await createUser('user2@test.com');
  const ws = await pool.query(`INSERT INTO workspaces (name,slug,owner_id) VALUES ('WS','ws-notif',$1) RETURNING id`, [userId]);
  wsId = ws.rows[0].id;
  await pool.query(`INSERT INTO workspace_members VALUES ($1,$2,'owner')`, [wsId, userId]);
  await pool.query(`INSERT INTO workspace_members VALUES ($1,$2,'member')`, [wsId, userId2]);
});

// ─── Preferences ──────────────────────────────────────────────────────────────

describe('notifications: preferences', () => {
  it('defaults to enabled when no preference set', async () => {
    const enabled = await isChannelEnabled(userId, wsId, 'task.created', 'in_app');
    expect(enabled).toBe(true);
  });

  it('respects explicit disable', async () => {
    await setPreference(userId, wsId, 'task.created', 'in_app', false);
    const enabled = await isChannelEnabled(userId, wsId, 'task.created', 'in_app');
    expect(enabled).toBe(false);
  });

  it('can re-enable a disabled preference', async () => {
    await setPreference(userId, wsId, 'task.created', 'in_app', false);
    await setPreference(userId, wsId, 'task.created', 'in_app', true);
    const enabled = await isChannelEnabled(userId, wsId, 'task.created', 'in_app');
    expect(enabled).toBe(true);
  });

  it('channel preferences are independent', async () => {
    await setPreference(userId, wsId, 'task.created', 'email', false);
    const inApp = await isChannelEnabled(userId, wsId, 'task.created', 'in_app');
    const email = await isChannelEnabled(userId, wsId, 'task.created', 'email');
    expect(inApp).toBe(true);
    expect(email).toBe(false);
  });
});

// ─── Dispatch ─────────────────────────────────────────────────────────────────

describe('notifications: dispatch', () => {
  it('delivers to enabled recipients', async () => {
    await dispatchNotification({ recipientIds: [userId, userId2], workspaceId: wsId, eventType: 'task.created', title: 'T', body: 'B' });
    const notifs = await listNotifications(userId, wsId);
    expect(notifs.length).toBe(1);
  });

  it('skips users who disabled the channel', async () => {
    await setPreference(userId2, wsId, 'task.created', 'in_app', false);
    await dispatchNotification({ recipientIds: [userId, userId2], workspaceId: wsId, eventType: 'task.created', title: 'T', body: 'B' });
    const notifs2 = await listNotifications(userId2, wsId);
    expect(notifs2.length).toBe(0);
    const notifs1 = await listNotifications(userId, wsId);
    expect(notifs1.length).toBe(1);
  });
});

// ─── Read state ───────────────────────────────────────────────────────────────

describe('notifications: markRead', () => {
  it('marks a single notification as read', async () => {
    await dispatchNotification({ recipientIds: [userId], workspaceId: wsId, eventType: 'task.created', title: 'T', body: 'B' });
    const [notif] = await listNotifications(userId, wsId);
    await markRead(notif.id, userId);
    const unread = await listNotifications(userId, wsId, { unreadOnly: true });
    expect(unread.length).toBe(0);
  });

  it('markAllRead clears all unread for user in workspace', async () => {
    await dispatchNotification({ recipientIds: [userId], workspaceId: wsId, eventType: 'evt1', title: 'T', body: 'B' });
    await dispatchNotification({ recipientIds: [userId], workspaceId: wsId, eventType: 'evt2', title: 'T2', body: 'B2' });
    const count = await markAllRead(userId, wsId);
    expect(count).toBe(2);
    const unread = await listNotifications(userId, wsId, { unreadOnly: true });
    expect(unread.length).toBe(0);
  });
});

// ─── Digest ───────────────────────────────────────────────────────────────────

describe('notifications: digest', () => {
  it('returns event counts for digest window', async () => {
    await dispatchNotification({ recipientIds: [userId], workspaceId: wsId, eventType: 'task.created', title: 'T', body: 'B' });
    await dispatchNotification({ recipientIds: [userId], workspaceId: wsId, eventType: 'task.created', title: 'T2', body: 'B2' });
    await dispatchNotification({ recipientIds: [userId], workspaceId: wsId, eventType: 'comment.added', title: 'C', body: 'B3' });
    const digest = await buildDigest(userId, wsId, 60 * 60 * 1000);
    const taskCreated = digest.find(d => d.eventType === 'task.created');
    expect(taskCreated?.count).toBe(2);
  });

  it('excludes events for disabled email channel from digest', async () => {
    await setPreference(userId, wsId, 'task.created', 'email', false);
    await dispatchNotification({ recipientIds: [userId], workspaceId: wsId, eventType: 'task.created', title: 'T', body: 'B' });
    const digest = await buildDigest(userId, wsId, 60 * 60 * 1000);
    const taskCreated = digest.find(d => d.eventType === 'task.created');
    expect(taskCreated).toBeUndefined();
  });
});

// test: user with email pref explicitly disabled must be absent from digest
