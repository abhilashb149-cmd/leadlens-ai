"""Management reporting. Each section declares whether it is imported fact, calculated metric or AI assessment."""
from __future__ import annotations

import statistics
from collections import Counter, defaultdict
from datetime import datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..db import utcnow
from ..intelligence.engine import classify_inactive, gather, hold_monitor, open_facts
from ..models import (Conversation, ImportBatch, Lead, LeadStageHistory, Recommendation, Role, Stage, User)
from .followups import tracker
from .leads import tat_status
from .risk import revenue_at_risk


def filtered_leads(db: Session, user: User, f: dict) -> list[Lead]:
    q = select(Lead)
    if user.role != Role.admin.value:
        q = q.where(Lead.owner_id == user.id)
    elif f.get("owner_id"):
        q = q.where(Lead.owner_id == int(f["owner_id"]))
    for col in ("stage", "country", "cluster"):
        if f.get(col):
            q = q.where(getattr(Lead, col) == f[col])
    if f.get("date_from"):
        q = q.where(Lead.enquiry_date >= f["date_from"])
    if f.get("date_to"):
        q = q.where(Lead.enquiry_date <= f["date_to"])
    return list(db.scalars(q))


def build(db: Session, user: User, f: dict, cfg: dict) -> dict:
    now = utcnow()
    leads = filtered_leads(db, user, f)
    ids = [l.id for l in leads]
    evs = {l.id: gather(db, l) for l in leads}
    dist = Counter(l.stage for l in leads)
    ageing = defaultdict(list)
    for l in leads:
        ageing[l.stage].append((now - l.stage_changed_at).total_seconds() / 86400)
    movement = Counter()
    if ids:
        hq = select(LeadStageHistory).where(LeadStageHistory.lead_id.in_(ids), LeadStageHistory.from_stage.is_not(None))
        if f.get("date_from"):
            hq = hq.where(LeadStageHistory.changed_at >= f["date_from"])
        if f.get("date_to"):
            hq = hq.where(LeadStageHistory.changed_at <= f["date_to"])
        for h in db.scalars(hq):
            movement[f"{h.from_stage}→{h.to_stage}"] += 1
    tat = Counter()
    mins = []
    for l in leads:
        st = tat_status(l, cfg, now)
        if st["state"] in ("unassigned", "not_applicable"):
            continue
        tat[st["state"]] += 1
        if "minutes_to_first_attempt" in st:
            mins.append(st["minutes_to_first_attempt"])
    atc = [l for l in leads if l.stage == Stage.ATC.value]
    atc_convs = [c for l in atc for c in evs[l.id]["conversations"] if c.is_attempt]
    ic = [l for l in leads if l.stage == Stage.IC.value]
    sla = timedelta(hours=int(cfg["ic_followup_sla_hours"]))

    def timely(l):
        conn = [c for c in evs[l.id]["conversations"] if c.is_connected and c.occurred_at]
        return bool(conn) and (now - conn[0].occurred_at <= sla or any(t.status == "open" and t.due_at >= now
                                                                     for t in evs[l.id]["tasks"]))
    oh = [l for l in leads if l.stage == Stage.OH.value]
    oh_issues = Counter(i["code"] for l in oh for i in hold_monitor(evs[l.id], cfg, now)["issues"])
    inactive_reasons = Counter((l.stage_details or {}).get("INACTIVE", {}).get("reason") or "not_recorded"
                               for l in leads if l.stage == Stage.INACTIVE.value)
    inactive_evidence = Counter(classify_inactive(evs[l.id], cfg, now)["evidence_based_reasons"][0]["reason"]
                                for l in leads if l.stage == Stage.INACTIVE.value)
    ni_reasons = Counter((l.stage_details or {}).get("NOT_INTERESTED", {}).get("reason") or "not_recorded"
                         for l in leads if l.stage == Stage.NOT_INTERESTED.value)
    react = Counter()
    for l in leads:
        for k in ("REACTIVATED", "AI_REACTIVATED"):
            d = (l.stage_details or {}).get(k)
            if d:
                react[f"{k}:{d.get('outcome', 'pending')}"] += 1
    conv = [l for l in leads if l.stage == Stage.CONVERTED.value]
    conv_cv = [(l.stage_details or {}).get("CONVERTED", {}) for l in conv]
    tstatus = Counter()
    if ids:
        for s, n in db.execute(select(Conversation.transcript_status, func.count()).where(
                Conversation.lead_id.in_(ids)).group_by(Conversation.transcript_status)):
            tstatus[s] = n
    batches = db.scalars(select(ImportBatch).order_by(ImportBatch.uploaded_at.desc()).limit(10)).all() \
        if user.role == Role.admin.value else []
    rec_q = select(Recommendation.status, Recommendation.action_code, func.count()).group_by(
        Recommendation.status, Recommendation.action_code)
    if ids:
        rec_q = rec_q.where(Recommendation.lead_id.in_(ids))
    recs = defaultdict(dict)
    for s, a, n in (db.execute(rec_q) if ids else []):
        recs[a][s] = n
    out = {
        "filters": f, "generated_at": now.isoformat(), "lead_count": len(leads),
        "stage_distribution": {"type": "imported", "data": {s.value: dist.get(s.value, 0) for s in Stage}},
        "stage_ageing_days": {"type": "calculated", "data": {s: {"avg": round(sum(v) / len(v), 1),
                                                                  "median": round(statistics.median(v), 1),
                                                                  "max": round(max(v), 1)} for s, v in ageing.items()}},
        "stage_movement": {"type": "imported", "data": dict(movement)},
        "new_tat_compliance": {"type": "calculated", "data": {**tat, "median_minutes_to_first_attempt":
                                                              statistics.median(mins) if mins else None}},
        "atc_effectiveness": {"type": "calculated", "data": {
            "leads": len(atc), "attempts": len(atc_convs), "connected": sum(c.is_connected for c in atc_convs),
            "connect_rate": round(sum(c.is_connected for c in atc_convs) / len(atc_convs), 3) if atc_convs else None,
            "in_recovery": sum(1 for l in atc if (now - l.stage_changed_at).days >= int(cfg["atc_recovery_days"])),
            "recovered_to_ic": movement.get("ATC→IC", 0)}},
        "ic_followup_quality": {"type": "calculated", "data": {
            "leads": len(ic), "timely_followup": sum(1 for l in ic if timely(l)),
            "with_unresolved_concerns": sum(1 for l in ic if open_facts(evs[l.id], "objection")),
            "open_concerns": sum(len(open_facts(evs[l.id], "objection")) for l in ic)}},
        "oh_validity": {"type": "calculated", "data": {"leads": len(oh), "valid": sum(
            1 for l in oh if hold_monitor(evs[l.id], cfg, now)["valid"]), "issues": dict(oh_issues)}},
        "inactive_reasons": {"type": "imported+ai", "data": {"recorded": dict(inactive_reasons),
                                                             "evidence_assessed": dict(inactive_evidence)}},
        "not_interested_reasons": {"type": "imported", "data": dict(ni_reasons)},
        "reactivation_outcomes": {"type": "calculated", "data": dict(react)},
        "converted_journey": {"type": "imported", "data": {
            "converted": len(conv), "with_open_service_issues": sum(
                1 for cv in conv_cv if any(i.get("status", "open") == "open" for i in cv.get("service_issues", [])
                                           if isinstance(i, dict))),
            "exam_status": dict(Counter(cv.get("exam_status") or "unknown" for cv in conv_cv)),
            "next_certification_interest": sum(1 for cv in conv_cv if cv.get("next_certification_interest"))}},
        "promise_adherence": {"type": "calculated", "data": tracker(db, ids)["adherence"]},
        "revenue_at_risk": {"type": "ai", "data": {k: v for k, v in revenue_at_risk(db, leads, cfg).items()
                                                   if k != "items"}},
        "transcript_completeness": {"type": "calculated", "data": dict(tstatus)},
        "import_completeness": {"type": "imported", "data": [
            {"batch": b.batch_code, "file": b.filename, "uploaded_at": b.uploaded_at.isoformat(), "status": b.status,
             "rows": b.row_count, "outcomes": (b.summary or {}).get("outcomes"),
             "flags": (b.summary or {}).get("flags")} for b in batches]},
        "ai_recommendation_outcomes": {"type": "ai", "data": dict(recs)},
    }
    if user.role == Role.admin.value:
        per = defaultdict(lambda: {"leads": 0, "stages": Counter(), "tat_breached": 0})
        for l in leads:
            p = per[l.owner_id or 0]
            p["leads"] += 1
            p["stages"][l.stage] += 1
            p["tat_breached"] += int(tat_status(l, cfg, now)["state"] == "breached")
        names = {u.id: u.full_name for u in db.scalars(select(User))}
        out["ism_visibility"] = {"type": "calculated", "data": [
            {"owner_id": k, "owner": names.get(k, "Unassigned"), "leads": v["leads"], "stages": dict(v["stages"]),
             "tat_breached": v["tat_breached"],
             **{kk: len(vv) for kk, vv in tracker(db, [l.id for l in leads if (l.owner_id or 0) == k]).items()
                if kk in ("broken_promises", "overdue_tasks")}} for k, v in per.items()]}
    return out
