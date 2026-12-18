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

## Cloudflare (production since 2026-12-18)
- **Deploy:** build the web app (`cd frontend && npm run build`), copy `frontend/dist/*` into `public/` and `cloudflare/{functions,src,schema.sql}` into the deploy repo `abhilashb149-cmd/leadlens`, push. Branch `merged-v2` builds a preview (merged-v2.leadlens.pages.dev); `main` builds production. Bindings come from that repo's `wrangler.toml` (D1 binding `DB` → `leadlens-v2`).
- **Rollback:** in Cloudflare Pages → leadlens → Deployments, "Rollback" to the last old-app deployment, or push branch `v1` (tag `v1-final`) to `main`. The old D1 `leadlens` was never changed, so the old app works with its data as it was on 2026-12-17.
- **Backup:** export D1 before risky changes (`wrangler d1 export leadlens-v2 --remote --output=backup.sql`). The pre-switch backup of the old D1 is in the project files (`leadlens-backups/`).
- **Write budget:** 100k D1 row writes/day for the whole Cloudflare account (all apps share it; indexes count). A daily report of a few hundred leads is fine. Never load more than ~10k rows in a day; split big history loads over several days.
- **Migration** from the first build: `scripts/migrate_pages_dev.py` (rebuilds report-shaped rows from the old D1 dump, imports through the API, restores password hashes, asserts counts).
- **Local:** `cd cloudflare && npm run dev` (test mode, port 8788), then `LEADLENS_API_URL=http://127.0.0.1:8788 pytest -q` in `backend/`.
