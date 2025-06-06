import { Router } from 'express';
import { z } from 'zod';
import { authenticate, asyncHandler, AuthRequest } from '../shared/middleware';
import { ValidationError } from '../shared/errors';
import * as ws from './service';
import * as invites from './invites';

const router = Router();
router.use(authenticate);

// ─── Workspaces ───────────────────────────────────────────────────────────────

const createWsSchema = z.object({ name: z.string().min(1), slug: z.string().min(1).regex(/^[a-z0-9-]+$/) });

router.post('/', asyncHandler(async (req: AuthRequest, res) => {
  const parsed = createWsSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const workspace = await ws.createWorkspace(req.user!.id, parsed.data.name, parsed.data.slug);
  res.status(201).json({ data: workspace });
}));

router.get('/', asyncHandler(async (req: AuthRequest, res) => {
  const workspaces = await ws.listUserWorkspaces(req.user!.id);
  res.json({ data: workspaces });
}));

router.get('/:workspaceId', asyncHandler(async (req: AuthRequest, res) => {
  const workspace = await ws.getWorkspace(req.params.workspaceId, req.user!.id);
  res.json({ data: workspace });
}));

router.patch('/:workspaceId', asyncHandler(async (req: AuthRequest, res) => {
  const schema = z.object({ name: z.string().min(1).optional() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const workspace = await ws.updateWorkspace(req.params.workspaceId, req.user!.id, parsed.data);
  res.json({ data: workspace });
}));

// ─── Members ──────────────────────────────────────────────────────────────────

router.get('/:workspaceId/members', asyncHandler(async (req: AuthRequest, res) => {
  const members = await ws.listMembers(req.params.workspaceId, req.user!.id);
  res.json({ data: members });
}));

const addMemberSchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(['admin', 'member', 'viewer']),
});

router.post('/:workspaceId/members', asyncHandler(async (req: AuthRequest, res) => {
  const parsed = addMemberSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  await ws.addMember(req.params.workspaceId, req.user!.id, parsed.data.userId, parsed.data.role);
  res.status(204).send();
}));

router.patch('/:workspaceId/members/:userId', asyncHandler(async (req: AuthRequest, res) => {
  const schema = z.object({ role: z.enum(['admin', 'member', 'viewer']) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  await ws.updateMemberRole(req.params.workspaceId, req.user!.id, req.params.userId, parsed.data.role);
  res.status(204).send();
}));

router.delete('/:workspaceId/members/:userId', asyncHandler(async (req: AuthRequest, res) => {
  await ws.removeMember(req.params.workspaceId, req.user!.id, req.params.userId);
  res.status(204).send();
}));

// ─── Invites ─────────────────────────────────────────────────────────────────

const createInviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(['admin', 'member', 'viewer']),
});

router.post('/:workspaceId/invites', asyncHandler(async (req: AuthRequest, res) => {
  const parsed = createInviteSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const result = await invites.createInvite(req.params.workspaceId, req.user!.id, parsed.data.email, parsed.data.role);
  res.status(201).json({ data: result });
}));

router.get('/:workspaceId/invites', asyncHandler(async (req: AuthRequest, res) => {
  const list = await invites.listInvites(req.params.workspaceId, req.user!.id);
  res.json({ data: list });
}));

router.delete('/:workspaceId/invites/:inviteId', asyncHandler(async (req: AuthRequest, res) => {
  await invites.revokeInvite(req.params.inviteId, req.params.workspaceId, req.user!.id);
  res.status(204).send();
}));

router.post('/invites/:token/accept', asyncHandler(async (req: AuthRequest, res) => {
  await invites.acceptInvite(req.params.token, req.user!.id);
  res.status(204).send();
}));

// ─── Projects ─────────────────────────────────────────────────────────────────

const createProjectSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});

router.post('/:workspaceId/projects', asyncHandler(async (req: AuthRequest, res) => {
  const parsed = createProjectSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const project = await ws.createProject(req.params.workspaceId, req.user!.id, parsed.data.name, parsed.data.description);
  res.status(201).json({ data: project });
}));

router.get('/:workspaceId/projects', asyncHandler(async (req: AuthRequest, res) => {
  const includeArchived = req.query.includeArchived === 'true';
  const projects = await ws.listProjects(req.params.workspaceId, req.user!.id, { includeArchived });
  res.json({ data: projects });
}));

router.get('/:workspaceId/projects/:projectId', asyncHandler(async (req: AuthRequest, res) => {
  const project = await ws.getProject(req.params.projectId, req.user!.id);
  res.json({ data: project });
}));

const updateProjectSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  status: z.enum(['active', 'archived']).optional(),
});

router.patch('/:workspaceId/projects/:projectId', asyncHandler(async (req: AuthRequest, res) => {
  const parsed = updateProjectSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const project = await ws.updateProject(req.params.projectId, req.user!.id, parsed.data);
  res.json({ data: project });
}));

// ─── Tasks ───────────────────────────────────────────────────────────────────

const createTaskSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  assigneeId: z.string().uuid().optional(),
  dueDate: z.string().datetime().optional(),
});

router.post('/:workspaceId/projects/:projectId/tasks', asyncHandler(async (req: AuthRequest, res) => {
  const parsed = createTaskSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const task = await ws.createTask(req.params.projectId, req.user!.id, parsed.data);
  res.status(201).json({ data: task });
}));

router.get('/:workspaceId/projects/:projectId/tasks', asyncHandler(async (req: AuthRequest, res) => {
  const options = {
    status: req.query.status as ws.TaskStatus | undefined,
    assigneeId: req.query.assigneeId as string | undefined,
  };
  const tasks = await ws.listTasks(req.params.projectId, req.user!.id, options);
  res.json({ data: tasks });
}));

router.get('/:workspaceId/projects/:projectId/tasks/:taskId', asyncHandler(async (req: AuthRequest, res) => {
  const task = await ws.getTask(req.params.taskId, req.user!.id);
  res.json({ data: task });
}));

const updateTaskSchema = z.object({
  title: z.string().min(1).optional(),
  description: z.string().optional(),
  status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  assigneeId: z.string().uuid().nullable().optional(),
  dueDate: z.string().datetime().nullable().optional(),
});

router.patch('/:workspaceId/projects/:projectId/tasks/:taskId', asyncHandler(async (req: AuthRequest, res) => {
  const parsed = updateTaskSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const task = await ws.updateTask(req.params.taskId, req.user!.id, parsed.data);
  res.json({ data: task });
}));

router.delete('/:workspaceId/projects/:projectId/tasks/:taskId', asyncHandler(async (req: AuthRequest, res) => {
  await ws.deleteTask(req.params.taskId, req.user!.id);
  res.status(204).send();
}));

router.post('/:workspaceId/projects/:projectId/tasks/reorder', asyncHandler(async (req: AuthRequest, res) => {
  const schema = z.object({ orderedTaskIds: z.array(z.string().uuid()).min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  await ws.reorderTasks(req.params.projectId, req.user!.id, parsed.data.orderedTaskIds);
  res.status(204).send();
}));

// ─── Task Labels ─────────────────────────────────────────────────────────────

router.get('/:workspaceId/projects/:projectId/tasks/:taskId/labels', asyncHandler(async (req: AuthRequest, res) => {
  const labels = await ws.listTaskLabels(req.params.taskId, req.user!.id);
  res.json({ data: labels });
}));

router.put('/:workspaceId/projects/:projectId/tasks/:taskId/labels/:label', asyncHandler(async (req: AuthRequest, res) => {
  await ws.addTaskLabel(req.params.taskId, req.user!.id, req.params.label);
  res.status(204).send();
}));

router.delete('/:workspaceId/projects/:projectId/tasks/:taskId/labels/:label', asyncHandler(async (req: AuthRequest, res) => {
  await ws.removeTaskLabel(req.params.taskId, req.user!.id, req.params.label);
  res.status(204).send();
}));

export default router;
