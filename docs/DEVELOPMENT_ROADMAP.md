# LeadLens.AI: development roadmap (from the Phase 0 audit, 2026-12-18)

Each phase follows master plan §18: inspect, plan, build in small steps, run tests and regression tests, update the registry.
Anything destructive, costly, or that sends company or learner data to a new outside service waits for approval first.

## Phase 1: Data foundation (recommended first)
Why first: every later phase (scores, AI, revenue, dashboards) reads this data, and today it is one stale snapshot.
1. Daily data routine: upload the Salesforce Leads + Activities reports each day; map first call time so TAT works for all leads.
2. Scheduler: a free scheduled Worker runs TAT escalation and broken-promise checks every 15 minutes, with run history.
3. Course catalog with SKUs and approved prices (import from a sheet); match leads to SKUs.
4. Payments table: committed, received, instalments, refunds, kept separate from deal value; converted ≠ paid without evidence.
5. Controlled duplicate merge (review screen, keeps both histories, audited).
6. ISM onboarding: each ISM signs up with their work email and reclaims their leads.
7. Decide the future of the FastAPI reference backend.
8. Start browser tests (Playwright) for the core screens.
- Database changes: additive only (new tables `payments`, `job_runs`, `lead_merges`; columns on `course_catalog`). No deletes.
- Cost: $0.

**Status (2026-12-18): built and live.** Source commit 3e59f30, deploy 70d592d, migration 0004 applied (additive).
- Done: data-health panel on Data Control (gaps, last report, check-run history); `leadlens-scheduler` Worker, cron every 15 minutes, logs to `job_runs`; course catalog CSV upload with aliases and lead matching (fills empty SKU only, with field history); payments per lead (committed, received, refund, void with reason, never deleted; deal "collected" now comes from payments once any exist); Duplicate Leads screen (merge with snapshot and undo, keep both, merged Salesforce IDs route future imports to the kept lead); API tests in `backend/tests/test_phase1.py`; Playwright smoke test written (`test_ui_smoke.py`, skipped where no browser).
- Waiting on the business: course list with prices (catalog is empty); Call Date/Time column in the Salesforce activity report (2042 of 2468 calls have no time); admin decisions on 7 duplicate groups (17 leads); 18 converted leads with no payment evidence; ISM sign-ups.
- Not done here: browser-run UI tests (no browser in the build environment); FastAPI backend kept as reference only (recommendation, awaiting decision).

## Phase 2: Core CRM operations
Configurable stages, bulk actions (permissioned, previewed, audited), automatic allocation (round-robin, country, category, workload) with history, saved views.

## Phase 3: Follow-ups and tasks
Reminders to the ISM's phone (re-uses the push notifications built for sign-in), overdue escalation, repeated-postponement alerts, completion evidence.

## Phase 4: Team and employee intelligence
Scorecards, documented scoring formulas, normalisation (working days, lead mix), coaching log, trends, recognition evidence.

## Phase 5: AI call intelligence
Transcription and evaluation with evidence and timestamps, human override with audit. Needs company approval to send call audio or transcripts to an AI service; Workers AI has a free daily allowance.

## Phase 6: Revenue intelligence
Weighted pipeline, forecast vs actual, discount approvals, leakage, incentives.

## Phase 7: Dashboards and BI
Executive Command Centre, Lead Leakage, Sales Quality, Employee Growth; period comparison; SQL aggregation for scale.

## Phase 8: AI management assistant
Answers from permitted data only, shows the records and period it used.

## Phase 9: Automation
Workflow engine (triggers, conditions, schedules, approvals, retries, history) on top of the Phase 1 scheduler.

## Phase 10: Security, integrations, admin
Email provider, automatic backups to R2 with a restore drill, form-based settings, retention policies, integration sync history. Telephony / WhatsApp / payment gateway only after company approval and a cost note.

## Phase 11: Full QA and production readiness
Browser end-to-end suite, load tests against free-plan limits, OWASP ASVS checklist, UAT with ISMs.
