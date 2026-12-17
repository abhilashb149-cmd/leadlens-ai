from datetime import datetime, timedelta, timezone

from app.db import SessionLocal
from app.models import Lead, Notification
from app.services.app_config import DEFAULTS
from app.services.leads import scan_tat_breaches, tat_status

from .conftest import REMOTE, remote_sql, uid


def mk(client, admin, owner_h=None, **kw):
    body = {"name": "Priya", "sf_lead_id": kw.pop("sf", "00QA1"), "country": "India", **kw}
    if owner_h:
        body["owner_id"] = uid(client, owner_h)
    r = client.post("/api/leads", headers=admin, json=body)
    assert r.status_code == 201, r.text
    return r.json()["id"]


def test_all_nine_stages_and_history_preserved(client, admin, asha):
    lid = mk(client, admin, asha)
    steps = [("ATC", {}), ("IC", {}),
             ("OH", {"hold_reason": "Waiting for salary credit", "learner_timeline": "Early next month",
                     "expected_followup_date": "2030-01-05", "agreed_next_action": "Call to confirm payment"}),
             ("INACTIVE", {"reason": "unresponsive_learner"}), ("REACTIVATED", {"trigger": "Learner replied to email"}),
             ("IC", {}), ("CONVERTED", {})]
    for st, d in steps:
        r = client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": st, "details": d, "reason": "t"})
        assert r.status_code == 200, r.text
    lead = client.get(f"/api/leads/{lid}", headers=asha).json()
    assert [h["to"] for h in lead["stage_history"]] == ["NEW", "ATC", "IC", "OH", "INACTIVE", "REACTIVATED", "IC", "CONVERTED"]
    assert lead["stage_details"]["OH"]["hold_reason"] == "Waiting for salary credit"  # kept after leaving OH
    assert lead["stage_details"]["REACTIVATED"]["outcome"] == "moved_to_IC"
    # ISM cannot move a converted lead; admin can
    assert client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": "IC"}).status_code == 403
    lid2 = mk(client, admin, asha, sf="00QA2")
    r = client.post(f"/api/leads/{lid2}/stage", headers=asha, json={"to_stage": "NOT_INTERESTED",
                                                                    "details": {"reason": "enrolled_elsewhere"}})
    assert r.status_code == 200
    r = client.post(f"/api/leads/{lid2}/stage", headers=asha, json={"to_stage": "AI_REACTIVATED", "details": {
        "ai_trigger_source": "engagement_model", "ai_trigger_detail": "Opened 3 emails"}})
    assert r.json()["stage_details"]["AI_REACTIVATED"]["learner_interest_confirmed"] is False
    tl = client.get(f"/api/leads/{lid}/timeline", headers=asha).json()
    assert sum(1 for e in tl if e["type"] == "stage_changed") == 7
    assert all(e["actor"] for e in tl)


def test_on_hold_requires_structured_info(client, admin, asha):
    lid = mk(client, admin, asha)
    r = client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": "OH", "details": {"hold_reason": "x"}})
    assert r.status_code == 422 and "learner_timeline" in r.json()["error"]["message"]


def test_not_interested_no_contact_blocks_reactivation(client, admin, asha):
    lid = mk(client, admin, asha)
    client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": "NOT_INTERESTED",
                                                               "details": {"reason": "explicit_no_contact"}})
    assert client.get(f"/api/leads/{lid}", headers=asha).json()["no_contact"] is True
    for st, d in (("REACTIVATED", {"trigger": "x"}), ("AI_REACTIVATED", {"ai_trigger_source": "a", "ai_trigger_detail": "b"})):
        assert client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": st, "details": d}).status_code == 409
    assert client.post(f"/api/leads/{lid}/attempts", headers=asha, json={"outcome": "no_answer"}).status_code == 409
    # only admin can lift
    assert client.post(f"/api/leads/{lid}/no-contact", headers=asha,
                       json={"no_contact": False, "reason": "x"}).status_code == 403
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["next_best_action"]["action_code"] == "respect_no_contact" and a["decision_status"] == "BLOCKED"


def test_reassignment_handover_keeps_history(client, admin, asha, ben):
    lid = mk(client, admin, asha)
    client.post(f"/api/leads/{lid}/promises", headers=asha,
                json={"promise_text": "Send EMI options", "promised_for": "2030-01-01T10:00:00Z"})
    client.post(f"/api/leads/{lid}/quotes", headers=asha, json={"amount": "45000", "currency": "INR", "sku": "DS-PG"})
    r = client.post(f"/api/leads/{lid}/assign", headers=admin, json={"to_user_id": uid(client, ben), "reason": "Leave"})
    h = r.json()["handover"]
    assert h["open_promises"][0]["text"] == "Send EMI options" and h["offers"][0]["amount"] == "45000.00"
    assert client.get(f"/api/leads/{lid}", headers=asha).status_code == 404
    lead = client.get(f"/api/leads/{lid}", headers=ben).json()
    assert len(lead["assignments"]) == 2
    tl = client.get(f"/api/leads/{lid}/timeline", headers=ben).json()
    assert any(e["type"] == "promise_made" for e in tl)  # new ISM sees full history
    assert any(n["kind"] == "lead_assigned" for n in client.get("/api/notifications", headers=ben).json())


def test_duplicate_profile_prevented(client, admin):
    mk(client, admin, email="p@x.com")
    r = client.post("/api/leads", headers=admin, json={"name": "P2", "sf_lead_id": "00QZ", "email": "p@x.com"})
    assert r.status_code == 409


def test_tat_and_attempt_vs_connection(client, admin, asha):
    lid = mk(client, admin, asha)
    lead = client.get(f"/api/leads/{lid}", headers=asha).json()
    assert lead["tat"]["state"] in ("pending", "due_soon")
    r = client.post(f"/api/leads/{lid}/attempts", headers=asha, json={"outcome": "no_answer"})
    assert r.json()["connected"] is False
    l2 = r.json()["lead"]
    assert l2["first_attempt_at"] and l2["first_connected_at"] is None and l2["tat"]["state"] == "met"
    r = client.post(f"/api/leads/{lid}/attempts", headers=asha, json={"outcome": "connected", "duration_seconds": 300})
    assert r.json()["connected"] is True and r.json()["lead"]["first_connected_at"]


def test_tat_breach_escalation(client):
    if REMOTE:
        import httpx
        asha_id = remote_sql("SELECT id FROM users WHERE email = 'asha@ll.test'")["rows"][0]["id"]
        t = (datetime.now(timezone.utc) - timedelta(minutes=45)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        assert remote_sql("INSERT INTO leads (lead_uid, name, sf_lead_id, owner_id, stage, stage_changed_at, assigned_at, "
                          "tat_breached, no_contact, phone_invalid, stage_details, learner_profile, created_at, updated_at) "
                          "VALUES ('u1', 'Late', '00QL', ?, 'NEW', ?, ?, 0, 0, 0, '{}', '{}', ?, ?)", asha_id, t, t, t, t)["ok"]
        scan = lambda: httpx.post(f"{REMOTE}/api/__test__/scan-tat", timeout=30).json()["count"]  # noqa: E731
        assert scan() == 1
        scan()
        kinds = sorted(r["kind"] for r in remote_sql("SELECT kind FROM notifications")["rows"])
        assert kinds == ["tat_breach", "tat_escalation"]
        assert remote_sql("SELECT tat_breached FROM leads WHERE sf_lead_id = '00QL'")["rows"][0]["tat_breached"] == 1
        return
    with SessionLocal() as db:
        from app.models import User
        asha = db.query(User).filter_by(email="asha@ll.test").one()
        l = Lead(name="Late", sf_lead_id="00QL", owner_id=asha.id, stage="NEW", stage_details={}, learner_profile={},
                 assigned_at=datetime.now(timezone.utc) - timedelta(minutes=45))
        db.add(l)
        db.commit()
        assert tat_status(l, DEFAULTS)["state"] == "breached"
        assert scan_tat_breaches(db, DEFAULTS) == 1
        scan_tat_breaches(db, DEFAULTS)
        db.commit()
        kinds = sorted(n.kind for n in db.query(Notification).all())
        assert kinds == ["tat_breach", "tat_escalation"]  # deduplicated, owner + admin
        assert l.tat_breached


def test_hold_extension_and_monitor(client, admin, asha):
    lid = mk(client, admin, asha)
    client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": "OH", "details": {
        "hold_reason": "later", "learner_timeline": "next month", "expected_followup_date": "2020-01-01",
        "agreed_next_action": "call"}})
    for i in range(3):
        assert client.post(f"/api/leads/{lid}/hold/extend", headers=asha,
                           json={"new_followup_date": f"2020-02-0{i+1}", "reason": "asked"}).status_code == 200
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    codes = {i["code"] for i in a["stage_insights"]["hold_validity"]["issues"]}
    assert {"unclear_hold_reason", "overdue_followup", "repeated_extensions", "review_stage"} <= codes
    assert a["next_best_action"]["action_code"] == "escalate_to_manager"


def test_converted_journey(client, admin, asha):
    lid = mk(client, admin, asha)
    client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": "CONVERTED"})
    client.patch(f"/api/leads/{lid}/converted", headers=asha, json={"enrolment_date": "2026-12-01",
                                                                     "add_service_issue": "LMS login not working"})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["next_best_action"]["action_code"] == "resolve_service_issue"
    client.patch(f"/api/leads/{lid}/converted", headers=asha, json={"resolve_service_issue_index": 0})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["next_best_action"]["action_code"] == "no_action"  # no automatic cross-sell
    client.patch(f"/api/leads/{lid}/converted", headers=asha, json={"next_certification_interest": "Asked about PMP"})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["next_best_action"]["action_code"] == "explore_next_certification"
