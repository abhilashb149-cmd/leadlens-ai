# LeadLens.AI architecture

## Stack decision
| Layer | Choice | Why |
|---|---|---|
| Frontend | React 19 + TypeScript, built with **Vite** (static SPA) | Spec allows React/Next.js. A static SPA needs no Node server, hosts free anywhere (nginx, any static host), and the app has no SEO/SSR need. Next.js would add a server runtime for no benefit. |
| Backend | Python 3.13 + FastAPI | As specified. Typed, fast, auto OpenAPI docs at `/api/docs` (dev only). |
| Database | PostgreSQL 16 via SQLAlchemy 2 + Alembic | As specified. Migrations with downgrade paths; partial unique index enforces the single Admin. |
| Background jobs | In-process async loop (TAT escalation, broken promises) every 5 min | Redis/Celery not justified at current volume. Swap in later without changing services. |
| File storage | Local volume, files named by SHA-256, read-only (0440) | Originals immutable. Can move to private object storage later. |
| AI | Deterministic rules engine + `AIProvider` interface | $0, explainable, never fabricates. Optional local LLM (Ollama on loopback only) can add narrative; its claims are discarded unless they quote evidence verbatim. |

## Modules (backend/app)
- `models.py` — all entities: users, leads, lead_stage_history, lead_assignments, lead_field_history, lead_timeline_events, import_batches, import_rows, source_records, conversations, conversation_sources, transcripts, conversation_summaries, lead_facts (evidence), commercial_quotes, course_catalog, follow_up_promises, follow_up_tasks, follow_up_actions, ai_analyses, recommendations, notifications, audit_logs, app_config, salesforce_connections.
- `services/` — leads (stages, assignment/handover, TAT), ingestion (mapping, validation, preview, idempotent commit), sf_url (normalisation), file_parsing (safe CSV/XLSX), conversations (transcripts, statuses, provenance), followups, risk, reports, calling_hours, app_config.
- `intelligence/` — extraction (evidence-quoted fact extraction), engine (Revenue Protection checks, freshness, confidence, nine stage workflows, Next Best Action, call prep), providers (pluggable AI).
- `routers/` — core (auth, users, admin, notifications), leads (profiles, stages, conversations, facts, quotes, catalog), intel (analysis, follow-ups, risk, reports, Data Control Centre).

## Key rules enforced in code
- **Access**: every lead query goes through `lead_scope`/`get_lead_for_user`; ISMs get 404 for leads they do not own. Admin-only routes use `require_admin`. Roles are re-read from the DB on each request.
- **History**: stage, owner and field changes append to history tables and the timeline; nothing is overwritten without an old-value record.
- **Imports**: stable Salesforce Lead ID matching; email/phone twin detection blocks duplicate profiles; older reports never overwrite newer data (`lead.data_as_of`); blanks never wipe values; transcript status never downgrades; every row gets an outcome and flags; preview runs the real import inside a rolled-back savepoint.
- **URLs**: only `https://<configured host>/lightning/r/[Object/]{15|18-char ID}/view`; 18-char checksum validated; 15-char case preserved; no credentials/ports; never fetched; object type never inferred.
- **AI safety**: no-contact (explicit, temporary, or a transcript signal pending confirmation) BLOCKS contact actions; conflicting prices BLOCK price talk; unapproved/expired quotes, unverified prices, commercial promises and refund/retake talk need human review; AI never writes quotes, prices, stages or courses; missing transcripts are disclosed and lower confidence.

## Security
bcrypt (12 rounds) passwords, HS256 JWT (8 h), login lockout (5 fails / 15 min, per process), CORS allow-list, security headers + CSP (nginx), structured errors without stack traces, audit log with secret redaction, upload type sniffing, macro/zip-bomb/size limits, formula cells never evaluated, CSV-injection neutralised in exports, ORM-parameterised SQL, no server-side URL fetching (no SSRF), local-model URL restricted to loopback, future integration credentials stored encrypted server-side and never returned by the API.

## Operating cost
| Item | Cost |
|---|---|
| All software (Postgres, FastAPI, React, nginx, Docker) | $0 (open source) |
| AI | $0 (rules engine; optional local model on your own machine) |
| CI | $0 (GitHub Actions free minutes for private repos) |
| Hosting | $0 on a machine/server you already have (company VM or office PC) using `docker compose`. Free cloud tiers exist but usually need a card on file and have limits — **not created; needs your approval**. |
| Backups | $0 (`scripts/backup.sh` nightly via cron to local/company storage) |

## Performance (measured in dev container, PostgreSQL 16)
- First import of 3,000 new leads with conversations/summaries: ~60 s. Re-import of the same 3,000 rows: ~13 s (all `unchanged`).
- Reports and Revenue at Risk evaluate leads in Python; fine for thousands of leads. Beyond ~20k active leads, move to SQL aggregation / a cached nightly job.
