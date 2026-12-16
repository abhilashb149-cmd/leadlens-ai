"""Lead lifecycle: stage transitions, assignment/handover, field history, contact attempts, timeline."""
from __future__ import annotations

from datetime import datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import utcnow
from ..models import (CommercialQuote, Conversation, FollowUpPromise, FollowUpTask, Lead, LeadAssignment,
                      LeadFact, LeadFieldHistory, LeadStageHistory, LeadTimelineEvent, Notification,
                      Recommendation, Role, Stage, User)

NI_REASONS = {"course_rejection", "price", "timing", "enrolled_elsewhere", "goal_abandoned",
              "explicit_no_contact", "other"}
INACTIVE_REASONS = {"unresponsive_learner", "missed_ism_followup", "pricing_concern", "changed_course_interest",
                    "unsuitable_timing", "no_purchase_intent", "other", "unknown"}
OH_REQUIRED = ("hold_reason", "learner_timeline", "expected_followup_date", "agreed_next_action")
CONTACT_OUTCOMES = {"connected", "no_answer", "busy", "voicemail", "invalid_number", "wrong_number",
                    "call_back_requested", "do_not_call", "email_sent", "email_replied", "whatsapp_sent",
                    "whatsapp_read", "whatsapp_replied", "other"}
CONNECTED_OUTCOMES = {"connected", "call_back_requested", "email_replied", "whatsapp_replied"}


def bad(msg: str, code: int = 422):
    raise HTTPException(code, msg)


def add_event(db: Session, lead: Lead, event_type: str, summary: str, *, actor: User | None = None,
              actor_label: str | None = None, source: str = "manual", occurred_at: datetime | None = None,
              data: dict | None = None, ref_table: str | None = None, ref_id: int | None = None):
    ev = LeadTimelineEvent(lead_id=lead.id, event_type=event_type, summary=summary,
                           actor_id=actor.id if actor else None,
                           actor_label=actor_label or (f"{actor.full_name} ({actor.role})" if actor else "System"),
                           source=source, occurred_at=occurred_at or utcnow(), data=data or {},
                           ref_table=ref_table, ref_id=ref_id)
    db.add(ev)
    return ev


def _s(v):
    if v is None:
        return None
    return v.isoformat() if isinstance(v, datetime) else str(v)


TRACKED_FIELDS = ("name", "email", "phone", "country", "cluster", "enquiry_date", "source", "course_interest",
                  "sku", "last_activity_at", "enrolment_status", "preferred_channel", "preferred_contact_time",
                  "phone_invalid")


def apply_field_changes(db: Session, lead: Lead, changes: dict, *, source: str, actor: User | None = None,
                        batch_id: int | None = None, occurred_at: datetime | None = None) -> list[str]:
    """Update only changed fields; keep every old value in lead_field_history."""
    changed = []
    for f, new in changes.items():
        if f not in TRACKED_FIELDS:
            continue
        old = getattr(lead, f)
        if _s(old) == _s(new):
            continue
        db.add(LeadFieldHistory(lead_id=lead.id, field=f, old_value=_s(old), new_value=_s(new), source=source,
                                batch_id=batch_id, changed_by_id=actor.id if actor else None))
        setattr(lead, f, new)
        changed.append(f)
    if changed and lead.id:
        add_event(db, lead, "fields_updated", f"Updated: {', '.join(changed)}", actor=actor,
                  actor_label=None if actor else "Salesforce import", source=source, occurred_at=occurred_at,
                  data={"fields": changed, "batch_id": batch_id})
    return changed


def _validate_stage_details(lead: Lead, to: Stage, details: dict, actor: User | None, source: str) -> dict:
    d = dict(details or {})
    if to == Stage.OH and source == "manual":
        missing = [k for k in OH_REQUIRED if not str(d.get(k) or "").strip()]
        if missing:
            bad(f"On Hold requires: {', '.join(missing)}")
        try:
            datetime.fromisoformat(str(d["expected_followup_date"]))
        except ValueError:
            bad("expected_followup_date must be an ISO date")
        d.setdefault("extensions", 0)
        d.setdefault("hold_started_at", utcnow().isoformat())
    if to == Stage.NOT_INTERESTED and source == "manual":
        if d.get("reason") not in NI_REASONS:
            bad(f"Not Interested requires reason in {sorted(NI_REASONS)}")
    if to == Stage.INACTIVE and d.get("reason") and d["reason"] not in INACTIVE_REASONS:
        bad(f"Inactive reason must be one of {sorted(INACTIVE_REASONS)}")
    if to in (Stage.REACTIVATED, Stage.AI_REACTIVATED):
        if lead.no_contact:
            # Never reactivate against an explicit no-contact instruction. Only a learner-initiated
            # inbound contact, recorded by the Admin, can lift it (via the no-contact endpoint).
            bad("Lead has an explicit no-contact instruction; reactivation is blocked", 409)
        if to == Stage.REACTIVATED and source == "manual" and not str(d.get("trigger") or "").strip():
            bad("Reactivated requires a reactivation trigger")
        if to == Stage.AI_REACTIVATED:
            if not str(d.get("ai_trigger_source") or "").strip() or not str(d.get("ai_trigger_detail") or "").strip():
                bad("AI Reactivated requires ai_trigger_source and ai_trigger_detail")
            d["learner_interest_confirmed"] = False  # an AI trigger is never proof of interest
        d["previous_stage"] = lead.stage
        d["reactivated_at"] = utcnow().isoformat()
        d.setdefault("outcome", "pending")
    return d


def change_stage(db: Session, lead: Lead, to_stage: str, *, actor: User | None, reason: str | None = None,
                 details: dict | None = None, source: str = "manual", batch_id: int | None = None,
                 occurred_at: datetime | None = None) -> LeadStageHistory | None:
    try:
        to = Stage(to_stage)
    except ValueError:
        bad(f"Unknown stage {to_stage}")
    if lead.stage == to.value and source != "manual":
        return None
    if source == "manual" and actor and actor.role != Role.admin.value:
        if to == Stage.NEW:
            bad("Only Admin can move a lead back to New", 403)
        if lead.stage == Stage.CONVERTED.value:
            bad("Only Admin can change the stage of a Converted lead", 403)
    d = _validate_stage_details(lead, to, details or {}, actor, source)
    prev = lead.stage
    when = occurred_at or utcnow()
    h = LeadStageHistory(lead_id=lead.id, from_stage=prev, to_stage=to.value, reason=reason, details=d,
                         source=source, changed_by_id=actor.id if actor else None, batch_id=batch_id,
                         changed_at=when)
    db.add(h)
    sd = dict(lead.stage_details or {})
    if d:
        sd[to.value] = d
    if to == Stage.NOT_INTERESTED and d.get("reason") == "explicit_no_contact":
        lead.no_contact = True
        lead.no_contact_reason = d.get("note") or "Learner explicitly requested no contact"
    if prev in (Stage.REACTIVATED.value, Stage.AI_REACTIVATED.value) and prev in sd:
        sd[prev] = {**sd[prev], "outcome": f"moved_to_{to.value}", "outcome_at": when.isoformat()}
    lead.stage_details = sd
    lead.stage = to.value
    lead.stage_changed_at = when
    add_event(db, lead, "stage_changed", f"Stage {prev} → {to.value}" + (f": {reason}" if reason else ""),
              actor=actor, actor_label=None if actor else "Salesforce import", source=source,
              occurred_at=when, data={"from": prev, "to": to.value, "details": d})
    return h


def extend_hold(db: Session, lead: Lead, new_date: str, reason: str, actor: User):
    if lead.stage != Stage.OH.value:
        bad("Lead is not On Hold")
    try:
        datetime.fromisoformat(new_date)
    except ValueError:
        bad("new follow-up date must be ISO format")
    if not reason.strip():
        bad("Extension reason required")
    sd = dict(lead.stage_details or {})
    hold = dict(sd.get(Stage.OH.value, {}))
    history = list(hold.get("extension_history", []))
    history.append({"from": hold.get("expected_followup_date"), "to": new_date, "reason": reason,
                    "by": actor.id, "at": utcnow().isoformat()})
    hold.update(expected_followup_date=new_date, extensions=int(hold.get("extensions", 0)) + 1,
                extension_history=history)
    sd[Stage.OH.value] = hold
    lead.stage_details = sd
    add_event(db, lead, "hold_extended", f"Hold extended to {new_date}: {reason}", actor=actor,
              data={"extensions": hold["extensions"]})


def build_handover(db: Session, lead: Lead) -> dict:
    promises = db.scalars(select(FollowUpPromise).where(FollowUpPromise.lead_id == lead.id,
                                                        FollowUpPromise.status == "open")).all()
    tasks = db.scalars(select(FollowUpTask).where(FollowUpTask.lead_id == lead.id,
                                                  FollowUpTask.status == "open")).all()
    quotes = db.scalars(select(CommercialQuote).where(CommercialQuote.lead_id == lead.id,
                                                      CommercialQuote.status.in_(["approved", "pending_approval",
                                                                                  "discussed"]))).all()
    concerns = db.scalars(select(LeadFact).where(LeadFact.lead_id == lead.id, LeadFact.status == "open",
                                                 LeadFact.fact_type.in_(["objection", "concern", "question",
                                                                         "promise_by_ism"]))).all()
    rec = db.scalars(select(Recommendation).where(Recommendation.lead_id == lead.id,
                                                  Recommendation.status == "open")
                     .order_by(Recommendation.id.desc())).first()
    conv_count = db.query(Conversation).filter(Conversation.lead_id == lead.id).count()
    return {
        "stage": lead.stage, "conversations_on_record": conv_count,
        "open_promises": [{"id": p.id, "text": p.promise_text, "promised_for": _s(p.promised_for)} for p in promises],
        "open_tasks": [{"id": t.id, "title": t.title, "due_at": _s(t.due_at)} for t in tasks],
        "offers": [{"id": q.id, "sku": q.sku, "amount": str(q.amount), "currency": q.currency,
                    "discount_pct": _s(q.discount_pct), "status": q.status} for q in quotes],
        "open_concerns": [{"id": f.id, "type": f.fact_type, "value": f.value} for f in concerns],
        "recommended_next_action": ({"title": rec.title, "why": rec.why} if rec else None),
        "no_contact": lead.no_contact,
    }


def assign_lead(db: Session, lead: Lead, to_user: User | None, *, actor: User | None, reason: str | None = None,
                source: str = "manual", batch_id: int | None = None, occurred_at: datetime | None = None):
    if to_user is not None and (to_user.role != Role.ism.value or not to_user.is_active):
        bad("Leads can only be assigned to an active ISM")
    if to_user and lead.owner_id == to_user.id:
        return None
    when = occurred_at or utcnow()
    handover = build_handover(db, lead) if lead.id and lead.owner_id else {}  # nothing to hand over on first assignment
    a = LeadAssignment(lead_id=lead.id, from_user_id=lead.owner_id, to_user_id=to_user.id if to_user else None,
                       assigned_at=when, assigned_by_id=actor.id if actor else None, reason=reason,
                       handover=handover, source=source, batch_id=batch_id)
    db.add(a)
    prev_owner = lead.owner_id
    lead.owner_id = to_user.id if to_user else None
    lead.assigned_at = when
    if lead.stage == Stage.NEW.value and lead.first_attempt_at is None:
        lead.tat_breached = False  # TAT restarts for the newly responsible ISM
    kind = "reassigned" if prev_owner else "assigned"
    add_event(db, lead, kind, f"Lead {kind} to {to_user.full_name if to_user else 'nobody'}"
              + (f": {reason}" if reason else ""), actor=actor,
              actor_label=None if actor else "Salesforce import", source=source, occurred_at=when,
              data={"from_user_id": prev_owner, "to_user_id": lead.owner_id, "handover": handover})
    if to_user:
        db.flush()
        notify(db, to_user.id, lead.id, "lead_assigned",
               f"{lead.name} assigned to you" + (" with handover notes" if prev_owner else ""),
               f"assign:{a.id or id(a)}:{lead.id}:{when.isoformat()}")
    return a


def notify(db: Session, user_id: int, lead_id: int | None, kind: str, message: str, dedupe_key: str):
    if db.scalar(select(Notification.id).where(Notification.dedupe_key == dedupe_key)):
        return
    db.add(Notification(user_id=user_id, lead_id=lead_id, kind=kind, message=message, dedupe_key=dedupe_key))
    db.flush()  # session has autoflush off; make the dedupe key visible to the next check


def record_contact_attempt(db: Session, lead: Lead, *, actor: User | None, channel: str, outcome: str,
                           occurred_at: datetime | None = None, duration_seconds: int | None = None,
                           notes: str | None = None, source: str = "manual") -> Conversation:
    if outcome not in CONTACT_OUTCOMES:
        bad(f"outcome must be one of {sorted(CONTACT_OUTCOMES)}")
    if channel not in {"call", "email", "whatsapp", "sms", "other"}:
        bad("Invalid channel")
    when = occurred_at or utcnow()
    connected = outcome in CONNECTED_OUTCOMES or (channel == "call" and outcome == "connected")
    conv = Conversation(lead_id=lead.id, channel=channel, direction="outbound", occurred_at=when,
                        duration_seconds=duration_seconds, outcome=outcome, is_attempt=True,
                        is_connected=connected, ism_id=actor.id if actor else None, notes=notes,
                        transcript_status="RECORD_ONLY")
    db.add(conv)
    db.flush()
    update_contact_markers(lead, when, connected, outcome)
    if outcome == "do_not_call":
        lead.no_contact = True
        lead.no_contact_reason = notes or "Learner asked not to be called"
    add_event(db, lead, "contact_attempt",
              f"{channel.title()} attempt: {outcome}" + (" (connected)" if connected else ""),
              actor=actor, source=source, occurred_at=when, ref_table="conversations", ref_id=conv.id,
              data={"channel": channel, "outcome": outcome, "connected": connected, "notes": notes})
    return conv


def update_contact_markers(lead: Lead, when: datetime, connected: bool, outcome: str | None):
    if lead.first_attempt_at is None or when < lead.first_attempt_at:
        lead.first_attempt_at = when
    if connected and (lead.first_connected_at is None or when < lead.first_connected_at):
        lead.first_connected_at = when
    if lead.last_activity_at is None or when > lead.last_activity_at:
        lead.last_activity_at = when
    if outcome in ("invalid_number", "wrong_number"):
        lead.phone_invalid = True


def tat_status(lead: Lead, cfg: dict, now: datetime | None = None) -> dict:
    now = now or utcnow()
    if not lead.assigned_at:
        return {"state": "unassigned"}
    deadline = lead.assigned_at + timedelta(minutes=int(cfg["new_tat_minutes"]))
    if lead.first_attempt_at and lead.first_attempt_at >= lead.assigned_at - timedelta(minutes=1):
        met = lead.first_attempt_at <= deadline
        return {"state": "met" if met else "breached_then_attempted", "deadline": deadline.isoformat(),
                "first_attempt_at": lead.first_attempt_at.isoformat(),
                "minutes_to_first_attempt": round((lead.first_attempt_at - lead.assigned_at).total_seconds() / 60, 1)}
    if lead.stage != Stage.NEW.value:
        return {"state": "not_applicable"}
    remaining = (deadline - now).total_seconds() / 60
    if remaining < 0:
        state = "breached"
    elif remaining <= int(cfg["tat_warning_minutes"]):
        state = "due_soon"
    else:
        state = "pending"
    return {"state": state, "deadline": deadline.isoformat(), "minutes_remaining": round(remaining, 1)}


def scan_tat_breaches(db: Session, cfg: dict, now: datetime | None = None) -> int:
    """Flag and escalate first-attempt TAT breaches (notifies owner + Admin, deduplicated)."""
    now = now or utcnow()
    admin = db.scalar(select(User).where(User.role == Role.admin.value))
    count = 0
    for lead in db.scalars(select(Lead).where(Lead.stage == Stage.NEW.value, Lead.first_attempt_at.is_(None),
                                              Lead.assigned_at.is_not(None))):
        st = tat_status(lead, cfg, now)
        if st["state"] != "breached":
            continue
        if not lead.tat_breached:
            lead.tat_breached = True
            add_event(db, lead, "tat_breached", "First-attempt TAT breached", actor_label="TAT monitor",
                      source="system", data=st)
        key = f"tat:{lead.id}:{lead.assigned_at.isoformat()}"
        if lead.owner_id:
            notify(db, lead.owner_id, lead.id, "tat_breach", f"First-attempt TAT breached for {lead.name}", key + ":o")
        if admin:
            notify(db, admin.id, lead.id, "tat_escalation", f"Escalation: TAT breached for {lead.name}", key + ":a")
        count += 1
    return count
