"""Cloudflare app only: targets, deal value, lost-reason picker, close-date counts, since-last-upload."""
import os

import pytest

from tests.test_ingestion import csv_bytes, row, run, upload

pytestmark = pytest.mark.skipif(not os.getenv("LEADLENS_API_URL"), reason="Cloudflare API features")


def _load(client, admin):
    rows = [row(**{"Lead Status": "Converted"}),
            row(**{"Lead ID": "00Q5g000002", "Email": "n@example.com", "Mobile": "+91 90000 22222",
                   "Lead Status": "Not Interested", "Conversation Name": "rc999999902", "Conversation URL": ""})]
    run(client, admin, upload(client, admin, csv_bytes(rows)))
    items = client.get("/api/leads", headers=admin).json()["items"]
    return {i["stage"]: i for i in items}


def test_stage_age_starts_from_salesforce_activity(client, admin):
    by = _load(client, admin)
    # Last Activity 15/12 11:00 is before the report time 16/12 08:00, so the stage clock starts there.
    assert by["CONVERTED"]["stage_changed_at"].startswith("2026-12-15")


def test_deal_value_targets_and_pace(client, admin, asha):
    by = _load(client, admin)
    conv, ni = by["CONVERTED"], by["NOT_INTERESTED"]
    assert client.patch(f"/api/leads/{ni['id']}/deal", headers=admin, json={"deal_value": 1}).status_code == 409
    assert client.patch(f"/api/leads/{conv['id']}/deal", headers=admin,
                        json={"deal_value": 50000, "collected_amount": 60000}).status_code == 422
    r = client.patch(f"/api/leads/{conv['id']}/deal", headers=admin, json={"deal_value": 50000, "collected_amount": 20000})
    assert r.status_code == 200, r.text
    month = conv["stage_changed_at"][:7]
    users = {u["email"]: u["id"] for u in client.get("/api/users", headers=admin).json()}
    assert client.put("/api/targets", headers=asha, json={"month": month, "rows": []}).status_code == 403
    r = client.put("/api/targets", headers=admin, json={"month": month, "rows": [
        {"user_id": users["asha@ll.test"], "closures": 4, "revenue": 200000, "collection": 100000}]})
    assert r.status_code == 200, r.text
    t = client.get("/api/targets", headers=admin, params={"month": month}).json()
    a = next(x for x in t["rows"] if x["user_id"] == users["asha@ll.test"])
    assert (a["closures_target"], a["closed"], a["revenue"], a["collected"]) == (4, 1, 50000, 20000)
    mine = client.get("/api/targets", headers=asha, params={"month": month}).json()
    assert [x["user_id"] for x in mine["rows"]] == [users["asha@ll.test"]] and mine["can_edit"] is False
    d = client.get("/api/dashboard/management", headers=admin, params={"from": month + "-01"}).json()
    assert d["totals"]["closed_in_period"] == 1 and d["totals"]["revenue_in_period"] == 50000


def test_lost_reason_picker_and_changes(client, admin, asha):
    by = _load(client, admin)
    ni, conv = by["NOT_INTERESTED"], by["CONVERTED"]
    assert client.patch(f"/api/leads/{conv['id']}/lost-reason", headers=admin, json={"reason": "price"}).status_code == 409
    assert client.patch(f"/api/leads/{ni['id']}/lost-reason", headers=admin, json={"reason": "nope"}).status_code == 422
    r = client.patch(f"/api/leads/{ni['id']}/lost-reason", headers=asha, json={"reason": "price", "note": "Wants EMI"})
    assert r.status_code == 200, r.text
    d = client.get("/api/dashboard/management", headers=admin).json()
    assert d["totals"]["lost"] == 1 and d["lost"][0]["picked"] == "price"
    c = client.get("/api/changes", headers=admin)
    assert c.status_code == 200 and "items" in c.json() and "counts" in c.json()


def test_platform_search(client, admin, asha, ben):
    _load(client, admin)
    r = client.get("/api/search", headers=admin, params={"q": "Ravi"}).json()
    assert {l["name"] for l in r["leads"]} == {"Ravi Kumar"} and r["leads"][0]["owner"] == "Asha Rao"
    tx = client.get("/api/search", headers=admin, params={"q": "EMI options"}).json()["transcripts"]
    assert tx and tx[0]["name"] == "Ravi Kumar" and "EMI options" in tx[0]["snip"]
    assert client.get("/api/search", headers=admin, params={"q": "98765"}).json()["leads"]
    assert client.get("/api/search", headers=admin, params={"q": "Asha"}).json()["users"]
    assert client.get("/api/search", headers=admin, params={"q": "converted"}).json()["leads"]
    # an ISM sees only their own leads and no users
    other = client.get("/api/search", headers=ben, params={"q": "Ravi"}).json()
    assert other["leads"] == [] and other["transcripts"] == [] and other["users"] == []
    assert client.get("/api/search", headers=admin, params={"q": "%"}).json()["leads"] == []
