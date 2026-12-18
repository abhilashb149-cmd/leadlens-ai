# ISM scorecard: how the score is worked out

The same text is returned by `GET /api/scorecards` (`formula`) and shown on the Scorecards page.

| Measure | Weight | How it is counted |
|---|---|---|
| First call within the TAT | 25% | Leads assigned in the period whose first call came within the TAT, out of leads whose TAT has passed or that were called |
| Connect rate | 20% | Connected calls out of call attempts in the period |
| Follow-ups done on time | 20% | Tasks due in the period completed by their due time, out of tasks due |
| Promises kept | 15% | Promises kept (on time or late) out of promises due in the period |
| Conversion against the team | 20% | ISM conversions per assigned lead ÷ team rate, capped at 1.5×, scaled to 100 |

Rules
- A measure counts only with at least 3 cases; the other weights are scaled up so the score stays out of 100.
- Calls per working day use Monday to Saturday.
- Periods: today, this week (from Monday), this month; compared with the previous period of equal length.
- The score is a coaching aid, not a pay decision. Incentives are not built and need the company's policy.
