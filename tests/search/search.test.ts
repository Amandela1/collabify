import { indexTask, removeFromIndex, searchTasks, syncWorkspaceTasks } from '../../src/search/service';

jest.mock('../../src/shared/redis', () => ({ getRedis: jest.fn(), getSubscriber: jest.fn(), getPublisher: jest.fn() }));

// Use real SQLite in-memory for search tests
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

  return { pool, searchDb };
});

jest.mock('../../src/workspace/service', () => ({
  requireMembership: jest.fn().mockResolvedValue('member'),
}));

const { pool } = require('../../src/shared/db');

const WS_ID = 'ws-00000000-0000-0000-0000-000000000001';
const PROJ_ID = 'pr-00000000-0000-0000-0000-000000000001';

beforeAll(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, avatar_url TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS workspaces (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, owner_id UUID NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS workspace_members (workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL, joined_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (workspace_id, user_id));
    CREATE TABLE IF NOT EXISTS projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'active', created_by UUID NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS tasks (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'todo', priority TEXT NOT NULL DEFAULT 'medium', assignee_id UUID REFERENCES users(id), position INTEGER NOT NULL DEFAULT 0, due_date TIMESTAMPTZ, created_by UUID NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW());
  `);
});

afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS tasks, projects, workspace_members, workspaces, users CASCADE;`);
  await pool.end();
});

describe('search: index and query', () => {
  const requesterId = 'user-x';

  it('indexes and finds a task by title', async () => {
    indexTask({ taskId: 'task-1', projectId: PROJ_ID, workspaceId: WS_ID, title: 'Fix authentication bug', description: '' });
    const results = await searchTasks('authentication', WS_ID, requesterId);
    expect(results.some(r => r.task_id === 'task-1')).toBe(true);
  });

  it('finds task by description keyword', async () => {
    indexTask({ taskId: 'task-2', projectId: PROJ_ID, workspaceId: WS_ID, title: 'User profile', description: 'Update the avatar upload functionality' });
    const results = await searchTasks('avatar', WS_ID, requesterId);
    expect(results.some(r => r.task_id === 'task-2')).toBe(true);
  });

  it('does not return tasks from other workspaces', async () => {
    indexTask({ taskId: 'task-3', projectId: 'other-proj', workspaceId: 'other-ws', title: 'Secret task invisible', description: '' });
    const results = await searchTasks('invisible', WS_ID, requesterId);
    expect(results.some(r => r.task_id === 'task-3')).toBe(false);
  });

  it('removeFromIndex excludes deleted task', async () => {
    indexTask({ taskId: 'task-4', projectId: PROJ_ID, workspaceId: WS_ID, title: 'Delete me please', description: '' });
    removeFromIndex('task-4');
    const results = await searchTasks('please', WS_ID, requesterId);
    expect(results.some(r => r.task_id === 'task-4')).toBe(false);
  });

  it('re-indexing a task reflects updated content', async () => {
    indexTask({ taskId: 'task-5', projectId: PROJ_ID, workspaceId: WS_ID, title: 'Old title content', description: '' });
    indexTask({ taskId: 'task-5', projectId: PROJ_ID, workspaceId: WS_ID, title: 'New title updated', description: '' });
    const oldResults = await searchTasks('Old', WS_ID, requesterId);
    const newResults = await searchTasks('updated', WS_ID, requesterId);
    expect(oldResults.some(r => r.task_id === 'task-5')).toBe(false);
    expect(newResults.some(r => r.task_id === 'task-5')).toBe(true);
  });

  it('empty query returns no results', async () => {
    const results = await searchTasks('  ', WS_ID, requesterId);
    expect(results.length).toBe(0);
  });

  it('filters by projectId when provided', async () => {
    const PROJ_B = 'pr-00000000-0000-0000-0000-000000000002';
    indexTask({ taskId: 'task-6a', projectId: PROJ_ID, workspaceId: WS_ID, title: 'deployment pipeline setup', description: '' });
    indexTask({ taskId: 'task-6b', projectId: PROJ_B, workspaceId: WS_ID, title: 'deployment pipeline config', description: '' });
    const results = await searchTasks('deployment', WS_ID, requesterId, { projectId: PROJ_ID });
    expect(results.some(r => r.task_id === 'task-6a')).toBe(true);
    expect(results.some(r => r.task_id === 'task-6b')).toBe(false);
  });
});

// test: task deleted from Postgres must not appear in search after syncWorkspaceTasks
