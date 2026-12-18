"""Phase 1 data foundation (Cloudflare build): scheduler run log, data health, catalog upload + lead matching,
payments, duplicate review with merge and undo, and merged Salesforce IDs routing later imports to the kept lead."""
import os

import pytest

from .conftest import remote_sql
from tests.test_ingestion import csv_bytes, row, run, upload

pytestmark = pytest.mark.skipif(not os.getenv("LEADLENS_API_URL"), reason="Cloudflare API features")


def _two_leads(client, admin, **kw):
    rows = [row(**{"SKU": "", **kw}),
            row(**{"Lead ID": "00Q5g000002", "Learner Name": "Ravi K", "Email": "ravi.k@example.com", "Mobile": "+91 90000 22222",
                   "SKU": "", "Course": "Cloud Architect", "Conversation Name": "rc999999902", "Conversation URL": "", **kw})]
    run(client, admin, upload(client, admin, csv_bytes(rows)))
    return {i["sf_lead_id"]: i for i in client.get("/api/leads", headers=admin).json()["items"]}


def test_monitor_runs_are_recorded_and_health_shows_gaps(client, admin, asha):
    assert client.post("/api/admin/jobs/run", headers=asha).status_code == 403
    r = client.post("/api/admin/jobs/run", headers=admin)
    assert r.status_code == 200 and set(r.json()) == {"tat_breaches", "promises_marked_broken"}, r.text
    _two_leads(client, admin)
    h = client.get("/api/admin/data-health", headers=admin)
    assert h.status_code == 200, h.text
    h = h.json()
    assert h["job_runs"][0]["trigger"] == "manual" and h["job_runs"][0]["status"] == "ok"
    assert h["counts"]["leads"] == 2 and h["counts"]["no_course"] == 2 and h["last_import"]["filename"] == "report.csv"
    assert client.get("/api/admin/data-health", headers=asha).status_code == 403


def test_catalog_upload_prices_and_lead_matching(client, admin, asha):
    leads = _two_leads(client, admin)
    assert client.post("/api/catalog/import", headers=asha, json={"rows": [{"sku": "X", "name": "X"}]}).status_code == 403
    bad = client.post("/api/catalog/import", headers=admin, json={"rows": [{"sku": "DS-PG"}, {"sku": "CA", "name": "Cloud", "list_price": "-1"}]})
    assert bad.status_code == 422 and "nothing was saved" in bad.json()["error"]["message"]
    assert client.get("/api/catalog", headers=admin).json() == []
    r = client.post("/api/catalog/import", headers=admin, json={"rows": [
        {"sku": "DS-PG", "name": "Data Science PG", "list_price": "120000", "currency": "INR"},
        {"sku": "CLD-ARCH", "name": "Cloud Architect Masters", "aliases": "Cloud Architect; AWS Architect", "list_price": 90000}]})
    assert r.status_code == 200, r.text
    assert (r.json()["created"], r.json()["matched"]) == (2, 2)
    by = {i["sf_lead_id"]: i for i in client.get("/api/leads", headers=admin).json()["items"]}
    assert by["00Q5g000001"]["sku"] == "DS-PG" and by["00Q5g000002"]["sku"] == "CLD-ARCH"
    cat = {c["sku"]: c for c in client.get("/api/catalog", headers=admin).json()}
    assert cat["CLD-ARCH"]["aliases"] == ["Cloud Architect", "AWS Architect"] and cat["DS-PG"]["list_price"] == "120000.00"
    # re-upload updates the price, never clears a lead's course
    r = client.post("/api/catalog/import", headers=admin, json={"rows": [{"sku": "DS-PG", "name": "Data Science PG", "list_price": 125000}]})
    assert (r.json()["created"], r.json()["updated"], r.json()["matched"]) == (0, 1, 0)
    hist = remote_sql("SELECT field, old_value, new_value, source FROM lead_field_history WHERE lead_id = ? AND field = 'sku'", leads["00Q5g000001"]["id"])
    assert hist["rows"] == [{"field": "sku", "old_value": None, "new_value": "DS-PG", "source": "catalog_match"}]


def test_payments_committed_received_refund_and_void(client, admin, asha, ben):
    leads = _two_leads(client, admin, **{"Lead Status": "Converted"})
    lid = leads["00Q5g000001"]["id"]
    base = f"/api/leads/{lid}/payments"
    assert client.post(base, headers=ben, json={"kind": "committed", "amount": 1}).status_code == 404  # not Ben's lead
    assert client.post(base, headers=asha, json={"kind": "received", "amount": 100}).status_code == 422  # needs paid_at
    assert client.post(base, headers=asha, json={"kind": "committed", "amount": 0}).status_code == 422
    assert client.post(base, headers=asha, json={"kind": "committed", "amount": 120000, "due_date": "2027-01-31"}).status_code == 201
    r = client.post(base, headers=asha, json={"kind": "received", "amount": 40000, "paid_at": "2026-12-17", "method": "UPI",
                                              "reference": "UTR123", "instalment_no": 1})
    assert r.status_code == 201, r.text
    first = r.json()["id"]
    assert client.post(base, headers=asha, json={"kind": "refund", "amount": 50000, "paid_at": "2026-12-18"}).status_code == 422
    assert client.post(base, headers=asha, json={"kind": "refund", "amount": 5000, "paid_at": "2026-12-18"}).status_code == 201
    g = client.get(base, headers=asha).json()
    assert g["totals"] == {"currency": "INR", "committed": "120000.00", "received": "40000.00", "refunded": "5000.00",
                           "net_received": "35000.00", "outstanding": "85000.00", "has_evidence": True}
    lead = client.get(f"/api/leads/{lid}", headers=admin).json()
    assert float(lead["collected_amount"]) == 35000
    # manual edits of collected amount are refused once payments exist; the estimate stays separate
    assert client.patch(f"/api/leads/{lid}/deal", headers=admin, json={"collected_amount": 1}).status_code == 409
    assert client.patch(f"/api/leads/{lid}/deal", headers=admin, json={"deal_value": 150000}).status_code == 200
    # void keeps the record and recalculates
    assert client.post(f"/api/payments/{first}/void", headers=ben, json={"reason": "wrong"}).status_code == 404
    assert client.post(f"/api/payments/{first}/void", headers=asha, json={"reason": ""}).status_code == 422
    assert client.post(f"/api/payments/{first}/void", headers=asha, json={"reason": "Bank reversed it"}).status_code == 200
    assert client.post(f"/api/payments/{first}/void", headers=admin, json={"reason": "again"}).status_code == 409
    g = client.get(base, headers=admin).json()
    assert len(g["payments"]) == 3 and [p["voided"] for p in g["payments"] if p["id"] == first] == [True]
    assert g["totals"]["received"] == "0.00" and g["totals"]["has_evidence"] is False
    assert remote_sql("SELECT COUNT(*) AS n FROM payments")["rows"][0]["n"] == 3
    h = client.get("/api/admin/data-health", headers=admin).json()["counts"]
    assert (h["converted"], h["converted_no_payment"]) == (2, 2)


def test_duplicate_review_merge_undo_and_alias_routing(client, admin, asha):
    leads = _two_leads(client, admin)
    a, b = leads["00Q5g000001"], leads["00Q5g000002"]
    assert client.get("/api/admin/duplicates", headers=asha).status_code == 403
    assert client.get("/api/admin/duplicates", headers=admin).json()["groups"] == []
    remote_sql("UPDATE leads SET email = 'RAVI@example.com' WHERE id = ?", b["id"])  # same person, second enquiry
    groups = client.get("/api/admin/duplicates", headers=admin).json()["groups"]
    assert len(groups) == 1 and [l["id"] for l in groups[0]["leads"]] == [a["id"], b["id"]] and groups[0]["matched_on"] == ["email"]
    before = {t: remote_sql(f"SELECT COUNT(*) AS n FROM {t} WHERE lead_id = ?", b["id"])["rows"][0]["n"]
              for t in ("conversations", "lead_timeline_events", "source_records")}
    assert before["lead_timeline_events"] > 0
    r = client.post("/api/admin/duplicates/merge", headers=admin, json={"keep_id": a["id"], "merge_id": b["id"]})
    assert r.status_code == 200, r.text
    merge_id = r.json()["merge_id"]
    assert client.get(f"/api/leads/{b['id']}", headers=admin).status_code == 404
    assert client.get("/api/admin/duplicates", headers=admin).json()["groups"] == []
    for t, n in before.items():
        assert remote_sql(f"SELECT COUNT(*) AS n FROM {t} WHERE lead_id = ?", a["id"])["rows"][0]["n"] >= n
    snap = remote_sql("SELECT snapshot FROM lead_merges WHERE id = ?", merge_id)["rows"][0]["snapshot"]
    assert '"00Q5g000002"' in snap
    # a later report row for the merged Salesforce ID updates the kept lead, no conflict and no new lead
    rep = run(client, admin, upload(client, admin, csv_bytes([row(**{"Lead ID": "00Q5g000002", "Learner Name": "Ravi K",
        "Email": "ravi.k@example.com", "Mobile": "+91 90000 22222", "Conversation Name": "rc999999903", "Conversation URL": "",
        "Report Date": "17/12/2026 08:00"})]), "later.csv"))
    assert "conflict" not in rep["summary"]["outcomes"], rep["summary"]
    assert client.get("/api/leads", headers=admin).json()["total"] == 1
    # undo restores the lead and its records
    u = client.post(f"/api/admin/duplicates/merges/{merge_id}/undo", headers=admin)
    assert u.status_code == 200, u.text
    assert client.get(f"/api/leads/{b['id']}", headers=admin).json()["sf_lead_id"] == "00Q5g000002"
    for t, n in before.items():
        assert remote_sql(f"SELECT COUNT(*) AS n FROM {t} WHERE lead_id = ?", b["id"])["rows"][0]["n"] == n
    assert client.post(f"/api/admin/duplicates/merges/{merge_id}/undo", headers=admin).status_code == 409
    # keep both hides the group
    assert client.post("/api/admin/duplicates/keep-both", headers=admin, json={"lead_ids": [b["id"], a["id"]]}).status_code == 200
    assert client.get("/api/admin/duplicates", headers=admin).json()["groups"] == []
    # leads with nothing in common are never merged
    remote_sql("UPDATE leads SET email = 'other@example.com', phone = NULL WHERE id = ?", b["id"])
    assert client.post("/api/admin/duplicates/merge", headers=admin, json={"keep_id": a["id"], "merge_id": b["id"]}).status_code == 422
