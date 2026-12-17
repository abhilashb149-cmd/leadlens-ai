import pytest
import csv
import io

import openpyxl

H = ["Lead ID", "Learner Name", "Email", "Mobile", "Country", "Cluster", "Lead Owner", "Lead Status",
     "Assigned Date", "Course", "SKU", "Created Date", "Last Activity", "Conversation Name", "Conversation URL",
     "Call Date", "Call Duration", "Call Outcome", "Transcript", "Call Summary", "Enrollment Status", "Report Date"]
URL = "https://simplilearn.lightning.force.com/lightning/r/{}/view"
TX = ("Agent: Hi this is Asha. Learner: I work as a QA engineer. I want to move into data science. "
      "The fee of Rs 45,000 is too expensive. Can I pay in EMI? Agent: I will send you the EMI options tomorrow.")


def row(**kw):
    base = {"Lead ID": "00Q5g000001", "Learner Name": "Ravi Kumar", "Email": "ravi@example.com", "Mobile": "+91 98765 43210",
            "Country": "India", "Cluster": "South", "Lead Owner": "Asha R", "Lead Status": "In Conversation",
            "Assigned Date": "15/12/2026 10:00", "Course": "Data Science PG", "SKU": "DS-PG", "Created Date": "14/12/2026",
            "Last Activity": "15/12/2026 11:00", "Conversation Name": "rc524924643",
            "Conversation URL": URL.format("a1Te200000SUoDlEAL"), "Call Date": "15/12/2026 11:00",
            "Call Duration": "00:06:12", "Call Outcome": "Connected", "Transcript": TX, "Call Summary": "",
            "Enrollment Status": "", "Report Date": "16/12/2026 08:00"}
    base.update(kw)
    return base


def csv_bytes(rows, headers=H):
    b = io.StringIO()
    w = csv.DictWriter(b, fieldnames=headers)
    w.writeheader()
    for r in rows:
        w.writerow({k: r.get(k, "") for k in headers})
    return b.getvalue().encode()


def upload(client, h, data, name="report.csv"):
    r = client.post("/api/imports", headers=h, files={"file": (name, data, "text/csv")})
    assert r.status_code == 201, r.text
    return r.json()


def run(client, h, b, mode="commit", **extra):
    r = client.post(f"/api/imports/{b['id']}/{mode}", headers=h, json={"mapping": b["column_mapping"], **extra})
    assert r.status_code == 200, r.text
    return r.json()


def test_mapping_suggestion_preview_and_commit(client, admin, asha):
    b = upload(client, admin, csv_bytes([row()]))
    m = b["column_mapping"]
    assert m["lead_id"] == "Lead ID" and m["conversation_url"] == "Conversation URL" and m["assigned_ism"] == "Lead Owner"
    p = run(client, admin, b, "preview")
    assert p["summary"]["outcomes"] == {"created": 1} and "nothing has been saved" in p["note"]
    assert client.get("/api/leads", headers=admin).json()["total"] == 0  # preview wrote nothing
    c = run(client, admin, b)
    assert c["summary"]["outcomes"] == {"created": 1}
    leads = client.get("/api/leads", headers=asha).json()["items"]
    assert len(leads) == 1 and leads[0]["stage"] == "IC" and leads[0]["owner_name"] == "Asha Rao"
    lid = leads[0]["id"]
    conv = client.get(f"/api/leads/{lid}/conversations", headers=asha).json()[0]
    assert conv["sf_record_id"] == "a1Te200000SUoDlEAL" and conv["conversation_name"] == "rc524924643"
    assert conv["normalized_url"] == URL.format("a1Te200000SUoDlEAL")
    assert conv["transcript_status"] == "AVAILABLE" and conv["duration_seconds"] == 372 and conv["is_connected"]
    facts = {f["type"] for f in client.get(f"/api/leads/{lid}/facts", headers=asha).json()}
    assert {"objection", "payment_plan", "promise_by_ism", "price_discussed", "background", "goal"} <= facts
    # committed twice not allowed; reuploading same file is idempotent
    assert client.post(f"/api/imports/{b['id']}/commit", headers=admin, json={"mapping": m}).status_code == 409
    b2 = upload(client, admin, csv_bytes([row()]))
    assert b2["summary"]["file_previously_imported_batch"] == b["batch_code"]
    c2 = run(client, admin, b2)
    assert c2["summary"]["outcomes"] == {"unchanged": 1}
    assert len(client.get(f"/api/leads/{lid}/conversations", headers=asha).json()) == 1
    tl_before = len(client.get(f"/api/leads/{lid}/timeline", headers=asha).json())
    run(client, admin, upload(client, admin, csv_bytes([row()])))
    assert len(client.get(f"/api/leads/{lid}/timeline", headers=asha).json()) == tl_before


def test_changed_fields_only_and_history(client, admin, asha):
    run(client, admin, upload(client, admin, csv_bytes([row()])))
    newer = row(**{"Report Date": "17/12/2026 08:00", "Lead Status": "On Hold", "Country": "UAE", "Mobile": "",
                   "Conversation Name": "rc1", "Conversation URL": URL.format("a1Te200000SUoDm"), "Transcript": ""})
    c = run(client, admin, upload(client, admin, csv_bytes([newer])))
    assert c["summary"]["outcomes"] == {"updated": 1}
    lead = client.get("/api/leads", headers=admin).json()["items"][0]
    d = client.get(f"/api/leads/{lead['id']}", headers=admin).json()
    assert d["stage"] == "OH" and d["country"] == "UAE"
    assert d["phone"] == "+919876543210"  # blank optional field did not wipe data
    fh = {(h["field"], h["old"], h["new"]) for h in d["field_history"]}
    assert ("country", "India", "UAE") in fh
    assert [h["to"] for h in d["stage_history"]] == ["IC", "OH"]
    convs = client.get(f"/api/leads/{lead['id']}/conversations", headers=admin).json()
    assert len(convs) == 2 and {c["transcript_status"] for c in convs} == {"AVAILABLE", "RECORD_ONLY"}
    assert any(c["sf_record_id"] == "a1Te200000SUoDm" for c in convs)  # 15-char ID case preserved


def test_older_report_never_overwrites_newer(client, admin):
    run(client, admin, upload(client, admin, csv_bytes([row(**{"Report Date": "17/12/2026 08:00"})])))
    old = row(**{"Report Date": "10/12/2026 08:00", "Lead Status": "New", "Country": "USA",
                 "Conversation Name": "rc_old", "Conversation URL": URL.format("a1Te200000SUoDn"), "Transcript": ""})
    c = run(client, admin, upload(client, admin, csv_bytes([old])))
    assert c["summary"]["outcomes"] == {"updated": 1} and c["summary"]["flags"]["older_report"] == 1
    lead = client.get("/api/leads", headers=admin).json()["items"][0]
    assert lead["stage"] == "IC" and lead["country"] == "India"
    # but the historical conversation is still preserved
    assert len(client.get(f"/api/leads/{lead['id']}/conversations", headers=admin).json()) == 2


def test_validation_flags_duplicates_conflicts(client, admin):
    rows = [
        row(),
        row(),  # exact duplicate conversation in file
        row(**{"Lead ID": ""}),  # invalid
        row(**{"Lead ID": "00QB", "Learner Name": "", "Email": "b@x.com", "Mobile": "1", "Conversation Name": "rcB",
               "Conversation URL": ""}),  # new lead without name
        row(**{"Lead ID": "00QC", "Learner Name": "C", "Email": "c@x.com", "Mobile": "2", "Lead Owner": "Nobody",
               "Lead Status": "Weird", "Conversation URL": "https://evil.com/lightning/r/a1Te200000SUoDlEAL/view",
               "Conversation Name": "rc9", "Transcript": "", "Country": ""}),
        row(**{"Lead ID": "00QD", "Learner Name": "D", "Email": "ravi@example.com", "Mobile": "3",
               "Conversation Name": "rc10", "Conversation URL": ""}),  # same email as another lead
    ]
    b = upload(client, admin, csv_bytes(rows))
    c = run(client, admin, b)
    o = c["summary"]["outcomes"]
    assert o == {"created": 2, "duplicate": 1, "invalid": 2, "conflict": 1}, o
    f = c["summary"]["flags"]
    for k in ("unmatched_ism", "unknown_stage", "invalid_conversation_url", "missing_transcript", "incomplete",
              "possible_duplicate_profile"):
        assert f.get(k), k
    rep = client.get(f"/api/imports/{b['id']}/error-report.csv", headers=admin)
    assert rep.status_code == 200 and "possible_duplicate_profile" in rep.text and "Missing Lead ID" in rep.text
    rows_api = client.get(f"/api/imports/{b['id']}/rows?outcome=invalid", headers=admin).json()
    assert len(rows_api) == 2


def test_xlsx_upload_and_formula_not_evaluated(client, admin):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(H)
    r = row(**{"Learner Name": "=HYPERLINK(\"http://x\",\"y\")"})
    ws.append([r[h] for h in H])
    buf = io.BytesIO()
    wb.save(buf)
    b = upload(client, admin, buf.getvalue(), "r.xlsx")
    p = run(client, admin, b, "preview")
    # formula cells are never evaluated: the name is empty, so the new lead is rejected rather than created
    assert p["summary"]["outcomes"] == {"invalid": 1}
    assert "New lead requires learner name" in p["rows"][0]["messages"]
    ws.cell(row=2, column=2, value="Ravi Kumar")
    buf = io.BytesIO()
    wb.save(buf)
    c = run(client, admin, upload(client, admin, buf.getvalue(), "r2.xlsx"))
    assert c["summary"]["outcomes"] == {"created": 1}


def test_upload_rejections(client, admin):
    assert client.post("/api/imports", headers=admin, files={"file": ("x.exe", b"MZ", "application/octet-stream")}).status_code == 422
    assert client.post("/api/imports", headers=admin, files={"file": ("x.xlsx", b"not a zip", "x")}).status_code == 422
    assert client.post("/api/imports", headers=admin, files={"file": ("x.csv", b"\x00\x01\x02", "text/csv")}).status_code == 422
    assert client.post("/api/imports", headers=admin, files={"file": ("x.csv", b"", "text/csv")}).status_code == 422
    b = upload(client, admin, csv_bytes([row()]))
    r = client.post(f"/api/imports/{b['id']}/commit", headers=admin, json={"mapping": {"lead_id": "Nope"}})
    assert r.status_code == 422


def test_csv_injection_neutralised_in_error_report(client, admin):
    b = upload(client, admin, csv_bytes([row(**{"Lead ID": "=cmd|x"})]))
    run(client, admin, b)
    txt = client.get(f"/api/imports/{b['id']}/error-report.csv", headers=admin).text
    assert "'=cmd|x" in txt


@pytest.mark.inprocess
def test_original_file_immutable(client, admin):
    import os
    b = upload(client, admin, csv_bytes([row()]))
    from app.db import SessionLocal
    from app.models import ImportBatch
    with SessionLocal() as db:
        path = db.get(ImportBatch, b["id"]).stored_path
    assert not os.access(path, os.W_OK) or os.geteuid() == 0
    assert oct(os.stat(path).st_mode)[-3:] == "440"
    assert client.get(f"/api/imports/{b['id']}/original", headers=admin).status_code == 200
