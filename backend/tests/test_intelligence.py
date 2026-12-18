import pytest
from datetime import datetime, timedelta, timezone

from app.intelligence.providers import LocalModelProvider, validate_claims

from .conftest import uid

TX = ("Agent: Hi. Learner: I work as a QA engineer with 5 years of experience. I want to move into data science. "
      "The fee of Rs 45,000 is too expensive. Is there a weekend batch? Agent: I will send you the EMI options "
      "and check a 10% discount.")


def iso(d):
    return d.isoformat()


def lead(client, admin, asha, stage="IC", **kw):
    lid = client.post("/api/leads", headers=admin, json={"name": "Ravi", "sf_lead_id": kw.pop("sf", "00QI1"),
                                                         "country": "India", "sku": kw.pop("sku", None),
                                                         "owner_id": uid(client, asha)}).json()["id"]
    if stage != "NEW":
        client.post(f"/api/leads/{lid}/stage", headers=asha, json={"to_stage": stage, "details": kw.pop("details", {})})
    return lid


def test_no_transcript_is_disclosed(client, admin, asha):
    lid = lead(client, admin, asha)
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["decision_status"] == "CAUTION"
    assert any("No conversation records" in l for l in a["limitations"])
    assert a["confidence"] < 0.6
    assert a["next_best_action"]["action_code"] == "revisit_issue"
    assert "transcripts (brief built without reading any conversation)" in a["call_prep"]["missing_information"]
    client.post(f"/api/leads/{lid}/conversations", headers=asha, json={"outcome": "connected", "connected": True})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert any("did not read any actual conversation" in l for l in a["limitations"])


def test_ic_full_history_and_commercial_safeguards(client, admin, asha):
    lid = lead(client, admin, asha, sku="DS-PG")
    t0 = datetime.now(timezone.utc) - timedelta(days=1)
    client.post(f"/api/leads/{lid}/conversations", headers=asha, json={
        "outcome": "connected", "connected": True, "occurred_at": iso(t0), "transcript": TX,
        "url": "https://simplilearn.lightning.force.com/lightning/r/a1Te200000SUoDlEAL/view"})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    nba = a["next_best_action"]
    assert nba["action_code"] == "fulfil_promise" and nba["requires_approval"] is True  # discount promise
    assert nba["evidence"] and nba["why"] and nba["goal"] and nba["capture_next"]
    codes = {c["code"]: c["status"] for c in a["checks"]}
    assert codes["commercial_commitment"] == "CAUTION"
    assert codes["price_mention_unverified"] == "CAUTION"  # 45,000 not in any approved quote/catalog
    assert codes["course_sku"] == "CAUTION"  # SKU not in catalog
    ins = a["stage_insights"]
    assert ins["background"] and ins["goals"] and ins["objections"] and ins["requirements"]
    assert any("Do not offer a new discount" in g for g in ins["guardrails"])
    prep = a["call_prep"]
    assert prep["main_concern"] and prep["promises_already_made"] and prep["outstanding_questions"]
    assert prep["last_meaningful_conversation"]["transcript_status"] == "AVAILABLE"
    # conflicting prices -> BLOCKED, no price invented
    client.post(f"/api/leads/{lid}/quotes", headers=asha, json={"amount": "45000", "currency": "INR", "sku": "DS-PG"})
    client.post(f"/api/leads/{lid}/quotes", headers=asha, json={"amount": "40000", "currency": "INR", "sku": "DS-PG",
                                                                "status": "discussed"})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["decision_status"] == "BLOCKED"
    qc = next(c for c in a["checks"] if c["code"] == "quote_conflict")
    assert "Do not quote any price" in qc["message"]
    # Admin approval resolves conflict (superseding the other)
    qid = client.get(f"/api/leads/{lid}/quotes", headers=asha).json()[-1]["id"]
    assert client.post(f"/api/quotes/{qid}/approve", headers=asha, json={}).status_code == 403
    assert client.post(f"/api/quotes/{qid}/approve", headers=admin, json={}).status_code == 200
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert "quote_conflict" not in {c["code"] for c in a["checks"]}
    # analysis history and recommendation outcome tracking
    hist = client.get(f"/api/leads/{lid}/analyses", headers=asha).json()
    assert len(hist) == 3 and hist[1]["recommendation_status"] == "superseded"
    rid = client.get(f"/api/leads/{lid}/analysis/latest", headers=asha).json()["recommendation_id"]
    assert client.post(f"/api/recommendations/{rid}/outcome", headers=asha,
                       json={"status": "done", "outcome": "Sent EMI plan"}).status_code == 200


def test_ism_cannot_approve_own_quote_status(client, admin, asha):
    lid = lead(client, admin, asha)
    r = client.post(f"/api/leads/{lid}/quotes", headers=asha, json={"amount": "1", "currency": "INR", "status": "approved"})
    assert r.status_code == 422


def test_no_contact_signal_in_transcript_blocks(client, admin, asha):
    lid = lead(client, admin, asha)
    client.post(f"/api/leads/{lid}/conversations", headers=asha, json={
        "connected": True, "transcript": "Learner: Please don't call me again. Remove my number."})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["decision_status"] == "BLOCKED" and a["next_best_action"]["action_code"] == "respect_no_contact"


def test_atc_recovery_avoids_endless_calling(client, admin, asha):
    lid = lead(client, admin, asha, stage="ATC")
    now = datetime.now(timezone.utc)
    for i in range(9):
        client.post(f"/api/leads/{lid}/attempts", headers=asha,
                    json={"outcome": "no_answer", "occurred_at": iso(now - timedelta(days=4, hours=i))})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["next_best_action"]["action_code"] == "switch_channel"
    assert "Stop calling" in a["next_best_action"]["title"]
    st = a["stage_insights"]["contact"]
    assert st["total_attempts"] == 9 and st["connected"] == 0


def test_atc_invalid_number(client, admin, asha):
    lid = lead(client, admin, asha, stage="ATC")
    client.post(f"/api/leads/{lid}/attempts", headers=asha, json={"outcome": "invalid_number"})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["next_best_action"]["action_code"] == "verify_contact_details"


def test_inactive_reason_missed_followup(client, admin, asha):
    lid = lead(client, admin, asha, stage="INACTIVE")
    client.post(f"/api/leads/{lid}/tasks", headers=asha, json={"title": "Call back", "due_at": "2020-01-01T00:00:00Z"})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["stage_insights"]["inactivity"]["evidence_based_reasons"][0]["reason"] == "missed_ism_followup"


def test_ai_reactivated_not_proof_of_interest(client, admin, asha):
    lid = lead(client, admin, asha, stage="AI_REACTIVATED",
               details={"ai_trigger_source": "email_engagement", "ai_trigger_detail": "Clicked brochure link"})
    a = client.post(f"/api/leads/{lid}/analyse", headers=asha).json()
    assert a["stage_insights"]["learner_interest_confirmed"] is False
    assert "not proof of interest" in a["next_best_action"]["title"]
    assert a["stage_insights"]["reactivation"]["trigger"]["ai_generated"] is True


def test_followup_promise_vs_task_vs_action(client, admin, asha):
    lid = lead(client, admin, asha)
    past = datetime.now(timezone.utc) - timedelta(days=2)
    pid = client.post(f"/api/leads/{lid}/promises", headers=asha,
                      json={"promise_text": "Call back with batch dates", "promised_for": iso(past)}).json()["id"]
    f = client.get(f"/api/leads/{lid}/followups", headers=asha).json()
    tid = f["tasks"][0]["id"]
    assert f["tasks"][0]["promise_id"] == pid
    # completing a task is not proof of contact
    client.post(f"/api/tasks/{tid}/complete", headers=asha)
    f = client.get(f"/api/leads/{lid}/followups", headers=asha).json()
    assert f["promises"][0]["status"] == "open"
    tr = f["tracker"]
    assert len(tr["completed_without_contact_evidence"]) == 1 and len(tr["broken_promises"]) == 1
    # an unverified claim stays unverified
    client.post(f"/api/leads/{lid}/actions", headers=asha, json={
        "action_type": "call", "occurred_at": iso(past), "learner_contacted": True, "promise_id": pid})
    assert client.get(f"/api/leads/{lid}/followups", headers=asha).json()["promises"][0]["status"] == "kept_unverified"
    # evidence-backed action
    cid = client.post(f"/api/leads/{lid}/conversations", headers=asha, json={"connected": True,
                                                                             "occurred_at": iso(past)}).json()["id"]
    r = client.post(f"/api/leads/{lid}/actions", headers=asha, json={
        "action_type": "call", "occurred_at": iso(past), "promise_id": pid, "evidence_conversation_id": cid})
    assert r.json()["evidence_verified"] is True
    assert client.get(f"/api/leads/{lid}/followups", headers=asha).json()["promises"][0]["status"] == "kept"


def test_postponements_and_broken_promise_job(client, admin, asha):
    lid = lead(client, admin, asha)
    tid = client.post(f"/api/leads/{lid}/tasks", headers=asha, json={"title": "x", "due_at": "2030-01-01T00:00:00Z"}).json()["id"]
    for d in ("2030-01-02", "2030-01-03"):
        client.post(f"/api/tasks/{tid}/postpone", headers=asha, json={"new_due_at": d + "T00:00:00Z", "reason": "busy"})
    client.post(f"/api/leads/{lid}/promises", headers=asha, json={"promise_text": "p", "promised_for": "2020-01-01T00:00:00Z",
                                                                  "create_task": False})
    assert client.post("/api/admin/jobs/run", headers=admin).json()["promises_marked_broken"] == 1
    tr = client.get("/api/followups/tracker", headers=asha).json()
    assert len(tr["repeated_postponements"]) == 1 and tr["broken_promises"][0]["status"] == "broken"


def test_revenue_at_risk_explainable_no_invented_value(client, admin, asha):
    client.post("/api/catalog", headers=admin, json={"sku": "DS-PG", "name": "DS PG", "list_price": "60000",
                                                     "currency": "INR", "mark_verified": True})
    lid = lead(client, admin, asha, sku="DS-PG")
    old = datetime.now(timezone.utc) - timedelta(days=5)
    client.post(f"/api/leads/{lid}/conversations", headers=asha, json={"connected": True, "occurred_at": iso(old)})
    lid2 = lead(client, admin, asha, sf="00QI2")
    client.post(f"/api/leads/{lid2}/promises", headers=asha, json={"promise_text": "Send brochure",
                                                                   "promised_for": "2020-01-01T00:00:00Z"})
    r = client.get("/api/revenue-at-risk", headers=asha).json()
    kinds = {(i["lead_id"], i["kind"]) for i in r["items"]}
    assert (lid, "ic_no_timely_followup") in kinds and (lid2, "missed_promise") in kinds
    item = next(i for i in r["items"] if i["lead_id"] == lid)
    assert item["urgency"] == "high" and item["value"] == "60000.00" and "Catalog" in item["value_basis"]
    item2 = next(i for i in r["items"] if i["lead_id"] == lid2)
    assert item2["value"] is None and "not estimated" in item2["value_basis"]
    assert r["value_at_risk_by_currency"] == {"INR": "60000.00"}
    assert client.get("/api/revenue-at-risk", headers=admin).json()["leads_at_risk"] == 2


def test_reports(client, admin, asha):
    lead(client, admin, asha)
    lead(client, admin, asha, stage="ATC", sf="00QR2")
    r = client.get("/api/reports", headers=admin).json()
    assert r["stage_distribution"]["data"]["IC"] == 1 and len(r["stage_distribution"]["data"]) == 9
    assert r["stage_distribution"]["type"] == "imported" and r["revenue_at_risk"]["type"] == "ai"
    assert "ism_visibility" in r
    r2 = client.get("/api/reports?stage=ATC", headers=asha).json()
    assert r2["lead_count"] == 1 and "ism_visibility" not in r2


@pytest.mark.inprocess
def test_provider_rejects_fabricated_claims():
    ev = ["Learner: I want weekend batches only."]
    raw = [{"claim": "Wants weekend", "quote": "I want weekend batches only."},
           {"claim": "Has budget 1 lakh", "quote": "my budget is one lakh"}]
    out = validate_claims(raw, ev)
    assert len(out) == 1 and out[0]["claim"] == "Wants weekend"
    assert LocalModelProvider(url="https://api.example.com").enabled is False  # only loopback allowed
    assert LocalModelProvider(url="http://localhost:11434").enabled is True


def test_config_validation(client, admin):
    assert client.put("/api/admin/config", headers=admin, json={"values": {"ai_provider": "openai"}}).status_code == 422
    assert client.put("/api/admin/config", headers=admin, json={"values": {"salesforce_host": "evil.com"}}).status_code == 422
    r = client.put("/api/admin/config", headers=admin, json={"values": {"new_tat_minutes": 20}})
    assert r.json()["new_tat_minutes"] == 20
    assert client.get("/api/admin/audit", headers=admin).json()[0]["action"] == "config_updated"
