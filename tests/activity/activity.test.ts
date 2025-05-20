import { recordEvent, listWorkspaceActivity, addComment, listComments, deleteComment } from '../../src/activity/service';
import { ForbiddenError } from '../../src/shared/errors';

jest.mock('../../src/shared/redis', () => ({
  getRedis: jest.fn().mockResolvedValue({ del: jest.fn() }),
  getSubscriber: jest.fn(),
  getPublisher: jest.fn(),
}));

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
  const r = await pool.query(
    `INSERT INTO users (email, password_hash, display_name) VALUES ($1, 'h', $2) RETURNING id`,
    [email, email.split('@')[0]]
  );
  return r.rows[0].id;
}

beforeAll(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, avatar_url TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS workspaces (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, owner_id UUID NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS workspace_members (workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL, joined_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (workspace_id, user_id));
    CREATE TABLE IF NOT EXISTS projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'active', created_by UUID NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS tasks (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'todo', priority TEXT NOT NULL DEFAULT 'medium', assignee_id UUID REFERENCES users(id), position INTEGER NOT NULL DEFAULT 0, due_date TIMESTAMPTZ, created_by UUID NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS comments (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, user_id UUID NOT NULL REFERENCES users(id), body TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS activity_events (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, project_id UUID REFERENCES projects(id) ON DELETE SET NULL, task_id UUID REFERENCES tasks(id) ON DELETE SET NULL, actor_id UUID NOT NULL REFERENCES users(id), event_type TEXT NOT NULL, payload JSONB NOT NULL DEFAULT '{}', idempotency_key TEXT UNIQUE, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE INDEX IF NOT EXISTS idx_activity_idempotency ON activity_events(idempotency_key) WHERE idempotency_key IS NOT NULL;
  `);
});

afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS activity_events, comments, tasks, projects, workspace_members, workspaces, users CASCADE;`);
  await pool.end();
});

// Shared fixtures
let ownerId: string;
let memberId: string;
let wsId: string;
let projectId: string;
let taskId: string;

beforeEach(async () => {
  await pool.query('DELETE FROM activity_events; DELETE FROM comments; DELETE FROM tasks; DELETE FROM projects; DELETE FROM workspace_members; DELETE FROM workspaces; DELETE FROM users;');
  ownerId = await createUser('owner@test.com');
  memberId = await createUser('member@test.com');
  const ws = await pool.query(`INSERT INTO workspaces (name, slug, owner_id) VALUES ('WS','ws-act',$1) RETURNING id`, [ownerId]);
  wsId = ws.rows[0].id;
  await pool.query(`INSERT INTO workspace_members VALUES ($1,$2,'owner')`, [wsId, ownerId]);
  await pool.query(`INSERT INTO workspace_members VALUES ($1,$2,'member')`, [wsId, memberId]);
  const proj = await pool.query(`INSERT INTO projects (workspace_id, name, created_by) VALUES ($1,'P',$2) RETURNING id`, [wsId, ownerId]);
  projectId = proj.rows[0].id;
  const task = await pool.query(`INSERT INTO tasks (project_id, title, created_by, position) VALUES ($1,'T',$2,0) RETURNING id`, [projectId, ownerId]);
  taskId = task.rows[0].id;
});

// ─── Activity events ──────────────────────────────────────────────────────────

describe('activity: recordEvent', () => {
  it('inserts a new event', async () => {
    const event = await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: 'task.created', payload: { taskId } });
    expect(event).not.toBeNull();
    expect(event!.event_type).toBe('task.created');
  });

  it('deduplicates events with same idempotency key', async () => {
    const key = 'idem-key-1';
    const e1 = await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: 'task.created', idempotencyKey: key });
    const e2 = await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: 'task.created', idempotencyKey: key });
    expect(e1!.id).toBe(e2!.id);
    const count = await pool.query('SELECT COUNT(*) FROM activity_events WHERE idempotency_key = $1', [key]);
    expect(parseInt(count.rows[0].count)).toBe(1);
  });

  it('records two events with different idempotency keys', async () => {
    await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: 'task.created', idempotencyKey: 'key-a' });
    await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: 'task.updated', idempotencyKey: 'key-b' });
    const count = await pool.query('SELECT COUNT(*) FROM activity_events WHERE workspace_id = $1', [wsId]);
    expect(parseInt(count.rows[0].count)).toBe(2);
  });
});

describe('activity: listWorkspaceActivity', () => {
  it('returns events in descending order', async () => {
    await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: 'a' });
    await new Promise(r => setTimeout(r, 10));
    await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: 'b' });
    const events = await listWorkspaceActivity(wsId, ownerId);
    expect(events[0].event_type).toBe('b');
    expect(events[1].event_type).toBe('a');
  });

  it('respects limit', async () => {
    for (let i = 0; i < 5; i++) await recordEvent({ workspaceId: wsId, actorId: ownerId, eventType: `evt-${i}` });
    const events = await listWorkspaceActivity(wsId, ownerId, { limit: 3 });
    expect(events.length).toBe(3);
  });
});

// ─── Comments ─────────────────────────────────────────────────────────────────

describe('comments: pagination', () => {
  it('returns first page without cursor', async () => {
    for (let i = 0; i < 5; i++) {
      await pool.query(`INSERT INTO comments (task_id, user_id, body) VALUES ($1,$2,$3)`, [taskId, ownerId, `Comment ${i}`]);
      await new Promise(r => setTimeout(r, 5));
    }
    const { comments, nextCursor } = await listComments(taskId, ownerId, { limit: 3 });
    expect(comments.length).toBe(3);
    expect(nextCursor).not.toBeNull();
  });

  it('cursor returns next page without overlap', async () => {
    for (let i = 0; i < 6; i++) {
      await pool.query(`INSERT INTO comments (task_id, user_id, body) VALUES ($1,$2,$3)`, [taskId, ownerId, `Comment ${i}`]);
      await new Promise(r => setTimeout(r, 5));
    }
    const page1 = await listComments(taskId, ownerId, { limit: 3 });
    const page2 = await listComments(taskId, ownerId, { limit: 3, cursor: page1.nextCursor! });

    const page1Ids = new Set(page1.comments.map(c => c.id));
    const page2Ids = new Set(page2.comments.map(c => c.id));
    const overlap = [...page2Ids].filter(id => page1Ids.has(id));
    expect(overlap.length).toBe(0);
    expect(page2.comments.length).toBe(3);
  });

  it('last page has null nextCursor', async () => {
    for (let i = 0; i < 3; i++) {
      await pool.query(`INSERT INTO comments (task_id, user_id, body) VALUES ($1,$2,$3)`, [taskId, ownerId, `C${i}`]);
    }
    const { nextCursor } = await listComments(taskId, ownerId, { limit: 10 });
    expect(nextCursor).toBeNull();
  });
});

describe('comments: delete', () => {
  it('allows author to delete own comment', async () => {
    const c = await addComment(taskId, memberId, 'hello');
    await deleteComment(c.id, memberId);
    const r = await pool.query('SELECT id FROM comments WHERE id = $1', [c.id]);
    expect(r.rows.length).toBe(0);
  });

  it('prevents non-author non-admin from deleting', async () => {
    const otherId = await createUser('other@test.com');
    await pool.query(`INSERT INTO workspace_members VALUES ($1,$2,'viewer')`, [wsId, otherId]);
    const c = await addComment(taskId, memberId, 'hello');
    await expect(deleteComment(c.id, otherId)).rejects.toThrow(ForbiddenError);
  });

  it('allows owner to delete any comment', async () => {
    const c = await addComment(taskId, memberId, 'hello');
    await deleteComment(c.id, ownerId);
    const r = await pool.query('SELECT id FROM comments WHERE id = $1', [c.id]);
    expect(r.rows.length).toBe(0);
  });
});

// test: two comments at identical ms must both appear across pages without skip
