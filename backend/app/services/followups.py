"""Follow-up Promise Tracker: promises (to learner) vs internal tasks vs actual actions (with evidence)."""
from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import utcnow
from ..models import Conversation, FollowUpAction, FollowUpPromise, FollowUpTask, Lead, User
from .leads import add_event, bad

PROMISE_GRACE = timedelta(hours=2)


def create_promise(db: Session, lead: Lead, user: User, text: str, promised_for: datetime,
                   evidence_conversation_id: int | None = None, create_task: bool = True) -> FollowUpPromise:
    if not text.strip():
        bad("Promise text required")
    if evidence_conversation_id:
        _own_conv(db, lead, evidence_conversation_id)
    p = FollowUpPromise(lead_id=lead.id, promise_text=text.strip(), promised_for=promised_for, made_by_id=user.id,
                        evidence_conversation_id=evidence_conversation_id)
    db.add(p)
    db.flush()
    add_event(db, lead, "promise_made", f"Promise to learner: {text[:120]} (by {promised_for:%Y-%m-%d %H:%M} UTC)",
              actor=user, ref_table="follow_up_promises", ref_id=p.id)
    if create_task:
        create_task_(db, lead, user, f"Fulfil promise: {text[:200]}", promised_for, promise_id=p.id)
    return p


def create_task_(db: Session, lead: Lead, user: User, title: str, due_at: datetime,
                 promise_id: int | None = None) -> FollowUpTask:
    t = FollowUpTask(lead_id=lead.id, promise_id=promise_id, title=title[:255], due_at=due_at, original_due_at=due_at,
                     assigned_to_id=lead.owner_id, created_by_id=user.id)
    db.add(t)
    db.flush()
    add_event(db, lead, "task_scheduled", f"Follow-up scheduled: {title[:120]} (due {due_at:%Y-%m-%d %H:%M} UTC)",
              actor=user, ref_table="follow_up_tasks", ref_id=t.id)
    return t


def postpone_task(db: Session, lead: Lead, task: FollowUpTask, user: User, new_due: datetime, reason: str):
    if task.status != "open":
        bad("Only open tasks can be postponed")
    if not reason.strip():
        bad("Postponement reason required")
    old = task.due_at
    task.due_at = new_due
    task.postpone_count += 1
    add_event(db, lead, "task_postponed", f"Follow-up postponed {old:%Y-%m-%d} → {new_due:%Y-%m-%d}: {reason}",
              actor=user, ref_table="follow_up_tasks", ref_id=task.id, data={"postpone_count": task.postpone_count})


def complete_task(db: Session, lead: Lead, task: FollowUpTask, user: User):
    """Completing a task records only that the task was closed — NOT that the learner was contacted."""
    if task.status != "open":
        bad("Task is not open")
    task.status = "completed"
    task.completed_at = utcnow()
    task.completed_by_id = user.id
    add_event(db, lead, "task_completed", f"Task marked complete: {task.title[:120]}", actor=user,
              ref_table="follow_up_tasks", ref_id=task.id)


def _own_conv(db, lead, cid) -> Conversation:
    c = db.get(Conversation, cid)
    if not c or c.lead_id != lead.id:
        bad("Evidence conversation does not belong to this lead")
    return c


def record_action(db: Session, lead: Lead, user: User, *, action_type: str, occurred_at: datetime,
                  outcome: str | None, learner_contacted: bool, task_id: int | None = None,
                  promise_id: int | None = None, evidence_conversation_id: int | None = None) -> FollowUpAction:
    if action_type not in ("call", "email", "whatsapp", "other"):
        bad("Invalid action type")
    if occurred_at > utcnow() + timedelta(minutes=5):
        bad("Action cannot be in the future")
    verified = False
    if evidence_conversation_id:
        c = _own_conv(db, lead, evidence_conversation_id)
        verified = True
        learner_contacted = c.is_connected  # the conversation record is the evidence, not the claim
    task = db.get(FollowUpTask, task_id) if task_id else None
    if task_id and (not task or task.lead_id != lead.id):
        bad("Task not found for this lead")
    promise = db.get(FollowUpPromise, promise_id) if promise_id else (
        db.get(FollowUpPromise, task.promise_id) if task and task.promise_id else None)
    if promise_id and (not promise or promise.lead_id != lead.id):
        bad("Promise not found for this lead")
    a = FollowUpAction(lead_id=lead.id, task_id=task_id, promise_id=promise.id if promise else None,
                       action_type=action_type, occurred_at=occurred_at, outcome=outcome,
                       learner_contacted=learner_contacted, evidence_conversation_id=evidence_conversation_id,
                       evidence_verified=verified, recorded_by_id=user.id)
    db.add(a)
    db.flush()
    if promise and promise.status in ("open", "kept_unverified") and learner_contacted:
        if verified:
            promise.status = "kept" if occurred_at <= promise.promised_for + PROMISE_GRACE else "kept_late"
        else:
            promise.status = "kept_unverified"  # ISM claim without a conversation record
        promise.resolved_at = occurred_at
    add_event(db, lead, "follow_up_action", f"Follow-up {action_type}: {outcome or 'no outcome'}"
              + (" — learner contacted" if learner_contacted else " — learner NOT contacted")
              + ("" if verified else " (unverified: no conversation evidence)"), actor=user,
              occurred_at=occurred_at, ref_table="follow_up_actions", ref_id=a.id)
    return a


def refresh_promise_status(db: Session, now: datetime | None = None) -> int:
    now = now or utcnow()
    n = 0
    for p in db.scalars(select(FollowUpPromise).where(FollowUpPromise.status == "open",
                                                      FollowUpPromise.promised_for < now - PROMISE_GRACE)):
        p.status = "broken"
        p.resolved_at = now
        lead = db.get(Lead, p.lead_id)
        add_event(db, lead, "promise_broken", f"Promise not kept: {p.promise_text[:120]}", actor_label="Promise tracker",
                  source="system", ref_table="follow_up_promises", ref_id=p.id)
        n += 1
    return n


def tracker(db: Session, lead_ids: list[int] | None, now: datetime | None = None) -> dict:
    now = now or utcnow()
    def scoped(stmt, col):
        return stmt if lead_ids is None else stmt.where(col.in_(lead_ids))
    promises = db.scalars(scoped(select(FollowUpPromise), FollowUpPromise.lead_id)).all()
    tasks = db.scalars(scoped(select(FollowUpTask), FollowUpTask.lead_id)).all()
    actions = db.scalars(scoped(select(FollowUpAction), FollowUpAction.lead_id)).all()
    acted_tasks = {a.task_id for a in actions if a.task_id and a.learner_contacted}
    row = lambda p: {"id": p.id, "lead_id": p.lead_id, "text": p.promise_text, "promised_for": p.promised_for.isoformat(),  # noqa
                     "status": p.status}
    trow = lambda t: {"id": t.id, "lead_id": t.lead_id, "title": t.title, "due_at": t.due_at.isoformat(),  # noqa
                      "original_due_at": t.original_due_at.isoformat(), "postpone_count": t.postpone_count,
                      "status": t.status}
    broken = [row(p) for p in promises if p.status == "broken" or (p.status == "open" and p.promised_for < now)]
    overdue = [trow(t) for t in tasks if t.status == "open" and t.due_at < now]
    postponed = [trow(t) for t in tasks if t.postpone_count >= 2]
    no_evidence = [trow(t) for t in tasks if t.status == "completed" and t.id not in acted_tasks]
    total_p = len([p for p in promises if p.status != "cancelled" and (p.status != "open" or p.promised_for < now)])
    kept = len([p for p in promises if p.status in ("kept", "kept_late")])
    return {
        "broken_promises": broken, "overdue_tasks": overdue, "repeated_postponements": postponed,
        "completed_without_contact_evidence": no_evidence,
        "open_promises": [row(p) for p in promises if p.status == "open" and p.promised_for >= now],
        "kept_unverified": [row(p) for p in promises if p.status == "kept_unverified"],
        "adherence": {"due_promises": total_p, "kept": kept, "kept_on_time": len([p for p in promises
                                                                                  if p.status == "kept"]),
                      "rate": round(kept / total_p, 3) if total_p else None},
    }
