"""Cloudflare app only: features carried over from the first leadlens.pages.dev build."""
import os

import pytest

from tests.test_ingestion import H, csv_bytes, row, run, upload

pytestmark = pytest.mark.skipif(not os.getenv("LEADLENS_API_URL"), reason="Cloudflare API features")
H2 = H + ["Comments"]


def test_pain_points_sf_status_rc_search_and_team_dashboard(client, admin, asha):
    rows = [row(**{"Comments": "Fee too high; wants EMI", "Call Summary": "Discussed the course"}),
            row(**{"Lead ID": "00Q5g000002", "Email": "d@example.com", "Mobile": "+91 90000 11111", "Lead Status": "Duplicate",
                   "Conversation Name": "rc999999901", "Conversation URL": "", "Comments": "Already enrolled elsewhere"})]
    b = upload(client, admin, csv_bytes(rows, H2))
    assert b["column_mapping"]["pain_points"] == "Comments"
    assert run(client, admin, b)["summary"]["outcomes"] == {"created": 2}
    hit = client.get("/api/leads", headers=admin, params={"q": "rc999999901"}).json()["items"]
    assert len(hit) == 1 and hit[0]["stage"] == "INACTIVE"
    assert client.get("/api/leads", headers=admin, params={"q": "9000011111"}).json()["total"] == 1
    conv = client.get(f"/api/leads/{hit[0]['id']}/conversations", headers=admin).json()[0]
    assert "Pain points: Already enrolled elsewhere" in str(conv)
    d = client.get("/api/dashboard/management", headers=admin).json()
    # Duplicates and junk are kept apart from lost.
    assert d["totals"]["leads"] == 2 and d["totals"]["lost"] == 0 and d["totals"]["junk"] == 1
    assert {f["status"] for f in d["funnel"]} == {"Duplicate", "In Conversation"}
    assert client.get("/api/dashboard/management", headers=asha).json()["totals"]["leads"] == 2  # both are Asha's


def test_temporary_password_must_be_changed(client, admin):
    u = client.post("/api/users", headers=admin, json={"email": "new@ll.test", "full_name": "New Ism", "password": "Temporary123"}).json()
    assert u["must_change_password"] is True
    r = client.post("/api/auth/login", json={"email": "new@ll.test", "password": "Temporary123"}).json()
    assert r["user"]["must_change_password"] is True
    h = {"Authorization": f"Bearer {r['access_token']}"}
    assert client.post("/api/auth/change-password", headers=h, json={"current_password": "Temporary123", "new_password": "Temporary123"}).status_code == 400
    assert client.post("/api/auth/change-password", headers=h, json={"current_password": "Temporary123", "new_password": "MyOwnPass456"}).status_code == 200
    assert client.get("/api/auth/me", headers=h).json()["must_change_password"] is False
