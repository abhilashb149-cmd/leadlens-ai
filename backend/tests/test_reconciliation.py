"""Cross-screen reconciliation and backend permission regression (Cloudflare app).

Rule: every number on Today, Team pulse, Leads, Insights and Admin must come from the same lead records,
and an ISM must never see another ISM's leads on any endpoint. Each figure here is checked against a raw
SQL count of the leads table, so a screen that drifts from the database fails the suite.
"""
import os

import pytest

from tests.conftest import remote_sql
from tests.test_ingestion import csv_bytes, row, run, upload

pytestmark = pytest.mark.skipif(not os.getenv("LEADLENS_API_URL"), reason="Cloudflare API features")


def _load(client, admin):
    rows = [
        row(),  # In Conversation, Asha
        row(**{"Lead ID": "00Q5g000002", "Email": "b@example.com", "Mobile": "+91 90000 22222", "Lead Status": "Converted",
               "Conversation Name": "rc999999902", "Conversation URL": ""}),
        row(**{"Lead ID": "00Q5g000003", "Email": "c@example.com", "Mobile": "+91 90000 33333", "Lead Status": "Not Interested",
               "Conversation Name": "rc999999903", "Conversation URL": ""}),
        # No created date: must still count in all-time totals, as it does on Today and Leads.
        row(**{"Lead ID": "00Q5g000004", "Email": "d@example.com", "Mobile": "+91 90000 44444", "Lead Status": "Attempted to Contact",
               "Created Date": "", "Conversation Name": "rc999999904", "Conversation URL": ""}),
    ]
    run(client, admin, upload(client, admin, csv_bytes(rows)))
    return client.get("/api/leads", headers=admin).json()["items"]


def _sql(q, *args):
    r = remote_sql(q, *args)
    assert r["ok"], r
    return r["rows"]


def _sql_count(where="1=1", *args):
    return _sql(f"SELECT count(*) AS n FROM leads l WHERE {where}", *args)[0]["n"]


def test_counts_reconcile_across_screens(client, admin):
    items = _load(client, admin)
    db_total = _sql_count()
    assert db_total == len(items) == 4
    summary = client.get("/api/leads/summary", headers=admin).json()
    by_stage = {s["code"]: s["count"] for s in summary["stages"]}
    assert sum(by_stage.values()) == db_total                                     # Today stage tiles
    mgmt = client.get("/api/dashboard/management", headers=admin).json()        # Team pulse, all time
    assert mgmt["totals"]["leads"] == db_total
    assert sum(o["total"] for o in mgmt["by_owner"]) == db_total
    assert sum(f["n"] for f in mgmt["funnel"]) == db_total
    assert mgmt["totals"]["converted"] == by_stage["CONVERTED"] == _sql_count("stage = 'CONVERTED'")
    assert mgmt["totals"]["lost"] == by_stage["NOT_INTERESTED"] == _sql_count("stage = 'NOT_INTERESTED'")
    assert mgmt["totals"]["calls"] == _sql("SELECT count(*) AS n FROM conversations")[0]["n"]
    for code, n in by_stage.items():                                              # each tile opens a list of the same size
        assert client.get("/api/leads", headers=admin, params={"stage": code}).json()["total"] == n, code
    reports = client.get("/api/reports", headers=admin).json()                   # Insights > Reports
    assert reports["lead_count"] == db_total


def test_period_filter_matches_leads_list(client, admin):
    _load(client, admin)
    p = {"from": "2026-12-01", "to": "2026-12-31"}
    mgmt = client.get("/api/dashboard/management", headers=admin, params=p).json()
    assert mgmt["totals"]["leads"] == 3  # the lead with no created date is outside any dated period
    for f in mgmt["funnel"]:
        listed = client.get("/api/leads", headers=admin, params={"stage": f["stage"], **p}).json()["total"]
        same_stage = sum(x["n"] for x in mgmt["funnel"] if x["stage"] == f["stage"])
        assert listed == same_stage, f
    assert client.get("/api/leads", headers=admin, params={"from": "12/01/2026"}).status_code == 422


def test_stuck_counts_are_complete(client, admin):
    _load(client, admin)
    _sql("UPDATE leads SET stage_changed_at = '2026-01-01T00:00:00Z', last_activity_at = NULL")
    mgmt = client.get("/api/dashboard/management", headers=admin, params={"age": 7}).json()
    open_leads = _sql_count("stage NOT IN ('CONVERTED', 'NOT_INTERESTED')")
    assert mgmt["ageing_total"] == sum(o["stuck"] for o in mgmt["by_owner"]) == len(mgmt["ageing"]) == open_leads


def test_followup_tracker_shows_lead_names(client, admin):
    items = _load(client, admin)
    lead = items[0]
    r = client.post(f"/api/leads/{lead['id']}/promises", headers=admin,
                    json={"promise_text": "Call back with EMI options", "promised_for": "2026-01-01T10:00:00Z"})
    assert r.status_code in (200, 201), r.text
    t = client.get("/api/followups/tracker", headers=admin).json()
    assert t["broken_promises"][0]["lead_name"] == lead["name"]


def test_ism_sees_only_own_leads_everywhere(client, admin, asha, ben):
    items = _load(client, admin)
    ben_id = next(u["id"] for u in client.get("/api/users", headers=admin).json() if u["email"] == "ben@ll.test")
    mine = items[0]
    assert client.post(f"/api/leads/{mine['id']}/assign", headers=admin, json={"to_user_id": ben_id, "reason": "test"}).status_code == 200
    others = [i for i in items if i["id"] != mine["id"]]
    assert _sql_count("owner_id = ?", ben_id) == 1

    assert client.get("/api/leads", headers=ben).json()["total"] == 1
    assert sum(s["count"] for s in client.get("/api/leads/summary", headers=ben).json()["stages"]) == 1
    m = client.get("/api/dashboard/management", headers=ben).json()
    assert m["totals"]["leads"] == 1 and {o["owner_id"] for o in m["by_owner"]} == {ben_id}
    # ISM cannot widen scope with owner_id
    assert client.get("/api/dashboard/management", headers=ben, params={"owner_id": 1}).json()["totals"]["leads"] == 1
    assert client.get("/api/leads", headers=ben, params={"owner_id": 1}).json()["total"] == 1
    assert client.get("/api/reports", headers=ben).json()["lead_count"] == 1
    assert {x["lead_id"] for x in client.get("/api/revenue-at-risk", headers=ben).json()["items"]} <= {mine["id"]}
    assert {x["lead_id"] for x in client.get("/api/changes", headers=ben).json()["items"]} <= {mine["id"]}
    s = client.get("/api/search", headers=ben, params={"q": "example.com"}).json()
    assert {x["id"] for x in s["leads"]} <= {mine["id"]}
    assert [x["user_id"] for x in client.get("/api/targets", headers=ben).json()["rows"]] == [ben_id]
    for o in others:
        assert client.get(f"/api/leads/{o['id']}", headers=ben).status_code in (403, 404)
        assert client.get(f"/api/leads/{o['id']}/timeline", headers=ben).status_code in (403, 404)
        assert client.post(f"/api/leads/{o['id']}/notes", headers=ben, json={"text": "x"}).status_code in (403, 404)
        assert client.patch(f"/api/leads/{o['id']}/lost-reason", headers=ben, json={"reason": "price"}).status_code in (403, 404)


ADMIN_ONLY = [("GET", "/api/imports"), ("GET", "/api/imports/fields"), ("GET", "/api/admin/config"), ("PUT", "/api/admin/config"),
              ("GET", "/api/admin/audit"), ("GET", "/api/admin/integrations"), ("POST", "/api/admin/jobs/run"),
              ("PUT", "/api/targets"), ("POST", "/api/catalog"), ("POST", "/api/leads"), ("POST", "/api/users"),
              ("GET", "/api/iam/users"), ("GET", "/api/iam/audit")]


@pytest.mark.parametrize("method,path", ADMIN_ONLY)
def test_admin_only_endpoints_refuse_isms(client, asha, method, path):
    r = client.request(method, path, headers=asha, json={})
    assert r.status_code == 403, (method, path, r.status_code)


@pytest.mark.parametrize("method,path", ADMIN_ONLY + [("GET", "/api/leads"), ("GET", "/api/dashboard/management"), ("GET", "/api/search?q=ab")])
def test_endpoints_refuse_anonymous(client, method, path):
    assert client.request(method, path, json={}).status_code == 401, (method, path)


def test_note_is_recorded_on_timeline_with_actor(client, admin):
    lead = _load(client, admin)[0]
    r = client.post(f"/api/leads/{lead['id']}/notes", headers=admin, json={"text": "Asked for weekend batch"})
    assert r.status_code in (200, 201), r.text
    tl = client.get(f"/api/leads/{lead['id']}/timeline", headers=admin).json()
    assert any("weekend batch" in (e.get("summary") or e.get("text") or str(e)) for e in tl)
