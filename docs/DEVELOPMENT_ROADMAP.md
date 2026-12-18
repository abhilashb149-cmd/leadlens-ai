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
- Done (2026-12-18): saved views on Leads (personal, or shared by an admin); admin bulk assign or stage change, preview first, 10 per request, reason required, audited; allocation rules (round robin or least open leads, match on country and course, ISM pool, priority, starts off) with preview and history via assignment records.
- Not done: configurable stages (kept fixed; stage codes drive TAT, risk and reports).

## Phase 3: Follow-ups and tasks
Reminders to the ISM's phone (re-uses the push notifications built for sign-in), overdue escalation, repeated-postponement alerts, completion evidence.
- Done: reminders 20 minutes before a task is due, escalation to admins after 24 hours overdue, alert after 3 postponements; sent to the phone through Web Push by the scheduler every 15 minutes, and shown in-app.

## Phase 4: Team and employee intelligence
Scorecards, documented scoring formulas, normalisation (working days, lead mix), coaching log, trends, recognition evidence.
- Done: ISM Scorecards with the formula shown (see SCORING.md), case counts beside each measure, working days Mon–Sat; coaching notes with follow-up dates.
- Not done: recognition evidence and long-term trends (need a few months of data).

## Phase 5: AI call intelligence
Transcription and evaluation with evidence and timestamps, human override with audit. Needs company approval to send call audio or transcripts to an AI service; Workers AI has a free daily allowance.
- Done: manual Call Reviews on six criteria (1–5) with notes and evidence; a new review supersedes the old one, which stays in history; queue of connected calls without a review.
- Waiting: AI transcription and scoring need company approval to send call data to an AI service.

## Phase 6: Revenue intelligence
Weighted pipeline, forecast vs actual, discount approvals, leakage, incentives.
- Done: Revenue page per currency: received (net of refunds), committed, weighted pipeline, forecast; editable stage weights; leakage lists (converted with no payment, committed overdue, high-value idle, discounts waiting). Upload amounts without payment records are shown apart and never counted as received.
- Waiting: incentives (need the company's incentive policy).

## Phase 7: Dashboards and BI
Executive Command Centre, Lead Leakage, Sales Quality, Employee Growth; period comparison; SQL aggregation for scale.
- Done: Command Centre with today / week / month against the previous equal period, live attention counts and data freshness; all sums run in SQL.

## Phase 8: AI management assistant
Answers from permitted data only, shows the records and period it used.
- Done: Ask LeadLens, rule-based (no AI service): conversions, collections, overdue follow-ups, first calls, top ISM, lead counts by stage, lead search; shows the records, period and data scope used. ISMs only see their own data.

## Phase 9: Automation
Workflow engine (triggers, conditions, schedules, approvals, retries, history) on top of the Phase 1 scheduler.
- Done: automations (stale stage, overdue tasks, high-value idle) that notify the ISM or admins or create a task; once per lead per day; start off; run now button; last result kept.

## Phase 10: Security, integrations, admin
Email provider, automatic backups to R2 with a restore drill, form-based settings, retention policies, integration sync history. Telephony / WhatsApp / payment gateway only after company approval and a cost note.
- Done: Operations page: backup download (all business tables, sign-in secrets left out, audited); retention policy (policy only, nothing deleted automatically); sync history for uploads, background checks and integration status.
- Waiting: email provider, automatic R2 backups (may need billing), telephony / WhatsApp / payment gateway.

## Phase 11: Full QA and production readiness
Browser end-to-end suite, load tests against free-plan limits, OWASP ASVS checklist, UAT with ISMs.
- Done: API tests for every phase (`backend/tests/test_phases2_11.py`); SECURITY_CHECKLIST.md (OWASP ASVS L1 self-assessment); UAT checklist extended.
- Not done: browser end-to-end and load tests (no browser in the build environment).

## One window and full admin editing (2026-12-18)
Done:
- Leads (home page) shows every lead in one table: stage, ISM, course, region, channel, main blocker, next activity and due, agreed next step, last call, transcript count and missing transcripts, and the learner's objections from the calls. Click a row to open a side panel with the transcripts (Open in Revenue.io per call), what the learner said, and inline stage, ISM, note and follow-up changes.
- Upload files on the Leads page takes transcripts in any common format (txt, docx, csv, json, vtt, srt, xlsx, zip) and matches them by rc… ID; a lead report goes to the Data Control Centre mapping step.
- Admin → Edit any record: add, edit, remove and bulk add or update (CSV, Excel, JSON) for leads, calls, transcripts, summaries, facts, tasks, promises, payments, quotes, catalog, targets, views, rules, automations, coaching notes, reviews and notifications. Remove copies the record and everything linked to it into a recycle bin first; Restore puts it all back. Lead stage and ISM edits go through the normal stage and handover rules; every change is in the audit log.
- Menu cut to Leads, Today, Follow-ups, Team pulse, Insights, Tools, My Account and Admin. Nothing was removed; the old lead list is Tools → Bulk lead changes.
Waiting:
- Transcripts still come from files people download from Revenue.io. Pulling them automatically needs Revenue.io API access or a signed-in browser.
