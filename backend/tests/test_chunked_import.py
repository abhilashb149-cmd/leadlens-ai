"""Cloudflare port only: big files are imported in chunks under the 50-queries-per-request limit."""
import os

import pytest

from tests.test_ingestion import H, csv_bytes, row, upload

pytestmark = pytest.mark.skipif(not os.getenv("LEADLENS_API_URL"), reason="chunked import is a Cloudflare API feature")


def rows(n):
    out = []
    for i in range(n):
        for j in range(3):  # each lead has 3 call rows, kept together in one chunk
            out.append(row(**{"Lead ID": f"00Q5g{i:06d}", "Learner Name": f"Learner {i}", "Email": f"l{i}@example.com",
                              "Mobile": f"+91 98{i:08d}", "Conversation Name": f"rc{i:06d}{j}",
                              "Conversation URL": "", "Transcript": f"Agent: call {j}. Learner: Can I pay in EMI? ({i})"}))
    return out


def chunked(client, h, b, mode, size=40):
    start, state, total = 2, None, None
    while True:
        r = client.post(f"/api/imports/{b['id']}/{mode}", headers=h,
                        json={"mapping": b["column_mapping"], "start": start, "size": size, "state": state})
        assert r.status_code == 200, r.text
        assert int(r.headers["X-D1-Queries"]) <= 50
        j = r.json()
        total = j["summary"]
        if j["done"]:
            return total
        start, state = j["next_start"], j["state"]


def test_chunked_preview_and_commit(client, admin, asha):
    b = upload(client, admin, csv_bytes(rows(120)))
    p = chunked(client, admin, b, "preview")
    assert p["outcomes"] == {"created": 120, "updated": 240} and p["rows"] == 360
    assert client.get("/api/leads", headers=admin).json()["total"] == 0
    c = chunked(client, admin, b, "commit")
    assert c["outcomes"] == p["outcomes"] and c["conversations_added"] == 360
    assert client.get("/api/leads", headers=admin).json()["total"] == 120
    assert client.get(f"/api/imports/{b['id']}", headers=admin).json()["status"] == "committed"
    again = chunked(client, admin, upload(client, admin, csv_bytes(rows(120))), "commit")
    assert again["outcomes"] == {"unchanged": 360}
