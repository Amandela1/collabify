import { pool } from '../shared/db';
import { NotFoundError, ForbiddenError, ValidationError } from '../shared/errors';
import { requireMembership } from '../workspace/service';

export interface ActivityEvent {
  id: string;
  workspace_id: string;
  project_id: string | null;
  task_id: string | null;
  actor_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  idempotency_key: string | null;
  created_at: Date;
}

export interface Comment {
  id: string;
  task_id: string;
  user_id: string;
  body: string;
  created_at: Date;
  updated_at: Date;
}

// ─── Activity Events ──────────────────────────────────────────────────────────

export async function recordEvent(params: {
  workspaceId: string;
  projectId?: string;
  taskId?: string;
  actorId: string;
  eventType: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<ActivityEvent | null> {
  const { workspaceId, projectId, taskId, actorId, eventType, payload = {}, idempotencyKey } = params;

  if (idempotencyKey) {
    const existing = await pool.query(
      'SELECT * FROM activity_events WHERE idempotency_key = $1',
      [idempotencyKey]
    );
    if (existing.rows.length > 0) {
      return existing.rows[0] as ActivityEvent;
    }
  }

  const result = await pool.query(
    `INSERT INTO activity_events (workspace_id, project_id, task_id, actor_id, event_type, payload, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [workspaceId, projectId || null, taskId || null, actorId, eventType, JSON.stringify(payload), idempotencyKey || null]
  );

  return result.rows[0] as ActivityEvent;
}

export async function listWorkspaceActivity(
  workspaceId: string,
  requesterId: string,
  options: { limit?: number; before?: string } = {}
): Promise<ActivityEvent[]> {
  await requireMembership(workspaceId, requesterId);

  const limit = Math.min(options.limit || 50, 100);

  if (options.before) {
    // FIX: Use composite (created_at, id) cursor to avoid skipping events with
    // identical timestamps. Tie-break on id ensures stable ordering.
    const cursorResult = await pool.query(
      'SELECT created_at, id FROM activity_events WHERE id = $1',
      [options.before]
    );
    if (cursorResult.rows.length === 0) throw new NotFoundError('ActivityEvent', options.before);
    const { created_at, id } = cursorResult.rows[0];

    const result = await pool.query(
      `SELECT * FROM activity_events
       WHERE workspace_id = $1
         AND (created_at < $2 OR (created_at = $2 AND id < $3))
       ORDER BY created_at DESC, id DESC
       LIMIT $4`,
      [workspaceId, created_at, id, limit]
    );
    return result.rows as ActivityEvent[];
  }

  const result = await pool.query(
    `SELECT * FROM activity_events WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [workspaceId, limit]
  );
  return result.rows as ActivityEvent[];
}

export async function listTaskActivity(
  taskId: string,
  requesterId: string,
  options: { limit?: number; before?: string } = {}
): Promise<ActivityEvent[]> {
  const taskResult = await pool.query(
    `SELECT t.id, p.workspace_id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
    [taskId]
  );
  if (taskResult.rows.length === 0) throw new NotFoundError('Task', taskId);
  await requireMembership(taskResult.rows[0].workspace_id, requesterId);

  const limit = Math.min(options.limit || 20, 100);

  if (options.before) {
    const cursorResult = await pool.query(
      'SELECT created_at, id FROM activity_events WHERE id = $1',
      [options.before]
    );
    if (cursorResult.rows.length === 0) throw new NotFoundError('ActivityEvent', options.before);
    const { created_at, id } = cursorResult.rows[0];

    const result = await pool.query(
      `SELECT * FROM activity_events
       WHERE task_id = $1
         AND (created_at < $2 OR (created_at = $2 AND id < $3))
       ORDER BY created_at DESC, id DESC
       LIMIT $4`,
      [taskId, created_at, id, limit]
    );
    return result.rows as ActivityEvent[];
  }

  const result = await pool.query(
    `SELECT * FROM activity_events WHERE task_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [taskId, limit]
  );
  return result.rows as ActivityEvent[];
}

// ─── Comments ─────────────────────────────────────────────────────────────────

export async function addComment(
  taskId: string,
  userId: string,
  body: string
): Promise<Comment> {
  if (!body || !body.trim()) throw new ValidationError('Comment body cannot be empty');

  const taskResult = await pool.query(
    `SELECT t.id, p.workspace_id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
    [taskId]
  );
  if (taskResult.rows.length === 0) throw new NotFoundError('Task', taskId);
  await requireMembership(taskResult.rows[0].workspace_id, userId);

  const result = await pool.query(
    `INSERT INTO comments (task_id, user_id, body) VALUES ($1, $2, $3) RETURNING *`,
    [taskId, userId, body.trim()]
  );
  return result.rows[0] as Comment;
}

export async function updateComment(
  commentId: string,
  userId: string,
  body: string
): Promise<Comment> {
  if (!body || !body.trim()) throw new ValidationError('Comment body cannot be empty');

  const result = await pool.query('SELECT * FROM comments WHERE id = $1', [commentId]);
  if (result.rows.length === 0) throw new NotFoundError('Comment', commentId);
  const comment = result.rows[0] as Comment;

  if (comment.user_id !== userId) {
    throw new ForbiddenError('You can only edit your own comments');
  }

  const updated = await pool.query(
    `UPDATE comments SET body = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
    [body.trim(), commentId]
  );
  return updated.rows[0] as Comment;
}

export async function listComments(
  taskId: string,
  requesterId: string,
  options: { limit?: number; cursor?: string } = {}
): Promise<{ comments: Comment[]; nextCursor: string | null }> {
  const taskResult = await pool.query(
    `SELECT t.id, p.workspace_id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
    [taskId]
  );
  if (taskResult.rows.length === 0) throw new NotFoundError('Task', taskId);
  await requireMembership(taskResult.rows[0].workspace_id, requesterId);

  const limit = Math.min(options.limit || 20, 100);

  let rows: Comment[];
  if (options.cursor) {
    // FIX: Use composite (created_at, id) cursor for stable pagination.
    // The original `created_at > cursor_ts` query skips comments inserted
    // in the same millisecond. Using (created_at, id) as a composite key
    // ensures no records are skipped regardless of timestamp collisions.
    const cursorResult = await pool.query(
      'SELECT created_at, id FROM comments WHERE id = $1',
      [options.cursor]
    );
    if (cursorResult.rows.length === 0) throw new NotFoundError('Comment', options.cursor);
    const { created_at, id } = cursorResult.rows[0];

    const result = await pool.query(
      `SELECT * FROM comments
       WHERE task_id = $1
         AND (created_at > $2 OR (created_at = $2 AND id > $3))
       ORDER BY created_at ASC, id ASC
       LIMIT $4`,
      [taskId, created_at, id, limit + 1]
    );
    rows = result.rows as Comment[];
  } else {
    const result = await pool.query(
      `SELECT * FROM comments WHERE task_id = $1 ORDER BY created_at ASC, id ASC LIMIT $2`,
      [taskId, limit + 1]
    );
    rows = result.rows as Comment[];
  }

  const hasMore = rows.length > limit;
  const comments = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? comments[comments.length - 1].id : null;

  return { comments, nextCursor };
}

export async function deleteComment(
  commentId: string,
  requesterId: string
): Promise<void> {
  const result = await pool.query('SELECT * FROM comments WHERE id = $1', [commentId]);
  if (result.rows.length === 0) throw new NotFoundError('Comment', commentId);
  const comment = result.rows[0] as Comment;

  if (comment.user_id !== requesterId) {
    const taskResult = await pool.query(
      `SELECT p.workspace_id FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
      [comment.task_id]
    );
    const role = await requireMembership(taskResult.rows[0].workspace_id, requesterId);
    if (role !== 'owner' && role !== 'admin') {
      throw new ForbiddenError('You can only delete your own comments');
    }
  }

  await pool.query('DELETE FROM comments WHERE id = $1', [commentId]);
}
