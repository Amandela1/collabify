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

  // FIX: Collect all live task IDs from Postgres, then delete any FTS entries
  // that no longer exist. The original code only upserted live tasks, leaving
  // deleted tasks in the index where they'd appear in future search results.
  const liveIds = new Set(result.rows.map((r) => r.id as string));

  const staleRows = searchDb.prepare(
    `SELECT task_id FROM task_search WHERE workspace_id = @workspaceId`
  ).all({ workspaceId }) as { task_id: string }[];

  const staleIds = staleRows.map((r) => r.task_id).filter((id) => !liveIds.has(id));

  let synced = 0;
  const bulkSync = searchDb.transaction((tasks: typeof result.rows) => {
    // Remove stale entries first
    for (const staleId of staleIds) {
      deleteStmt.run({ taskId: staleId });
      searchDb.prepare('DELETE FROM search_sync WHERE task_id = @taskId').run({ taskId: staleId });
    }

    // Upsert all live tasks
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
  bulkSync(result.rows);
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

  // Sanitize query for FTS5: strip special chars, join terms with OR
  const sanitized = query.trim().replace(/[\"*\(\)\[\]^~]/g, '').split(/\s+/).filter(Boolean).join(' OR ');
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

export async function getIndexStats(workspaceId: string): Promise<{ total: number; lastSyncedAt: number | null }> {
  const total = (searchDb.prepare(
    'SELECT COUNT(*) as count FROM task_search WHERE workspace_id = @workspaceId'
  ).get({ workspaceId }) as { count: number }).count;

  const syncRow = searchDb.prepare(
    `SELECT MAX(s.synced_at) as last_synced
     FROM search_sync s
     JOIN task_search ts ON ts.task_id = s.task_id
     WHERE ts.workspace_id = @workspaceId`
  ).get({ workspaceId }) as { last_synced: number | null };

  return { total, lastSyncedAt: syncRow?.last_synced ?? null };
}
