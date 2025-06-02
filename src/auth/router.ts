import { Router } from 'express';
import { z } from 'zod';
import * as authService from './service';
import { authenticate, asyncHandler, AuthRequest } from '../shared/middleware';
import { ValidationError } from '../shared/errors';

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  displayName: z.string().min(1).max(100),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

const updateProfileSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  avatarUrl: z.string().url().nullable().optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

router.post('/register', asyncHandler(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());

  const { email, password, displayName } = parsed.data;
  const result = await authService.register(email, password, displayName);
  res.status(201).json({ data: result });
}));

router.post('/login', asyncHandler(async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());

  const { email, password } = parsed.data;
  const result = await authService.login(email, password);
  res.json({ data: result });
}));

router.post('/refresh', asyncHandler(async (req, res) => {
  const parsed = refreshSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('refreshToken is required');

  const tokens = await authService.refreshTokens(parsed.data.refreshToken);
  res.json({ data: tokens });
}));

router.post('/logout', authenticate, asyncHandler(async (req: AuthRequest, res) => {
  const refreshToken = req.body?.refreshToken as string | undefined;
  await authService.logout(req.user!.id, refreshToken);
  res.status(204).send();
}));

router.get('/me', authenticate, asyncHandler(async (req: AuthRequest, res) => {
  const profile = await authService.getProfile(req.user!.id);
  res.json({ data: profile });
}));

router.patch('/me', authenticate, asyncHandler(async (req: AuthRequest, res) => {
  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  const profile = await authService.updateProfile(req.user!.id, parsed.data);
  res.json({ data: profile });
}));

router.post('/me/change-password', authenticate, asyncHandler(async (req: AuthRequest, res) => {
  const parsed = changePasswordSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request body', parsed.error.flatten());
  await authService.changePassword(req.user!.id, parsed.data.currentPassword, parsed.data.newPassword);
  res.status(204).send();
}));

export default router;
