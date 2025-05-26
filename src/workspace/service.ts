import { pool } from '../shared/db';
import { NotFoundError, ForbiddenError, ConflictError, ValidationError } from '../shared/errors';
import { v4 as uuidv4 } from 'uuid';

export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'viewer';
export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';

// ─── Workspace ───────────────────────────────────────────────────────────────

export async function createWorkspace(
  ownerId: string,
  name: string,
  slug: string
): Promise<Record<string, unknown>> {
  const existing = await pool.query('SELECT id FROM workspaces WHERE slug = $1', [slug]);
  if (existing.rows.length > 0) {
    throw new ConflictError(`Workspace slug '${slug}' is already taken`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ws = await client.query(
      `INSERT INTO workspaces (name, slug, owner_id) VALUES ($1, $2, $3)
       RETURNING *`,
      [name, slug, ownerId]
    );
    await client.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [ws.rows[0].id, ownerId]
    );
    await client.query('COMMIT');
    return ws.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function getWorkspace(workspaceId: string, requesterId: string): Promise<Record<string, unknown>> {
  await requireMembership(workspaceId, requesterId);
  const result = await pool.query('SELECT * FROM workspaces WHERE id = $1', [workspaceId]);
  if (result.rows.length === 0) throw new NotFoundError('Workspace', workspaceId);
  return result.rows[0];
}

export async function addMember(
  workspaceId: string,
  requesterId: string,
  targetUserId: string,
  role: WorkspaceRole
): Promise<void> {
  await requireRole(workspaceId, requesterId, ['owner', 'admin']);
  if (role === 'owner') throw new ForbiddenError('Cannot assign owner role');

  const existing = await pool.query(
    'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, targetUserId]
  );
  if (existing.rows.length > 0) {
    throw new ConflictError('User is already a member of this workspace');
  }

  await pool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
    [workspaceId, targetUserId, role]
  );
}

export async function updateMemberRole(
  workspaceId: string,
  requesterId: string,
  targetUserId: string,
  newRole: WorkspaceRole
): Promise<void> {
  const requesterRole = await requireRole(workspaceId, requesterId, ['owner', 'admin']);
  if (newRole === 'owner') throw new ForbiddenError('Cannot assign owner role');

  // Admins cannot modify other admins or owners
  const targetResult = await pool.query(
    'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, targetUserId]
  );
  if (targetResult.rows.length === 0) throw new NotFoundError('Member', targetUserId);

  const targetRole = targetResult.rows[0].role as WorkspaceRole;
  if (requesterRole === 'admin' && (targetRole === 'owner' || targetRole === 'admin')) {
    throw new ForbiddenError('Admins cannot modify owner or admin roles');
  }

  await pool.query(
    'UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3',
    [newRole, workspaceId, targetUserId]
  );
}

// ─── Projects ─────────────────────────────────────────────────────────────────

export async function createProject(
  workspaceId: string,
  creatorId: string,
  name: string,
  description?: string
): Promise<Record<string, unknown>> {
  await requireRole(workspaceId, creatorId, ['owner', 'admin', 'member']);
  const result = await pool.query(
    `INSERT INTO projects (workspace_id, name, description, created_by)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [workspaceId, name, description || null, creatorId]
  );
  return result.rows[0];
}

export async function listProjects(
  workspaceId: string,
  requesterId: string
): Promise<Record<string, unknown>[]> {
  await requireMembership(workspaceId, requesterId);
  const result = await pool.query(
    'SELECT * FROM projects WHERE workspace_id = $1 AND status = $2 ORDER BY created_at DESC',
    [workspaceId, 'active']
  );
  return result.rows;
}

// ─── Tasks ───────────────────────────────────────────────────────────────────

export async function createTask(
  projectId: string,
  creatorId: string,
  data: {
    title: string;
    description?: string;
    status?: TaskStatus;
    priority?: TaskPriority;
    assigneeId?: string;
    dueDate?: string;
  }
): Promise<Record<string, unknown>> {
  const project = await getProjectOrThrow(projectId);
  await requireRole(project.workspace_id as string, creatorId, ['owner', 'admin', 'member']);

  // Determine next position
  const posResult = await pool.query(
    'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM tasks WHERE project_id = $1',
    [projectId]
  );
  const position = posResult.rows[0].next_pos as number;

  const result = await pool.query(
    `INSERT INTO tasks (project_id, title, description, status, priority, assignee_id, position, due_date, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [
      projectId,
      data.title,
      data.description || null,
      data.status || 'todo',
      data.priority || 'medium',
      data.assigneeId || null,
      position,
      data.dueDate || null,
      creatorId,
    ]
  );
  return result.rows[0];
}

export async function listTasks(
  projectId: string,
  requesterId: string
): Promise<Record<string, unknown>[]> {
  const project = await getProjectOrThrow(projectId);
  await requireMembership(project.workspace_id as string, requesterId);
  const result = await pool.query(
    'SELECT * FROM tasks WHERE project_id = $1 ORDER BY position ASC',
    [projectId]
  );
  return result.rows;
}

export async function updateTask(
  taskId: string,
  requesterId: string,
  updates: Partial<{
    title: string;
    description: string;
    status: TaskStatus;
    priority: TaskPriority;
    assigneeId: string | null;
    dueDate: string | null;
  }>
): Promise<Record<string, unknown>> {
  const task = await getTaskOrThrow(taskId);
  const project = await getProjectOrThrow(task.project_id as string);
  await requireRole(project.workspace_id as string, requesterId, ['owner', 'admin', 'member']);

  const fields: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (updates.title !== undefined) { fields.push(`title = $${idx++}`); values.push(updates.title); }
  if (updates.description !== undefined) { fields.push(`description = $${idx++}`); values.push(updates.description); }
  if (updates.status !== undefined) { fields.push(`status = $${idx++}`); values.push(updates.status); }
  if (updates.priority !== undefined) { fields.push(`priority = $${idx++}`); values.push(updates.priority); }
  if ('assigneeId' in updates) { fields.push(`assignee_id = $${idx++}`); values.push(updates.assigneeId); }
  if ('dueDate' in updates) { fields.push(`due_date = $${idx++}`); values.push(updates.dueDate); }

  if (fields.length === 0) throw new ValidationError('No fields to update');
  fields.push(`updated_at = NOW()`);

  values.push(taskId);
  const result = await pool.query(
    `UPDATE tasks SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
    values
  );
  return result.rows[0];
}

export async function reorderTasks(
  projectId: string,
  requesterId: string,
  orderedTaskIds: string[]
): Promise<void> {
  const project = await getProjectOrThrow(projectId);
  await requireRole(project.workspace_id as string, requesterId, ['owner', 'admin', 'member']);

  // Validate all task IDs belong to this project
  const existing = await pool.query(
    'SELECT id FROM tasks WHERE project_id = $1',
    [projectId]
  );
  const existingIds = new Set(existing.rows.map((r) => r.id as string));
  for (const id of orderedTaskIds) {
    if (!existingIds.has(id)) {
      throw new ValidationError(`Task '${id}' does not belong to project '${projectId}'`);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < orderedTaskIds.length; i++) {
      await client.query(
        'UPDATE tasks SET position = $1 WHERE id = $2',
        [i, orderedTaskIds[i]]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export async function requireMembership(workspaceId: string, userId: string): Promise<WorkspaceRole> {
  const result = await pool.query(
    'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, userId]
  );
  if (result.rows.length === 0) throw new ForbiddenError('You are not a member of this workspace');
  return result.rows[0].role as WorkspaceRole;
}

export async function requireRole(
  workspaceId: string,
  userId: string,
  allowedRoles: WorkspaceRole[]
): Promise<WorkspaceRole> {
  const role = await requireMembership(workspaceId, userId);
  if (!allowedRoles.includes(role)) {
    throw new ForbiddenError(`This action requires one of: ${allowedRoles.join(', ')}`);
  }
  return role;
}

export async function getProjectOrThrow(projectId: string): Promise<Record<string, unknown>> {
  const result = await pool.query('SELECT * FROM projects WHERE id = $1', [projectId]);
  if (result.rows.length === 0) throw new NotFoundError('Project', projectId);
  return result.rows[0];
}

export async function getTaskOrThrow(taskId: string): Promise<Record<string, unknown>> {
  const result = await pool.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
  if (result.rows.length === 0) throw new NotFoundError('Task', taskId);
  return result.rows[0];
}

// role guards: admin cannot modify other admins, owner role is unassignable

// project status: active | archived — list returns only active by default

// position: COALESCE(MAX(position), -1) + 1 ensures monotonic ordering

// reorder: validate all IDs belong to project before applying positions

// fix: createTask and reorderTasks now require member role minimum

/** @throws {ForbiddenError} when userId is not a workspace member */

// BUG: orderedTaskIds subset leaves unlisted tasks with stale positions,
// producing gaps (e.g. 0,1,5) that break consistent ordering.

// fix: missing project UUID previously surfaced as 500 foreign-key violation
