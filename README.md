# Collabify

A production-ready real-time collaborative task management API built with Node.js, TypeScript, PostgreSQL, Redis, and SQLite.

## Architecture

```
collabify/
├── src/
│   ├── auth/          JWT access + refresh token auth, profile management
│   ├── workspace/     Workspaces, members, invites, projects, tasks, labels
│   ├── activity/      Idempotent event log, cursor-paginated comments
│   ├── search/        SQLite FTS5 full-text task search (porter stemmer)
│   ├── notifications/ Per-channel preferences, dispatch, digest
│   ├── realtime/      WebSocket server with presence + Redis pub/sub bridge
│   ├── gateway/       Sliding-window rate limiter (Redis sorted sets)
│   └── shared/        DB pool, Redis client, middleware, typed errors
└── tests/             Jest test suites per subsystem
```

**Storage:**
- **PostgreSQL** — primary data store (users, workspaces, projects, tasks, comments, notifications)
- **Redis** — sliding-window rate limiting, WebSocket pub/sub fan-out, session cache
- **SQLite (FTS5)** — local full-text search index with porter stemmer

## Quick Start

```bash
# Install dependencies
npm install

# Configure environment
cp .env.example .env
# Edit .env with your credentials

# Run database migrations
npm run db:migrate

# Seed sample data (optional)
npm run db:seed

# Start development server
npm run dev

# Build and start production
npm run build && npm start
```

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP server port |
| `NODE_ENV` | `development` | Environment |
| `CORS_ORIGIN` | `*` | Comma-separated allowed origins |
| `DB_HOST` | `localhost` | PostgreSQL host |
| `DB_PORT` | `5432` | PostgreSQL port |
| `DB_NAME` | `collabify` | Database name |
| `DB_USER` | `collabify` | Database user |
| `DB_PASSWORD` | `collabify` | Database password |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL |
| `JWT_ACCESS_SECRET` | dev-only | Access token signing secret |
| `JWT_REFRESH_SECRET` | dev-only | Refresh token signing secret |
| `SQLITE_PATH` | `./search.db` | SQLite file path |

## API Reference

### Auth — `/api/auth`
| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/register` | No | Register new user |
| `POST` | `/login` | No | Login, get tokens |
| `POST` | `/refresh` | No | Rotate refresh token |
| `POST` | `/logout` | Yes | Revoke session |
| `GET` | `/me` | Yes | Get profile |
| `PATCH` | `/me` | Yes | Update display name / avatar |
| `POST` | `/me/change-password` | Yes | Change password (invalidates all sessions) |

### Workspaces — `/api/workspaces`
| Method | Path | Description |
|---|---|---|
| `POST` | `/` | Create workspace |
| `GET` | `/` | List my workspaces |
| `GET` | `/:id` | Get workspace |
| `PATCH` | `/:id` | Update workspace name |

### Members
| Method | Path | Description |
|---|---|---|
| `GET` | `/:id/members` | List members |
| `POST` | `/:id/members` | Add member by userId |
| `PATCH` | `/:id/members/:userId` | Update member role |
| `DELETE` | `/:id/members/:userId` | Remove member |

### Invites
| Method | Path | Description |
|---|---|---|
| `POST` | `/:id/invites` | Create invite link |
| `GET` | `/:id/invites` | List pending invites |
| `DELETE` | `/:id/invites/:inviteId` | Revoke invite |
| `POST` | `/invites/:token/accept` | Accept invite |

### Projects
| Method | Path | Description |
|---|---|---|
| `POST` | `/:wsId/projects` | Create project |
| `GET` | `/:wsId/projects` | List projects (`?includeArchived=true`) |
| `GET` | `/:wsId/projects/:id` | Get project |
| `PATCH` | `/:wsId/projects/:id` | Update name/description/status |

### Tasks
| Method | Path | Description |
|---|---|---|
| `POST` | `/:wsId/projects/:pId/tasks` | Create task |
| `GET` | `/:wsId/projects/:pId/tasks` | List tasks (`?status=&assigneeId=`) |
| `GET` | `/:wsId/projects/:pId/tasks/:id` | Get task |
| `PATCH` | `/:wsId/projects/:pId/tasks/:id` | Update task |
| `DELETE` | `/:wsId/projects/:pId/tasks/:id` | Delete task |
| `POST` | `/:wsId/projects/:pId/tasks/reorder` | Reorder tasks |

### Task Labels
| Method | Path | Description |
|---|---|---|
| `GET` | `.../tasks/:id/labels` | List labels |
| `PUT` | `.../tasks/:id/labels/:label` | Add label |
| `DELETE` | `.../tasks/:id/labels/:label` | Remove label |

## WebSocket

Connect: `ws://host:3001?token=<access_token>`

**Client → Server:**
```json
{ "type": "join_workspace", "payload": { "workspaceId": "..." } }
{ "type": "leave_workspace" }
{ "type": "ping" }
```

**Server → Client:**
```json
{ "type": "connected", "payload": { "userId": "..." } }
{ "type": "workspace_joined", "payload": { "workspaceId": "...", "presence": ["userId1", ...] } }
{ "type": "presence_update", "payload": { "userId": "...", "status": "online|offline", "presence": [...] } }
{ "type": "pong" }
{ "type": "error", "payload": { "message": "..." } }
```

## Rate Limiting

All endpoints share a sliding-window limiter backed by Redis sorted sets:
- **Global:** 300 requests/min per IP
- **Auth endpoints:** 20 requests/min per IP

Response headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`.

## Testing

```bash
npm test                     # All test suites
npm run test:auth            # Auth tests
npm run test:workspace       # Workspace/RBAC/task tests
npm run test:realtime        # WebSocket tests
npm run test:activity        # Activity log/comment tests
npm run test:search          # FTS5 search tests
npm run test:notifications   # Notification tests
npm run test:gateway         # Rate limiter tests
```

## Roles & Permissions

| Action | owner | admin | member | viewer |
|---|---|---|---|---|
| Create/update workspace | ✅ | ✅ | ❌ | ❌ |
| Invite/remove members | ✅ | ✅ | ❌ | ❌ |
| Create/update projects | ✅ | ✅ | ✅ | ❌ |
| Create/update/delete tasks | ✅ | ✅ | ✅ | ❌ |
| Comment | ✅ | ✅ | ✅ | ❌ |
| Read-only access | ✅ | ✅ | ✅ | ✅ |

## Health & Observability

- `GET /health` — liveness probe (always 200)
- `GET /ready` — readiness probe (checks Postgres + Redis connectivity)
