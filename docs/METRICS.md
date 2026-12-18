# LeadLens.AI — Metric definitions

Every number on screen, where it comes from, and how it is calculated. All figures are computed live from
the D1 `leads`, `conversations`, `follow_up_*`, `ism_targets` and `stage_history` tables on each request;
nothing is hardcoded or cached. Dates are local days in the configured report time zone
(`report_timezone`, default Asia/Kolkata).

**Scope rule (all metrics):** an Admin sees every lead; an ISM sees only leads where `owner_id` = their user id
(`leadScope` in `cloudflare/src/auth.ts`). The ISM filter on Team pulse is honoured for Admins only.

**Labels:** cards carry *Imported fact*, *Calculated* or *AI assessment*. "AI assessment" in LeadLens means the
rule-based evidence engine (`cloudflare/src/engine.ts`); no third-party AI model is called.

## Shared definitions
| Term | Definition (SQL in `cloudflare/src/routes/management.ts`) |
|---|---|
| Junk | Salesforce status (`learner_profile.sf_status`) is `Duplicate` or `Junk Lead` |
| Lost | stage = `NOT_INTERESTED` and not Junk |
| Converted / Closed | stage = `CONVERTED` |
| Open | not Converted, not Lost, not Junk |
| Valid leads | total − Junk |
| Created in period | local day of `enquiry_date` between From and To. **All time** (no From/To) counts every lead, including leads with no enquiry date |
| Closed in period | Converted, and local day of `stage_changed_at` (the date it reached Converted) between From and To |
| Last touched | later of `stage_changed_at` and `last_activity_at` |

## Today (`/`)
| Figure | Source / calculation |
|---|---|
| Stage tiles | `GET /api/leads/summary`: `count(*)` per `stage`. Clicking a tile opens `/leads?stage=X`, same count |
| New lead first-attempt TAT | `tatStatus`: deadline = `assigned_at` + `new_tat_minutes`; *breached* if no first attempt by the deadline, *due soon* inside the warning window |
| Revenue at Risk | `GET /api/revenue-at-risk` (`services/risk.ts`): rules over evidence (follow-up gaps, overdue holds, TAT breaches, quote validity, missed promises, unresolved concerns, service issues). Value only from approved quotes or catalog list price; never estimated |
| Follow-up promises | `GET /api/followups/tracker`. Broken = status broken, or open and `promised_for` < now. Adherence = (kept + kept_late) ÷ due promises (not cancelled, and broken/kept or past due) |
| Call next | Union of TAT alerts, broken promises and high-urgency risk items, one card per lead |

## Team pulse (`/team`) — `GET /api/dashboard/management`
| Figure | Calculation |
|---|---|
| Leads in period | count created in period |
| Converted / Conversion | Converted among leads created in period ÷ valid leads |
| Closed in period, revenue, collected | count / `sum(estimated_value)` / `sum(collected_amount)` of leads closed in period; closures with no deal value are counted and flagged |
| Calls logged / % transcribed | conversations of leads created in period; transcribed = status AVAILABLE or PARTIAL |
| Needs attention now | TAT alerts + broken promises + overdue tasks (from Today's sources, unfiltered by period) |
| Lead river | leads created in period grouped by Salesforce status; band opens `/leads?stage&from&to&owner_id` |
| Leaderboard Stuck | open leads whose last touch is ≥ *Stuck after* days ago (counted in SQL, not capped) |
| Going cold list | same rule, longest 100 listed; total shown when more |
| Why we lose | Lost leads; theme = ISM-picked reason, else keyword match on the latest call's "Pain points" summary (list capped at 500 most recent; total always shown) |
| By month | created month: leads, converted, conversion; close month: closed |
| Targets and pace | `GET /api/targets`: actual closures/revenue/collection by close month; expected = target × share of month elapsed; *On pace* if actual ≥ 95 % of expected |
| Since the last upload | `GET /api/changes`: `stage_history` rows between the previous and latest committed import |

## Insights
- **Revenue at Risk** (`/risk`): as on Today, full list with evidence quotes and value basis.
- **Reports** (`/reports`, `GET /api/reports`): each section returns `{type, data}`; `type` drives the label. `lead_count` equals the scoped lead count for the filters.

## Reconciliation tests
`backend/tests/test_reconciliation.py` checks that Today tiles, Team pulse totals, leaderboard and river sums,
Leads list totals per stage, Reports lead count and conversations all equal raw SQL counts, and that period
filters on Team pulse and Leads return the same numbers.
