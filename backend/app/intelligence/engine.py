"""Evidence-based lead intelligence: Revenue Protection checks, stage workflows, Next Best Action,
calling preparation, freshness and confidence.

Principles enforced here:
- Only evidence in the database is used; missing evidence is disclosed and lowers confidence.
- If no transcript was read, the output says so.
- The engine never changes price, discount, payment, refund/retake, course/SKU or stage. It only recommends.
- Explicit no-contact instructions BLOCK any contact recommendation.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta
from decimal import Decimal

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..db import utcnow
from ..models import (AiAnalysis, CommercialQuote, Conversation, ConversationSummary, CourseCatalog,
                      FollowUpAction, FollowUpPromise, FollowUpTask, ImportBatch, Lead, LeadFact,
                      LeadFieldHistory, LeadStageHistory, Recommendation, Stage, Transcript, User)
from ..services.calling_hours import calling_window
from ..services.leads import add_event, tat_status
from .providers import get_provider

ENGINE_VERSION = "rules-1.0"
COMMERCIAL_PROMISE_WORDS = ("discount", "%", "refund", "retake", "guarantee", "free", "waive", "emi", "scholarship",
                            "price", "fee", "cashback", "extend")
CONTACT_ACTIONS = {"call_now", "call_at_window", "send_approved_info", "clarify_eligibility", "resolve_concern",
                   "answer_question", "fulfil_promise", "confirm_decision", "follow_up_call", "switch_channel",
                   "rediscovery_call", "re_engage", "verify_contact_details", "explore_next_certification",
                   "resolve_service_issue", "revisit_issue"}


def _iso(d):
    return d.isoformat() if isinstance(d, datetime) else d


def _parse(d):
    if not d:
        return None
    try:
        x = datetime.fromisoformat(str(d))
    except ValueError:
        return None
    if x.tzinfo is None:
        from datetime import timezone
        x = x.replace(tzinfo=timezone.utc)
    return x


# ---------------------------------------------------------------- evidence
def gather(db: Session, lead: Lead) -> dict:
    convs = db.scalars(select(Conversation).where(Conversation.lead_id == lead.id)
                       .order_by(Conversation.occurred_at.desc().nullslast(), Conversation.id.desc())).all()
    cids = [c.id for c in convs]
    transcripts = db.scalars(select(Transcript).where(Transcript.conversation_id.in_(cids))).all() if cids else []
    summaries = db.scalars(select(ConversationSummary).where(ConversationSummary.conversation_id.in_(cids))).all() \
        if cids else []
    facts = db.scalars(select(LeadFact).where(LeadFact.lead_id == lead.id).order_by(LeadFact.id)).all()
    quotes = db.scalars(select(CommercialQuote).where(CommercialQuote.lead_id == lead.id)
                        .order_by(CommercialQuote.id)).all()
    promises = db.scalars(select(FollowUpPromise).where(FollowUpPromise.lead_id == lead.id)).all()
    tasks = db.scalars(select(FollowUpTask).where(FollowUpTask.lead_id == lead.id)).all()
    actions = db.scalars(select(FollowUpAction).where(FollowUpAction.lead_id == lead.id)).all()
    stages = db.scalars(select(LeadStageHistory).where(LeadStageHistory.lead_id == lead.id)
                        .order_by(LeadStageHistory.changed_at)).all()
    course = db.scalar(select(CourseCatalog).where(CourseCatalog.sku == lead.sku)) if lead.sku else None
    dup_q = []
    if lead.email:
        dup_q.append(Lead.email == lead.email)
    if lead.phone:
        dup_q.append(Lead.phone == lead.phone)
    dups = db.scalars(select(Lead.id).where(or_(*dup_q), Lead.id != lead.id)).all() if dup_q else []
    last_batch = db.scalar(select(ImportBatch).where(ImportBatch.status == "committed")
                           .order_by(ImportBatch.committed_at.desc()))
    by_type = defaultdict(list)
    for f in facts:
        by_type[f.fact_type].append(f)
    return {"lead": lead, "conversations": convs, "transcripts": transcripts, "summaries": summaries,
            "facts": facts, "facts_by_type": by_type, "quotes": quotes, "promises": promises, "tasks": tasks,
            "actions": actions, "stages": stages, "course": course, "duplicates": dups, "last_batch": last_batch,
            "owner": db.get(User, lead.owner_id) if lead.owner_id else None,
            "field_history": db.scalars(select(LeadFieldHistory).where(LeadFieldHistory.lead_id == lead.id)
                                        .order_by(LeadFieldHistory.changed_at.desc()).limit(50)).all()}


def _fact_ev(f: LeadFact) -> dict:
    return {"type": "fact", "fact_id": f.id, "fact_type": f.fact_type, "quote": f.evidence_quote or f.value,
            "source": f.evidence_source, "conversation_id": f.conversation_id, "extracted_by": f.extracted_by,
            "status": f.status}


def _conv_ev(c: Conversation) -> dict:
    return {"type": "conversation", "conversation_id": c.id, "name": c.conversation_name, "channel": c.channel,
            "occurred_at": _iso(c.occurred_at), "outcome": c.outcome, "connected": c.is_connected,
            "transcript_status": c.transcript_status, "url": c.normalized_url}


def open_facts(ev, *types):
    return [f for t in types for f in ev["facts_by_type"].get(t, []) if f.status == "open"]


# ---------------------------------------------------------------- freshness & confidence
def freshness(ev: dict, cfg: dict, now: datetime) -> dict:
    lead = ev["lead"]
    convs = ev["conversations"]
    status_counts: dict[str, int] = defaultdict(int)
    for c in convs:
        status_counts[c.transcript_status] += 1
    last_retrieved = max((t.retrieved_at for t in ev["transcripts"]), default=None)
    stale_cut = now - timedelta(hours=int(cfg["data_stale_hours"]))
    course = ev["course"]
    course_current = bool(course and course.verified_at and
                          course.verified_at >= now - timedelta(days=int(cfg["course_info_stale_days"])))
    approved = [q for q in ev["quotes"] if q.status == "approved"]
    quote_verified = bool(approved) and all(q.valid_until is None or q.valid_until >= now for q in approved)
    return {
        "last_salesforce_import": _iso(ev["last_batch"].committed_at) if ev["last_batch"] else None,
        "lead_data_as_of": _iso(lead.data_as_of),
        "lead_data_stale": lead.data_as_of is None or lead.data_as_of < stale_cut,
        "last_transcript_retrieved": _iso(last_retrieved),
        "total_conversations": len(convs),
        "transcript_availability": dict(status_counts),
        "transcripts_available": status_counts.get("AVAILABLE", 0) + status_counts.get("PARTIAL", 0),
        "quote_verified": quote_verified,
        "course_info_current": course_current,
    }


# ---------------------------------------------------------------- revenue protection
def protection_checks(ev: dict, cfg: dict, now: datetime) -> list[dict]:
    lead = ev["lead"]
    checks: list[dict] = []

    def add(code, status, msg, evidence=None, requires_approval=False):
        seen, uniq = set(), []
        for e in evidence or []:
            k = e.get("quote") if isinstance(e, dict) else e
            if k not in seen:
                seen.add(k)
                uniq.append(e)
        checks.append({"code": code, "status": status, "message": msg, "evidence": uniq,
                       "requires_approval": requires_approval})

    # identity
    if not lead.sf_lead_id:
        add("identity", "CAUTION", "Lead has no Salesforce Lead ID; identity cannot be cross-checked")
    elif ev["duplicates"]:
        add("identity", "CAUTION", f"Possible duplicate profiles share this email/phone: {ev['duplicates']}")
    else:
        add("identity", "VERIFIED", "Lead identity matched on stable Salesforce Lead ID")
    # no contact
    nc_until = lead.no_contact_until
    if lead.no_contact:
        add("no_contact", "BLOCKED", "Explicit no-contact instruction on record; contact recommendations blocked",
            [{"type": "lead_flag", "quote": lead.no_contact_reason}])
    elif nc_until and nc_until > now:
        add("no_contact", "BLOCKED", f"Learner-requested no-contact period until {nc_until.date()}")
    elif (lead.stage_details or {}).get("no_contact_signal"):
        sig = lead.stage_details["no_contact_signal"]
        add("no_contact", "BLOCKED", "A conversation contains a possible no-contact request; a human must confirm "
            "before any contact", [{"type": "quote", "quote": sig.get("quote"),
                                    "conversation_id": sig.get("conversation_id")}], True)
    else:
        oh = (lead.stage_details or {}).get("OH", {})
        ncp = _parse(oh.get("no_contact_until"))
        if lead.stage == "OH" and ncp and ncp > now:
            add("no_contact", "BLOCKED", f"Agreed no-contact period during hold until {ncp.date()}")
    # conversation evidence
    convs = ev["conversations"]
    n_tx = sum(1 for c in convs if c.transcript_status in ("AVAILABLE", "PARTIAL"))
    n_sum = sum(1 for c in convs if c.transcript_status == "SUMMARY_ONLY")
    if not convs:
        add("conversation_evidence", "CAUTION", "No conversation records available; analysis uses lead fields only")
    elif n_tx == 0:
        add("conversation_evidence", "CAUTION",
            "No transcript was read. Analysis is based on " + ("summaries and " if n_sum else "") +
            "structured Salesforce data only.")
    elif n_tx < len(convs):
        add("conversation_evidence", "CAUTION", f"Transcripts available for {n_tx} of {len(convs)} conversations")
    else:
        add("conversation_evidence", "VERIFIED", f"Transcripts available for all {n_tx} conversations")
    if any(c.transcript_status == "PARTIAL" for c in convs):
        add("partial_transcript", "CAUTION", "At least one transcript is partial")
    # freshness
    if lead.data_as_of is None:
        add("data_freshness", "CAUTION", "Lead has never been refreshed from a Salesforce report")
    elif lead.data_as_of < now - timedelta(hours=int(cfg["data_stale_hours"])):
        add("data_freshness", "CAUTION", f"Salesforce data is from {lead.data_as_of:%Y-%m-%d %H:%M} UTC (stale)")
    else:
        add("data_freshness", "VERIFIED", "Salesforce data is current")
    # course / SKU
    course = ev["course"]
    if lead.sku and not course:
        add("course_sku", "CAUTION", f"SKU {lead.sku} is not in the approved course catalog; verify before quoting")
    elif course and not course.is_active:
        add("course_sku", "BLOCKED", f"SKU {course.sku} is inactive in the catalog; do not offer it", [], True)
    elif course and (not course.verified_at or
                     course.verified_at < now - timedelta(days=int(cfg["course_info_stale_days"]))):
        add("course_sku", "CAUTION", "Course details (eligibility, curriculum, duration, exam, batch) are unverified "
            "or stale; verify before sharing")
    elif course:
        add("course_sku", "VERIFIED", f"Course {course.sku} details verified {course.verified_at:%Y-%m-%d}")
    else:
        add("course_sku", "CAUTION", "No course/SKU recorded for this lead")
    # quotes
    active = [q for q in ev["quotes"] if q.status in ("approved", "pending_approval", "discussed")]
    by_sku = defaultdict(set)
    for q in active:
        by_sku[q.sku or "-"].add((Decimal(q.amount).quantize(Decimal("0.01")), q.currency))
    conflicts = {k: v for k, v in by_sku.items() if len(v) > 1}
    if conflicts:
        add("quote_conflict", "BLOCKED", "Conflicting prices on record: " + "; ".join(
            f"{k}: " + ", ".join(f"{c} {a}" for a, c in sorted(v)) for k, v in conflicts.items())
            + ". Do not quote any price until a manager confirms the correct one.", [], True)
    for q in active:
        if q.status == "pending_approval":
            add("quote_unapproved", "CAUTION", f"Quote #{q.id} ({q.currency} {q.amount}) awaits Admin approval", [],
                True)
        if q.valid_until and q.valid_until < now:
            add("quote_expired", "CAUTION", f"Quote #{q.id} expired on {q.valid_until.date()}; re-verify")
        if q.status == "approved" and q.created_at < now - timedelta(days=int(cfg["quote_stale_days"])) \
                and not q.valid_until:
            add("quote_stale", "CAUTION", f"Quote #{q.id} is older than {cfg['quote_stale_days']} days")
    approved_amounts = {(str(Decimal(q.amount).quantize(Decimal('1'))), q.currency) for q in ev["quotes"]
                        if q.status == "approved"}
    if course and course.list_price:
        approved_amounts.add((str(Decimal(course.list_price).quantize(Decimal("1"))), course.currency))
    unsupported = []
    for f in open_facts(ev, "price_discussed"):
        cur, _, amt = f.value.partition(" ")
        try:
            key = (str(Decimal(amt).quantize(Decimal("1"))), cur)
        except Exception:
            continue
        if key not in approved_amounts:
            unsupported.append(f)
    if unsupported:
        add("price_mention_unverified", "CAUTION", "Prices mentioned in conversations do not match any approved "
            "quote or catalog price; verify before referring to them", [_fact_ev(f) for f in unsupported[:5]], True)
    # promises with commercial content
    risky = [f for f in open_facts(ev, "promise_by_ism", "discount_discussed", "refund_or_retake")
             if f.fact_type != "promise_by_ism" or any(w in f.value.lower() for w in COMMERCIAL_PROMISE_WORDS)]
    if risky:
        add("commercial_commitment", "CAUTION", "Commercial commitments (discount/refund/retake/payment) were "
            "discussed; they require human/Admin review before being honoured or repeated",
            [_fact_ev(f) for f in risky[:5]], True)
    # required stage info
    if lead.stage == "OH":
        oh = (lead.stage_details or {}).get("OH", {})
        miss = [k for k in ("hold_reason", "learner_timeline", "expected_followup_date", "agreed_next_action")
                if not oh.get(k)]
        if miss:
            add("hold_info", "CAUTION", f"On Hold information missing: {', '.join(miss)}")
    if not lead.owner_id:
        add("ownership", "CAUTION", "Lead has no assigned ISM")
    return checks


def overall_status(checks: list[dict]) -> str:
    st = {c["status"] for c in checks}
    return "BLOCKED" if "BLOCKED" in st else "CAUTION" if "CAUTION" in st else "VERIFIED"


def confidence(ev: dict, checks: list[dict], fresh: dict) -> tuple[float, float, list[str]]:
    lead = ev["lead"]
    convs = ev["conversations"]
    components = {
        "identity": bool(lead.sf_lead_id) and not ev["duplicates"],
        "conversations": bool(convs),
        "transcripts": fresh["transcripts_available"] > 0,
        "summaries_or_transcripts": any(c.transcript_status in ("AVAILABLE", "PARTIAL", "SUMMARY_ONLY") for c in convs),
        "course_catalog": bool(ev["course"]),
        "owner": bool(lead.owner_id),
        "fresh_data": not fresh["lead_data_stale"],
        "contact_details": bool(lead.phone or lead.email),
    }
    completeness = sum(components.values()) / len(components)
    conf = 0.92
    limitations = []
    if not convs:
        conf -= 0.35
        limitations.append("No conversation records; recommendations rely on lead fields only.")
    elif fresh["transcripts_available"] == 0:
        conf -= 0.25 if components["summaries_or_transcripts"] else 0.3
        limitations.append("AI did not read any actual conversation transcript.")
    elif fresh["transcripts_available"] < len(convs):
        conf -= 0.1
        limitations.append("Some conversations have no transcript.")
    if fresh["lead_data_stale"]:
        conf -= 0.12
        limitations.append("Salesforce data may be stale.")
    if not ev["course"]:
        conf -= 0.05
        limitations.append("Course details not verified against the catalog.")
    if any(c["code"] == "quote_conflict" for c in checks):
        conf -= 0.1
        limitations.append("Conflicting prices on record.")
    if ev["duplicates"]:
        conf -= 0.08
        limitations.append("Possible duplicate profile.")
    if any(f.extracted_by == "rule_engine" for f in ev["facts"]):
        limitations.append("Some facts were machine-extracted from text and should be confirmed by the ISM.")
    return round(max(0.05, min(conf, 0.95)), 3), round(completeness, 3), limitations


# ---------------------------------------------------------------- helpers for stage workflows
def contact_stats(ev: dict, lead: Lead, cfg: dict, now: datetime) -> dict:
    attempts = [c for c in ev["conversations"] if c.is_attempt and c.occurred_at]
    connected = [c for c in attempts if c.is_connected]
    last_conn = max((c.occurred_at for c in connected), default=None)
    since_conn = [c for c in attempts if not last_conn or c.occurred_at > last_conn]
    win = calling_window(lead.country, now, cfg)
    from zoneinfo import ZoneInfo
    tz = ZoneInfo(win["timezone"])
    slots = defaultdict(int)
    for c in attempts:
        h = c.occurred_at.astimezone(tz).hour
        slots["morning" if h < 12 else "afternoon" if h < 17 else "evening"] += 1
    channels = defaultdict(int)
    for c in attempts:
        channels[c.channel] += 1
    return {
        "total_attempts": len(attempts), "connected": len(connected), "unanswered": len(attempts) - len(connected),
        "attempts_since_last_connection": len(since_conn),
        "attempts_last_24h": sum(1 for c in attempts if c.occurred_at >= now - timedelta(hours=24)),
        "last_attempt_at": _iso(max((c.occurred_at for c in attempts), default=None)),
        "last_connected_at": _iso(last_conn), "time_slots_tried": dict(slots), "channels_tried": dict(channels),
        "phone_invalid": lead.phone_invalid, "preferred_channel": lead.preferred_channel,
        "preferred_contact_time": lead.preferred_contact_time, "calling_window": win,
    }


def _rec(code, title, why, evidence, goal, capture, history=None, requires_approval=False):
    return {"action_code": code, "title": title, "why": why, "evidence": evidence or [],
            "relevant_history": history or [], "goal": goal, "capture_next": capture,
            "requires_approval": requires_approval}


def _days(a, b):
    return (a - b).total_seconds() / 86400


# ---------------------------------------------------------------- stage workflows
def analyse_new(ev, cfg, now):
    lead = ev["lead"]
    tat = tat_status(lead, cfg, now)
    win = calling_window(lead.country, now, cfg)
    insights = {"tat": tat, "calling_window": win, "contact": contact_stats(ev, lead, cfg, now)}
    ev_list = [{"type": "lead_field", "field": "assigned_at", "value": _iso(lead.assigned_at)}]
    if tat.get("state") in ("met", "breached_then_attempted"):
        rec = _rec("follow_up_call", "Continue contact attempts and move the stage once connected",
                   f"First attempt made ({tat['state'].replace('_', ' ')}); lead is still New.", ev_list,
                   "Make a successful connection and update the stage to ATC or IC.",
                   ["Connection outcome", "Preferred contact time", "Course interest confirmation"])
    elif not win["within_hours"]:
        rec = _rec("call_at_window", f"Call when calling hours open ({win['next_window_start']})",
                   f"Learner's local time ({win['local_time'][11:16]} {win['timezone']}) is outside permitted calling "
                   f"hours. TAT state: {tat.get('state')}.", ev_list,
                   "Make the first attempt at the earliest permitted time.",
                   ["Attempt outcome (connected vs not answered)", "Preferred contact time"])
    elif tat.get("state") == "breached":
        rec = _rec("call_now", "Call now — first-attempt TAT breached",
                   f"Assigned at {lead.assigned_at:%H:%M} UTC; no attempt within {cfg['new_tat_minutes']} minutes.",
                   ev_list, "Make the first attempt immediately and record whether it connected.",
                   ["Attempt outcome", "Reason for delay"])
    else:
        rec = _rec("call_now", f"Call now — {tat.get('minutes_remaining')} min left in first-attempt TAT",
                   "New lead within calling hours with no attempt yet.", ev_list,
                   "Make the first attempt within TAT and qualify the enquiry.",
                   ["Attempt outcome", "Learner goal", "Course interest", "Preferred contact time"])
    return insights, rec


def analyse_atc(ev, cfg, now):
    lead = ev["lead"]
    cs = contact_stats(ev, lead, cfg, now)
    days_in = _days(now, lead.stage_changed_at)
    insights = {"contact": cs, "days_in_atc": round(days_in, 1),
                "recovery_mode": days_in >= int(cfg["atc_recovery_days"])}
    evidence = [_conv_ev(c) for c in ev["conversations"][:5]]
    slots = cs["time_slots_tried"]
    untried = [s for s in ("morning", "afternoon", "evening") if not slots.get(s)]
    alt_channels = [c for c in ("whatsapp", "email") if not cs["channels_tried"].get(c)]
    win = cs["calling_window"]
    if lead.phone_invalid:
        return insights, _rec("verify_contact_details", "Verify contact details via email/WhatsApp — number invalid",
                              "A previous attempt recorded an invalid or wrong number; further calls will not work.",
                              evidence, "Obtain a valid phone number or an alternative channel.",
                              ["Correct phone number", "Preferred channel"])
    if cs["attempts_since_last_connection"] >= int(cfg["atc_fatigue_attempts"]):
        return insights, _rec("switch_channel", "Stop calling — send one approved message on "
                              f"{alt_channels[0] if alt_channels else 'an alternate channel'} and review for Inactive",
                              f"{cs['attempts_since_last_connection']} unanswered attempts since the last connection. "
                              "Further calling risks contact fatigue.", evidence,
                              "Get a response on a channel the learner prefers, or close the loop respectfully.",
                              ["Any reply", "Preferred channel/time", "Stage review decision"])
    if cs["attempts_last_24h"] >= int(cfg["atc_max_attempts_per_day"]):
        return insights, _rec("wait", "Pause calls today — daily attempt limit reached",
                              f"{cs['attempts_last_24h']} attempts in the last 24 hours.", evidence,
                              f"Retry tomorrow in a different time slot ({', '.join(untried) or 'a new slot'}).",
                              ["Next attempt outcome"])
    if insights["recovery_mode"]:
        slot = lead.preferred_contact_time or (untried[0] if untried else None)
        approach = []
        if slot:
            approach.append(f"call in the {slot}" if slot in ("morning", "afternoon", "evening") else f"call at {slot}")
        if alt_channels:
            approach.append(f"send a short approved {alt_channels[0]} message first")
        return insights, _rec(
            "switch_channel" if alt_channels else "call_at_window",
            "ATC recovery: " + (" and ".join(approach) or "try a different time"),
            f"{round(days_in)} days in ATC with {cs['total_attempts']} attempts "
            f"({cs['connected']} connected); slots tried: {slots or 'none'}; channels tried: "
            f"{cs['channels_tried'] or 'none'}.", evidence,
            "Reach the learner using a timing/channel not yet tried, without repetitive calling.",
            ["Response channel", "Best time to call", "Whether the learner is still interested"])
    if not win["within_hours"]:
        return insights, _rec("call_at_window", f"Next attempt when calling hours open ({win['next_window_start']})",
                              "Outside permitted calling hours for the learner's country.", evidence,
                              "Attempt at a permitted time.", ["Attempt outcome"])
    return insights, _rec("call_now", "Make the next contact attempt" + (f" (try {untried[0]})" if untried else ""),
                          f"{cs['total_attempts']} attempts so far, {cs['connected']} connected.", evidence,
                          "Connect and move the conversation to IC.", ["Attempt outcome", "Preferred contact time"])


def _promise_status(ev, now):
    out = []
    for p in ev["promises"]:
        if p.status != "open":
            continue
        out.append({"id": p.id, "text": p.promise_text, "promised_for": _iso(p.promised_for),
                    "overdue": p.promised_for < now})
    return out


def analyse_ic(ev, cfg, now):
    lead = ev["lead"]
    F = lambda *t: open_facts(ev, *t)  # noqa: E731
    objections, questions = F("objection"), F("question")
    ism_promises, learner_commit = F("promise_by_ism"), F("learner_commitment")
    timeline, makers, competitors = F("decision_timeline"), F("decision_maker"), F("competitor")
    reqs = F("eligibility", "exam_requirement", "batch_requirement", "duration_requirement", "curriculum_interest")
    price = F("price_discussed", "discount_discussed", "payment_plan")
    promises = _promise_status(ev, now)
    connected = [c for c in ev["conversations"] if c.is_connected and c.occurred_at]
    last_conn = connected[0].occurred_at if connected else None
    sla = timedelta(hours=int(cfg["ic_followup_sla_hours"]))
    future_task = any(t.status == "open" and t.due_at >= now for t in ev["tasks"])
    insights = {
        "background": [f.value for f in F("background")], "goals": [f.value for f in F("goal")],
        "course": lead.course_interest, "sku": lead.sku,
        "requirements": [_fact_ev(f) for f in reqs], "decision_timeline": [_fact_ev(f) for f in timeline],
        "decision_makers": [_fact_ev(f) for f in makers], "objections": [_fact_ev(f) for f in objections],
        "competitors": [_fact_ev(f) for f in competitors], "commercials": [_fact_ev(f) for f in price],
        "ism_promises": [_fact_ev(f) for f in ism_promises], "learner_commitments": [_fact_ev(f) for f in learner_commit],
        "open_questions": [_fact_ev(f) for f in questions], "tracked_promises": promises,
        "conversations_analysed": len(ev["conversations"]), "last_connected_at": _iso(last_conn),
        "purchase_intent_signals": [_fact_ev(f) for f in learner_commit + timeline],
        "guardrails": ["Do not offer a new discount; only approved quotes may be referenced.",
                       "Do not repeat information already delivered (see call prep 'do not repeat').",
                       "Do not invent learner requirements beyond the evidence listed."],
    }
    overdue_p = [p for p in promises if p["overdue"]]
    if overdue_p or ism_promises:
        target = overdue_p[0]["text"] if overdue_p else ism_promises[-1].value
        return insights, _rec("fulfil_promise", "Deliver what was promised: " + target[:120],
                              "An ISM commitment to the learner is still open" + (" and overdue" if overdue_p else "") +
                              ". Unkept promises damage trust and conversion.",
                              [_fact_ev(f) for f in ism_promises[-3:]] + [{"type": "promise", **p} for p in overdue_p],
                              "Fulfil the promise, confirm the learner received it, then progress the decision.",
                              ["Confirmation the learner received it", "Learner reaction", "Next decision step"],
                              requires_approval=any(w in target.lower() for w in COMMERCIAL_PROMISE_WORDS))
    if any(f.fact_type == "eligibility" for f in reqs) and not (ev["course"] and ev["course"].eligibility):
        f = next(f for f in reqs if f.fact_type == "eligibility")
        return insights, _rec("clarify_eligibility", "Clarify course eligibility using verified catalog details",
                              "Eligibility was raised but verified eligibility details are not on record.",
                              [_fact_ev(f)], "Confirm whether the learner is eligible, with verified information.",
                              ["Learner's qualification/experience", "Eligibility outcome"])
    if objections:
        o = objections[-1]
        return insights, _rec("resolve_concern", "Resolve the learner's concern: " + o.value[:120],
                              f"The most recent open objection has not been resolved ({len(objections)} open).",
                              [_fact_ev(x) for x in objections[-3:]],
                              "Address this specific concern with approved information (no new discount).",
                              ["Whether the concern is resolved", "Any remaining objection", "Decision timeline"])
    if questions:
        q = questions[-1]
        return insights, _rec("answer_question", "Answer the learner's open question: " + q.value[:120],
                              "The learner asked a question that has not been marked resolved.",
                              [_fact_ev(x) for x in questions[-3:]], "Answer accurately using verified information.",
                              ["Learner's response", "Readiness to proceed"])
    if timeline or learner_commit:
        t = (learner_commit or timeline)[-1]
        return insights, _rec("confirm_decision", "Confirm the learner's decision as discussed",
                              "The learner indicated a decision point/timeline.", [_fact_ev(t)],
                              "Confirm the decision and next step (enrolment or specific blocker).",
                              ["Decision", "Payment readiness", "Decision-maker involvement"])
    if last_conn and now - last_conn > sla and not future_task:
        return insights, _rec("follow_up_call", "Follow up now — no follow-up within SLA",
                              f"Last connected conversation was {round(_days(now, last_conn), 1)} days ago and no "
                              "future follow-up is scheduled.", [_conv_ev(connected[0])],
                              "Re-establish momentum and capture the current decision status.",
                              ["Current interest level", "Open concerns", "Decision timeline"])
    if not ev["conversations"] or not any(c.transcript_status in ("AVAILABLE", "PARTIAL", "SUMMARY_ONLY")
                                          for c in ev["conversations"]):
        return insights, _rec("revisit_issue", "Run a structured discovery call — conversation content unavailable",
                              "No transcript or summary is available, so the learner's needs are not evidenced.",
                              [], "Capture goals, background, course fit, timeline, and concerns.",
                              ["Background", "Goal", "Course fit", "Decision timeline", "Concerns"])
    return insights, _rec("confirm_decision", "Confirm readiness and next step",
                          "No open concerns, questions or promises are recorded.",
                          [_conv_ev(c) for c in ev["conversations"][:2]], "Agree the next concrete step.",
                          ["Decision", "Timeline"])


def hold_monitor(ev, cfg, now) -> dict:
    lead = ev["lead"]
    oh = (lead.stage_details or {}).get("OH", {})
    issues = []
    missing = [k for k in ("hold_reason", "learner_timeline", "expected_followup_date", "agreed_next_action")
               if not str(oh.get(k) or "").strip()]
    if missing:
        issues.append({"code": "missing_hold_info", "detail": f"Missing: {', '.join(missing)}"})
    reason = str(oh.get("hold_reason") or "").strip().lower()
    if reason and (len(reason) < 8 or reason in ("na", "n/a", "hold", "later", "busy", "none", "-")):
        issues.append({"code": "unclear_hold_reason", "detail": f"Hold reason '{oh.get('hold_reason')}' is unclear"})
    due = _parse(oh.get("expected_followup_date"))
    acted = [a for a in ev["actions"] if due and a.occurred_at >= due - timedelta(days=1)] if due else []
    contacted_after = [c for c in ev["conversations"] if due and c.occurred_at and c.occurred_at >= due - timedelta(days=1)]
    if due and due < now and not acted and not contacted_after:
        issues.append({"code": "overdue_followup", "detail": f"Follow-up was due {due.date()} with no recorded action"})
    ext = int(oh.get("extensions", 0))
    if ext > int(cfg["oh_max_extensions"]):
        issues.append({"code": "repeated_extensions", "detail": f"Hold extended {ext} times"})
    for p in ev["promises"]:
        if p.status == "open" and p.promised_for < now:
            issues.append({"code": "promise_mismatch", "detail": f"Promised '{p.promise_text[:80]}' for "
                                                                f"{p.promised_for.date()} but not kept"})
    started = _parse(oh.get("hold_started_at")) or lead.stage_changed_at
    if ext > int(cfg["oh_max_extensions"]) or (started and _days(now, started) > 60):
        issues.append({"code": "review_stage", "detail": "Hold is prolonged; review whether another stage fits"})
    return {"hold": oh, "issues": issues, "valid": not issues, "expected_followup_date": _iso(due)}


def analyse_oh(ev, cfg, now):
    mon = hold_monitor(ev, cfg, now)
    oh = mon["hold"]
    due = _parse(oh.get("expected_followup_date"))
    codes = {i["code"] for i in mon["issues"]}
    ev_list = [{"type": "hold_info", "quote": f"Reason: {oh.get('hold_reason')}; timeline: "
                                              f"{oh.get('learner_timeline')}; agreed next: {oh.get('agreed_next_action')}"}]
    if "review_stage" in codes:
        rec = _rec("escalate_to_manager", "Review this hold with a manager — prolonged or repeatedly extended",
                   "; ".join(i["detail"] for i in mon["issues"]), ev_list,
                   "Decide whether to keep on hold, re-engage, or move to another stage, with evidence.",
                   ["Stage decision", "Updated learner timeline"])
    elif "missing_hold_info" in codes or "unclear_hold_reason" in codes:
        rec = _rec("complete_hold_info", "Complete the On Hold information",
                   "; ".join(i["detail"] for i in mon["issues"] if i["code"] in ("missing_hold_info",
                                                                                "unclear_hold_reason")),
                   ev_list, "Record a clear reason, learner timeline, follow-up date and agreed next action.",
                   ["Hold reason", "Learner timeline", "Expected follow-up date", "Agreed next action"])
    elif due and due > now:
        rec = _rec("wait", f"Wait until the agreed follow-up date ({due.date()})",
                   "The learner agreed a follow-up date; contacting earlier would ignore the agreement.", ev_list,
                   f"On {due.date()}: {oh.get('agreed_next_action')}", ["Outcome of the agreed follow-up"])
    else:
        rec = _rec("follow_up_call", f"Follow up now as agreed: {oh.get('agreed_next_action') or 'agreed next action'}",
                   "The agreed follow-up date has passed" + (" with no recorded action." if "overdue_followup" in codes
                                                              else "."), ev_list,
                   f"Revisit: {oh.get('last_requirement') or oh.get('hold_reason')}",
                   ["Whether the hold reason is resolved", "Updated timeline", "Stage decision"])
    return {"hold_validity": mon}, rec


def classify_inactive(ev, cfg, now) -> dict:
    lead = ev["lead"]
    explicit = (lead.stage_details or {}).get("INACTIVE", {}).get("reason")
    cs = contact_stats(ev, lead, cfg, now)
    reasons = []
    overdue_tasks = [t for t in ev["tasks"] if t.status == "open" and t.due_at < now]
    broken = [p for p in ev["promises"] if p.status in ("open", "broken") and p.promised_for < now]
    if overdue_tasks or broken:
        reasons.append({"reason": "missed_ism_followup", "evidence": [f"{len(overdue_tasks)} overdue tasks",
                                                                      f"{len(broken)} unkept promises"]})
    price_obj = [f for f in open_facts(ev, "objection") if any(w in f.value.lower()
                                                               for w in ("expensive", "afford", "cost", "price", "fee"))]
    if price_obj:
        reasons.append({"reason": "pricing_concern", "evidence": [f.evidence_quote for f in price_obj[:3]]})
    timing = [f for f in open_facts(ev, "decision_timeline", "objection") if any(
        w in f.value.lower() for w in ("next month", "next year", "later", "no time", "busy", "after"))]
    if timing:
        reasons.append({"reason": "unsuitable_timing", "evidence": [f.evidence_quote for f in timing[:3]]})
    if open_facts(ev, "competitor", "enrolled_elsewhere"):
        reasons.append({"reason": "changed_course_interest",
                        "evidence": [f.evidence_quote for f in open_facts(ev, "competitor", "enrolled_elsewhere")[:3]]})
    if cs["attempts_since_last_connection"] >= 3 and not overdue_tasks:
        reasons.append({"reason": "unresponsive_learner",
                        "evidence": [f"{cs['attempts_since_last_connection']} attempts since last connection"]})
    if not reasons:
        reasons.append({"reason": explicit or "unknown", "evidence": ["Insufficient evidence to determine why "
                                                                      "engagement stopped"] if not explicit else
                        ["Reason recorded by ISM"]})
    return {"recorded_reason": explicit, "evidence_based_reasons": reasons, "contact": cs}


def analyse_inactive(ev, cfg, now):
    c = classify_inactive(ev, cfg, now)
    primary = c["evidence_based_reasons"][0]["reason"]
    plans = {
        "missed_ism_followup": ("re_engage", "Re-engage with an apology and the overdue follow-up",
                                "The ISM's own follow-up was missed; the learner may still be interested."),
        "pricing_concern": ("re_engage", "Re-engage on value and approved payment options (no new discount)",
                            "Engagement stopped after a pricing concern."),
        "unsuitable_timing": ("wait", "Re-engage at the learner's stated time",
                              "The learner indicated timing was the issue."),
        "changed_course_interest": ("re_engage", "Re-discover current interest before pitching",
                                    "Evidence suggests interest changed or alternatives were considered."),
        "unresponsive_learner": ("switch_channel", "One respectful message on an untried channel; then pause",
                                 "Multiple attempts went unanswered."),
    }
    code, title, why = plans.get(primary, ("re_engage", "Re-engagement discovery touch",
                                           "Reason for inactivity is not evidenced; avoid assumptions."))
    return {"inactivity": c}, _rec(code, title, why, [{"type": "reason", "quote": "; ".join(map(str, r["evidence"]))}
                                                      for r in c["evidence_based_reasons"]],
                                   "Restart a relevant conversation without generic messaging.",
                                   ["Current interest", "Reason engagement stopped", "Preferred timing"])


def analyse_not_interested(ev, cfg, now):
    lead = ev["lead"]
    ni = (lead.stage_details or {}).get("NOT_INTERESTED", {})
    reason = ni.get("reason")
    evidence = [_fact_ev(f) for f in open_facts(ev, "no_contact_request", "enrolled_elsewhere", "objection")[:4]]
    if not reason:
        if open_facts(ev, "no_contact_request"):
            reason = "explicit_no_contact"
        elif open_facts(ev, "enrolled_elsewhere"):
            reason = "enrolled_elsewhere"
    insights = {"recorded_reason": ni.get("reason"), "evidence_reason": reason, "evidence": evidence}
    if lead.no_contact or reason == "explicit_no_contact":
        return insights, _rec("respect_no_contact", "Do not contact — learner asked not to be contacted",
                              "Explicit rejection/no-contact instruction must be respected.", evidence,
                              "No outreach. Keep the record for history only.", [])
    return insights, _rec("no_action", "No outreach — respect the learner's decision",
                          f"Not Interested reason: {reason or 'not recorded'}. LeadLens never auto-initiates "
                          "persuasion; any future reactivation must be triggered by a genuine new signal.", evidence,
                          "Record the reason accurately for reporting.",
                          ["Confirmed Not Interested reason"] if not ni.get("reason") else [])


def analyse_converted(ev, cfg, now):
    lead = ev["lead"]
    cv = (lead.stage_details or {}).get("CONVERTED", {})
    issues = [i for i in cv.get("service_issues", []) if isinstance(i, dict) and i.get("status", "open") == "open"]
    sat = str(cv.get("satisfaction") or "").lower()
    journey = {k: cv.get(k) for k in ("purchased_sku", "enrolment_date", "course_start", "course_completion",
                                      "learning_progress", "exam_status", "satisfaction", "next_certification_interest",
                                      "referral_eligible")}
    journey["purchased_sku"] = journey["purchased_sku"] or lead.sku
    journey["missing"] = [k for k, v in journey.items() if v in (None, "", [])]
    insights = {"journey": journey, "open_service_issues": issues}
    if issues:
        return insights, _rec("resolve_service_issue", "Resolve the open service issue first",
                              f"{len(issues)} unresolved service issue(s); no sales outreach until resolved.",
                              [{"type": "service_issue", "quote": i.get("description")} for i in issues],
                              "Restore learner satisfaction.", ["Resolution", "Satisfaction after resolution"])
    if cv.get("next_certification_interest") and sat not in ("low", "poor", "dissatisfied", "negative"):
        return insights, _rec("explore_next_certification", "Explore the learner's stated next-certification interest",
                              "The learner expressed interest in a next certification and no service issues are open.",
                              [{"type": "converted", "quote": str(cv.get("next_certification_interest"))}],
                              "Understand fit and timing; recommend only if it adds value for the learner.",
                              ["Fit", "Timing", "Learner goal"])
    return insights, _rec("no_action", "No sales action — support the learning journey",
                          "Converted learners are not automatic cross-sell targets without evidence of interest.",
                          [], "Keep journey data current.", journey["missing"][:4])


def analyse_reactivated(ev, cfg, now, ai: bool):
    lead = ev["lead"]
    key = "AI_REACTIVATED" if ai else "REACTIVATED"
    rd = (lead.stage_details or {}).get(key, {})
    prior_quotes = [{"id": q.id, "amount": str(q.amount), "currency": q.currency, "status": q.status,
                     "created_at": _iso(q.created_at), "note": "Historical — must be reconfirmed"} for q in ev["quotes"]]
    since = _parse(rd.get("reactivated_at"))
    inbound_after = [c for c in ev["conversations"] if since and c.occurred_at and c.occurred_at >= since
                     and c.is_connected]
    history = {
        "original_enquiry": {"date": _iso(lead.enquiry_date), "source": lead.source, "course": lead.course_interest},
        "previous_objections": [_fact_ev(f) for f in open_facts(ev, "objection")][:5],
        "previous_inactivity_reason": (lead.stage_details or {}).get("INACTIVE", {}).get("reason"),
        "previous_not_interested_reason": (lead.stage_details or {}).get("NOT_INTERESTED", {}).get("reason"),
        "previous_commercials": prior_quotes,
        "trigger": rd.get("trigger") if not ai else {"source": rd.get("ai_trigger_source"),
                                                     "detail": rd.get("ai_trigger_detail"), "ai_generated": True},
        "previous_stage": rd.get("previous_stage"),
        "learner_response_since_reactivation": len(inbound_after),
        "outcome": rd.get("outcome", "pending"),
    }
    insights = {"reactivation": history, "learner_interest_confirmed": bool(inbound_after) if ai else None}
    must = ["Current needs and goals", "Course suitability", "Eligibility", "Current pricing (old quotes are historical)",
            "Readiness and timeline"]
    if ai and not inbound_after:
        return insights, _rec("rediscovery_call", "Soft discovery touch — AI trigger is not proof of interest",
                              f"AI-generated reactivation trigger ({rd.get('ai_trigger_source')}); the learner has not "
                              "yet responded. Treat interest as unconfirmed.",
                              [{"type": "ai_trigger", "quote": rd.get("ai_trigger_detail")}],
                              "Find out whether there is genuine current interest.", must, history=[history["trigger"]])
    return insights, _rec("rediscovery_call", "Rediscovery call — reconfirm needs before any pitch",
                          "Reactivated lead: treat as a new discovery informed by previous history.",
                          [_fact_ev(f) for f in open_facts(ev, "objection")[:3]],
                          "Reconfirm needs, goals, suitability, eligibility, pricing and readiness.", must,
                          history=[history["original_enquiry"]])


STAGE_ANALYSERS = {
    Stage.NEW.value: analyse_new, Stage.ATC.value: analyse_atc, Stage.IC.value: analyse_ic, Stage.OH.value: analyse_oh,
    Stage.INACTIVE.value: analyse_inactive, Stage.NOT_INTERESTED.value: analyse_not_interested,
    Stage.CONVERTED.value: analyse_converted,
    Stage.REACTIVATED.value: lambda ev, cfg, now: analyse_reactivated(ev, cfg, now, False),
    Stage.AI_REACTIVATED.value: lambda ev, cfg, now: analyse_reactivated(ev, cfg, now, True),
}


# ---------------------------------------------------------------- call prep
def call_prep(ev: dict, rec: dict, stage_insights: dict, now: datetime) -> dict:
    lead = ev["lead"]
    F = lambda *t: open_facts(ev, *t)  # noqa: E731
    convs = ev["conversations"]
    meaningful = next((c for c in convs if c.is_connected or c.transcript_status in ("AVAILABLE", "PARTIAL",
                                                                                     "SUMMARY_ONLY")), None)
    snippet = None
    if meaningful:
        s = next((x for x in ev["summaries"] if x.conversation_id == meaningful.id), None)
        t = next((x for x in ev["transcripts"] if x.conversation_id == meaningful.id), None)
        snippet = (s.summary if s else t.content[:400] if t else None)
    last_ts = meaningful.occurred_at if meaningful and meaningful.occurred_at else None
    changes = []
    if last_ts:
        changes += [f"{h.field}: {h.old_value} → {h.new_value}" for h in ev["field_history"] if h.changed_at > last_ts]
        changes += [f"Stage {s.from_stage} → {s.to_stage}" for s in ev["stages"] if s.changed_at > last_ts]
        changes += [f"New {f.fact_type}: {f.value[:80]}" for f in ev["facts"] if f.created_at > last_ts and
                    (f.conversation_id is None or f.conversation_id != meaningful.id)]
    delivered = [f for f in ev["facts"] if f.fact_type in ("curriculum_interest", "batch_requirement",
                                                           "duration_requirement", "exam_requirement", "payment_plan",
                                                           "eligibility") and
                 (f.evidence_quote or "").lower().startswith(("agent", "ism", "advisor"))]
    quotes = [{"id": q.id, "sku": q.sku, "amount": str(q.amount), "currency": q.currency,
               "discount_pct": str(q.discount_pct) if q.discount_pct is not None else None, "status": q.status,
               "valid_until": _iso(q.valid_until)} for q in ev["quotes"] if q.status != "superseded"]
    brief = {
        "learner_background": [f.value for f in F("background")] or None,
        "learner_objective": [f.value for f in F("goal")] or None,
        "course_and_requirements": {"course": lead.course_interest, "sku": lead.sku,
                                    "requirements": [f.value for f in F("eligibility", "exam_requirement",
                                                                        "batch_requirement", "duration_requirement",
                                                                        "curriculum_interest")]},
        "last_meaningful_conversation": ({**_conv_ev(meaningful), "summary_or_excerpt": snippet}
                                         if meaningful else None),
        "main_concern": (F("objection")[-1].value if F("objection") else None),
        "commercials": {"quotes": quotes, "price_mentions": [f.value for f in F("price_discussed")],
                        "discounts_discussed": [f.value for f in F("discount_discussed")],
                        "payment_plans_discussed": [f.value for f in F("payment_plan")]},
        "promises_already_made": [f.value for f in F("promise_by_ism")] +
                                 [p.promise_text for p in ev["promises"] if p.status == "open"],
        "outstanding_questions": [f.value for f in F("question")],
        "changes_since_last_interaction": changes or (["No changes recorded since the last interaction"]
                                                      if meaningful else None),
        "do_not_repeat": [f.value for f in delivered] or
                         (["Avoid re-pitching topics covered in previous conversations"] if meaningful else []),
        "call_objective": rec["goal"],
        "suggested_approach": rec["title"],
        "desired_outcome": rec["goal"],
        "information_to_capture": rec["capture_next"],
    }
    missing = [k for k, v in brief.items() if v in (None, [], {})]
    if brief["course_and_requirements"]["course"] is None:
        missing.append("course")
    if not any(c.transcript_status in ("AVAILABLE", "PARTIAL") for c in convs):
        missing.append("transcripts (brief built without reading any conversation)")
    brief["missing_information"] = missing
    return brief


# ---------------------------------------------------------------- orchestration
def analyse(db: Session, lead: Lead, cfg: dict, *, persist: bool = True, user: User | None = None,
            now: datetime | None = None) -> dict:
    now = now or utcnow()
    ev = gather(db, lead)
    fresh = freshness(ev, cfg, now)
    checks = protection_checks(ev, cfg, now)
    status = overall_status(checks)
    conf, completeness, limitations = confidence(ev, checks, fresh)
    insights, rec = STAGE_ANALYSERS[lead.stage](ev, cfg, now)
    blocked_contact = any(c["code"] == "no_contact" and c["status"] == "BLOCKED" for c in checks)
    if blocked_contact and rec["action_code"] in CONTACT_ACTIONS | {"wait", "follow_up_call"}:
        nc = next(c for c in checks if c["code"] == "no_contact")
        rec = _rec("respect_no_contact", "Respect the no-contact instruction — do not contact", nc["message"],
                   nc["evidence"], "No outreach until the instruction is lifted by the learner (recorded by Admin).", [],
                   requires_approval=nc["requires_approval"])
    if rec["action_code"] in ("call_now", "follow_up_call", "fulfil_promise", "resolve_concern", "answer_question",
                              "confirm_decision", "clarify_eligibility", "rediscovery_call"):
        win = calling_window(lead.country, now, cfg)
        if not win["within_hours"]:
            rec["title"] += f" (at next calling window {win['next_window_start'][:16]})"
            rec["calling_window"] = win
    commercial_block = any(c["code"] == "quote_conflict" for c in checks)
    if commercial_block:
        rec.setdefault("guardrails", []).append("Do not quote any price until the conflict is resolved.")
    rec["requires_approval"] = rec["requires_approval"] or any(c["requires_approval"] and c["status"] != "VERIFIED"
                                                               for c in checks if c["code"] in
                                                               ("quote_conflict", "commercial_commitment"))
    rec["decision_status"] = status
    rec["confidence"] = conf
    prep = call_prep(ev, rec, insights, now)
    provider = get_provider(cfg.get("ai_provider", "rule_based"))
    texts = [t.content for t in ev["transcripts"]] + [s.summary for s in ev["summaries"]]
    narrative = provider.narrative(texts, "What does the learner want and what is unresolved?") if texts else \
        {"provider": provider.name, "claims": []}
    result = {
        "lead_id": lead.id, "stage": lead.stage, "analysed_at": now.isoformat(), "engine_version": ENGINE_VERSION,
        "provider": provider.name, "decision_status": status, "confidence": conf,
        "evidence_completeness": completeness, "limitations": limitations, "checks": checks,
        "freshness": fresh, "stage_insights": insights, "next_best_action": rec, "call_prep": prep,
        "narrative": narrative,
        "labels": {"imported_facts": "Salesforce report data", "calculated": "Rule calculations",
                   "ai_assessment": "Machine assessment — confirm before acting"},
    }
    if persist:
        a = AiAnalysis(lead_id=lead.id, provider=provider.name, engine_version=ENGINE_VERSION, stage=lead.stage,
                       decision_status=status, confidence=conf, evidence_completeness=completeness,
                       limitations=limitations, checks=checks, output=_jsonsafe(result), analysed_at=now,
                       requested_by_id=user.id if user else None)
        db.add(a)
        db.flush()
        for old in db.scalars(select(Recommendation).where(Recommendation.lead_id == lead.id,
                                                           Recommendation.status == "open")):
            old.status = "superseded"
        r = Recommendation(lead_id=lead.id, analysis_id=a.id, action_code=rec["action_code"], title=rec["title"][:255],
                           why=rec["why"], evidence=_jsonsafe(rec["evidence"]),
                           relevant_history=_jsonsafe(rec["relevant_history"]), goal=rec["goal"],
                           capture_next=rec["capture_next"], decision_status=status,
                           requires_approval=rec["requires_approval"])
        db.add(r)
        db.flush()
        result["analysis_id"], result["recommendation_id"] = a.id, r.id
        add_event(db, lead, "ai_analysis", f"AI analysis ({status}, confidence {conf:.0%}): {rec['title'][:120]}",
                  actor_label="LeadLens intelligence engine", source="ai", occurred_at=now,
                  ref_table="ai_analyses", ref_id=a.id)
    return result


def _jsonsafe(o):
    if isinstance(o, dict):
        return {k: _jsonsafe(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_jsonsafe(v) for v in o]
    if isinstance(o, datetime):
        return o.isoformat()
    if isinstance(o, Decimal):
        return str(o)
    return o


def latest_recommendation_counts(db: Session) -> dict:
    rows = db.execute(select(Recommendation.status, func.count()).group_by(Recommendation.status)).all()
    return {s: n for s, n in rows}
