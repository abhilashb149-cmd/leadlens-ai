"""Lead profiles, stages, assignment, timeline, contact attempts, conversations, facts, quotes, catalog."""
from __future__ import annotations

import re
from datetime import datetime

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db, utcnow
from ..models import (STAGE_LABELS, CommercialQuote, Conversation, ConversationSource, ConversationSummary,
                      CourseCatalog, Lead, LeadAssignment, LeadFact, LeadFieldHistory, LeadStageHistory,
                      LeadTimelineEvent, Role, Stage, Transcript, TranscriptStatus, User)
from ..schemas import (Assign, Attempt, ConversationCreate, ConvertedUpdate, CourseIn, FactCreate, FactUpdate,
                       HoldExtend, LeadCreate, LeadUpdate, NoContact, Note, QuoteCreate, QuoteDecision,
                       RetrievalStatus, StageChange, TextIn)
from ..security import current_user, get_lead_for_user, is_admin, lead_scope, require_admin
from ..services import leads as svc
from ..services.app_config import get_config
from ..services.conversations import add_summary, add_transcript, mark_retrieval, store_facts
from ..services.sf_url import SalesforceUrlError, normalise

router = APIRouter(prefix="/api")


def lead_out(l: Lead, cfg: dict, owner_name: str | None = None) -> dict:
    return {"id": l.id, "lead_uid": l.lead_uid, "sf_lead_id": l.sf_lead_id, "name": l.name, "email": l.email,
            "phone": l.phone, "country": l.country, "cluster": l.cluster, "owner_id": l.owner_id,
            "owner_name": owner_name, "stage": l.stage, "stage_label": STAGE_LABELS[Stage(l.stage)],
            "stage_changed_at": l.stage_changed_at.isoformat(), "assigned_at": _i(l.assigned_at),
            "enquiry_date": _i(l.enquiry_date), "source": l.source, "course_interest": l.course_interest, "sku": l.sku,
            "last_activity_at": _i(l.last_activity_at), "enrolment_status": l.enrolment_status,
            "first_attempt_at": _i(l.first_attempt_at), "first_connected_at": _i(l.first_connected_at),
            "no_contact": l.no_contact, "no_contact_reason": l.no_contact_reason,
            "no_contact_until": _i(l.no_contact_until), "phone_invalid": l.phone_invalid,
            "preferred_channel": l.preferred_channel, "preferred_contact_time": l.preferred_contact_time,
            "stage_details": l.stage_details, "learner_profile": l.learner_profile, "data_as_of": _i(l.data_as_of),
            "tat": svc.tat_status(l, cfg) if l.stage == Stage.NEW.value else None,
            "days_in_stage": round((utcnow() - l.stage_changed_at).total_seconds() / 86400, 1)}


def _i(d):
    return d.isoformat() if d else None


@router.get("/stages")
def stages():
    return [{"code": s.value, "label": STAGE_LABELS[s]} for s in Stage]


@router.get("/leads")
def list_leads(stage: str | None = None, q: str | None = Query(None, max_length=100), owner_id: int | None = None,
               country: str | None = None, cluster: str | None = None, page: int = 1, page_size: int = 50,
               user: User = Depends(current_user), db: Session = Depends(get_db)):
    stmt = lead_scope(select(Lead), user)
    if stage:
        stmt = stmt.where(Lead.stage == stage)
    if owner_id and is_admin(user):
        stmt = stmt.where(Lead.owner_id == owner_id)
    if country:
        stmt = stmt.where(Lead.country == country)
    if cluster:
        stmt = stmt.where(Lead.cluster == cluster)
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(or_(Lead.name.ilike(like), Lead.email.ilike(like), Lead.phone.ilike(like),
                              Lead.sf_lead_id.ilike(like)))
    total = db.scalar(select(func.count()).select_from(stmt.subquery()))
    page_size = max(1, min(page_size, 200))
    rows = db.scalars(stmt.order_by(Lead.stage_changed_at.desc()).offset((max(page, 1) - 1) * page_size)
                      .limit(page_size)).all()
    cfg = get_config(db)
    names = {u.id: u.full_name for u in db.scalars(select(User))}
    return {"total": total, "page": page, "items": [lead_out(l, cfg, names.get(l.owner_id)) for l in rows]}


@router.get("/leads/summary")
def stage_summary(user: User = Depends(current_user), db: Session = Depends(get_db)):
    cfg = get_config(db)
    counts = dict(db.execute(lead_scope(select(Lead.stage, func.count()), user).group_by(Lead.stage)).all())
    new_leads = db.scalars(lead_scope(select(Lead).where(Lead.stage == Stage.NEW.value), user)).all()
    tat = [{"lead_id": l.id, "name": l.name, **svc.tat_status(l, cfg)} for l in new_leads]
    return {"stages": [{"code": s.value, "label": STAGE_LABELS[s], "count": counts.get(s.value, 0)} for s in Stage],
            "tat_alerts": [t for t in tat if t.get("state") in ("breached", "due_soon")],
            "tat_upcoming": [t for t in tat if t.get("state") == "pending"]}


@router.post("/leads", status_code=201)
def create_lead(body: LeadCreate, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    if body.sf_lead_id and db.scalar(select(Lead.id).where(Lead.sf_lead_id == body.sf_lead_id)):
        raise HTTPException(409, "Lead with this Salesforce ID already exists")
    dup = []
    if body.email:
        dup.append(Lead.email == body.email.lower())
    if body.phone:
        dup.append(Lead.phone == body.phone)
    if dup and db.scalar(select(Lead.id).where(or_(*dup))):
        raise HTTPException(409, "A lead with this email/phone already exists (duplicate profile prevented)")
    data = body.model_dump(exclude={"owner_id"})
    if data.get("email"):
        data["email"] = data["email"].lower()
    lead = Lead(**data, stage_details={}, learner_profile={})
    db.add(lead)
    db.flush()
    db.add(LeadStageHistory(lead_id=lead.id, to_stage=lead.stage, source="manual", changed_by_id=admin.id,
                            reason="Created manually"))
    svc.add_event(db, lead, "lead_created", "Lead created manually", actor=admin)
    if body.owner_id:
        svc.assign_lead(db, lead, db.get(User, body.owner_id), actor=admin, reason="Initial assignment")
    audit(db, admin.id, "lead_created", "lead", lead.id)
    db.commit()
    return lead_out(lead, get_config(db))


@router.get("/leads/{lead_id}")
def get_lead(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    owner = db.get(User, lead.owner_id) if lead.owner_id else None
    out = lead_out(lead, get_config(db), owner.full_name if owner else None)
    out["assignments"] = [{"from_user_id": a.from_user_id, "to_user_id": a.to_user_id, "at": a.assigned_at.isoformat(),
                           "reason": a.reason, "source": a.source, "handover": a.handover}
                          for a in db.scalars(select(LeadAssignment).where(LeadAssignment.lead_id == lead.id)
                                              .order_by(LeadAssignment.assigned_at))]
    out["stage_history"] = [{"from": h.from_stage, "to": h.to_stage, "at": h.changed_at.isoformat(), "reason": h.reason,
                             "source": h.source, "details": h.details}
                            for h in db.scalars(select(LeadStageHistory).where(LeadStageHistory.lead_id == lead.id)
                                                .order_by(LeadStageHistory.changed_at))]
    out["field_history"] = [{"field": h.field, "old": h.old_value, "new": h.new_value, "at": h.changed_at.isoformat(),
                             "source": h.source}
                            for h in db.scalars(select(LeadFieldHistory).where(LeadFieldHistory.lead_id == lead.id)
                                                .order_by(LeadFieldHistory.changed_at.desc()).limit(200))]
    return out


ISM_FIELDS = {"preferred_channel", "preferred_contact_time", "learner_profile"}


@router.patch("/leads/{lead_id}")
def update_lead(lead_id: int, body: LeadUpdate, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    data = body.model_dump(exclude_unset=True)
    reason = data.pop("correction_reason", None)
    forbidden = set(data) - ISM_FIELDS
    if forbidden and not is_admin(user):
        raise HTTPException(403, f"ISMs cannot change: {', '.join(sorted(forbidden))}")
    if "learner_profile" in data:
        prof = dict(lead.learner_profile or {})
        prof.update({k: v for k, v in (data.pop("learner_profile") or {}).items() if isinstance(k, str)})
        lead.learner_profile = prof
        svc.add_event(db, lead, "profile_updated", "Learner profile updated", actor=user)
    changed = svc.apply_field_changes(db, lead, data, source="manual", actor=user)
    if changed:
        audit(db, user.id, "lead_updated", "lead", lead.id, {"fields": changed, "reason": reason})
    db.commit()
    return lead_out(lead, get_config(db))


@router.post("/leads/{lead_id}/stage")
def change_stage(lead_id: int, body: StageChange, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    svc.change_stage(db, lead, body.to_stage, actor=user, reason=body.reason, details=body.details)
    audit(db, user.id, "stage_changed", "lead", lead.id, {"to": body.to_stage})
    db.commit()
    return lead_out(lead, get_config(db))


@router.post("/leads/{lead_id}/hold/extend")
def extend_hold(lead_id: int, body: HoldExtend, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    svc.extend_hold(db, lead, body.new_followup_date, body.reason, user)
    db.commit()
    return lead_out(lead, get_config(db))


@router.post("/leads/{lead_id}/assign")
def assign(lead_id: int, body: Assign, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, admin)
    to = db.get(User, body.to_user_id)
    if not to:
        raise HTTPException(404, "User not found")
    a = svc.assign_lead(db, lead, to, actor=admin, reason=body.reason)
    audit(db, admin.id, "lead_assigned", "lead", lead.id, {"to": to.id})
    db.commit()
    return {"lead": lead_out(lead, get_config(db), to.full_name), "handover": a.handover if a else None}


@router.get("/leads/{lead_id}/timeline")
def timeline(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    rows = db.scalars(select(LeadTimelineEvent).where(LeadTimelineEvent.lead_id == lead.id)
                      .order_by(LeadTimelineEvent.occurred_at.desc(), LeadTimelineEvent.id.desc())).all()
    return [{"id": e.id, "type": e.event_type, "at": e.occurred_at.isoformat(), "recorded_at": e.recorded_at.isoformat(),
             "actor": e.actor_label, "source": e.source, "summary": e.summary, "data": e.data,
             "ref": {"table": e.ref_table, "id": e.ref_id} if e.ref_table else None} for e in rows]


@router.post("/leads/{lead_id}/notes", status_code=201)
def add_note(lead_id: int, body: Note, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    ev = svc.add_event(db, lead, "ism_note", body.text[:2000], actor=user, data={"full_text": body.text})
    n = store_facts(db, lead, None, body.text, "ism_note", user)
    db.commit()
    return {"event_id": ev.id, "facts_extracted": n}


@router.post("/leads/{lead_id}/attempts", status_code=201)
def attempt(lead_id: int, body: Attempt, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    if lead.no_contact and body.channel in ("call", "whatsapp", "sms", "email"):
        raise HTTPException(409, "Lead has an explicit no-contact instruction")
    conv = svc.record_contact_attempt(db, lead, actor=user, channel=body.channel, outcome=body.outcome,
                                      occurred_at=body.occurred_at, duration_seconds=body.duration_seconds,
                                      notes=body.notes)
    db.commit()
    return {"conversation_id": conv.id, "connected": conv.is_connected, "lead": lead_out(lead, get_config(db))}


@router.post("/leads/{lead_id}/no-contact")
def set_no_contact(lead_id: int, body: NoContact, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    if not body.no_contact and not is_admin(user):
        raise HTTPException(403, "Only Admin can lift a no-contact instruction (learner-initiated contact only)")
    lead.no_contact = body.no_contact and body.until is None
    lead.no_contact_until = body.until if body.no_contact else None
    lead.no_contact_reason = body.reason
    sd = dict(lead.stage_details or {})
    if not body.no_contact:
        sd.pop("no_contact_signal", None)
    elif "no_contact_signal" in sd:
        sd["no_contact_signal"]["confirmed"] = True
    lead.stage_details = sd
    svc.add_event(db, lead, "no_contact_" + ("set" if body.no_contact else "lifted"), body.reason, actor=user,
                  data={"until": _i(body.until)})
    audit(db, user.id, "no_contact_changed", "lead", lead.id, body.model_dump(mode="json"))
    db.commit()
    return lead_out(lead, get_config(db))


@router.patch("/leads/{lead_id}/converted")
def update_converted(lead_id: int, body: ConvertedUpdate, user: User = Depends(current_user),
                     db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    if lead.stage != Stage.CONVERTED.value:
        raise HTTPException(409, "Lead is not Converted")
    sd = dict(lead.stage_details or {})
    cv = dict(sd.get("CONVERTED", {}))
    data = body.model_dump(exclude_unset=True)
    issue = data.pop("add_service_issue", None)
    resolve = data.pop("resolve_service_issue_index", None)
    cv.update(data)
    issues = list(cv.get("service_issues", []))
    if issue:
        issues.append({"description": issue, "status": "open", "raised_at": utcnow().isoformat(), "by": user.id})
    if resolve is not None:
        if not 0 <= resolve < len(issues):
            raise HTTPException(422, "Invalid service issue index")
        issues[resolve] = {**issues[resolve], "status": "resolved", "resolved_at": utcnow().isoformat()}
    cv["service_issues"] = issues
    sd["CONVERTED"] = cv
    lead.stage_details = sd
    svc.add_event(db, lead, "post_enrolment_update", "Post-enrolment details updated", actor=user, data=body.model_dump(
        exclude_unset=True))
    db.commit()
    return lead_out(lead, get_config(db))


# ------------------------------------------------------------ conversations
DIALER_ID_RE = re.compile(r"\b(rc\d{6,})\b", re.I)


def dialer_link(name: str | None, cfg: dict) -> str | None:
    """Link to the dialer's own page for this call (opened by the user in their browser; never fetched here)."""
    tpl = str(cfg.get("dialer_conversation_url") or "")
    if not name or not re.fullmatch(r"rc\d{6,}", name, re.I) or not tpl.startswith("https://") or "{name}" not in tpl:
        return None
    return tpl.replace("{name}", name.lower())


def _conv_out(db, c: Conversation, full: bool = True):
    tx = db.scalars(select(Transcript).where(Transcript.conversation_id == c.id).order_by(Transcript.id)).all()
    sm = db.scalars(select(ConversationSummary).where(ConversationSummary.conversation_id == c.id)
                    .order_by(ConversationSummary.id)).all()
    src = db.scalars(select(ConversationSource).where(ConversationSource.conversation_id == c.id)
                     .order_by(ConversationSource.id)).all()
    return {"id": c.id, "channel": c.channel, "conversation_name": c.conversation_name, "sf_record_id": c.sf_record_id,
            "dialer_url": dialer_link(c.conversation_name, get_config(db)),
            "original_url": c.original_url, "normalized_url": c.normalized_url, "occurred_at": _i(c.occurred_at),
            "duration_seconds": c.duration_seconds, "outcome": c.outcome, "is_attempt": c.is_attempt,
            "is_connected": c.is_connected, "transcript_status": c.transcript_status, "notes": c.notes,
            "transcripts": [{"id": t.id, "content": t.content if full else t.content[:300], "completeness": t.completeness,
                             "source": t.source_type, "retrieved_at": t.retrieved_at.isoformat()} for t in tx],
            "summaries": [{"id": s.id, "summary": s.summary, "source": s.source_type,
                           "created_at": s.created_at.isoformat()} for s in sm],
            "sources": [{"type": s.source_type, "status": s.retrieval_status, "detail": s.detail,
                         "at": s.retrieved_at.isoformat(), "batch_id": s.batch_id} for s in src]}


@router.get("/leads/{lead_id}/conversations")
def conversations(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    rows = db.scalars(select(Conversation).where(Conversation.lead_id == lead.id)
                      .order_by(Conversation.occurred_at.desc().nullslast())).all()
    return [_conv_out(db, c) for c in rows]


@router.post("/leads/{lead_id}/conversations", status_code=201)
def add_conversation(lead_id: int, body: ConversationCreate, user: User = Depends(current_user),
                     db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    rec = None
    if body.url:
        try:
            rec = normalise(body.url, get_config(db)["salesforce_host"])
        except SalesforceUrlError as e:
            raise HTTPException(422, f"Conversation URL rejected: {e}")
        if db.scalar(select(Conversation.id).where(Conversation.sf_record_key == rec.record_key)):
            raise HTTPException(409, "This Salesforce conversation record already exists")
    c = Conversation(lead_id=lead.id, channel=body.channel, conversation_name=body.conversation_name,
                     sf_record_id=rec.record_id if rec else None, sf_record_key=rec.record_key if rec else None,
                     original_url=rec.original_url if rec else None, normalized_url=rec.normalized_url if rec else None,
                     occurred_at=body.occurred_at or utcnow(), duration_seconds=body.duration_seconds,
                     outcome=body.outcome, is_connected=body.connected, ism_id=user.id,
                     transcript_status=TranscriptStatus.RECORD_ONLY.value)
    db.add(c)
    db.flush()
    db.add(ConversationSource(conversation_id=c.id, source_type="manual", retrieval_status="RECORD_ONLY",
                              detail=f"Entered by {user.full_name}"))
    svc.update_contact_markers(lead, c.occurred_at, c.is_connected, c.outcome)
    svc.add_event(db, lead, "conversation", f"{c.channel.title()} recorded: {c.outcome or 'no outcome'}", actor=user,
                  occurred_at=c.occurred_at, ref_table="conversations", ref_id=c.id)
    if body.transcript:
        add_transcript(db, c, lead, body.transcript, source_type="manual", actor=user)
    if body.summary:
        add_summary(db, c, lead, body.summary, source_type="manual", actor=user)
    db.commit()
    return _conv_out(db, c)


def _conv_for_user(db, cid, user) -> tuple[Conversation, Lead]:
    c = db.get(Conversation, cid)
    if not c:
        raise HTTPException(404, "Conversation not found")
    return c, get_lead_for_user(db, c.lead_id, user)


@router.post("/conversations/{cid}/transcript", status_code=201)
def post_transcript(cid: int, body: TextIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    c, lead = _conv_for_user(db, cid, user)
    added = add_transcript(db, c, lead, body.content, source_type="manual", partial=body.partial, actor=user)
    db.commit()
    return {"added": added, "transcript_status": c.transcript_status}


@router.post("/conversations/{cid}/summary", status_code=201)
def post_summary(cid: int, body: TextIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    c, lead = _conv_for_user(db, cid, user)
    added = add_summary(db, c, lead, body.content, source_type="manual", actor=user)
    db.commit()
    return {"added": added, "transcript_status": c.transcript_status}


@router.post("/conversations/{cid}/retrieval-status")
def retrieval_status(cid: int, body: RetrievalStatus, admin: User = Depends(require_admin),
                     db: Session = Depends(get_db)):
    c, lead = _conv_for_user(db, cid, admin)
    try:
        mark_retrieval(db, c, body.status, "manual", body.detail, admin)
    except ValueError:
        raise HTTPException(422, f"status must be one of {[s.value for s in TranscriptStatus]}")
    db.commit()
    return {"transcript_status": c.transcript_status}


# ------------------------------------------------------------ facts
@router.get("/leads/{lead_id}/facts")
def facts(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    return [{"id": f.id, "type": f.fact_type, "value": f.value, "quote": f.evidence_quote, "source": f.evidence_source,
             "conversation_id": f.conversation_id, "status": f.status, "extracted_by": f.extracted_by,
             "created_at": f.created_at.isoformat()}
            for f in db.scalars(select(LeadFact).where(LeadFact.lead_id == lead.id).order_by(LeadFact.id.desc()))]


@router.post("/leads/{lead_id}/facts", status_code=201)
def add_fact(lead_id: int, body: FactCreate, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    if body.conversation_id:
        c = db.get(Conversation, body.conversation_id)
        if not c or c.lead_id != lead.id:
            raise HTTPException(422, "Conversation does not belong to this lead")
    f = LeadFact(lead_id=lead.id, conversation_id=body.conversation_id, fact_type=body.fact_type, value=body.value,
                 evidence_quote=body.evidence_quote, evidence_source="ism_note", extracted_by="manual",
                 created_by_id=user.id)
    db.add(f)
    db.flush()
    svc.add_event(db, lead, "fact_recorded", f"{body.fact_type}: {body.value[:120]}", actor=user,
                  ref_table="lead_facts", ref_id=f.id)
    db.commit()
    return {"id": f.id}


@router.patch("/facts/{fid}")
def update_fact(fid: int, body: FactUpdate, user: User = Depends(current_user), db: Session = Depends(get_db)):
    f = db.get(LeadFact, fid)
    if not f:
        raise HTTPException(404, "Not found")
    lead = get_lead_for_user(db, f.lead_id, user)
    if body.status not in ("open", "resolved", "superseded", "rejected"):
        raise HTTPException(422, "Invalid status")
    f.status = body.status
    f.resolved_at = utcnow() if body.status != "open" else None
    svc.add_event(db, lead, "fact_status", f"{f.fact_type} marked {body.status}: {f.value[:100]}", actor=user,
                  ref_table="lead_facts", ref_id=f.id)
    db.commit()
    return {"ok": True}


# ------------------------------------------------------------ quotes (AI never changes these)
def _quote_out(q: CommercialQuote):
    return {"id": q.id, "sku": q.sku, "amount": str(q.amount), "currency": q.currency,
            "discount_pct": str(q.discount_pct) if q.discount_pct is not None else None, "payment_plan": q.payment_plan,
            "valid_until": _i(q.valid_until), "status": q.status, "source": q.source, "notes": q.notes,
            "evidence_quote": q.evidence_quote, "created_at": q.created_at.isoformat(), "approved_at": _i(q.approved_at)}


@router.get("/leads/{lead_id}/quotes")
def quotes(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    return [_quote_out(q) for q in db.scalars(select(CommercialQuote).where(CommercialQuote.lead_id == lead.id)
                                              .order_by(CommercialQuote.id.desc()))]


@router.post("/leads/{lead_id}/quotes", status_code=201)
def add_quote(lead_id: int, body: QuoteCreate, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    if body.status not in ("pending_approval", "discussed"):
        raise HTTPException(422, "New quotes must be pending_approval or discussed; only Admin approves")
    q = CommercialQuote(lead_id=lead.id, **body.model_dump(), source="manual", created_by_id=user.id)
    q.currency = q.currency.upper()
    db.add(q)
    db.flush()
    svc.add_event(db, lead, "quote_" + body.status, f"Quote {q.currency} {q.amount}"
                  + (f" ({q.discount_pct}% discount)" if q.discount_pct else "") + f" — {body.status}", actor=user,
                  ref_table="commercial_quotes", ref_id=q.id)
    audit(db, user.id, "quote_created", "commercial_quote", q.id, body.model_dump(mode="json"))
    db.commit()
    return _quote_out(q)


@router.post("/quotes/{qid}/{decision}")
def decide_quote(qid: int, decision: str, body: QuoteDecision, admin: User = Depends(require_admin),
                 db: Session = Depends(get_db)):
    if decision not in ("approve", "reject"):
        raise HTTPException(404, "Not found")
    q = db.get(CommercialQuote, qid)
    if not q:
        raise HTTPException(404, "Quote not found")
    lead = db.get(Lead, q.lead_id)
    if decision == "approve":
        for other in db.scalars(select(CommercialQuote).where(CommercialQuote.lead_id == q.lead_id,
                                                              CommercialQuote.sku == q.sku,
                                                              CommercialQuote.id != q.id,
                                                              CommercialQuote.status.in_(["approved", "discussed",
                                                                                          "pending_approval"]))):
            other.status = "superseded"
        q.status, q.approved_by_id, q.approved_at = "approved", admin.id, utcnow()
    else:
        q.status = "rejected"
    q.notes = ((q.notes or "") + f"\n[{decision}] {body.note or ''}").strip()
    svc.add_event(db, lead, f"quote_{decision}d", f"Quote #{q.id} {q.currency} {q.amount} {decision}d", actor=admin,
                  ref_table="commercial_quotes", ref_id=q.id)
    audit(db, admin.id, f"quote_{decision}d", "commercial_quote", q.id)
    db.commit()
    return _quote_out(q)


# ------------------------------------------------------------ course catalog
def _course_out(c: CourseCatalog):
    return {"id": c.id, "sku": c.sku, "name": c.name, "eligibility": c.eligibility, "curriculum": c.curriculum,
            "duration": c.duration, "exam_details": c.exam_details, "batch_info": c.batch_info, "policies": c.policies,
            "list_price": str(c.list_price) if c.list_price is not None else None, "currency": c.currency,
            "is_active": c.is_active, "verified_at": _i(c.verified_at)}


@router.get("/catalog")
def catalog(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return [_course_out(c) for c in db.scalars(select(CourseCatalog).order_by(CourseCatalog.sku))]


@router.post("/catalog", status_code=201)
def upsert_course(body: CourseIn, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    c = db.scalar(select(CourseCatalog).where(CourseCatalog.sku == body.sku))
    data = body.model_dump(exclude={"mark_verified"})
    if c is None:
        c = CourseCatalog(**data)
        db.add(c)
    else:
        for k, v in data.items():
            setattr(c, k, v)
    if body.mark_verified:
        c.verified_at, c.verified_by_id = utcnow(), admin.id
    db.flush()
    audit(db, admin.id, "course_upserted", "course_catalog", c.id, {"sku": c.sku, "verified": body.mark_verified})
    db.commit()
    return _course_out(c)


# ------------------------------------------------------------ transcript collection (user-driven)
TRANSCRIPT_EXT = (".txt", ".vtt", ".srt", ".csv", ".json", ".md")
MAX_TRANSCRIPT_FILES, MAX_TRANSCRIPT_BYTES = 300, 2 * 1024 * 1024


@router.get("/transcripts/missing")
def transcripts_missing(limit: int = Query(500, le=5000), user: User = Depends(current_user),
                        db: Session = Depends(get_db)):
    """Calls that have a dialer ID but no full transcript yet, newest first, with the link to open each one."""
    cfg = get_config(db)
    q = lead_scope(select(Conversation, Lead).join(Lead, Lead.id == Conversation.lead_id)
                   .where(Conversation.transcript_status.not_in([TranscriptStatus.AVAILABLE.value,
                                                                  TranscriptStatus.NOT_FOUND.value]),
                          Conversation.conversation_name.is_not(None)), user)
    out = []
    for c, lead in db.execute(q.order_by(Conversation.occurred_at.desc().nullslast())).all():
        link = dialer_link(c.conversation_name, cfg)
        if link:
            out.append({"conversation_id": c.id, "conversation_name": c.conversation_name, "lead_id": lead.id,
                        "lead_name": lead.name, "occurred_at": _i(c.occurred_at), "outcome": c.outcome,
                        "duration_seconds": c.duration_seconds, "transcript_status": c.transcript_status,
                        "dialer_url": link})
        if len(out) >= limit:
            break
    return {"total": len(out), "items": out}


def _attach_by_dialer_id(db, user, rc: str, text: str, source: str) -> dict:
    c = db.scalar(lead_scope(select(Conversation).join(Lead, Lead.id == Conversation.lead_id)
                             .where(func.lower(Conversation.conversation_name) == rc.lower()), user))
    if c is None:
        return {"id": rc, "result": "unmatched", "detail": "No call with this ID in your leads (import the report first)"}
    lead = db.get(Lead, c.lead_id)
    added = add_transcript(db, c, lead, text, source_type=source, actor=user)
    return {"id": rc, "result": "added" if added else "already_stored", "conversation_id": c.id, "lead_id": lead.id}


def _csv_transcripts(text: str) -> dict[str, str]:
    """A line-per-row transcript CSV (Conversation Name, Timestamp, Speaker, Text…) → {rc id: transcript}."""
    import csv
    import io

    from ..services.ingestion import FIELDS, NO_TRANSCRIPT_RE, norm_header
    rows = list(csv.DictReader(io.StringIO(text)))
    if not rows:
        return {}
    hdr = {norm_header(h): h for h in rows[0].keys() if h}
    pick = lambda f: next((hdr[x] for x in [f.replace("_", "")] + FIELDS[f] if x in hdr), None)  # noqa: E731
    cc, tc, sc, tm = pick("conversation_name"), pick("transcript_text"), pick("transcript_speaker"), pick("transcript_time")
    stc = pick("transcript_status_raw")
    status: dict[str, str] = {}
    if not (cc and tc):
        return {}
    out: dict[str, list[str]] = {}
    for r in rows:
        rc, line = (r.get(cc) or "").strip(), (r.get(tc) or "").strip()
        st = (r.get(stc) or "").strip() if stc else ""
        if DIALER_ID_RE.fullmatch(rc) and st and not line and NO_TRANSCRIPT_RE.search(st):
            status.setdefault(rc, st)
        if DIALER_ID_RE.fullmatch(rc) and line:
            who, at = (r.get(sc) or "").strip() if sc else "", (r.get(tm) or "").strip() if tm else ""
            out.setdefault(rc, []).append(f"{'[' + at + '] ' if at else ''}{who + ': ' if who else ''}{line}")
    res = {k: "\n".join(v) for k, v in out.items()}
    res.update({k: "\x00NO_TRANSCRIPT:" + st for k, st in status.items() if k not in res})
    return res


def _mark_no_transcript(db, user, rc: str, reason: str) -> dict:
    c = db.scalar(lead_scope(select(Conversation).join(Lead, Lead.id == Conversation.lead_id)
                             .where(func.lower(Conversation.conversation_name) == rc.lower()), user))
    if c is None:
        return {"id": rc, "result": "unmatched", "detail": "No call with this ID in your leads (import the report first)"}
    if c.transcript_status != TranscriptStatus.AVAILABLE.value:
        mark_retrieval(db, c, TranscriptStatus.NOT_FOUND.value, "dialer_export", f"Dialer: {reason[:120]}")
    return {"id": rc, "result": "no_transcript", "detail": reason[:120], "conversation_id": c.id, "lead_id": c.lead_id}


@router.post("/transcripts/bulk")
async def transcripts_bulk(files: list[UploadFile] = File(default=[]), user: User = Depends(current_user),
                           db: Session = Depends(get_db)):
    """Attach many transcript files (downloaded by the user from the dialer) at once.
    Each file is matched to a call by the rc… ID in its file name, else in its first lines."""
    if len(files) > MAX_TRANSCRIPT_FILES:
        raise HTTPException(413, f"At most {MAX_TRANSCRIPT_FILES} files per upload")
    results = []
    for f in files:
        name = (f.filename or "")[:200]
        data = await f.read(MAX_TRANSCRIPT_BYTES + 1)
        if not name.lower().endswith(TRANSCRIPT_EXT):
            results.append({"file": name, "result": "rejected", "detail": "Use .txt, .vtt, .srt, .csv, .json or .md"})
            continue
        if len(data) > MAX_TRANSCRIPT_BYTES:
            results.append({"file": name, "result": "rejected", "detail": "File larger than 2 MB"})
            continue
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = data.decode("cp1252", errors="replace")
        if name.lower().endswith(".csv"):
            grouped = _csv_transcripts(text)
            if grouped:
                for rc, body in grouped.items():
                    if body.startswith("\x00NO_TRANSCRIPT:"):
                        results.append({"file": f"{name} · {rc}", **_mark_no_transcript(db, user, rc, body[15:])})
                    else:
                        results.append({"file": f"{name} · {rc}", **_attach_by_dialer_id(db, user, rc, body, "file_upload")})
                continue
        m = DIALER_ID_RE.search(name) or DIALER_ID_RE.search(text[:4000])
        if not m or not text.strip():
            results.append({"file": name, "result": "unmatched", "detail": "No rc… call ID in the file name or text"})
            continue
        results.append({"file": name, **_attach_by_dialer_id(db, user, m.group(1), text, "file_upload")})
    db.commit()
    audit(db, user.id, "transcripts_bulk_upload", "conversation", None,
          {"files": len(files), "added": sum(1 for r in results if r["result"] == "added")})
    db.commit()
    return {"results": results}


@router.post("/transcripts/paste")
def transcripts_paste(body: TextIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Paste one or many copied transcripts; each starts with a line holding only its rc… call ID."""
    blocks, cur, buf = [], None, []
    for line in (body.content or "").splitlines():
        m = re.fullmatch(r"\s*(rc\d{6,})\s*:?\s*", line, re.I)
        if m:
            if cur and "".join(buf).strip():
                blocks.append((cur, "\n".join(buf).strip()))
            cur, buf = m.group(1), []
        elif cur:
            buf.append(line)
    if cur and "".join(buf).strip():
        blocks.append((cur, "\n".join(buf).strip()))
    if not blocks:
        raise HTTPException(422, "Start each transcript with a line containing only its call ID, e.g. rc524924643")
    results = [_attach_by_dialer_id(db, user, rc, text, "manual_paste") for rc, text in blocks]
    db.commit()
    return {"results": results}
