# Operations

## Deploy / upgrade
1. `git pull` then `docker compose up -d --build`. The api container runs `alembic upgrade head` on start.
2. Check `docker compose logs api` and `GET /api/health`.

## Migration rollback
- Before an upgrade, run `scripts/backup.sh`.
- Roll back one migration: `docker compose exec api alembic downgrade -1`, then deploy the previous image/tag.
- CI checks every migration upgrades, downgrades and re-upgrades cleanly on PostgreSQL and that models have no drift (`alembic check`).

## Backups
- `scripts/backup.sh` (cron nightly, e.g. `0 2 * * *`): `pg_dump -Fc` + immutable original uploads; keeps 14 days.
- Copy the backup folder to a second location (company drive) — still $0.
- Restore (destructive, needs approval): stop api, `scripts/restore.sh backups/<folder>`, start api.
- Test a restore monthly into a scratch database.

## Daily import routine (Admin)
1. Export the Salesforce report (CSV/XLSX) with a report timestamp column, or enter the timestamp on upload.
2. Data Control Centre → Upload → check mapping → Preview & validate → Import now.
3. Download the error report; fix unmatched ISM names under Users → "SF name"; re-upload if needed (idempotent).

## Monitors
TAT escalation and broken-promise detection run every 5 minutes inside the API (`LEADLENS_SCHEDULER_SECONDS`), and on demand via Settings → "Run monitors now".

## Environment variables
`LEADLENS_DATABASE_URL`, `LEADLENS_JWT_SECRET` (required in production, 32+ chars), `LEADLENS_ENV`, `LEADLENS_CORS_ORIGINS`, `LEADLENS_UPLOAD_DIR`, `LEADLENS_MAX_UPLOAD_MB` (25), `LEADLENS_JWT_TTL_MINUTES` (480), `LEADLENS_SCHEDULER` (1), `LEADLENS_LOCAL_MODEL_URL` (optional, loopback only).
