# User acceptance checklist
Use a real (or anonymised) Salesforce export. Tick each item.

## Access
- [ ] Admin can sign in and sees Data Control Centre, Users, Catalog, Settings, Audit.
- [ ] Each ISM sees only their assigned leads; opening another ISM's lead URL shows "Lead not found".
- [ ] A second Admin cannot be created.

## Daily import
- [ ] CSV and XLSX uploads both work; column mapping is auto-suggested correctly for your report headers.
- [ ] Preview shows created / updated / unchanged / stale / invalid / duplicate / conflict counts and flags before saving.
- [ ] Re-importing the same file changes nothing (all "unchanged").
- [ ] An older report does not overwrite newer stage/owner/fields.
- [ ] Unmatched ISM names, invalid URLs, missing transcripts and incomplete rows are flagged; error report downloads.
- [ ] Conversation URLs are normalised to `https://<host>/lightning/r/{id}/view`; non-Salesforce URLs are rejected.

## Lead workflows
- [ ] New: TAT countdown, due-soon and breach alerts; escalation notifications to ISM and Admin.
- [ ] ATC (3+ days): recommendation changes timing/channel and stops endless calling.
- [ ] IC: intelligence lists background, goals, requirements, objections, commercials, promises, questions with quotes.
- [ ] OH: cannot save without reason, timeline, follow-up date, agreed action; Hold Validity Monitor flags overdue/extended holds.
- [ ] Inactive / Not Interested reasons are shown with evidence; no-contact blocks contact and reactivation.
- [ ] Converted: journey fields, service issues; no automatic cross-sell.
- [ ] Reactivated / AI Reactivated: old history shown, old quotes marked historical; AI trigger not treated as interest.
- [ ] Reassignment: new ISM sees full timeline, open promises, offers, concerns and next action.

## Intelligence & safeguards
- [ ] With no transcript, the analysis says it did not read any conversation and confidence drops.
- [ ] Conflicting quotes show BLOCKED and no price is suggested; ISM cannot approve quotes.
- [ ] Next Best Action explains why, evidence, goal and what to capture.
- [ ] Call Prep shows background, last meaningful conversation, concern, commercials, promises, questions, what not to repeat, missing info.
- [ ] Data freshness and confidence are visible on every analysis.

## Follow-ups, risk, reports
- [ ] Promise, internal task and actual action are recorded separately; closing a task does not mark the promise kept.
- [ ] Revenue at Risk shows reason, evidence, urgency, intervention; value only from approved quote/catalog.
- [ ] Reports filter by date, stage, ISM, country, cluster and label imported vs calculated vs AI figures.

## Operations
- [ ] Backup script runs; a restore into a test database works.

## Phases 2–11 (added 2026-12-18)
- [ ] Leads: save a view, reopen it from Saved views, remove it. An admin can share a view.
- [ ] Leads (admin): tick leads, choose Assign or Change stage, add a reason, Preview, then Apply. Lead history shows the change.
- [ ] Operations: create an allocation rule (off), Preview assignment, turn it on, check new leads get an owner within 15 minutes.
- [ ] Phone: an ISM with notifications on gets a reminder 20 minutes before a follow-up is due; tapping it opens the lead.
- [ ] Scorecards: each ISM sees only their own row; the admin can add a coaching note.
- [ ] Call Reviews: score a call, re-score it; the first review appears under earlier reviews.
- [ ] Revenue: received matches the payments recorded; converted leads with no payment are listed under leakage.
- [ ] Command Centre: switch Today / This week / This month; tap an attention count and land on the matching list.
- [ ] Ask LeadLens: try "conversions this month" and "overdue follow-ups"; the answer names the period and data used.
- [ ] Operations: download a backup and open it; it has no password or secret fields. Save a retention policy.
