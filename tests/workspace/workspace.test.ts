import {
  createWorkspace,
  addMember,
  updateMemberRole,
  createProject,
  listProjects,
  createTask,
  listTasks,
  reorderTasks,
  requireMembership,
} from '../../src/workspace/service';
import { ForbiddenError, ConflictError, ValidationError } from '../../src/shared/errors';

jest.mock('../../src/shared/redis', () => ({
  getRedis: jest.fn().mockResolvedValue({ del: jest.fn(), set: jest.fn(), get: jest.fn() }),
  getSubscriber: jest.fn(),
  getPublisher: jest.fn(),
}));

jest.mock('../../src/shared/db', () => {
  const { Pool } = require('pg');
  const Database = require('better-sqlite3');
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'collabify_test',
    user: process.env.DB_USER || 'collabify',
    password: process.env.DB_PASSWORD || 'collabify',
    port: parseInt(process.env.DB_PORT || '5432'),
  });
  const searchDb = new Database(':memory:');
  searchDb.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS task_search USING fts5(
      task_id UNINDEXED, project_id UNINDEXED, workspace_id UNINDEXED,
      title, description, tokenize='porter ascii'
    );
    CREATE TABLE IF NOT EXISTS search_sync (task_id TEXT PRIMARY KEY, synced_at INTEGER NOT NULL);
  `);
  return { pool, searchDb, initDb: jest.fn(), closeDb: jest.fn() };
});

const { pool } = require('../../src/shared/db');

// Helper: create a test user
async function createUser(email: string): Promise<string> {
  const result = await pool.query(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1, 'hash', $2) RETURNING id`,
    [email, email.split('@')[0]]
  );
  return result.rows[0].id as string;
}

beforeAll(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, display_name TEXT NOT NULL,
      avatar_url TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL, owner_id UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS workspace_members (
      workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('owner','admin','member','viewer')),
      joined_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (workspace_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS projects (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL, description TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
      created_by UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL, description TEXT,
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'medium',
      assignee_id UUID REFERENCES users(id),
      position INTEGER NOT NULL DEFAULT 0,
      due_date TIMESTAMPTZ, created_by UUID NOT NULL REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_project_position ON tasks(project_id, position);
  `);
});

afterAll(async () => {
  await pool.query(`
    DROP TABLE IF EXISTS tasks CASCADE; DROP TABLE IF EXISTS projects CASCADE;
    DROP TABLE IF EXISTS workspace_members CASCADE; DROP TABLE IF EXISTS workspaces CASCADE;
    DROP TABLE IF EXISTS users CASCADE;
  `);
  await pool.end();
});

beforeEach(async () => {
  await pool.query('DELETE FROM tasks; DELETE FROM projects; DELETE FROM workspace_members; DELETE FROM workspaces; DELETE FROM users;');
});

// ─── Workspace ────────────────────────────────────────────────────────────────

describe('workspace: create', () => {
  it('creates workspace and adds owner as member', async () => {
    const ownerId = await createUser('owner@test.com');
    const ws = await createWorkspace(ownerId, 'My Workspace', 'my-workspace');
    expect(ws.name).toBe('My Workspace');
    const role = await requireMembership(ws.id as string, ownerId);
    expect(role).toBe('owner');
  });

  it('rejects duplicate slug', async () => {
    const ownerId = await createUser('owner@test.com');
    await createWorkspace(ownerId, 'WS1', 'my-slug');
    await expect(createWorkspace(ownerId, 'WS2', 'my-slug')).rejects.toThrow(ConflictError);
  });
});

// ─── Members & RBAC ───────────────────────────────────────────────────────────

describe('workspace: RBAC', () => {
  it('allows owner to add members', async () => {
    const ownerId = await createUser('owner@test.com');
    const memberId = await createUser('member@test.com');
    const ws = await createWorkspace(ownerId, 'WS', 'ws-rbac');
    await addMember(ws.id as string, ownerId, memberId, 'member');
    const role = await requireMembership(ws.id as string, memberId);
    expect(role).toBe('member');
  });

  it('prevents viewer from adding members', async () => {
    const ownerId = await createUser('owner@test.com');
    const viewerId = await createUser('viewer@test.com');
    const randId = await createUser('rand@test.com');
    const ws = await createWorkspace(ownerId, 'WS', 'ws-viewer');
    await addMember(ws.id as string, ownerId, viewerId, 'viewer');
    await expect(addMember(ws.id as string, viewerId, randId, 'member')).rejects.toThrow(ForbiddenError);
  });

  it('prevents assigning owner role', async () => {
    const ownerId = await createUser('owner@test.com');
    const adminId = await createUser('admin@test.com');
    const ws = await createWorkspace(ownerId, 'WS', 'ws-owner-role');
    await addMember(ws.id as string, ownerId, adminId, 'admin');
    await expect(addMember(ws.id as string, ownerId, adminId, 'owner')).rejects.toThrow();
  });

  it('prevents admin from downgrading another admin', async () => {
    const ownerId = await createUser('owner@test.com');
    const admin1Id = await createUser('admin1@test.com');
    const admin2Id = await createUser('admin2@test.com');
    const ws = await createWorkspace(ownerId, 'WS', 'ws-admin-downgrade');
    await addMember(ws.id as string, ownerId, admin1Id, 'admin');
    await addMember(ws.id as string, ownerId, admin2Id, 'admin');
    await expect(updateMemberRole(ws.id as string, admin1Id, admin2Id, 'member')).rejects.toThrow(ForbiddenError);
  });
});

// ─── Tasks ────────────────────────────────────────────────────────────────────

describe('tasks: reorder', () => {
  it('assigns sequential positions', async () => {
    const ownerId = await createUser('owner@test.com');
    const ws = await createWorkspace(ownerId, 'WS', 'ws-reorder');
    const project = await createProject(ws.id as string, ownerId, 'Project');
    const t1 = await createTask(project.id as string, ownerId, { title: 'Task 1' });
    const t2 = await createTask(project.id as string, ownerId, { title: 'Task 2' });
    const t3 = await createTask(project.id as string, ownerId, { title: 'Task 3' });

    await reorderTasks(project.id as string, ownerId, [
      t3.id as string,
      t1.id as string,
      t2.id as string,
    ]);

    const tasks = await listTasks(project.id as string, ownerId);
    expect(tasks[0].id).toBe(t3.id);
    expect(tasks[1].id).toBe(t1.id);
    expect(tasks[2].id).toBe(t2.id);
    expect(tasks[0].position).toBe(0);
    expect(tasks[1].position).toBe(1);
    expect(tasks[2].position).toBe(2);
  });

  it('rejects task IDs from a different project', async () => {
    const ownerId = await createUser('owner@test.com');
    const ws = await createWorkspace(ownerId, 'WS', 'ws-reorder-cross');
    const p1 = await createProject(ws.id as string, ownerId, 'P1');
    const p2 = await createProject(ws.id as string, ownerId, 'P2');
    const t1 = await createTask(p1.id as string, ownerId, { title: 'T1' });
    const t2 = await createTask(p2.id as string, ownerId, { title: 'T2' });
    await expect(reorderTasks(p1.id as string, ownerId, [t1.id as string, t2.id as string]))
      .rejects.toThrow(ValidationError);
  });

  it('assigns position 0 to first task in empty project', async () => {
    const ownerId = await createUser('owner@test.com');
    const ws = await createWorkspace(ownerId, 'WS', 'ws-first-task');
    const project = await createProject(ws.id as string, ownerId, 'Project');
    const task = await createTask(project.id as string, ownerId, { title: 'Only Task' });
    expect(task.position).toBe(0);
  });
});

// test: cross-project taskId in orderedIds must throw ValidationError
