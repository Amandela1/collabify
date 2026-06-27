# Collabify — Portfolio Copy (Upwork / LinkedIn)

Use the sections below on your Upwork profile, proposals, or LinkedIn project list.

---

## Project title

**Collabify — Real-Time Collaborative Task Management API**

---

## One-line summary

Production-grade backend API for team task management with WebSocket presence, RBAC, full-text search, and Redis-backed rate limiting.

---

## Short description (Upwork portfolio — ~500 chars)

Built Collabify, a full-stack backend API for real-time team collaboration. The system supports multi-tenant workspaces with role-based permissions, JWT authentication with refresh token rotation, WebSocket presence via Redis pub/sub, SQLite FTS5 full-text search, idempotent activity logging, and sliding-window rate limiting. Written in TypeScript with Express, PostgreSQL, Redis, and Jest test coverage across all major subsystems. Docker Compose included for one-command local setup.

---

## Long description (proposals / case study)

Collabify is a backend platform I designed and built to demonstrate production API patterns used in SaaS collaboration tools (similar to Asana, Linear, or Notion task boards).

**What I built:**
- REST API with 30+ endpoints for auth, workspaces, projects, tasks, labels, invites, comments, search, and notifications
- WebSocket server for real-time workspace presence (join/leave, online/offline broadcasts)
- PostgreSQL schema with migrations, indexes, and RBAC enforced at the service layer
- Redis integration for session caching, pub/sub fan-out, and sliding-window rate limits
- SQLite FTS5 search index with Porter stemmer for fast task lookup
- Health (`/health`) and readiness (`/ready`) endpoints for Kubernetes/Docker deployments
- Docker Compose for local PostgreSQL + Redis, plus a production Dockerfile

**Skills demonstrated:**
Node.js · TypeScript · Express · PostgreSQL · Redis · WebSockets · JWT · RBAC · Docker · Jest · API design · Rate limiting · Full-text search

**GitHub:** `https://github.com/YOUR_USERNAME/collabify`

---

## Skills tags (Upwork)

Node.js, TypeScript, REST API, PostgreSQL, Redis, WebSocket, JWT Authentication, Docker, Backend Development, API Integration, Database Design, Unit Testing

---

## Sample proposal snippet

> I recently built [Collabify](https://github.com/YOUR_USERNAME/collabify), a production-style collaborative task API with WebSocket presence, RBAC, Redis rate limiting, and full test coverage. Happy to share the repo and walk through the architecture. I can bring the same patterns — clean service layers, typed errors, migrations, and containerized dev setup — to your project.
