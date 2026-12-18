# LeadLens.AI: module functionality registry (Phase 0 audit, 2026-12-18)

Status of every existing feature and every capability in the master plan (sections 5 to 14).
Action-level detail (API, roles, test names) stays in `docs/FUNCTIONALITY_REGISTRY.md`.

**Status key** (master plan §3)
- **Verified**: Fully functional and verified. Server action, database write and permission check are covered by automated API tests. UI is type-checked and built, but not clicked through by an automated browser test.
- **Needs work**: Functional but needs improvement (works, but data, UX or scope gaps limit its value).
- **Partial**: Partially implemented.
- **UI only**: UI only / no backend.
- **Broken**: does not do what it promises.
- **Missing**: not built.
- **Untested**: built, not tested.

Evidence: code in `cloudflare/src` (production) and `frontend/src`; tests in `backend/tests` (run against the Cloudflare API, 67 pass, 16 skipped) and `cloudflare/tests`; live D1 `leadlens-v2` read on 2026-12-18.

## A. Existing features

| # | Module / feature | Frontend | Backend | Data | Perms | Tests | Status | Gap / recommended improvement |
|---|---|---|---|---|---|---|---|---|
| 1 | Today: stage tiles | Dashboard.tsx | leads.ts `/leads/summary` | leads | scoped | test_reconciliation | Verified | — |
| 2 | Today: call-next queue, first-attempt TAT | Dashboard.tsx | `/leads/summary`, followups | leads.first_attempt_at | scoped | test_leads | Needs work | 234 of 392 live leads have no first-attempt time, so TAT can't be measured for 60% |
| 3 | Today: Revenue at Risk card | Dashboard.tsx | services/risk.ts | leads, facts | scoped | test_intelligence | Needs work | No deal values or catalog prices live, so amounts are empty |
| 4 | Today: follow-up promises card | Dashboard.tsx | services/followups.ts | follow_up_* | scoped | test_intelligence | Needs work | 0 promises/tasks recorded live; nothing creates them except manual entry |
| 5 | Notifications | ui.tsx | `/notifications` | notifications | own | test_leads | Verified | In-app only |
| 6 | Team pulse: period, ISM filter | Team.tsx | management.ts | leads | scoped | test_insights | Verified | — |
| 7 | Team pulse: KPIs, lead river, leaderboard | Team.tsx | management.ts | leads, history | scoped | test_reconciliation | Verified | — |
| 8 | Team pulse: drill-down to leads | Team.tsx → Leads | `/leads?stage&from&to` | leads | scoped | test_period_filter_matches_leads_list | Verified | — |
| 9 | Team pulse: going cold | Team.tsx | management.ts | leads | scoped | test_stuck_counts_are_complete | Verified | — |
| 10 | Team pulse: why we lose + lost-reason picker | Team.tsx, LeadDetail | `PATCH /lost-reason` | stage_details | own | test_insights | Verified | — |
| 11 | Team pulse: targets and pace | Team.tsx | `/targets` | ism_targets | PUT admin | test_insights | Needs work | 0 targets set live |
| 12 | Team pulse: since last upload | Team.tsx | `/changes` | timeline | scoped | test_insights | Verified | Only one import so far |
| 13 | Team pulse: copy summary, print/PDF | Team.tsx | browser only | — | — | — | Untested | Needs browser test |
| 14 | Leads list: tabs, search, paging | Leads.tsx | `/leads` | leads | scoped | test_leads | Verified | No saved views, no bulk actions |
| 15 | Lead detail + timeline | LeadDetail.tsx | `/leads/{id}`, `/timeline` | timeline | own | test_auth_rbac | Verified | — |
| 16 | Change stage (9 stages, stage fields, history) | LeadDetail.tsx | `POST /stage` | stage_history | own | test_leads | Verified | Stages not configurable by admin |
| 17 | Extend hold | LeadDetail.tsx | `/hold/extend` | stage_details | own | test_leads | Verified | — |
| 18 | Reassign lead (manual) | LeadDetail.tsx | `/assign` | lead_assignments | admin | test_auth_rbac | Verified | Manual one-by-one only |
| 19 | Notes, call attempts, no-contact | LeadDetail.tsx | `/notes`, `/attempts`, `/no-contact` | timeline | own | test_leads | Verified | — |
| 20 | Converted journey, deal value, collected | LeadDetail.tsx | `PATCH /converted`, `/deal` | leads | own | test_insights | Needs work | 18 converted live, 0 have a deal value or collected amount; no payment evidence |
| 21 | Conversations, transcripts, summaries | LeadDetail.tsx | conversations | conversations, transcripts | own | test_ingestion | Needs work | Only 170 of 2,468 calls (7%) have a transcript; 131 of 392 leads |
| 22 | Facts (machine-extracted evidence) | LeadDetail.tsx | extraction.ts | lead_facts | own | test_ingestion | Needs work | Rule-based; 3,818 facts all unreviewed; exam/curriculum rules over-fire |
| 23 | Quotes + admin approval | LeadDetail.tsx | `/quotes`, `/quotes/{id}/{decision}` | commercial_quotes | decide admin | test_intelligence | Needs work | Unused (0 quotes); catalog empty so prices can't be verified |
| 24 | Analyse, call prep, next best action | LeadDetail.tsx | engine.ts | ai_analyses, recommendations | own | test_intelligence | Verified | Rules engine, no LLM; 0 stored analyses live |
| 25 | Promises, tasks, postpone, complete | LeadDetail.tsx | followups | follow_up_* | own | test_intelligence | Verified | No reminders pushed to the ISM |
| 26 | Follow-up tracker page | FollowUps.tsx | `/followups/tracker` | follow_up_* | scoped | test_followup_tracker_shows_lead_names | Verified | — |
| 27 | Call transcripts page (missing list, bulk, paste) | Transcripts.tsx | transcripts.ts | transcripts | scoped | test_transcript_collection | Verified | Manual collection only |
| 28 | Revenue at Risk page | Risk.tsx | risk.ts | leads | scoped | test_intelligence | Needs work | Same data gap as #3 |
| 29 | Reports + filters + export | Reports.tsx | reports.ts | leads | scoped | test_reconciliation | Verified | Computes per lead in JS (~9–12 ms CPU at 392 leads; free limit 10 ms) |
| 30 | Platform search (top right / Ctrl K) | CommandK.tsx | `/search` | many | scoped | test_insights | Verified | — |
| 31 | My Account (profile, password, sessions, data) | Account.tsx | iam_account.ts | users, sessions | self | test_iam | Verified | — |
| 32 | Sign-up, sign-in, reset, authenticator, phone approvals | Auth.tsx, PhoneApprovals | iam_auth.ts, webpush.ts | users, mfa, push_devices | public/self | test_iam, test_signup_and_approval, test_phone_approvals | Verified | Phone notifications not yet tried on a real phone |
| 33 | Data Control Centre (upload, preview, commit, errors) | DataControl.tsx | imports.ts, ingestion.ts | import_* | admin | test_ingestion, test_chunked_import | Verified | Only one import live (17 Dec migration); no daily routine yet |
| 34 | Users & Access | Iam.tsx | iam_admin.ts | users | permission | test_iam | Verified | All 8 ISM accounts are unclaimed placeholders |
| 35 | Roles & Permissions | Iam.tsx | iam_admin.ts | roles | permission | test_iam | Verified | — |
| 36 | Security Centre | Iam.tsx | iam_admin.ts | login_history | permission | test_iam | Verified | — |
| 37 | Audit log (signed, append-only) | Iam.tsx | audit() | audit_logs | permission | test_iam | Verified | — |
| 38 | Course catalog | Admin.tsx | `/catalog` | course_catalog | POST admin | test_intelligence | Needs work | Empty live; no SKUs or approved prices (392 leads have no SKU) |
| 39 | Settings (rules) | Admin.tsx | `/admin/config` | app_config | admin | test_auth_rbac | Needs work | Raw JSON editor |
| 40 | Monitors: TAT escalation, broken promises | Admin.tsx button | `/admin/jobs/run` | leads, follow_up_* | admin | test_intelligence | Broken | Never runs on its own: Pages has no scheduler, so escalations only happen when an admin presses Run |
| 41 | Integrations page | Admin.tsx | `/admin/integrations` | salesforce_connections | admin | test_future_adapters_are_inactive | Verified | Only report upload; SF API / dialer blocked pending company approval |
| 42 | Email delivery (verify, reset, alerts) | — | services.sendEmail | email_outbox | — | test_iam | Partial | No provider: mail waits in the outbox for the admin to forward |
| 43 | Backups | — | manual `wrangler d1 export` | — | — | — | Partial | Manual only; no backup monitoring |
| 44 | Install on phone (PWA), offline shell | sw.js, manifest | — | — | — | — | Untested | Not tried on a device |
| 45 | Watermark, frozen menu, collapse, tooltips | App.tsx, chrome.tsx | — | — | — | — | Untested | Type-checked only |
| 46 | FastAPI reference backend | — | backend/app | Postgres | — | 69 pass | Needs work | Behind the Cloudflare build (no IAM, insights, phone approvals); two backends to maintain |

## B. Master-plan capabilities not yet covered

| # | Capability (plan §) | Status | Notes |
|---|---|---|---|
| 47 | Automatic allocation: round-robin, country, category, workload (§5B) | Missing | Owners come only from the Salesforce report |
| 48 | Duplicate merge with control (§5A) | Partial | Detection on import exists; no merge. Live: 7 email groups (17 leads), 5 phone groups |
| 49 | Bulk actions with permissions (§5A) | Missing | |
| 50 | Configurable pipeline stages (§5A) | Missing | Nine stages are fixed in code |
| 51 | Call records: duration, recording links, missing-record detection (§5C) | Partial | Durations imported, dialer links only, missing-transcript list exists |
| 52 | Email / WhatsApp follow-ups (§5D) | Missing | Channel can only be logged manually |
| 53 | Employee scorecards, coaching history, appraisal evidence (§6) | Missing | Leaderboard only |
| 54 | Normalised performance (working days, lead quality, experience) (§6) | Missing | |
| 55 | Automated transcription, speaker ID, language detection (§7) | Missing | Needs an AI service and company approval to send call audio |
| 56 | AI call evaluation with scores, timestamps, coaching, human override (§7) | Missing | Rule-based facts only |
| 57 | Explainable lead score and conversion prediction with validation (§8) | Partial | Risk flags and next best action exist; no score, no accuracy tracking |
| 58 | Payments, instalments, refunds, cancellations (§9) | Missing | Only deal value + collected amount fields |
| 59 | Discount approvals (§9) | Partial | Quote approval exists, unused |
| 60 | Incentives and commission reports (§9) | Missing | |
| 61 | Forecast vs actual, weighted pipeline (§9) | Missing | |
| 62 | Executive Command Centre, Lead Leakage, Sales Quality, Employee Growth dashboards (§10) | Missing | Team pulse covers part of Command Centre |
| 63 | Saved views, period comparison, freshness indicator on every dashboard (§10) | Partial | Freshness shown on leads; no saved views |
| 64 | Metric dictionary (§10) | Verified | `docs/METRICS.md`; reconciliation tests check screens agree |
| 65 | AI management assistant (§11) | Missing | |
| 66 | Workflow engine: triggers, conditions, schedules, approvals, retries (§12) | Missing | Depends on a scheduler (#40) |
| 67 | Record-level access, backend authorisation (§13) | Verified | ISMs see only own leads on every endpoint (tested) |
| 68 | Mandatory admin MFA, sessions, login monitoring, alerts (§13) | Verified | |
| 69 | Data retention policies (§13) | Partial | Account deletion requests only |
| 70 | Integrations: telephony, WhatsApp, payments, Sheets, calendar, HR, AI (§14) | Missing | Most need company approval and some cost money |
| 71 | Integration sync history, last success/failure, retry (§14) | Partial | Import history only |
| 72 | Browser end-to-end tests on the live build (§17) | Missing | e2e/smoke_test.py targets the old FastAPI build |
| 73 | Performance / load tests on Cloudflare limits (§17) | Partial | Measured once locally |

## Totals

| Status | Existing features (A) | Plan capabilities (B) | Total |
|---|---|---|---|
| Verified | 28 | 3 | 31 |
| Needs work | 12 | 0 | 12 |
| Partial | 2 | 8 | 10 |
| Broken | 1 | 0 | 1 |
| Untested | 3 | 0 | 3 |
| UI only | 0 | 0 | 0 |
| Missing | 0 | 16 | 16 |
| **Total** | **46** | **27** | **73** |
