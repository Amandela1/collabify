import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import compression from 'compression';
import { initDb } from './shared/db';
import { errorHandler } from './shared/middleware';
import { rateLimitMiddleware } from './gateway/ratelimit';
import authRouter from './auth/router';
import workspaceRouter from './workspace/router';

const app = express();

// Security & utility middleware
app.use(helmet());
app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
app.use(compression());
app.use(express.json({ limit: '1mb' }));
app.use(morgan('combined'));

// Global rate limit: 300 req/min per IP
app.use(
  rateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: 300,
    keyPrefix: 'global',
  })
);

// Auth routes: stricter limit
app.use(
  '/api/auth',
  rateLimitMiddleware({ windowMs: 60_000, maxRequests: 20, keyPrefix: 'auth' }),
  authRouter
);

// Workspace / project / task routes
app.use('/api/workspaces', workspaceRouter);

// Health check
app.get('/health', (_req, res) => res.json({ status: 'ok', ts: Date.now() }));

// 404
app.use((_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));

// Error handler must be last
app.use(errorHandler);

const PORT = parseInt(process.env.PORT || '3000');

async function start(): Promise<void> {
  await initDb();
  app.listen(PORT, () => {
    console.log(`[collabify] HTTP server listening on :${PORT}`);
  });
}

start().catch((err) => {
  console.error('[collabify] failed to start', err);
  process.exit(1);
});

export default app;
