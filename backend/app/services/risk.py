"""Revenue at Risk: explainable, evidence-based. Values come only from approved quotes or catalog list prices."""
from __future__ import annotations

from datetime import timedelta
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import utcnow
from ..intelligence.engine import _parse, gather, hold_monitor, open_facts, protection_checks
from ..models import Lead, Stage
from .leads import tat_status


def lead_value(ev) -> tuple[Decimal | None, str | None, str]:
    approved = [q for q in ev["quotes"] if q.status == "approved"]
    if approved:
        q = approved[-1]
        return Decimal(q.amount), q.currency, f"Approved quote #{q.id}"
    c = ev["course"]
    if c and c.list_price:
        return Decimal(c.list_price), c.currency, f"Catalog list price for {c.sku}"
    return None, None, "Value unknown (no approved quote or catalog price) — not estimated"


def assess(db: Session, lead: Lead, cfg: dict, now=None) -> list[dict]:
    now = now or utcnow()
    ev = gather(db, lead)
    value, cur, basis = lead_value(ev)
    thr = cfg["high_value_threshold"]
    high = value is not None and value >= Decimal(str(thr.get(cur, thr["default"])))
    items = []

    def add(kind, urgency, reason, evidence, intervention):
        items.append({"lead_id": lead.id, "lead_name": lead.name, "stage": lead.stage, "owner_id": lead.owner_id,
                      "kind": kind, "urgency": urgency, "reason": reason, "evidence": evidence,
                      "intervention": intervention, "value": str(value) if value is not None else None,
                      "currency": cur, "value_basis": basis})

    if lead.no_contact:
        return []
    if lead.stage == Stage.IC.value:
        connected = [c for c in ev["conversations"] if c.is_connected and c.occurred_at]
        last = connected[0].occurred_at if connected else None
        future = any(t.status == "open" and t.due_at >= now for t in ev["tasks"])
        sla = timedelta(hours=int(cfg["ic_followup_sla_hours"]))
        if last and now - last > sla and not future:
            add("ic_no_timely_followup", "high" if high else "medium",
                f"{'High-value ' if high else ''}IC lead with no follow-up for {(now - last).days} days and none scheduled",
                [f"Last connected conversation {last:%Y-%m-%d}"], "Schedule and make a follow-up call today")
        concerns = open_facts(ev, "objection")
        if concerns and last and concerns[-1].created_at < now - timedelta(days=2):
            add("unresolved_concern", "high" if high else "medium", "Important learner concern remains unresolved",
                [concerns[-1].evidence_quote], "Address the concern with approved information")
    if lead.stage == Stage.OH.value:
        mon = hold_monitor(ev, cfg, now)
        if any(i["code"] == "overdue_followup" for i in mon["issues"]):
            add("oh_overdue", "high" if high else "medium", "On Hold follow-up is overdue",
                [i["detail"] for i in mon["issues"]], "Make the agreed follow-up now")
    if lead.stage == Stage.NEW.value:
        st = tat_status(lead, cfg, now)
        if st.get("state") == "breached":
            add("tat_breach", "high", "New lead breached the first-attempt TAT",
                [f"Deadline {st['deadline'][:16]}"], "Call immediately; escalate if unassigned")
    if lead.stage in (Stage.IC.value, Stage.OH.value, Stage.REACTIVATED.value, Stage.AI_REACTIVATED.value):
        for c in protection_checks(ev, cfg, now):
            if c["code"] in ("quote_conflict", "quote_unapproved", "quote_expired", "price_mention_unverified"):
                add("quote_risk", "high" if c["status"] == "BLOCKED" else "medium", c["message"],
                    [e.get("quote") for e in c["evidence"]][:3], "Manager to verify and confirm the correct quote")
    for p in ev["promises"]:
        if p.status == "broken" or (p.status == "open" and p.promised_for < now):
            add("missed_promise", "high" if high else "medium", "Follow-up promise to learner was missed",
                [f"'{p.promise_text[:100]}' due {p.promised_for:%Y-%m-%d %H:%M}"],
                "Contact the learner, acknowledge the delay and deliver the promise")
    if lead.stage == Stage.CONVERTED.value:
        issues = [i for i in (lead.stage_details or {}).get("CONVERTED", {}).get("service_issues", [])
                  if isinstance(i, dict) and i.get("status", "open") == "open"]
        if issues:
            add("converted_service_issue", "medium", "Converted learner has unresolved service issues",
                [i.get("description") for i in issues], "Resolve the service issue (retention/refund risk)")
    return items


def revenue_at_risk(db: Session, leads: list[Lead], cfg: dict) -> dict:
    items = [i for lead in leads for i in assess(db, lead, cfg)]
    order = {"high": 0, "medium": 1, "low": 2}
    items.sort(key=lambda i: (order[i["urgency"]], -(float(i["value"]) if i["value"] else 0)))
    totals: dict[str, Decimal] = {}
    counted = set()
    for i in items:
        if i["value"] and i["lead_id"] not in counted:
            totals[i["currency"]] = totals.get(i["currency"], Decimal(0)) + Decimal(i["value"])
            counted.add(i["lead_id"])
    return {"items": items, "leads_at_risk": len({i["lead_id"] for i in items}),
            "value_at_risk_by_currency": {k: str(v) for k, v in totals.items()},
            "leads_with_unknown_value": len({i["lead_id"] for i in items if not i["value"]}),
            "method": "Rules over evidence (follow-up gaps, overdue holds, TAT breaches, quote validity, missed "
                      "promises, unresolved concerns, service issues). Values only from approved quotes or catalog "
                      "list prices; never estimated from lead age."}
