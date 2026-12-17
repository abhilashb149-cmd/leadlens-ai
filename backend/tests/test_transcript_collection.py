"""User-driven transcript collection: dialer links, missing queue, bulk file drop and multi-paste."""
from tests.test_ingestion import run
from tests.test_sf_export_shape import _xlsx, up

H = ["Lead ID", "Full Name", "Email", "Lead Status", "Lead Owner", "Conversation Name", "Call Date", "Duration (Seconds)",
     "Disposition"]


def _seed(client, admin):
    rows = [["00Q5g00000AAAAA", "Ana Test", "ana@example.test", "In Conversation", "Asha R", "rc500000001",
             "15/12/2026 10:00", "312", "Connected"],
            ["00Q5g00000BBBBB", "Bo Test", "bo@example.test", "In Conversation", "Ben K", "rc500000002",
             "15/12/2026 11:00", "45", "Connected"]]
    b = up(client, admin, _xlsx(H, rows))
    assert b["column_mapping"]["call_duration"] == "Duration (Seconds)"
    run(client, admin, b)


def test_missing_queue_links_and_bulk(client, admin, asha):
    _seed(client, admin)
    q = client.get("/api/transcripts/missing", headers=admin).json()
    assert q["total"] == 2 and q["items"][0]["dialer_url"].startswith("https://analytics.revenue.io/conversations/rc5")
    mine = client.get("/api/transcripts/missing", headers=asha).json()
    assert [i["conversation_name"] for i in mine["items"]] == ["rc500000001"]  # ISM sees own calls only
    files = [("files", ("rc500000001.txt", b"Agent: Hi\nLearner: The fee is too expensive.", "text/plain")),
             ("files", ("transcript.txt", b"Call rc500000002\nAgent: Hello", "text/plain")),
             ("files", ("notes.txt", b"no id here", "text/plain")),
             ("files", ("x.exe", b"MZ", "application/octet-stream"))]
    r = client.post("/api/transcripts/bulk", headers=asha, files=files).json()["results"]
    assert [x["result"] for x in r] == ["added", "unmatched", "unmatched", "rejected"]  # rc…02 is Ben's lead
    again = client.post("/api/transcripts/bulk", headers=asha, files=files[:1]).json()["results"]
    assert again[0]["result"] == "already_stored"
    assert client.get("/api/transcripts/missing", headers=asha).json()["total"] == 0


def test_multi_paste(client, admin):
    _seed(client, admin)
    text = "rc500000001\nAgent: Hi\nLearner: Can I pay in EMI?\n\nrc500000002:\nAgent: Calling back\n"
    r = client.post("/api/transcripts/paste", headers=admin, json={"content": text}).json()["results"]
    assert [x["result"] for x in r] == ["added", "added"]
    lead = client.get("/api/leads", headers=admin, params={"q": "Ana"}).json()["items"][0]
    conv = client.get(f"/api/leads/{lead['id']}/conversations", headers=admin).json()[0]
    assert conv["transcript_status"] == "AVAILABLE" and conv["dialer_url"].endswith("/rc500000001")
    assert client.post("/api/transcripts/paste", headers=admin, json={"content": "no ids"}).status_code == 422


def test_bulk_drop_multi_call_csv(client, admin):
    _seed(client, admin)
    csv_text = ("Conversation Name,Lead ID,Lead Name,Rep,Call Date/Time,Duration,Timestamp,Speaker,Text\n"
                "rc500000001,00Q5g00000AAAAA,Ana Test,Asha R,15/12/2026 10:00,5m,00:01,Asha,Hello\n"
                "rc500000001,00Q5g00000AAAAA,Ana Test,Asha R,15/12/2026 10:00,5m,00:05,Ana,Hi\n"
                "rc500000002,00Q5g00000BBBBB,Bo Test,Ben K,15/12/2026 11:00,1m,00:01,Ben,Hello Bo\n")
    r = client.post("/api/transcripts/bulk", headers=admin,
                    files=[("files", ("revenue_export.csv", csv_text.encode(), "text/csv"))]).json()["results"]
    assert [x["result"] for x in r] == ["added", "added"]


def test_not_recorded_calls_leave_missing_queue(client, admin):
    _seed(client, admin)
    hdr = "Conversation Name,Lead ID,Lead Name,Rep,Call Date/Time,Duration,Timestamp,Speaker,Text,Transcript Status\n"
    # Data Control path: rc…01 not recorded (single row, empty text)
    b = client.post("/api/imports", headers=admin, files={"file": ("t.csv", (
        hdr + "rc500000001,00Q5g00000AAAAA,Ana Test,Asha R,12/15/2026 10:00am,0:20,,,,Not recorded\n").encode(), "text/csv")}).json()
    s = run(client, admin, b)["summary"]
    assert s["flags"].get("no_transcript_in_dialer") == 1
    # bulk drop path: rc…02 too short to transcribe
    r = client.post("/api/transcripts/bulk", headers=admin, files=[("files", ("x.csv", (
        hdr + "rc500000002,00Q5g00000BBBBB,Bo Test,Ben K,12/15/2026 11:00am,0:05,,,,No transcript\n").encode(), "text/csv"))]).json()
    assert r["results"][0]["result"] == "no_transcript"
    assert client.get("/api/transcripts/missing", headers=admin).json()["total"] == 0
