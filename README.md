# Collabify

A real-time collaborative task manager built with TypeScript, Node.js, PostgreSQL, Redis, and SQLite FTS5.

## Architecture

Six subsystems, each independently testable:

- **Auth** — JWT access tokens, rotating refresh tokens, token reuse detection
- **Workspace** — Workspaces, projects, tasks, RBAC (owner/admin/member/viewer)
- **Real-time** — WebSocket server with room management, presence, Redis pub/sub bridge
- **Activity** — Event feed with idempotent recording, comment threads with cursor pagination
- **Search** — SQLite FTS5 full-text search across tasks, with sync tracking
- **Notifications** — Per-channel preferences, dispatch, digest aggregation
- **Gateway** — Sliding-window rate limiter backed by Redis sorted sets

## Stack

- Runtime: Node.js 20, TypeScript 5.3
- HTTP: Express 4
- WebSocket: ws 8
- Database: PostgreSQL 16 (primary), Redis 7 (sessions/pub-sub/cache), SQLite (FTS search)
- Auth: jsonwebtoken, bcryptjs
- Validation: zod
- Tests: Jest, Supertest

## Setup

```bash
# Install
npm install

# Database (requires Postgres + Redis running)
npm run db:migrate

# Development
npm run dev

# Tests
npm test

# Build
npm run build
```

## Environment

```
DB_HOST=localhost
DB_PORT=5432
DB_NAME=collabify
DB_USER=collabify
DB_PASSWORD=collabify
REDIS_HOST=localhost
REDIS_PORT=6379
JWT_ACCESS_SECRET=<secret>
JWT_REFRESH_SECRET=<secret>
PORT=3000
```

## API Overview

| Method | Path | Description |
|--------|------|-------------|
| POST | /api/auth/register | Register user |
| POST | /api/auth/login | Login |
| POST | /api/auth/refresh | Rotate refresh token |
| POST | /api/auth/logout | Revoke session |
| POST | /api/workspaces | Create workspace |
| POST | /api/workspaces/:id/members | Add member |
| PATCH | /api/workspaces/:id/members/:uid | Update role |
| POST | /api/workspaces/:id/projects | Create project |
| GET | /api/workspaces/:id/projects | List projects |
| POST | /api/workspaces/projects/:id/tasks | Create task |
| GET | /api/workspaces/projects/:id/tasks | List tasks |
| PATCH | /api/workspaces/projects/:id/tasks/:tid | Update task |
| PUT | /api/workspaces/projects/:id/tasks/reorder | Reorder tasks |

WebSocket: `ws://host:3001?token=<jwt>`

Send `{ "type": "join_workspace", "payload": { "workspaceId": "..." } }` to enter a room.


## Environment Variables
DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, REDIS_HOST, REDIS_PORT, JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, PORT


## Silver Task Bug Targets
Inline BUG comments mark the 7 known bug targets for Silver task authoring.
