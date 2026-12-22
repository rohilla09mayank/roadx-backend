# ROADX Backend — Docker-first microservices

A runnable development baseline for ROADX. Node.js/TypeScript API gateway and domain services; Python/FastAPI AI and route-intelligence services; Supabase-compatible PostgreSQL, Redis, RabbitMQ and MinIO.

> Scope note: this is an executable foundation with working identity, profiles, garage, rides, journeys, expenses, community, notifications, AI/route adapters and realtime transport. External provider actions (Google Maps, OAuth, SMS, email, push, LLM, payment) require your own credentials and are deliberately disabled or stubbed until configured. This is not a production safety certification; validate SOS delivery and location behavior before real-world use.

## Quick start
1. Copy `.env.example` to `.env` and set `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` to long random values.
2. For Supabase, set `DATABASE_URL` to the **direct or session-pooler** connection string (not transaction pooler for migration/admin operations). Add `?sslmode=require` if required by your project. Keep `DB_SSL=true` for hosted Postgres.
3. `docker compose up --build -d`
4. `docker compose exec identity-service npm run db:migrate`
5. `docker compose exec identity-service npm run db:seed`
6. Open gateway health at http://localhost:3000/health. Service-level OpenAPI docs are at http://localhost:8000/docs and http://localhost:8001/docs. The Node services expose route documentation in `docs/api-overview.md`; a generated Swagger UI is not yet wired.

Default local DB is Docker PostgreSQL. To use Supabase, stop/remove local postgres from compose or leave it unused and set `DATABASE_URL` to Supabase. Never commit `.env`.

## Services
- `gateway` Node/Express: `/api/v1/*`, auth verification, rate limiting, request IDs, OpenAPI proxy.
- `identity-service` Node/Express: signup/login/refresh/logout, email verification token flow, OTP adapter stub, Google/Apple OAuth placeholders, session tracking.
- `domain-service` Node/Express: profiles, vehicles, rides, journeys, expenses, posts, clubs, notifications, admin health/overview endpoints.
- `realtime-service` Node/Socket.IO: authenticated ride room join and location/event relay; Redis adapter/cache hooks.
- `ai-service` Python/FastAPI: AI trip plan/coplan endpoints with provider adapter placeholder.
- `route-service` Python/FastAPI: route distance, waypoint summary and Google Maps adapter placeholder.
- `worker` Node: RabbitMQ event consumer and notification outbox placeholder.

## API basics
Register: `POST /api/v1/auth/register` `{email,password,displayName}`
Login: `POST /api/v1/auth/login` `{email,password}`
Use returned access token as `Authorization: Bearer <token>`.
Domain endpoints: `/api/v1/profile/me`, `/api/v1/vehicles`, `/api/v1/rides`, `/api/v1/journeys`, `/api/v1/expenses`, `/api/v1/posts`, `/api/v1/clubs`, `/api/v1/notifications`.
AI: `/api/v1/ai/plan`; routes: `/api/v1/routes/estimate`.

## Security / production checklist
- Replace development OTP/email delivery and OAuth placeholders with verified providers.
- Configure Google Maps API restrictions, billing, quotas, terms-compliant caching and server-side keys.
- Add managed secrets, TLS, WAF, backups/PITR, monitoring/tracing, alerting, vulnerability scanning and CI/CD.
- Define jurisdiction-specific consent, location retention, deletion/export, moderation and emergency escalation policies.
- Load-test WebSockets and GPS ingestion; use PostGIS and partitioned append-only location tables before large-scale launch.
- SOS endpoint records an event; it does not guarantee emergency dispatch or contact delivery until providers and operational procedures are configured.
- Review authorization policies and run security tests before production.

## Development
`npm run lint` and `npm test` from each Node service. Python services expose `/health` and `/docs`. Migrations live in `infra/db/migrations/001_initial.sql` and are idempotent. The shared schema is partitioned by service ownership (`identity`, `profiles`, `garage`, `rides`, `journeys`, `social`, `finance`, `safety`, `messaging`, `platform`).
