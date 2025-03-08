import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { register, login, refreshTokens, logout } from './service';
import { authenticate, asyncHandler, AuthRequest } from '../shared/middleware';
import { ValidationError } from '../shared/errors';

const router = Router();

const RegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  displayName: z.string().min(1).max(100),
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const RefreshSchema = z.object({
  refreshToken: z.string().min(1),
});

router.post(
  '/register',
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid request body', parsed.error.flatten());
    }
    const { email, password, displayName } = parsed.data;
    const { user, tokens } = await register(email, password, displayName);
    res.status(201).json({ user, tokens });
  })
);

router.post(
  '/login',
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid request body', parsed.error.flatten());
    }
    const { email, password } = parsed.data;
    const { user, tokens } = await login(email, password);
    res.json({ user, tokens });
  })
);

router.post(
  '/refresh',
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = RefreshSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError('refreshToken is required');
    }
    const tokens = await refreshTokens(parsed.data.refreshToken);
    res.json({ tokens });
  })
);

router.post(
  '/logout',
  authenticate,
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { refreshToken } = req.body;
    await logout(req.user!.id, refreshToken);
    res.status(204).send();
  })
);

router.get(
  '/me',
  authenticate,
  asyncHandler(async (req: AuthRequest, res: Response) => {
    res.json({ user: req.user });
  })
);

export default router;
