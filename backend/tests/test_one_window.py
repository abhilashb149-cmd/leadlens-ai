"""One-window Leads board and the Super Admin record editor with a recycle bin."""
import os

import pytest

from .conftest import remote_sql
from tests.test_phase1 import _two_leads

pytestmark = pytest.mark.skipif(not os.getenv("LEADLENS_API_URL"), reason="Cloudflare API features")


def _lead_with_transcript(client, admin):
    leads = _two_leads(client, admin)
    ravi = leads["00Q5g000002"]
    files = [("files", ("rc999999902.txt", b"Agent: Hi Ravi\nLearner: The fee is too expensive for me right now.", "text/plain"))]
    r = client.post("/api/transcripts/bulk", headers=admin, files=files)
    assert r.status_code == 200 and r.json()["results"][0]["result"] in ("added", "already_stored"), r.text
    return leads, ravi


def test_board_shows_everything_in_one_row(client, admin, asha):
    leads, ravi = _lead_with_transcript(client, admin)
    r = client.get("/api/leads/board", headers=admin)
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["total"] == 2 and b["totals"]["with_transcript"] >= 1
    row = next(i for i in b["items"] if i["id"] == ravi["id"])
    for k in ("stage_label", "owner_name", "course", "channel", "blocker", "next_activity", "due", "agreed_next_step", "last_call_at",
              "transcripts", "transcripts_missing", "objections"):
        assert k in row
    assert row["transcripts"] >= 1 and row["course"] == "Cloud Architect"
    assert client.get("/api/leads/board?tx=yes", headers=admin).json()["total"] == b["totals"]["with_transcript"]
    assert ravi["id"] in [i["id"] for i in client.get("/api/leads/board?q=ravi.k", headers=admin).json()["items"]]
    # ISMs only see their own leads
    assert client.get("/api/leads/board", headers=asha).status_code == 200


def test_admin_can_add_edit_and_remove_any_record_and_restore_it(client, admin, asha):
    leads, ravi = _lead_with_transcript(client, admin)
    assert client.get("/api/admin/records", headers=asha).status_code == 403
    t = {x["table"]: x["count"] for x in client.get("/api/admin/records", headers=admin).json()["tables"]}
    assert t["leads"] == 2 and t["transcripts"] >= 1
    tx_before = t["transcripts"]
    ravi_tx = remote_sql(f"SELECT COUNT(*) AS n FROM transcripts t JOIN conversations c ON c.id = t.conversation_id WHERE c.lead_id = {ravi['id']}")["rows"][0]["n"]

    # add
    c = client.post("/api/admin/records/course_catalog", headers=admin, json={"sku": "PMP-X", "name": "PMP", "list_price": "799", "is_active": "true"})
    assert c.status_code == 201, c.text
    # edit (audited, lead edits also written to field history)
    e = client.patch(f"/api/admin/records/leads/{ravi['id']}", headers=admin, json={"country": "Kenya", "reason": "Fix"})
    assert e.status_code == 200 and e.json()["changed"] == ["country"], e.text
    assert remote_sql(f"SELECT COUNT(*) AS n FROM lead_field_history WHERE lead_id = {ravi['id']} AND source = 'admin_edit'")["rows"][0]["n"] == 1
    bad = client.patch(f"/api/admin/records/leads/{ravi['id']}", headers=admin, json={"estimated_value": "lots"})
    assert bad.status_code == 422
    assert client.patch(f"/api/admin/records/leads/{ravi['id']}", headers=asha, json={"country": "X"}).status_code == 403

    # remove the lead: it and everything linked go to the recycle bin
    assert client.post(f"/api/admin/records/leads/{ravi['id']}/delete", headers=admin, json={}).status_code == 422
    d = client.post(f"/api/admin/records/leads/{ravi['id']}/delete", headers=admin, json={"reason": "Test lead"})
    assert d.status_code == 200, d.text
    assert d.json()["linked"]["conversations"] >= 1 and d.json()["linked"]["transcripts"] == ravi_tx
    assert client.get("/api/leads/board", headers=admin).json()["total"] == 1
    assert remote_sql("SELECT COUNT(*) AS n FROM transcripts")["rows"][0]["n"] == tx_before - ravi_tx

    # restore brings back every row as it was
    bin_ = client.get("/api/admin/recycle-bin", headers=admin).json()["items"]
    assert bin_[0]["label"] == "Ravi K"
    rs = client.post(f"/api/admin/recycle-bin/{bin_[0]['id']}/restore", headers=admin, json={})
    assert rs.status_code == 200, rs.text
    assert client.get("/api/leads/board", headers=admin).json()["total"] == 2
    assert remote_sql("SELECT COUNT(*) AS n FROM transcripts")["rows"][0]["n"] == tx_before
    assert client.post(f"/api/admin/recycle-bin/{bin_[0]['id']}/restore", headers=admin, json={}).status_code == 409
    acts = {a["action"] for a in remote_sql("SELECT action FROM audit_logs")["rows"]}
    assert {"record_created", "record_edited", "record_removed", "record_restored"} <= acts


def test_missing_connected_list(client, admin):
    _two_leads(client, admin)
    r = client.get("/api/transcripts/missing?connected=1", headers=admin)
    assert r.status_code == 200
