import { searchDb, pool } from '../shared/db';
import { requireMembership } from '../workspace/service';

export interface SearchResult {
  task_id: string;
  project_id: string;
  workspace_id: string;
  title: string;
  description: string | null;
  rank: number;
}

export interface IndexEntry {
  taskId: string;
  projectId: string;
  workspaceId: string;
  title: string;
  description: string;
}

// ─── Indexing ─────────────────────────────────────────────────────────────────

const upsertStmt = searchDb.prepare(`
  INSERT INTO task_search (task_id, project_id, workspace_id, title, description)
  VALUES (@taskId, @projectId, @workspaceId, @title, @description)
  ON CONFLICT DO NOTHING
`);

const deleteStmt = searchDb.prepare(`
  DELETE FROM task_search WHERE task_id = @taskId
`);

const reinsertStmt = searchDb.prepare(`
  INSERT INTO task_search (task_id, project_id, workspace_id, title, description)
  VALUES (@taskId, @projectId, @workspaceId, @title, @description)
`);

const syncStmt = searchDb.prepare(`
  INSERT INTO search_sync (task_id, synced_at) VALUES (@taskId, @syncedAt)
  ON CONFLICT (task_id) DO UPDATE SET synced_at = @syncedAt
`);

export function indexTask(entry: IndexEntry): void {
  const now = Date.now();
  searchDb.transaction(() => {
    deleteStmt.run({ taskId: entry.taskId });
    reinsertStmt.run({
      taskId: entry.taskId,
      projectId: entry.projectId,
      workspaceId: entry.workspaceId,
      title: entry.title,
      description: entry.description || '',
    });
    syncStmt.run({ taskId: entry.taskId, syncedAt: now });
  })();
}

export function removeFromIndex(taskId: string): void {
  searchDb.transaction(() => {
    deleteStmt.run({ taskId });
    searchDb.prepare('DELETE FROM search_sync WHERE task_id = @taskId').run({ taskId });
  })();
}

// ─── Bulk sync ────────────────────────────────────────────────────────────────

export async function syncWorkspaceTasks(workspaceId: string): Promise<number> {
  const result = await pool.query(
    `SELECT t.id, t.project_id, t.title, t.description, t.updated_at
     FROM tasks t
     JOIN projects p ON p.id = t.project_id
     WHERE p.workspace_id = $1`,
    [workspaceId]
  );

  let synced = 0;
  const bulkIndex = searchDb.transaction((tasks: typeof result.rows) => {
    for (const task of tasks) {
      deleteStmt.run({ taskId: task.id });
      reinsertStmt.run({
        taskId: task.id,
        projectId: task.project_id,
        workspaceId,
        title: task.title,
        description: task.description || '',
      });
      syncStmt.run({ taskId: task.id, syncedAt: Date.now() });
      synced++;
    }
  });
  bulkIndex(result.rows);
  return synced;
}

// ─── Querying ─────────────────────────────────────────────────────────────────

const searchStmt = searchDb.prepare(`
  SELECT task_id, project_id, workspace_id, title, description,
         rank
  FROM task_search
  WHERE task_search MATCH @query
    AND workspace_id = @workspaceId
  ORDER BY rank
  LIMIT @limit OFFSET @offset
`);

export async function searchTasks(
  query: string,
  workspaceId: string,
  requesterId: string,
  options: { limit?: number; offset?: number; projectId?: string } = {}
): Promise<SearchResult[]> {
  await requireMembership(workspaceId, requesterId);

  const limit = Math.min(options.limit || 20, 100);
  const offset = options.offset || 0;

  // Sanitize query for FTS5
  const sanitized = query.trim().replace(/["*]/g, '').split(/\s+/).filter(Boolean).join(' OR ');
  if (!sanitized) return [];

  const rows = searchStmt.all({
    query: sanitized,
    workspaceId,
    limit,
    offset,
  }) as SearchResult[];

  if (options.projectId) {
    return rows.filter((r) => r.project_id === options.projectId);
  }

  return rows;
}

// FTS5 query: porter stemmer + OR join for multi-word queries

// bulk sync: runs in SQLite transaction for atomicity

// fix: removes double-quote and asterisk to prevent FTS5 parse errors

/** tokenize=porter ascii: English stemming, ASCII folding for broad match coverage */

// BUG: syncWorkspaceTasks only upserts live tasks; tasks deleted from
// Postgres remain in task_search and appear in subsequent query results.

// fix: null description produced literal string 'null' in FTS index
