"""Intelligence, follow-ups, revenue at risk, reporting and the Admin-only Data Control Centre."""
from __future__ import annotations

import csv
import io
from datetime import datetime

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..config import settings
from ..db import get_db, utcnow
from ..intelligence.engine import analyse
from ..models import (AiAnalysis, FollowUpAction, FollowUpPromise, FollowUpTask, ImportBatch, ImportRow, Lead,
                      Recommendation, User)
from ..schemas import ActionIn, ImportRun, Postpone, PromiseIn, RecOutcome, TaskIn
from ..security import current_user, get_lead_for_user, lead_scope, require_admin
from ..services import followups as fu
from ..services import ingestion
from ..services.app_config import get_config
from ..services.file_parsing import FileRejected, csv_safe
from ..services.reports import build as build_report
from ..services.risk import revenue_at_risk

router = APIRouter(prefix="/api")


# ------------------------------------------------------------ intelligence
@router.post("/leads/{lead_id}/analyse")
def run_analysis(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    res = analyse(db, lead, get_config(db), user=user)
    db.commit()
    return res


@router.get("/leads/{lead_id}/analysis/latest")
def latest_analysis(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    a = db.scalar(select(AiAnalysis).where(AiAnalysis.lead_id == lead.id).order_by(AiAnalysis.id.desc()))
    if not a:
        return None
    rec = db.scalar(select(Recommendation).where(Recommendation.analysis_id == a.id))
    return {**a.output, "analysis_id": a.id, "recommendation_id": rec.id if rec else None,
            "recommendation_status": rec.status if rec else None}


@router.get("/leads/{lead_id}/analyses")
def analysis_history(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    rows = db.scalars(select(AiAnalysis).where(AiAnalysis.lead_id == lead.id).order_by(AiAnalysis.id.desc())
                      .limit(50)).all()
    recs = {r.analysis_id: r for r in db.scalars(select(Recommendation).where(Recommendation.lead_id == lead.id))}
    return [{"id": a.id, "analysed_at": a.analysed_at.isoformat(), "stage": a.stage, "decision_status": a.decision_status,
             "confidence": float(a.confidence), "action": recs[a.id].title if a.id in recs else None,
             "recommendation_status": recs[a.id].status if a.id in recs else None,
             "outcome": recs[a.id].outcome if a.id in recs else None} for a in rows]


@router.get("/leads/{lead_id}/call-prep")
def call_prep(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    res = analyse(db, lead, get_config(db), persist=False, user=user)
    return {"lead_id": lead.id, "generated_at": res["analysed_at"], "decision_status": res["decision_status"],
            "confidence": res["confidence"], "limitations": res["limitations"], "freshness": res["freshness"],
            "next_best_action": res["next_best_action"], "brief": res["call_prep"]}


@router.post("/recommendations/{rid}/outcome")
def rec_outcome(rid: int, body: RecOutcome, user: User = Depends(current_user), db: Session = Depends(get_db)):
    r = db.get(Recommendation, rid)
    if not r:
        raise HTTPException(404, "Not found")
    lead = get_lead_for_user(db, r.lead_id, user)
    if body.status not in ("accepted", "dismissed", "done"):
        raise HTTPException(422, "status must be accepted, dismissed or done")
    r.status, r.outcome, r.outcome_by_id, r.outcome_at = body.status, body.outcome, user.id, utcnow()
    from ..services.leads import add_event
    add_event(db, lead, "recommendation_outcome", f"Recommendation '{r.title[:80]}' {body.status}"
              + (f": {body.outcome}" if body.outcome else ""), actor=user, ref_table="recommendations", ref_id=r.id)
    db.commit()
    return {"ok": True}


# ------------------------------------------------------------ follow-ups
def _scoped_ids(db, user):
    return list(db.scalars(lead_scope(select(Lead.id), user)))


@router.get("/followups/tracker")
def followup_tracker(user: User = Depends(current_user), db: Session = Depends(get_db)):
    return fu.tracker(db, None if user.role == "admin" else _scoped_ids(db, user))


@router.get("/leads/{lead_id}/followups")
def lead_followups(lead_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    P = db.scalars(select(FollowUpPromise).where(FollowUpPromise.lead_id == lead.id).order_by(FollowUpPromise.id)).all()
    T = db.scalars(select(FollowUpTask).where(FollowUpTask.lead_id == lead.id).order_by(FollowUpTask.id)).all()
    A = db.scalars(select(FollowUpAction).where(FollowUpAction.lead_id == lead.id).order_by(FollowUpAction.id)).all()
    i = lambda d: d.isoformat() if d else None  # noqa: E731
    return {
        "promises": [{"id": p.id, "text": p.promise_text, "promised_for": i(p.promised_for), "status": p.status,
                      "made_at": i(p.made_at), "evidence_conversation_id": p.evidence_conversation_id} for p in P],
        "tasks": [{"id": t.id, "title": t.title, "due_at": i(t.due_at), "original_due_at": i(t.original_due_at),
                   "postpone_count": t.postpone_count, "status": t.status, "promise_id": t.promise_id,
                   "completed_at": i(t.completed_at)} for t in T],
        "actions": [{"id": a.id, "type": a.action_type, "occurred_at": i(a.occurred_at), "outcome": a.outcome,
                     "learner_contacted": a.learner_contacted, "evidence_verified": a.evidence_verified,
                     "task_id": a.task_id, "promise_id": a.promise_id,
                     "evidence_conversation_id": a.evidence_conversation_id} for a in A],
        "tracker": fu.tracker(db, [lead.id]),
    }


@router.post("/leads/{lead_id}/promises", status_code=201)
def add_promise(lead_id: int, body: PromiseIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    p = fu.create_promise(db, lead, user, body.promise_text, body.promised_for, body.evidence_conversation_id,
                          body.create_task)
    db.commit()
    return {"id": p.id}


@router.post("/leads/{lead_id}/tasks", status_code=201)
def add_task(lead_id: int, body: TaskIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    t = fu.create_task_(db, lead, user, body.title, body.due_at)
    db.commit()
    return {"id": t.id}


def _task(db, tid, user):
    t = db.get(FollowUpTask, tid)
    if not t:
        raise HTTPException(404, "Task not found")
    return t, get_lead_for_user(db, t.lead_id, user)


@router.post("/tasks/{tid}/postpone")
def postpone(tid: int, body: Postpone, user: User = Depends(current_user), db: Session = Depends(get_db)):
    t, lead = _task(db, tid, user)
    fu.postpone_task(db, lead, t, user, body.new_due_at, body.reason)
    db.commit()
    return {"ok": True, "postpone_count": t.postpone_count}


@router.post("/tasks/{tid}/complete")
def complete(tid: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    t, lead = _task(db, tid, user)
    fu.complete_task(db, lead, t, user)
    db.commit()
    return {"ok": True, "note": "Task closed. Record a follow-up action with conversation evidence to prove contact."}


@router.post("/leads/{lead_id}/actions", status_code=201)
def add_action(lead_id: int, body: ActionIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    lead = get_lead_for_user(db, lead_id, user)
    a = fu.record_action(db, lead, user, **body.model_dump())
    db.commit()
    return {"id": a.id, "evidence_verified": a.evidence_verified, "learner_contacted": a.learner_contacted}


# ------------------------------------------------------------ risk & reports
@router.get("/revenue-at-risk")
def risk(user: User = Depends(current_user), db: Session = Depends(get_db)):
    leads = db.scalars(lead_scope(select(Lead), user)).all()
    return revenue_at_risk(db, list(leads), get_config(db))


@router.get("/reports")
def reports(date_from: datetime | None = None, date_to: datetime | None = None, stage: str | None = None,
            owner_id: int | None = None, country: str | None = None, cluster: str | None = None,
            user: User = Depends(current_user), db: Session = Depends(get_db)):
    f = {k: v for k, v in dict(date_from=date_from, date_to=date_to, stage=stage, owner_id=owner_id, country=country,
                               cluster=cluster).items() if v is not None}
    out = build_report(db, user, f, get_config(db))
    out["filters"] = {k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in f.items()}
    return out


# ------------------------------------------------------------ Data Control Centre (Admin only)
def _batch_out(b: ImportBatch, names=None):
    return {"id": b.id, "batch_code": b.batch_code, "filename": b.filename, "sha256": b.file_sha256,
            "size_bytes": b.size_bytes, "uploaded_at": b.uploaded_at.isoformat(),
            "uploaded_by": (names or {}).get(b.uploaded_by_id, b.uploaded_by_id), "status": b.status,
            "report_generated_at": b.report_generated_at.isoformat() if b.report_generated_at else None,
            "headers": b.headers, "column_mapping": b.column_mapping, "row_count": b.row_count, "summary": b.summary,
            "committed_at": b.committed_at.isoformat() if b.committed_at else None, "error": b.error}


@router.get("/imports/fields")
def import_fields(admin: User = Depends(require_admin)):
    return {"fields": list(ingestion.FIELDS), "required": list(ingestion.REQUIRED),
            "recommended": list(ingestion.RECOMMENDED)}


@router.post("/imports", status_code=201)
async def upload(file: UploadFile = File(...), admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    limit = settings.max_upload_mb * 1024 * 1024
    data = await file.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(413, f"File exceeds {settings.max_upload_mb} MB")
    try:
        b = ingestion.store_upload(db, filename=file.filename or "upload", data=data, user=admin,
                                   upload_dir=settings.upload_dir)
    except FileRejected as e:
        raise HTTPException(422, str(e))
    audit(db, admin.id, "import_uploaded", "import_batch", b.id, {"file": b.filename, "sha256": b.file_sha256})
    db.commit()
    rows = ingestion.load_rows(b)[:10]
    return {**_batch_out(b), "sample_rows": rows}


@router.get("/imports")
def list_batches(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    names = {u.id: u.full_name for u in db.scalars(select(User))}
    return [_batch_out(b, names) for b in db.scalars(select(ImportBatch).order_by(ImportBatch.uploaded_at.desc())
                                                     .limit(200))]


@router.get("/imports/{bid}")
def get_batch(bid: int, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    b = db.get(ImportBatch, bid)
    if not b:
        raise HTTPException(404, "Batch not found")
    return _batch_out(b)


def _run(bid, body: ImportRun, admin, db, dry_run):
    b = db.get(ImportBatch, bid)
    if not b:
        raise HTTPException(404, "Batch not found")
    if b.status == "committed":
        raise HTTPException(409, "Batch already committed. Upload the file again to re-run (imports are idempotent).")
    try:
        res = ingestion.process_batch(db, b, body.mapping, get_config(db), admin,
                                      report_generated_at=body.report_generated_at, dry_run=dry_run)
    except ValueError as e:
        raise HTTPException(422, str(e))
    except Exception as e:
        db.rollback()
        b = db.get(ImportBatch, bid)
        b.status, b.error = "failed", f"{type(e).__name__}: {str(e)[:500]}"
        audit(db, admin.id, "import_failed", "import_batch", bid, {"error": b.error})
        db.commit()
        raise HTTPException(500, "Import failed; no data was changed. See batch error.")
    return b, res


@router.post("/imports/{bid}/preview")
def preview(bid: int, body: ImportRun, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    b, res = _run(bid, body, admin, db, dry_run=True)
    db.rollback()
    return {"summary": res["summary"], "rows": [{k: r.get(k) for k in ("row", "outcome", "flags", "messages")}
                                                for r in res["rows"][:500]],
            "note": "Preview only — nothing has been saved."}


@router.post("/imports/{bid}/commit")
def commit(bid: int, body: ImportRun, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    b, res = _run(bid, body, admin, db, dry_run=False)
    audit(db, admin.id, "import_committed", "import_batch", b.id, res["summary"])
    db.commit()
    return {"batch": _batch_out(b), "summary": res["summary"]}


@router.get("/imports/{bid}/rows")
def batch_rows(bid: int, outcome: str | None = None, flag: str | None = None, limit: int = Query(500, le=5000),
               admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    q = select(ImportRow).where(ImportRow.batch_id == bid).order_by(ImportRow.row_number)
    if outcome:
        q = q.where(ImportRow.outcome == outcome)
    rows = db.scalars(q).all()
    if flag:
        rows = [r for r in rows if flag in (r.flags or [])]
    return [{"row": r.row_number, "outcome": r.outcome, "flags": r.flags, "messages": r.messages, "lead_id": r.lead_id,
             "conversation_id": r.conversation_id, "raw": r.raw} for r in rows[:limit]]


@router.get("/imports/{bid}/error-report.csv")
def error_report(bid: int, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    b = db.get(ImportBatch, bid)
    if not b:
        raise HTTPException(404, "Batch not found")
    rows = db.scalars(select(ImportRow).where(ImportRow.batch_id == bid).order_by(ImportRow.row_number)).all()
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["row_number", "outcome", "flags", "messages", "lead_id_in_file"])
    lid_col = (b.column_mapping or {}).get("lead_id")
    for r in rows:
        if r.outcome in ("created", "updated", "unchanged") and not r.flags:
            continue
        w.writerow([r.row_number, r.outcome, csv_safe(";".join(r.flags or [])), csv_safe(" | ".join(r.messages or [])),
                    csv_safe((r.raw or {}).get(lid_col, ""))])
    buf.seek(0)
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="errors_{b.batch_code}.csv"'})


@router.get("/imports/{bid}/original")
def original(bid: int, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    b = db.get(ImportBatch, bid)
    if not b:
        raise HTTPException(404, "Batch not found")
    return FileResponse(b.stored_path, filename=b.filename, media_type="application/octet-stream")
