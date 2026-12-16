# LeadLens.AI — Project Status

_Last updated: 2026-12-16 · Version 1.0.0 (first complete build)_

## How to resume
1. Read this file, then only the files for the task at hand (module map in `docs/ARCHITECTURE.md`).
2. Backend: `cd backend && pytest -q` (63 tests, ~12 s). Frontend: `cd frontend && npm run build`.
3. Browser smoke test: run API + `npm run dev`, `python -m app.cli seed-demo`, then `python e2e/smoke_test.py`.

## Stack decision (deviation from spec noted)
FastAPI + PostgreSQL + Alembic as specified. Frontend is **React + TypeScript built with Vite** instead of Next.js: a static SPA needs no Node server, hosts free anywhere, and nothing here needs SSR. Redis/Celery not introduced (in-process scheduler is enough for now).

## Test status
| Suite | Result |
|---|---|
| Backend pytest on SQLite | 63 passed |
| Backend pytest on PostgreSQL 16 | 63 passed |
| Alembic upgrade → downgrade → upgrade + `alembic check` (PG) | passed |
| Frontend `tsc` + `vite build` | passed |
| Browser E2E smoke (Chrome): admin + ISM flows, import via UI, ISM isolation, no console errors | passed |
| Load check: 3,000-row first import ~60 s; idempotent re-import ~13 s | measured |

## Requirement traceability
✅ implemented and tested · 🟡 implemented, limited/needs real data · ⛔ blocked on external dependency

| Req | Status | Where | Tests |
|---|---|---|---|
| R3 Single exclusive Admin (DB-enforced), ISM-only own leads, backend RBAC | ✅ | `models.User` partial unique index, `security.py` | test_auth_rbac (7) |
| R4 Nine stages with stage-specific workflows, history never erased | ✅ | `services/leads.py`, `intelligence/engine.py` | test_leads |
| R4.A New: TAT 30 min (configurable), alerts, breach escalation (owner+Admin), attempt vs connection, country calling hours | ✅ | `tat_status`, `scan_tat_breaches`, `calling_hours.py` | test_tat_* |
| R4.B ATC recovery (≥3 days), attempts/timing/slots/channels, invalid number, fatigue, no endless calling | ✅ | `analyse_atc` | test_atc_* |
| R4.C IC full-history analysis, guardrails (no repeat pitch, no invented needs, no unneeded discount) | ✅ | `analyse_ic`, `extraction.py` | test_ic_* |
| R4.D OH structured info + Hold Validity Monitor | ✅ | `_validate_stage_details`, `hold_monitor` | test_hold_*, test_on_hold_* |
| R4.E Inactive reason classification with evidence | ✅ | `classify_inactive` | test_inactive_* |
| R4.F Not Interested reasons; no-contact respected, reactivation blocked | ✅ | `change_stage`, `analyse_not_interested` | test_not_interested_* |
| R4.G Converted journey, service issues, no automatic cross-sell | ✅ | `analyse_converted`, `PATCH /converted` | test_converted_journey |
| R4.H/I Reactivated / AI Reactivated with trigger, history, outcome tracking; AI trigger ≠ interest | ✅ | `analyse_reactivated` | test_ai_reactivated_* |
| R5 One profile + timeline (actor + time), field history, handover on reassignment, duplicate prevention | ✅ | timeline/field/assignment tables | test_reassignment_*, test_duplicate_* |
| R6 Data Control Centre: upload, mapping, preview, validation, duplicates/conflicts, history, error report, immutable originals, idempotent, changed-fields-only, older-never-overwrites | ✅ | `services/ingestion.py`, `pages/DataControl.tsx` | test_ingestion (8) |
| R7 URL normalisation (15/18 IDs, checksum, case, host allow-list, no fetch, no type inference) | ✅ | `services/sf_url.py` | test_sf_url (14) |
| R8 Transcripts from uploads, 7 statuses, provenance, never-downgrade, disclosure | ✅ | `services/conversations.py` | ingestion + intelligence tests |
| R8 Salesforce API / dialer / browser-assisted retrieval | ⛔ | `services/transcript_adapters.py` (interfaces, disabled) | test_future_adapters_are_inactive |
| R9 Revenue Protection (VERIFIED/CAUTION/BLOCKED), commercial changes need Admin | ✅ | `protection_checks`, quote approval | test_ic_full_history_and_commercial_safeguards |
| R10 Next Best Action with why/evidence/history/goal/capture | ✅ | `engine.analyse` | intelligence tests |
| R11 Promise vs task vs actual action; broken/overdue/postponed; task ≠ contact proof | ✅ | `services/followups.py` | test_followup_*, test_postponements_* |
| R12 Revenue at Risk, explainable, no invented value | ✅ | `services/risk.py` | test_revenue_at_risk_* |
| R13 AI Calling Preparation | ✅ | `engine.call_prep`, `/call-prep` | test_ic_* |
| R14 Freshness & confidence | ✅ | `engine.freshness/confidence` | test_no_transcript_is_disclosed |
| R15 Reporting (all listed sections, filters, fact/calculated/AI labels) | ✅ | `services/reports.py`, `pages/Reports.tsx` | test_reports |
| R16 Migrations, constraints, indexes, audit, structured errors, backups, rollback, tests | ✅ | `migrations/`, `scripts/`, `docs/OPERATIONS.md`, CI | CI workflow |
| R17 Security (RBAC, PII, secrets, upload safety, injection, SSRF, audit, no third-party AI) | ✅ | see `docs/ARCHITECTURE.md#security` | RBAC/upload/URL/secret tests |

## Known limitations / pending (honest list)
- 🟡 **Fact extraction is rule-based** (keyword/pattern with verbatim quotes, labelled "machine-extracted"). Good for English transcripts with `Agent:/Learner:` speaker labels; needs tuning on real transcripts. ISMs can resolve or reject facts.
- ✅ **Validated against a real Salesforce 'Leads' report shape (2026-12-16)** — file not committed; tests use a synthetic fixture (`tests/test_sf_export_shape.py`). Handled: no Lead ID column (identity by email, else phone; same phone + different email → conflict, never merged), `Primary Course Interested`, `Last Modified Date/Time` as row version, HTML in course labels, Excel day/month swaps in mixed date columns (auto-corrected and reported), experience ranges turned into dates (repaired into `learner_profile`), `0.0`/short phones, future Last Activity (flagged, ignored), Salesforce footer row, unmatched owners listed in the preview, "Last, First" names shown as "First Last". Daily-report guide: https://claude.ai/artifact/MDGfJZXBzhXciWtkHXxcNb (add Lead ID to the existing Leads report; optional Activities report columns are pre-mapped, open tasks flagged `scheduled_activity`).
- ✅ **Combined Lead + Activity 'Formatted' report (2026-12-16)** imports: title/As-of lines skipped (As-of used as report time), repeated `Last Modified Date/Time` kept as the activity's time, Task rows without Task ID keyed on lead+subject+time, lead-level `Conversation` chat transcripts stored as chat conversations, Total row skipped, `Record URL` (lead page) checked against Lead ID.
- ✅ **Dialer transcript files** (one spoken line per row: Lead ID, Call ID, Timestamp, Speaker, Text — e.g. a Revenue.io export) are grouped into one transcript per call. The backend never fetches Record URLs (spec rule); transcripts arrive by file upload, paste, or a future approved API.
- ✅ **Call Transcripts page** (user-driven, no login/scraping): calls with an rc… ID link to the dialer page (`dialer_conversation_url`, default Revenue.io; link only, never fetched); a Missing-transcripts queue with Copy all links / Open next 10; bulk drop of downloaded transcript files and multi-paste, matched by rc… ID within the user's own leads (`/api/transcripts/*`).
- 🟡 Sample export has no Lead ID, conversation/call/transcript, assigned-at or report-time columns: conversation intelligence, TAT and Revenue Protection evidence need those columns (or the approved SF API) to be useful.
- 🟡 Email/WhatsApp engagement is analysed only when present in reports (`conversation_channel` column) or logged manually.
- 🟡 Notifications are in-app only (email/SMS would need an external service → approval).
- 🟡 Login lockout is per API process (fine for one instance; use DB/Redis if scaled out).
- 🟡 Reports/Revenue at Risk compute per lead in Python — fine to ~20k active leads; then move to SQL aggregation.
- ⛔ Salesforce API / dialer transcript retrieval: needs company approval, Connected App, least-privilege credentials. Credential encryption (Fernet) to be added together with the first approved adapter.
- ⛔ Production hosting not set up: needs your choice of machine/server (self-hosted Docker = $0) — no cloud accounts were created.

## Next steps
1. You: share an anonymised sample Salesforce export (CSV/XLSX) → tune mapping synonyms, stage map and extraction rules.
2. You: choose hosting (company VM / office machine with Docker). Then run `docker compose up -d` and `create-admin`.
3. Run the UAT checklist (`docs/UAT_CHECKLIST.md`) with one or two ISMs.
4. If approved later: implement `SalesforceApiAdapter` (OAuth JWT bearer, read-only scopes) + encrypted credential storage.
