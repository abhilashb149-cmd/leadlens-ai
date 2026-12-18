"""Phases 2 to 11 (Cloudflare build): saved views, bulk actions with preview, allocation rules, follow-up reminders
and escalation, automation rules, scorecards and coaching, human call reviews, revenue, Command Centre, Ask LeadLens,
backup, retention and sync history."""
import os
from datetime import datetime, timedelta, timezone

import pytest

from .conftest import remote_sql, uid
from tests.test_phase1 import _two_leads

pytestmark = pytest.mark.skipif(not os.getenv("LEADLENS_API_URL"), reason="Cloudflare API features")


def test_saved_views(client, admin, asha):
    r = client.post("/api/views", headers=asha, json={"name": "My IC", "filters": {"stage": "IC"}})
    assert r.status_code == 201, r.text
    assert client.post("/api/views", headers=asha, json={"name": "All", "filters": {}, "shared": True}).status_code == 403
    assert client.post("/api/views", headers=admin, json={"name": "Team new", "filters": {"stage": "NEW"}, "shared": True}).status_code == 201
    names = {v["name"]: v for v in client.get("/api/views?page=leads", headers=asha).json()}
    assert set(names) == {"My IC", "Team new"} and names["My IC"]["mine"] and not names["Team new"]["mine"]
    assert client.post(f"/api/views/{names['Team new']['id']}/archive", headers=asha).status_code == 404
    assert client.post(f"/api/views/{names['My IC']['id']}/archive", headers=asha).status_code == 200
    assert [v["name"] for v in client.get("/api/views", headers=asha).json()] == ["Team new"]


def test_bulk_assign_preview_then_apply(client, admin, asha, ben):
    leads = _two_leads(client, admin)
    ids = [l["id"] for l in leads.values()]
    body = {"lead_ids": ids, "action": "assign", "to_user_id": uid(client, ben), "reason": "Rebalance", "preview": True}
    assert client.post("/api/leads/bulk", headers=asha, json=body).status_code == 403
    p = client.post("/api/leads/bulk", headers=admin, json=body)
    assert p.status_code == 200 and p.json()["preview"] and all(x["ok"] for x in p.json()["results"]), p.text
    assert {l["owner_name"] for l in client.get("/api/leads", headers=admin).json()["items"]} == {"Asha Rao"}
    r = client.post("/api/leads/bulk", headers=admin, json={**body, "preview": False})
    assert r.status_code == 200 and not r.json()["preview"]
    assert {l["owner_name"] for l in client.get("/api/leads", headers=admin).json()["items"]} == {"Ben Joy"}
    bad = client.post("/api/leads/bulk", headers=admin, json={**body, "action": "stage", "to_stage": "NOPE"})
    assert bad.status_code == 422


def test_allocation_rules(client, admin, asha, ben):
    leads = _two_leads(client, admin, **{"Lead Status": "New"})
    lid = leads["00Q5g000001"]["id"]
    remote_sql("UPDATE leads SET owner_id = NULL WHERE id = ?", lid)
    a, b = uid(client, asha), uid(client, ben)
    r = client.post("/api/admin/allocation", headers=admin, json={"name": "India", "method": "round_robin", "match_country": "india",
                                                                   "pool": [b, a], "active": False})
    assert r.status_code == 200, r.text
    st = client.get("/api/admin/allocation", headers=admin).json()
    assert st["unassigned"] == 1 and st["rules"][0]["pool"][0]["name"] == "Ben Joy"
    p = client.post("/api/admin/allocation/run", headers=admin, json={"preview": True}).json()
    assert [x["to"] for x in p["assigned"]] == ["Ben Joy"]
    assert remote_sql("SELECT owner_id FROM leads WHERE id = ?", lid)["rows"][0]["owner_id"] is None
    # an inactive rule is not used by the scheduler
    client.post("/api/admin/jobs/run", headers=admin)
    assert remote_sql("SELECT owner_id FROM leads WHERE id = ?", lid)["rows"][0]["owner_id"] is None
    done = client.post("/api/admin/allocation/run", headers=admin, json={"preview": False}).json()
    assert [x["to"] for x in done["assigned"]] == ["Ben Joy"]
    row = remote_sql("SELECT source, reason FROM lead_assignments WHERE lead_id = ? ORDER BY id DESC LIMIT 1", lid)["rows"][0]
    assert row == {"source": "allocation", "reason": "Allocation rule: India"}


def test_followup_reminders_escalation_and_automation(client, admin, asha):
    leads = _two_leads(client, admin)
    lid = leads["00Q5g000001"]["id"]
    due = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
    t = client.post(f"/api/leads/{lid}/tasks", headers=asha, json={"title": "Call back", "due_at": due})
    assert t.status_code == 201, t.text
    r = client.post("/api/admin/jobs/run", headers=admin).json()
    assert r["reminders"] == 1, r
    assert client.post("/api/admin/jobs/run", headers=admin).json()["reminders"] == 0  # not twice
    remote_sql("UPDATE follow_up_tasks SET postpone_count = 3 WHERE id = ?", t.json()["id"])
    assert client.post("/api/admin/jobs/run", headers=admin).json()["postponements"] == 1
    kinds = {n["kind"] for n in remote_sql("SELECT kind FROM notifications")["rows"]}
    assert {"task_reminder", "task_postponed"} <= kinds
    a = client.post("/api/admin/automations", headers=admin, json={"name": "Stale IC", "rule": "stale_stage", "action": "notify_admin",
                                                                   "params": {"stage": "IC", "hours": 24}, "active": True})
    assert a.status_code == 200, a.text
    assert client.post("/api/admin/automations", headers=admin, json={"name": "x", "rule": "stale_stage", "action": "notify_admin",
                                                                      "params": {"stage": "NOPE"}}).status_code == 422
    first = client.post(f"/api/admin/automations/{a.json()['id']}/run", headers=admin).json()
    assert first["actions"] >= 1
    assert client.post(f"/api/admin/automations/{a.json()['id']}/run", headers=admin).json()["actions"] == 0
    assert client.get("/api/admin/automations", headers=asha).status_code == 403


def test_push_reminder_endpoint_needs_the_scheduler_token(client, admin, asha):
    assert client.post("/api/internal/push-reminders", json={}).status_code == 403
    remote_sql("INSERT OR IGNORE INTO server_keys (name, value, created_at) VALUES ('scheduler_token', 'tok-123', '2026-12-18')")
    assert client.post("/api/internal/push-reminders", json={}, headers={"X-Scheduler-Token": "tok-124"}).status_code == 403
    r = client.post("/api/internal/push-reminders", json={}, headers={"X-Scheduler-Token": "tok-123"})
    assert r.status_code == 200 and r.json()["pushed"] == 0
    assert client.post("/api/internal/run-jobs", json={}).status_code == 403
    j = client.post("/api/internal/run-jobs", json={}, headers={"X-Scheduler-Token": "tok-123"})
    assert j.status_code == 200 and j.json()["ok"] is True and "reminders" in j.json()


def test_scorecards_and_coaching(client, admin, asha, ben):
    _two_leads(client, admin)
    s = client.get("/api/scorecards?period=month", headers=admin)
    assert s.status_code == 200, s.text
    s = s.json()
    assert len(s["formula"]["measures"]) == 5 and {x["name"] for x in s["isms"]} == {"Asha Rao", "Ben Joy"}
    asha_row = next(x for x in s["isms"] if x["name"] == "Asha Rao")
    assert asha_row["attempts"] >= 1 and "score" in asha_row
    assert [x["name"] for x in client.get("/api/scorecards", headers=asha).json()["isms"]] == ["Asha Rao"]
    a = uid(client, asha)
    assert client.post(f"/api/coaching/{a}", headers=asha, json={"note": "self"}).status_code == 403
    assert client.post(f"/api/coaching/{a}", headers=admin, json={"focus": "Discovery", "note": "Ask about goals earlier"}).status_code == 201
    assert [n["focus"] for n in client.get(f"/api/coaching/{a}", headers=asha).json()] == ["Discovery"]
    assert client.get(f"/api/coaching/{a}", headers=ben).status_code == 404


def test_call_reviews_keep_history_on_override(client, admin, asha):
    _two_leads(client, admin)
    q = client.get("/api/call-reviews", headers=admin).json()
    assert q["queue"], q
    cid = q["queue"][0]["id"]
    scores = {k: 4 for k in q["criteria"]}
    assert client.post(f"/api/conversations/{cid}/reviews", headers=asha, json={"scores": scores}).status_code == 403
    assert client.post(f"/api/conversations/{cid}/reviews", headers=admin, json={"scores": {**scores, "opening": 9}}).status_code == 422
    r1 = client.post(f"/api/conversations/{cid}/reviews", headers=admin, json={"scores": scores, "notes": "Good"})
    assert r1.status_code == 201 and r1.json()["overall"] == 4
    r2 = client.post(f"/api/conversations/{cid}/reviews", headers=admin, json={"scores": {**scores, "next_step": 1}})
    assert r2.json()["replaced"] == 1
    ctx = client.get(f"/api/conversations/{cid}/review-context", headers=admin).json()
    assert len(ctx["history"]) == 2 and ctx["history"][1]["superseded_at"]
    assert [r["overall"] for r in client.get("/api/call-reviews", headers=asha).json()["reviews"]] == [3.5]


def test_revenue_command_centre_and_ask(client, admin, asha):
    _two_leads(client, admin, **{"Lead Status": "Converted"})
    rv = client.get("/api/revenue?period=month", headers=admin)
    assert rv.status_code == 200, rv.text
    assert len(rv.json()["leakage"]["converted_without_payment"]) == 2
    assert client.put("/api/revenue/weights", headers=admin, json={"NEW": 2}).status_code == 422
    cc = client.get("/api/command-centre?period=month", headers=asha)
    assert cc.status_code == 200, cc.text
    cc = cc.json()
    assert cc["scope"] == "Your leads" and set(cc["current"]) >= {"new_leads", "conversions", "net_collected"}
    assert cc["now"]["converted_without_payment"] == 2
    a = client.post("/api/ask", headers=admin, json={"question": "How many leads are there?"}).json()
    assert a["answer"].startswith("2 leads") and len(a["records"]) == 2 and "No AI" in a["method"]
    c = client.post("/api/ask", headers=asha, json={"question": "conversions this month"}).json()
    assert "converted" in c["answer"] and c["data"] == "Your leads only"


def test_backup_retention_and_sync_history(client, admin, asha):
    _two_leads(client, admin)
    assert client.get("/api/admin/backup", headers=asha).status_code == 403
    b = client.get("/api/admin/backup", headers=admin)
    assert b.status_code == 200 and "attachment" in b.headers["content-disposition"]
    body = b.json()
    assert "leads" in body["tables"] and "sessions" not in body["tables"] and "server_keys" not in body["tables"]
    assert "password_hash" not in b.text
    rt = client.get("/api/admin/retention", headers=admin).json()
    assert rt["policy"]["audit_log_years"] == 7 and "Nothing is deleted" in rt["policy"]["note"]
    put = client.put("/api/admin/retention", headers=admin, json={**{k: rt["policy"][k] for k in
        ("audit_log_years", "login_history_months", "transcripts_months", "notifications_months", "deleted_accounts_days")}, "audit_log_years": 8})
    assert put.status_code == 200 and put.json()["policy"]["audit_log_years"] == 8
    sh = client.get("/api/admin/sync-history", headers=admin).json()
    assert sh["salesforce_reports"]["history"] and len(sh["integrations"]) == 3
