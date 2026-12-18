# LeadLens.AI: known issues (Phase 0 audit, 2026-12-18)

Ordered by impact. Evidence from the live D1 `leadlens-v2` on 2026-12-18 and the code in `cloudflare/src`.

| # | Issue | Evidence | Impact | Fix (phase) |
|---|---|---|---|---|
| 1 | Data is one snapshot and only the admin uses the app | One import (17 Dec migration); newest record 17 Dec; all 8 ISM accounts unclaimed | Every screen shows old numbers; ISMs aren't updating stages, notes or promises | Daily report upload routine; ISMs sign up (P1) |
| 2 | Monitors never run on their own | `/api/admin/jobs/run` is only called by the Run button; Pages Functions have no cron | TAT breaches aren't escalated, broken promises aren't marked, unless an admin presses Run | Add a free scheduled Worker that calls the jobs every 15 min (P1) |
| 3 | Revenue fields empty | 18 converted leads, 0 with deal value or collected amount; 0 targets; course catalog empty; 0 SKUs | Revenue, Revenue at Risk, targets, pricing checks and quote approval show nothing useful | Catalog + approved prices import; payments table; targets (P1, P6) |
| 4 | First-attempt TAT unmeasurable for most leads | 234 of 392 leads have no first-attempt time | TAT card under-reports breaches | Map the activity report's first call time on import (P1) |
| 5 | Duplicates not merged | 7 duplicate email groups (17 leads), 5 duplicate phone groups | Double counting in KPIs and split history | Controlled merge with audit (P1) |
| 6 | Few transcripts, unreviewed facts | 170 of 2,468 calls have transcripts; 3,818 facts all open; rules over-fire on exam/curriculum | Call intelligence and coaching rest on 7% of calls | Transcript collection routine; tighten rules; review queue (P5) |
| 7 | No browser end-to-end tests on the live build | `e2e/smoke_test.py` targets the old FastAPI build | Menu, watermark, search, approvals pages are type-checked but never clicked by a test | Playwright suite against `wrangler pages dev` (P11, start in P1) |
| 8 | Two backends drift | FastAPI reference lacks IAM, insights, phone approvals | Double maintenance; tests skipped on one side | Decide: retire FastAPI or keep as reference only (P1 decision) |
| 9 | Email isn't sent | No provider; 4 mails waiting in the outbox | Sign-up verification and password resets need the admin to forward links | Cloudflare Email Sending or a free tier provider (needs approval) (P10) |
| 10 | Free-plan limits | Reports and risk compute per lead in JS (~9–12 ms CPU at 392 leads; limit 10 ms); 100k D1 row writes/day | Will fail as leads grow past a few thousand | Move aggregation to SQL; cache nightly (P7) |
| 11 | Backups are manual | `wrangler d1 export` by hand; D1 Time Travel is the only automatic safety net | Recovery depends on someone remembering | Scheduled export to R2 + restore drill (P10) |
| 12 | Settings edited as raw JSON | Admin.tsx | Easy to break rules | Form-based settings (P10) |
| 13 | Phone approvals and PWA not tried on a real device | No browser/device in the build environment | Could fail on a specific phone | One manual check on Android and iPhone |

## Phase 1 updates (2026-12-18)
- Scheduled checks now run every 15 minutes through the free `leadlens-scheduler` Worker; history is on Data Control.
- Duplicates: review and merge on the Duplicate Leads screen; merges can be undone. Rows for a merged Salesforce ID update the kept lead.
- Converted leads without payment records still show as converted, never as paid; Data Control counts them.
- First-call times still depend on the Salesforce report including the call time.
- UI screens added in Phase 1 have API tests but were not checked in a real browser.

## Phases 2–11 updates (2026-12-18)
- Issue 9 (email) and 11 (automatic backups) still open: a manual backup download is on Operations; D1 Time Travel covers 30 days.
- Issue 10 (free-plan limits): new screens aggregate in SQL; bulk changes are capped at 10 leads a request.
- New screens (Command Centre, Ask, Scorecards, Call Reviews, Revenue, Operations, saved views, bulk bar) have API tests but were not clicked in a real browser.
- Phone reminders need each ISM to sign in and allow notifications on their phone.
- Scores are a coaching aid; measures with fewer than 3 cases are left out of the score.
