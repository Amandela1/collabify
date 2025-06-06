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
  if (!name || !name.trim()) throw new ValidationError('Workspace name cannot be empty');
  if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
    throw new ValidationError('Slug must contain only lowercase letters, numbers, and hyphens');
  }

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
      [name.trim(), slug, ownerId]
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

export async function listUserWorkspaces(userId: string): Promise<Record<string, unknown>[]> {
  const result = await pool.query(
    `SELECT w.*, wm.role
     FROM workspaces w
     JOIN workspace_members wm ON wm.workspace_id = w.id
     WHERE wm.user_id = $1
     ORDER BY w.created_at DESC`,
    [userId]
  );
  return result.rows;
}

export async function updateWorkspace(
  workspaceId: string,
  requesterId: string,
  updates: { name?: string }
): Promise<Record<string, unknown>> {
  await requireRole(workspaceId, requesterId, ['owner', 'admin']);
  if (updates.name !== undefined && !updates.name.trim()) {
    throw new ValidationError('Workspace name cannot be empty');
  }

  const fields: string[] = [];
  const values: unknown[] = [];
  let idx = 1;
  if (updates.name !== undefined) { fields.push(`name = $${idx++}`); values.push(updates.name.trim()); }
  if (fields.length === 0) throw new ValidationError('No fields to update');
  fields.push(`updated_at = NOW()`);
  values.push(workspaceId);

  const result = await pool.query(
    `UPDATE workspaces SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
    values
  );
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

  // Verify target user exists
  const userResult = await pool.query('SELECT id FROM users WHERE id = $1', [targetUserId]);
  if (userResult.rows.length === 0) throw new NotFoundError('User', targetUserId);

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

export async function removeMember(
  workspaceId: string,
  requesterId: string,
  targetUserId: string
): Promise<void> {
  const requesterRole = await requireRole(workspaceId, requesterId, ['owner', 'admin']);

  const targetResult = await pool.query(
    'SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, targetUserId]
  );
  if (targetResult.rows.length === 0) throw new NotFoundError('Member', targetUserId);

  const targetRole = targetResult.rows[0].role as WorkspaceRole;
  if (targetRole === 'owner') throw new ForbiddenError('Cannot remove workspace owner');
  if (requesterRole === 'admin' && targetRole === 'admin') {
    throw new ForbiddenError('Admins cannot remove other admins');
  }

  await pool.query(
    'DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
    [workspaceId, targetUserId]
  );
}

export async function listMembers(
  workspaceId: string,
  requesterId: string
): Promise<Record<string, unknown>[]> {
  await requireMembership(workspaceId, requesterId);
  const result = await pool.query(
    `SELECT u.id, u.email, u.display_name, u.avatar_url, wm.role, wm.joined_at
     FROM workspace_members wm
     JOIN users u ON u.id = wm.user_id
     WHERE wm.workspace_id = $1
     ORDER BY wm.joined_at ASC`,
    [workspaceId]
  );
  return result.rows;
}

// ─── Projects ─────────────────────────────────────────────────────────────────

export async function createProject(
  workspaceId: string,
  creatorId: string,
  name: string,
  description?: string
): Promise<Record<string, unknown>> {
  await requireRole(workspaceId, creatorId, ['owner', 'admin', 'member']);
  if (!name || !name.trim()) throw new ValidationError('Project name cannot be empty');

  const result = await pool.query(
    `INSERT INTO projects (workspace_id, name, description, created_by)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [workspaceId, name.trim(), description || null, creatorId]
  );
  return result.rows[0];
}

export async function listProjects(
  workspaceId: string,
  requesterId: string,
  options: { includeArchived?: boolean } = {}
): Promise<Record<string, unknown>[]> {
  await requireMembership(workspaceId, requesterId);
  const result = await pool.query(
    `SELECT * FROM projects WHERE workspace_id = $1 ${options.includeArchived ? '' : "AND status = 'active'"}
     ORDER BY created_at DESC`,
    [workspaceId]
  );
  return result.rows;
}

export async function getProject(
  projectId: string,
  requesterId: string
): Promise<Record<string, unknown>> {
  const project = await getProjectOrThrow(projectId);
  await requireMembership(project.workspace_id as string, requesterId);
  return project;
}

export async function updateProject(
  projectId: string,
  requesterId: string,
  updates: { name?: string; description?: string | null; status?: 'active' | 'archived' }
): Promise<Record<string, unknown>> {
  const project = await getProjectOrThrow(projectId);
  await requireRole(project.workspace_id as string, requesterId, ['owner', 'admin', 'member']);

  const fields: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (updates.name !== undefined) {
    if (!updates.name.trim()) throw new ValidationError('Project name cannot be empty');
    fields.push(`name = $${idx++}`); values.push(updates.name.trim());
  }
  if ('description' in updates) { fields.push(`description = $${idx++}`); values.push(updates.description ?? null); }
  if (updates.status !== undefined) { fields.push(`status = $${idx++}`); values.push(updates.status); }

  if (fields.length === 0) throw new ValidationError('No fields to update');
  fields.push(`updated_at = NOW()`);
  values.push(projectId);

  const result = await pool.query(
    `UPDATE projects SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
    values
  );
  return result.rows[0];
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
  if (!data.title || !data.title.trim()) throw new ValidationError('Task title cannot be empty');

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
      data.title.trim(),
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

export async function getTask(taskId: string, requesterId: string): Promise<Record<string, unknown>> {
  const task = await getTaskOrThrow(taskId);
  const project = await getProjectOrThrow(task.project_id as string);
  await requireMembership(project.workspace_id as string, requesterId);
  return task;
}

export async function listTasks(
  projectId: string,
  requesterId: string,
  options: { status?: TaskStatus; assigneeId?: string } = {}
): Promise<Record<string, unknown>[]> {
  const project = await getProjectOrThrow(projectId);
  await requireMembership(project.workspace_id as string, requesterId);

  const conditions: string[] = ['project_id = $1'];
  const values: unknown[] = [projectId];
  let idx = 2;

  if (options.status) { conditions.push(`status = $${idx++}`); values.push(options.status); }
  if (options.assigneeId) { conditions.push(`assignee_id = $${idx++}`); values.push(options.assigneeId); }

  const result = await pool.query(
    `SELECT * FROM tasks WHERE ${conditions.join(' AND ')} ORDER BY position ASC`,
    values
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

  if (updates.title !== undefined) {
    if (!updates.title.trim()) throw new ValidationError('Task title cannot be empty');
    fields.push(`title = $${idx++}`); values.push(updates.title.trim());
  }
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

export async function deleteTask(taskId: string, requesterId: string): Promise<void> {
  const task = await getTaskOrThrow(taskId);
  const project = await getProjectOrThrow(task.project_id as string);
  await requireRole(project.workspace_id as string, requesterId, ['owner', 'admin', 'member']);
  await pool.query('DELETE FROM tasks WHERE id = $1', [taskId]);
}

export async function reorderTasks(
  projectId: string,
  requesterId: string,
  orderedTaskIds: string[]
): Promise<void> {
  const project = await getProjectOrThrow(projectId);
  await requireRole(project.workspace_id as string, requesterId, ['owner', 'admin', 'member']);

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

  // FIX: A partial orderedTaskIds list left unlisted tasks with stale positions,
  // creating gaps (e.g. 0, 1, 5) that break consistent ordering. Fix: collect
  // all project task IDs, place the explicitly ordered ones first, then append
  // any remaining tasks in their current order so no task is left with a stale position.
  const unlistedIds = [...existingIds].filter((id) => !orderedTaskIds.includes(id));
  const finalOrder = [...orderedTaskIds, ...unlistedIds];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < finalOrder.length; i++) {
      await client.query('UPDATE tasks SET position = $1 WHERE id = $2', [i, finalOrder[i]]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Task Labels ─────────────────────────────────────────────────────────────

export async function addTaskLabel(
  taskId: string,
  requesterId: string,
  label: string
): Promise<void> {
  if (!label || !label.trim()) throw new ValidationError('Label cannot be empty');
  const task = await getTaskOrThrow(taskId);
  const project = await getProjectOrThrow(task.project_id as string);
  await requireRole(project.workspace_id as string, requesterId, ['owner', 'admin', 'member']);

  await pool.query(
    `INSERT INTO task_labels (task_id, label) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [taskId, label.trim().toLowerCase()]
  );
}

export async function removeTaskLabel(
  taskId: string,
  requesterId: string,
  label: string
): Promise<void> {
  const task = await getTaskOrThrow(taskId);
  const project = await getProjectOrThrow(task.project_id as string);
  await requireRole(project.workspace_id as string, requesterId, ['owner', 'admin', 'member']);

  await pool.query(
    `DELETE FROM task_labels WHERE task_id = $1 AND label = $2`,
    [taskId, label.trim().toLowerCase()]
  );
}

export async function listTaskLabels(taskId: string, requesterId: string): Promise<string[]> {
  const task = await getTaskOrThrow(taskId);
  const project = await getProjectOrThrow(task.project_id as string);
  await requireMembership(project.workspace_id as string, requesterId);

  const result = await pool.query(
    'SELECT label FROM task_labels WHERE task_id = $1 ORDER BY label ASC',
    [taskId]
  );
  return result.rows.map((r) => r.label as string);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Asserts the user is a member of the workspace and returns their role.
 * @throws {ForbiddenError} when userId is not a workspace member
 */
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
