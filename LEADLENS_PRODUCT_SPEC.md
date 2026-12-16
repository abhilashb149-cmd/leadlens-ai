# LeadLens.AI — Permanent Product Specification

**Tagline:** See Every Lead. Understand Every Conversation. Improve Every Conversion.

Standalone, independent application. Must NOT connect to, modify or interfere with QuickTap, KnowledgeHub or any other existing app, database, repo or business system. Free/open-source tooling only unless the owner approves otherwise. Every requirement below is in scope; IDs are used in `PROJECT_STATUS.md` for traceability.

## R1 Working rules
- R1.1 Inspect existing implementation before each phase; reuse, don't rewrite working code.
- R1.2 Maintain this spec and `PROJECT_STATUS.md` (completed / pending / blocked / tested).
- R1.3 Never claim complete unless implemented and tested; mark placeholders.
- R1.4 Approval needed only for paid services, external integrations, company credentials, destructive changes, material scope change.
- R1.5 No paid APIs/infrastructure without approval; AI providers replaceable.

## R2 Purpose
Lead-level engagement, conversation intelligence, follow-up quality and conversion improvement for a B2C EdTech sales team (not a target/performance dashboard). Answer per lead: what happened, what learner wants, why not progressing, unresolved commitments/objections/commercials, next action and why, risk and revenue at risk, follow-up correctness, appropriate recovery without excessive contact.

## R3 Roles (enforced server-side)
- R3.1 **Admin** (exactly one, exclusive): everything — all leads, users, data, reports, imports, configuration, audit; assign/reassign; correct data; configure rules; exclusive Data Control Centre.
- R3.2 **ISM**: only assigned leads; full permitted history, intelligence, recommendations, follow-ups; update permitted fields, record outcomes, complete follow-ups; no other ISM's leads, no admin controls.

## R4 Nine stages (stage-specific workflows)
New, Attempting Contact (ATC), In Conversation (IC), On Hold (OH), Inactive, Not Interested, Converted, Reactivated, AI Reactivated. One canonical profile per lead; stage/owner change never erases history.
- R4.A New: assignment timestamp; 30-min first-attempt TAT countdown; overdue/upcoming alerts; breach notification/escalation; attempt vs connection; country calling hours & restrictions; first/subsequent attempts and outcomes.
- R4.B ATC: recovery workflow esp. ≥3 days in ATC; analyse attempts count/timing, connected vs unanswered, email/WhatsApp engagement, preferred time/channel, last meaningful interaction, invalid numbers, contact fatigue; recommend different timing/approach; never endless calling.
- R4.C IC: analyse full history (not just last call): background, goals, course/SKU, expectations, eligibility, curriculum, duration, exams, batch; timeline & decision-makers; objections, competitors; price, currency, discount, payment plans, quotations, commitments; promises both ways; unresolved questions; interest change; purchase intent. Context-specific next-call strategy; no repeated pitch, no invented requirements, no unnecessary discounts.
- R4.D OH: structured hold info (reason, learner timeline, last requirement, expected follow-up date, agreed next action, no-contact period). Hold Validity Monitor: overdue follow-ups, repeated extensions, unclear/missing reasons, promised vs actual mismatch, review-for-other-stage.
- R4.E Inactive: classify why (unresponsive learner, missed ISM follow-up, pricing, changed interest, timing, no intent, other evidenced); context-sensitive re-engagement.
- R4.F Not Interested: reason (course rejection, price, timing, enrolled elsewhere, goal abandoned, explicit no-contact). Respect rejection; never auto-persuade/reactivate against no-contact.
- R4.G Converted: course/SKU, enrolment date, start/completion, progress, exam status, satisfaction/service issues, next certification interest, referral/cross-sell eligibility (not automatic).
- R4.H Reactivated: use original enquiry, interest, objections, inactivity reason, prior commercials, trigger; treat as new discovery; reconfirm needs, goals, suitability, eligibility, pricing, readiness.
- R4.I AI Reactivated: same safeguards; clearly identify AI trigger & source; track outcome; AI message/trigger ≠ proof of interest.

## R5 One lead — one history
Stable Lead ID; contact & country; cluster & owner; assignment/reassignment timestamps; enquiry date/source/course/SKU; every call/email/WhatsApp; conversation IDs/URLs/transcripts/summaries; objections, requirements, decision timeline; price/discount/currency/payment/competitor discussions; ISM notes & promises; stage changes & reasons; AI analyses & recommendations; enrolment & post-enrolment events; data source & freshness. Timeline shows actor and time. Reassignment hands over full history, unresolved commitments, previous offers, concerns, next action. Prevent duplicate profiles and conflicting offers.

## R6 Salesforce ingestion (daily report uploads; no direct CRM integration yet)
Admin-only Data Control Centre: CSV/XLSX upload; column mapping & preview; validation before import; duplicate/conflict detection; import history & batches; missing-data / missing-transcript indicators; processing summary & downloadable error report; clear messages.
Fields: Lead ID, name, contact, country, cluster, assigned ISM, stage, assignment datetime, course/SKU, enquiry date, last activity, conversation name & URL, call datetime/duration/outcome, transcript/summary, enrolment status, report generation timestamp. Optional fields missing must not corrupt valid records; flag incomplete.
Safeguards: originals immutable; batch ID, upload time, source user, report timestamp, row outcomes; stable-ID matching; idempotent repeats; update changed fields only; older reports never overwrite newer data; preserve historical values & stage changes; report unmatched/duplicate/conflicting/invalid/incomplete.

## R7 Salesforce URL normalisation
Extract record ID → `https://{configured_host}/lightning/r/{record_id}/view`. Store conversation name, record ID, original URL, normalised URL. Validate 15/18-char IDs (18-char checksum); preserve 15-char case. Only configured host; reject others/unsafe URLs; never fetch user URLs server-side; never infer object type from prefix. Normalisation grants no access.

## R8 Transcripts
Order: (1) transcripts in uploads; (2) architecture for authorised Salesforce API adapter (OAuth, least privilege, inspect fields/Tasks/custom objects/Files; server-side encrypted tokens; NOT implemented until approved); (3) future authorised dialer adapter; (4) browser-assisted retrieval only as approved limited fallback. No cookies/passwords/scraping/bypass. Statuses: AVAILABLE, PARTIAL, SUMMARY_ONLY, RECORD_ONLY, ACCESS_DENIED, RETRIEVAL_FAILED, NOT_FOUND. If only structured data, AI discloses it did not read the conversation. Never pretend retrieval.

## R9 Revenue Protection Intelligence
Validate identity, history completeness, conversation evidence, commitments, approved course/SKU, eligibility, curriculum, duration, exams, batch, policies, price/quote validity, conflicts/staleness. Statuses VERIFIED / CAUTION / BLOCKED (missing transcript → disclose & lower confidence; conflicting prices → flag, don't invent; unverified course detail → require verification; unsupported promise → human review; no-contact → block contact). AI never changes price, discount, payment, refund/retake, course/SKU or other material terms; high-risk changes need admin approval.

## R10 Next Best Action
One primary action per eligible lead (call now, wait until agreed date, send approved info, clarify eligibility, resolve concern, revisit issue, confirm decision, escalate, respect no-contact) with why, evidence, relevant prior conversation/commitment, goal, what to capture next. Stage- and history-specific.

## R11 Follow-up Promise Tracker
Separate: promise to learner; internal scheduled task; actual follow-up & outcome. Track promised datetime, due, completion, actual action, outcome, evidence. Task completion ≠ contact proof. Detect broken promises, overdue, repeated postponements, unresolved.

## R12 Revenue at Risk
Evidence-based: high-value IC without timely follow-up, overdue OH, New TAT breaches, conflicting/unverified quotes, unresolved concerns, missed promises, converted with service issues. Show reason, evidence, urgency, intervention. Not age-only; no invented revenue.

## R13 AI Calling Preparation
Brief: background/objective, course/requirement, last meaningful conversation, main concern, price & commitments, promises made, outstanding questions, changes since last interaction, what not to repeat, call objective, approach, desired outcome & info to capture. Evidence-based; missing info identified.

## R14 Freshness & confidence
Show last import, last conversation retrieved, total conversations, transcript availability, quote verified?, course info current?, evidence completeness, AI analysis date, confidence & limitations. Never present stale/incomplete as verified.

## R15 Reporting
Stage distribution; ageing & movement; New TAT compliance; ATC recovery/contact effectiveness; IC follow-up quality & unresolved concerns; OH validity & overdue; Inactive/Not Interested reasons; reactivation outcomes; converted journey; promise adherence; Revenue at Risk; transcript & import completeness; ISM-wise visibility (admin); AI recommendation outcomes. Filters: date, stage, ISM, country, cluster. Distinguish imported facts / calculated metrics / AI assessments.

## R16 Architecture
Low-cost, modular. Migrations, indexes/constraints, stable unique external IDs, server validation, secure authN/Z, audit logs, structured errors, backups/recovery, migration rollback, automated tests. Core entities: leads, lead_stage_history, lead_assignments, import_batches, import_rows, source_records, conversations, conversation_sources, transcripts, conversation_summaries, lead_timeline_events, follow_up_tasks, commercial_quotes, course_catalog, ai_analyses, recommendations, audit_logs, salesforce_connections.

## R17 Security & privacy
Backend RBAC; ISM lead isolation; PII protection; no secrets in frontend/logs; encrypted credentials; upload validation; protection against malicious files, injection, SSRF; audit trails; respect no-contact; no customer data to unapproved AI; no external integrations without approval.

## R18 Phases
1 Foundation · 2 Lead management · 3 Salesforce ingestion · 4 Conversation data · 5 AI intelligence · 6 Revenue & follow-up · 7 Reporting & admin · 8 Production readiness.

## R19 Acceptance criteria
All nine stages work; history survives stage changes & reassignment; server-side access control; reliable, validated, traceable, idempotent daily uploads; safe URL normalisation; accurate transcript availability; no fabricated conversations; stage intelligence; Revenue Protection safeguards; evidence-based NBA; promises vs actions tracked separately; explainable Revenue at Risk; call prep uses full history; freshness & confidence visible; reporting works; automated tests for important workflows; security & error handling tested; docs reflect reality.
