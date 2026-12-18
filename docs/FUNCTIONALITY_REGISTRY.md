# LeadLens.AI — Functionality registry

One row per screen action: what it does, the API it calls, who may use it (enforced on the server), and the
automated tests that cover it. Update this file with every feature change.

**Status:** ✅ API tested automatically · 🟡 works, UI click-path not automated (API tested) · ⛔ not active / blocked
**Roles:** A = Admin (Super Admin / IAM permissions) · I = ISM (own leads only) · All = any signed-in user
**Test files:** `backend/tests/*` run against the Cloudflare API (`cd cloudflare && npm run dev`, then `npm test`);
`cloudflare/tests/test_iam.py` (`npm run test:iam`). Metric formulas: `docs/METRICS.md`.

_Last verified: 2026-12-18 — 96 passed / 16 skipped (in-process-only) + 21 IAM passed + `tsc` + `vite build`._

## Today `/`
| Action | API | Roles | Tests | Status |
|---|---|---|---|---|
| Stage tiles (open filtered list) | `GET /api/leads/summary`, `GET /api/leads?stage` | All (scoped) | test_reconciliation | ✅ |
| Call next queue, TAT card | `/api/leads/summary`, `/api/followups/tracker`, `/api/revenue-at-risk` | All | test_leads (TAT), test_intelligence, test_reconciliation | ✅ |
| Revenue at Risk card | `GET /api/revenue-at-risk` | All | test_intelligence, test_auth_rbac | ✅ |
| Follow-up promises card | `GET /api/followups/tracker` | All | test_intelligence, test_reconciliation | ✅ |
| Notifications | `GET /api/notifications` | All (own) | test_leads | ✅ |

## Team pulse `/team`
| Action | API | Roles | Tests | Status |
|---|---|---|---|---|
| Period presets, custom dates, ISM filter (Admin) | `GET /api/dashboard/management?from&to&owner_id&age` | All (ISM: own only, owner_id ignored) | test_insights, test_merged_features, test_reconciliation | ✅ |
| KPI tiles, Lead river, leaderboard, by month | same | All | test_reconciliation (totals = SQL) | ✅ |
| River band / legend click → Leads with same filters | `GET /api/leads?stage&from&to&owner_id` | All | test_period_filter_matches_leads_list | ✅ |
| Going cold (Stuck after N days) | same, `age` | All | test_stuck_counts_are_complete | ✅ |
| Why we lose themes + lost-reason picker | `PATCH /api/leads/{id}/lost-reason` | All (own leads) | test_insights, test_reconciliation | ✅ |
| Targets and pace; Set targets | `GET/PUT /api/targets` | GET All, PUT A | test_insights, test_reconciliation | ✅ |
| Since the last upload | `GET /api/changes` | All | test_insights, test_reconciliation | ✅ |
| Copy summary, Print / PDF | browser only (clipboard, print) | All | — | 🟡 |

## Leads & calls
| Action | API | Roles | Tests | Status |
|---|---|---|---|---|
| Leads list: stage tabs, search, paging, Team pulse filter banner | `GET /api/leads` | All (scoped) | test_leads, test_merged_features, test_reconciliation | ✅ |
| Lead detail, timeline | `GET /api/leads/{id}`, `/timeline` | All (own) | test_auth_rbac, test_leads | ✅ |
| Change stage (stage-specific fields, history kept) | `POST /api/leads/{id}/stage` | All (own) | test_leads, test_intelligence | ✅ |
| Extend hold | `POST /api/leads/{id}/hold/extend` | All (own) | test_leads | ✅ |
| Reassign | `POST /api/leads/{id}/assign` | A | test_auth_rbac, test_leads | ✅ |
| Notes, call attempts, no-contact | `POST /notes`, `/attempts`, `/no-contact` | All (own) | test_leads, test_reconciliation | ✅ |
| Converted journey, deal value | `PATCH /converted`, `PATCH /deal` | All (own) | test_leads, test_insights | ✅ |
| Conversations, transcript, summary | `GET/POST /conversations`, `POST /api/conversations/{cid}/transcript|summary` | All (own) | test_ingestion, test_transcript_collection | ✅ |
| Retrieval status | `POST /api/conversations/{cid}/retrieval-status` | A | test_auth_rbac | ✅ |
| Facts: add, resolve/reject | `POST /facts`, `PATCH /api/facts/{fid}` | All (own) | test_auth_rbac, test_ingestion | ✅ |
| Quotes: add; approve/reject | `POST /quotes`; `POST /api/quotes/{qid}/{decision}` | add All, decide A | test_intelligence, test_leads | ✅ |
| Analyse, call prep, recommendation outcome | `POST /analyse`, `GET /call-prep`, `POST /api/recommendations/{rid}/outcome` | All (own) | test_intelligence, test_auth_rbac | ✅ |
| Promises, tasks, postpone, complete, actions | `/promises`, `/tasks`, `/api/tasks/{tid}/postpone|complete`, `/actions` | All (own) | test_intelligence, test_leads | ✅ |
| Follow-up tracker (with lead names) | `GET /api/followups/tracker` | All (scoped) | test_followup_tracker_shows_lead_names | ✅ |
| Call transcripts: missing list, bulk upload, paste | `GET /api/transcripts/missing`, `POST /bulk`, `POST /paste` | All (scoped) | test_transcript_collection | ✅ |

## Insights
| Action | API | Roles | Tests | Status |
|---|---|---|---|---|
| Revenue at Risk page | `GET /api/revenue-at-risk` | All (scoped) | test_intelligence | ✅ |
| Reports + filters | `GET /api/reports` | All (scoped; ISM filter A only) | test_intelligence, test_reconciliation | ✅ |

## Search, account, admin
| Action | API | Roles | Tests | Status |
|---|---|---|---|---|
| Ctrl K platform search | `GET /api/search` | All (scoped) | test_insights, test_reconciliation | ✅ |
| My Account: profile, password, MFA, sessions, data | `/api/account/*` | All (self) | test_iam | ✅ |
| Sign-up, verify email, sign-in, reset, MFA | `/api/auth/*` | public / self | test_iam, test_unclaimed_accounts | ✅ |
| Data Control Centre: upload, preview, commit, rows, error report, original | `/api/imports*` | A | test_ingestion, test_chunked_import, test_sf_export_shape | ✅ |
| Users & Access, Roles, Security Centre, Audit | `/api/iam/*` | A (permission-based) | test_iam, test_admin_no_reconfirm, test_reconciliation | ✅ |
| Course catalog | `GET/POST /api/catalog` | GET All, POST A | test_intelligence | ✅ |
| Settings (rules JSON), Run monitors now | `GET/PUT /api/admin/config`, `POST /api/admin/jobs/run` | A | test_intelligence, test_auth_rbac | ✅ |
| Integrations list | `GET /api/admin/integrations` | A | test_auth_rbac | ✅ |
| Salesforce API / dialer transcript retrieval | adapters disabled | — | test_future_adapters_are_inactive | ⛔ awaiting company approval |

## Cross-cutting
| Rule | How it is enforced | Tests |
|---|---|---|
| ISM sees only own leads on every endpoint | `leadScope` / `getLeadForUser` in `cloudflare/src/auth.ts` | test_ism_sees_only_own_leads_everywhere |
| Admin-only endpoints refuse ISMs (403) and anonymous (401) | `requireAdmin` / IAM permission checks | test_admin_only_endpoints_refuse_isms, test_endpoints_refuse_anonymous |
| Same numbers on Today, Team pulse, Leads, Reports | shared SQL definitions (`management.ts`) | test_counts_reconcile_across_screens |
| Audit trail | `audit()` + signed append-only `audit_logs` (DB triggers) | test_iam, test_auth_rbac |
| Idempotent imports, no duplicates | row-version + identity keys in `services/ingestion.ts` | test_ingestion, test_chunked_import |

## Known gaps (honest list)
- No automated browser click-through for the Cloudflare UI; screens are type-checked and built, and every API they call is tested. The older Chrome smoke test (`e2e/smoke_test.py`) targets the FastAPI build.
- Fact extraction is rule-based; exam/curriculum rules still over-fire on generic mentions.
- Team pulse river bands are by Salesforce status; a band such as "Duplicate" opens the wider Not Interested stage list.
- 16 legacy tests are in-process only (FastAPI) and are skipped against the Cloudflare API.
