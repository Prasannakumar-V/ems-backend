# EMS Backend API

Node.js + Express + Prisma (Neon PostgreSQL) REST API for the Employee Management System.

## Tech Stack

- **Runtime**: Node.js (ES Modules) + Express
- **ORM & DB**: Prisma + PostgreSQL (Neon)
- **Auth**: Google Identity Services ID token verification (`google-auth-library`) + JWT in `httpOnly` cookie
- **Security**: `helmet`, `cors`, `express-rate-limit`, Zod request validation, central error handler, DB-backed RBAC middleware

## Environment Variables

Copy `.env.example` to `.env` and configure:

| Variable | Description |
|---|---|
| `PORT` | Server port (default `5000`) |
| `NODE_ENV` | `development`, `test`, or `production` |
| `DATABASE_URL` | Neon PostgreSQL connection string (`?sslmode=require`) |
| `GOOGLE_CLIENT_ID` | Google OAuth 2.0 Web Client ID |
| `ADMIN_EMAIL` | Email automatically activated as `ADMIN` on first sign-in |
| `JWT_SECRET` | Random secret (`>= 32` chars) for signing session JWTs |
| `JWT_EXPIRES_IN` | JWT expiration (default `7d`) |
| `CORS_ORIGIN` | Allowed origin(s), comma-separated |

## Database Schema

Tables in `prisma/schema.prisma`:
- `users`
- `departments`
- `attendance` (unique `[user_id, date]` enforced in `Asia/Kolkata` timezone)
- `leave_requests`
- `tasks`
- `audit_logs`

## API Endpoints

- `GET /api/health` — Health & database check
- `POST /api/auth/google` — Verify Google ID token and issue `httpOnly` session cookie
- `POST /api/auth/logout` — Clear session cookie
- `GET /api/me` — Current authenticated user profile & status
- `GET /api/dashboard` — Role-specific summary data
- `GET / PATCH /api/profile` — View/update own `name` & `phone`
- `GET / POST / PATCH /api/employees` — Employee management, `/managers`, `/:id/approval`, `/:id/status`
- `GET / POST / PATCH / DELETE /api/departments` — Department directory & Admin CRUD
- `GET / POST /api/attendance` — IST `/today`, `/check-in`, `/check-out`, Admin/HR `/manage`
- `GET / POST / PATCH /api/leaves` — Apply, `/:id/review`, `/:id/cancel`
- `GET / POST / PATCH / DELETE /api/tasks` — Assign, track, update status, `/assignees`
- `GET /api/audit-logs` — Admin-only audit trail

## Scripts

```bash
npm run dev            # Start development server with nodemon
npm start              # Start production server
npm run build          # Generate Prisma Client
npm run prisma:migrate # Create/apply dev migration
npm run prisma:deploy  # Apply production migrations
npm test               # Run Vitest + Supertest integration suite
```
