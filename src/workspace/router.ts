import { Router, Response } from 'express';
import { z } from 'zod';
import {
  createWorkspace,
  getWorkspace,
  addMember,
  updateMemberRole,
  createProject,
  listProjects,
  createTask,
  listTasks,
  updateTask,
  reorderTasks,
} from './service';
import { authenticate, asyncHandler, AuthRequest } from '../shared/middleware';
import { ValidationError } from '../shared/errors';

const router = Router();
router.use(authenticate);

// ─── Workspaces ───────────────────────────────────────────────────────────────

router.post(
  '/',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const schema = z.object({ name: z.string().min(1), slug: z.string().min(1).max(50).regex(/^[a-z0-9-]+$/) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
    const ws = await createWorkspace(req.user!.id, parsed.data.name, parsed.data.slug);
    res.status(201).json({ workspace: ws });
  })
);

router.get(
  '/:workspaceId',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const ws = await getWorkspace(req.params.workspaceId, req.user!.id);
    res.json({ workspace: ws });
  })
);

// ─── Members ──────────────────────────────────────────────────────────────────

router.post(
  '/:workspaceId/members',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const schema = z.object({
      userId: z.string().uuid(),
      role: z.enum(['admin', 'member', 'viewer']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
    await addMember(req.params.workspaceId, req.user!.id, parsed.data.userId, parsed.data.role);
    res.status(204).send();
  })
);

router.patch(
  '/:workspaceId/members/:userId',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const schema = z.object({ role: z.enum(['admin', 'member', 'viewer']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
    await updateMemberRole(req.params.workspaceId, req.user!.id, req.params.userId, parsed.data.role);
    res.status(204).send();
  })
);

// ─── Projects ─────────────────────────────────────────────────────────────────

router.post(
  '/:workspaceId/projects',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const schema = z.object({ name: z.string().min(1), description: z.string().optional() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
    const project = await createProject(req.params.workspaceId, req.user!.id, parsed.data.name, parsed.data.description);
    res.status(201).json({ project });
  })
);

router.get(
  '/:workspaceId/projects',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const projects = await listProjects(req.params.workspaceId, req.user!.id);
    res.json({ projects });
  })
);

// ─── Tasks ────────────────────────────────────────────────────────────────────

router.post(
  '/projects/:projectId/tasks',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const schema = z.object({
      title: z.string().min(1),
      description: z.string().optional(),
      status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
      assigneeId: z.string().uuid().optional(),
      dueDate: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
    const task = await createTask(req.params.projectId, req.user!.id, parsed.data);
    res.status(201).json({ task });
  })
);

router.get(
  '/projects/:projectId/tasks',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const tasks = await listTasks(req.params.projectId, req.user!.id);
    res.json({ tasks });
  })
);

router.patch(
  '/projects/:projectId/tasks/:taskId',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const schema = z.object({
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
      priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
      assigneeId: z.string().uuid().nullable().optional(),
      dueDate: z.string().nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
    const task = await updateTask(req.params.taskId, req.user!.id, parsed.data);
    res.json({ task });
  })
);

router.put(
  '/projects/:projectId/tasks/reorder',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const schema = z.object({ taskIds: z.array(z.string().uuid()).min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Invalid body', parsed.error.flatten());
    await reorderTasks(req.params.projectId, req.user!.id, parsed.data.taskIds);
    res.status(204).send();
  })
);

export default router;

// refactor: all routes return { workspace }, { project }, { task } top-level key
