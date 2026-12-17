"""Synthetic fixture mirroring the structure of a real Salesforce 'Leads' report export (no real data):
no Lead ID column, "Last, First" names, HTML in course labels, Excel-swapped DMY dates, experience ranges
turned into dates, "0.0" phones, Last Modified as 'dd/mm/yyyy h:mm pm', and a copyright footer row."""
import io
from datetime import datetime

import openpyxl

from tests.test_ingestion import run

H = ["Name", "Email", "Lead Status", "Created Date", "Country", "Phone", "Last Activity",
     "Primary Course Interested", "Lead Owner", "Last Modified Date/Time", "Years of Experience", "Lead Source",
     "UTM Source"]


def export_xlsx(rows, footer=True):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(H)
    for r in rows:
        ws.append([r.get(h) for h in H])
    if footer:
        ws.append([])
        ws.append(["Copyright © 2000-2026 salesforce.com, inc. All rights reserved. Confidential Information"])
    b = io.BytesIO()
    wb.save(b)
    return b.getvalue()


ROWS = [
    # Excel turned "03/12/2026" (3 Dec) into the date 12 Mar; "5-8" into 8 May
    {"Name": "Testlast, Alpha", "Email": "alpha@example.test", "Lead Status": "Attempting Contact",
     "Created Date": datetime(2026, 3, 12), "Country": "India", "Phone": 919800000001.0,
     "Last Activity": datetime(2026, 4, 12), "Primary Course Interested": "PMP<sup>&reg;</sup> Certification",
     "Lead Owner": "Asha R", "Last Modified Date/Time": "16/12/2026 5:36 pm",
     "Years of Experience": datetime(2026, 5, 8), "Lead Source": "SL-Website", "UTM Source": "google"},
    # stays text because the day is > 12; invalid phone 0.0; future last activity
    {"Name": "Testlast, Beta", "Email": "beta@example.test", "Lead Status": "On Hold",
     "Created Date": "14/12/2026", "Country": "United Arab Emirates", "Phone": 0.0,
     "Last Activity": "24/12/2099", "Primary Course Interested": "Data Science Program",
     "Lead Owner": "Unknown Owner", "Last Modified Date/Time": "15/12/2026 10:02 am",
     "Years of Experience": "15+", "Lead Source": "Facebook-LG", "UTM Source": None},
    # no email, hyphenated phone; identified by phone only
    {"Name": "Testlast, Gamma", "Email": None, "Lead Status": "In Conversation",
     "Created Date": "13/12/2026", "Country": "United Kingdom", "Phone": "971-500000003",
     "Last Activity": "15/12/2026", "Primary Course Interested": "Cyber Security",
     "Lead Owner": "Unknown Owner", "Last Modified Date/Time": "16/12/2026 9:15 am",
     "Years of Experience": None, "Lead Source": "naukri", "UTM Source": None},
    # nothing to identify the lead
    {"Name": "Testlast, Delta", "Email": None, "Lead Status": "New", "Created Date": "13/12/2026",
     "Country": "India", "Phone": 0.0, "Lead Owner": "Asha R", "Last Modified Date/Time": "16/12/2026 9:15 am"},
]


def up(client, h, data):
    r = client.post("/api/imports", headers=h, files={"file": ("Leads.xlsx", data, "application/octet-stream")})
    assert r.status_code == 201, r.text
    return r.json()


def test_export_without_lead_id_maps_and_imports(client, admin):
    b = up(client, admin, export_xlsx(ROWS))
    m = b["column_mapping"]
    assert b["row_count"] == 4  # footer row skipped
    assert "lead_id" not in m
    assert m["course"] == "Primary Course Interested" and m["last_modified_at"] == "Last Modified Date/Time"
    assert m["last_activity_at"] == "Last Activity" and m["enquiry_date"] == "Created Date"
    assert m["years_of_experience"] == "Years of Experience" and m["utm_source"] == "UTM Source"
    assert m["learner_name"] == "Name" and m["assigned_ism"] == "Lead Owner" and m["stage"] == "Lead Status"

    p = run(client, admin, b, "preview")
    s = p["summary"]
    assert s["outcomes"] == {"created": 3, "invalid": 1}
    assert set(s["date_columns_corrected"]) == {"Created Date", "Last Activity"}
    assert s["unmatched_isms"] == {"Unknown Owner": 2}
    assert s["flags"]["invalid_phone"] == 2 and s["flags"]["future_last_activity"] == 1
    assert s["flags"]["no_lead_id"] == 4

    c = run(client, admin, b)
    assert c["summary"]["outcomes"] == {"created": 3, "invalid": 1}
    items = client.get("/api/leads", headers=admin, params={"q": "Testlast"}).json()["items"]
    by = {i["name"]: i for i in items}
    a = client.get(f"/api/leads/{by['Alpha Testlast']['id']}", headers=admin).json()
    a = a.get("lead", a)
    assert a["course_interest"] == "PMP® Certification"
    assert a["enquiry_date"].startswith("2026-12-02T") or a["enquiry_date"].startswith("2026-12-03")  # IST->UTC
    assert a["last_activity_at"].startswith(("2026-12-03", "2026-12-04"))
    assert a["learner_profile"]["years_of_experience"] == "5-8" and a["learner_profile"]["utm_source"] == "google"
    assert a["sf_lead_id"] is None and a["stage"] == "ATC" and a["phone"] == "919800000001"
    bt = client.get(f"/api/leads/{by['Beta Testlast']['id']}", headers=admin).json()
    bt = bt.get("lead", bt)
    assert bt["phone"] is None and bt["last_activity_at"] is None and bt["stage"] == "OH"
    assert by["Gamma Testlast"]["stage"] == "IC"


def test_reimport_matches_by_contact_and_is_idempotent(client, admin):
    run(client, admin, up(client, admin, export_xlsx(ROWS)))
    rows2 = [dict(ROWS[0], **{"Lead Status": "In Conversation", "Last Modified Date/Time": "17/12/2026 9:00 am"}),
             ROWS[1], ROWS[2]]
    c = run(client, admin, up(client, admin, export_xlsx(rows2, footer=False)))
    assert c["summary"]["outcomes"].get("created", 0) == 0
    assert c["summary"]["outcomes"]["updated"] == 1 and c["summary"]["outcomes"]["unchanged"] == 2
    # an older Last Modified never overwrites newer data
    rows3 = [dict(ROWS[0], **{"Lead Status": "Not Interested", "Last Modified Date/Time": "10/12/2026 9:00 am"})]
    c3 = run(client, admin, up(client, admin, export_xlsx(rows3, footer=False)))
    assert c3["summary"]["outcomes"] == {"stale": 1}


def test_unmapped_identity_rejected(client, admin):
    b = up(client, admin, export_xlsx(ROWS))
    m = {k: v for k, v in b["column_mapping"].items() if k not in ("email", "phone")}
    r = client.post(f"/api/imports/{b['id']}/preview", headers=admin, json={"mapping": m})
    assert r.status_code == 422 and "Email or Phone" in r.text


def _xlsx(headers, rows):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(headers)
    for r in rows:
        ws.append(r)
    b = io.BytesIO()
    wb.save(b)
    return b.getvalue()


def test_recommended_daily_reports(client, admin):
    """The two reports described in the daily-report guide map automatically."""
    lh = ["Lead ID", "Name", "Email", "Phone", "Country", "Lead Status", "Lead Owner", "Primary Course Interested",
          "Created Date", "Lead Owner Assigned Date", "Last Activity", "Last Modified Date"]
    b = up(client, admin, _xlsx(lh, [["00Q000000000001", "Kumar, Ravi", "ravi@example.test", "919800000009", "India",
                                      "New", "Asha R", "PMP", "15/12/2026", "15/12/2026 10:00 am", "",
                                      "15/12/2026 10:05 am"]]))
    m = b["column_mapping"]
    assert m["lead_id"] == "Lead ID" and m["assigned_at"] == "Lead Owner Assigned Date" and m["stage"] == "Lead Status"
    assert run(client, admin, b)["summary"]["outcomes"] == {"created": 1}
    ch = ["Lead ID", "Activity ID", "Due Date", "Status", "Type", "Call Duration", "Call Result", "Comments",
          "Lead Owner"]
    b2 = up(client, admin, _xlsx(ch, [
        ["00Q000000000001", "00T000000000001", "15/12/2026", "Completed", "Call", "312", "Connected",
         "Asked about EMI options", "Asha R"],
        ["00Q000000000001", "00T000000000002", "20/12/2099", "Open", "Call", "", "", "Call back after salary", "Asha R"],
    ]))
    m2 = b2["column_mapping"]
    assert m2["conversation_name"] == "Activity ID" and m2["call_datetime"] == "Due Date"
    assert m2["activity_status"] == "Status" and m2["conversation_channel"] == "Type" and "stage" not in m2
    s = run(client, admin, b2)["summary"]
    assert s["conversations_added"] == 1 and s["flags"]["scheduled_activity"] == 1 and s["unmapped_columns"] == []
    lead = client.get("/api/leads", headers=admin, params={"q": "ravi"}).json()["items"][0]
    assert lead["name"] == "Ravi Kumar"
    convs = client.get(f"/api/leads/{lead['id']}/conversations", headers=admin).json()
    assert len(convs) == 1 and convs[0]["conversation_name"] == "00T000000000001"


def test_formatted_lead_activity_report(client, admin):
    """Mirrors a 'Formatted' Lead + Activity export: title/As-of/filter lines, blank first column, repeated
    'Last Modified Date/Time', Task rows with no Task ID, a lead-level chat transcript, a Total row."""
    hdr = [None, "Full Name", "Email", "Phone", "Lead Status", "Lead Owner", "Primary Category of Interest",
           "Primary Course Interested", "Created Date/Time", "Last Modified Date/Time", "Lead ID",
           "Assigned Date/Time via Round Robin", "Conversation", "Record URL", "Subject",
           "Last Modified Date/Time", "Next Activity Date", "Total Years Of Work Experience"]
    chat = ("(8:54:49 PM)Learning Consultant:Hello, welcome.\n(8:55:08 PM)Visitor:Is the exam fee included?\n"
            "(8:55:30 PM)Visitor:The fee is too expensive for me")
    lid = "00Q5g00000ABCDE"
    base = [None, "Test Person", "tp@example.test", "+919800000011", "In Conversation", "Asha R", "Project Management",
            "PMP<sup>®</sup>", "14/12/2026 9:15 am", "16/12/2026 6:00 pm", lid, "14/12/2026 9:20 am", chat,
            f"https://example.my.salesforce.com/{lid}"]
    rows = [[None, "LeadLens report - ROW"], [None, "As of 2026-12-16 19:43:10 India Standard Time • Generated by X"],
            [None, "Filtered By"], [None, "Show Me: All leads"],
            hdr,
            base + ["Call RNR", "15/12/2026 10:00 am", "18/12/2026", "12-15"],
            base + ["Call RNR", "15/12/2026 10:00 am", "18/12/2026", "12-15"],  # same task repeated by the join
            base + ["Call", "15/12/2026 4:00 pm", "18/12/2026", "12-15"],
            [None, "Total", 3]]
    b = up(client, admin, _xlsx(rows[0], rows[1:]))
    m = b["column_mapping"]
    assert b["row_count"] == 3 and "Last Modified Date/Time (2)" in b["headers"]
    assert m["last_modified_at"] == "Last Modified Date/Time" and m["activity_modified_at"] == "Last Modified Date/Time (2)"
    assert m["chat_transcript"] == "Conversation" and m["activity_subject"] == "Subject"
    assert m["lead_record_url"] == "Record URL" and m["assigned_at"] == "Assigned Date/Time via Round Robin"
    assert "conversation_url" not in m and "conversation_name" not in m
    c = run(client, admin, b)
    s = c["summary"]
    assert s["outcomes"] == {"created": 1, "duplicate": 1, "updated": 1}, s
    assert c["batch"]["report_generated_at"].startswith("2026-12-16T14:13:10")  # IST -> UTC from the As-of line
    lead = client.get("/api/leads", headers=admin, params={"q": "Test Person"}).json()["items"][0]
    convs = client.get(f"/api/leads/{lead['id']}/conversations", headers=admin).json()
    chans = sorted(cv["channel"] for cv in convs)
    assert chans == ["call", "call", "chat"]
    chat_c = next(cv for cv in convs if cv["channel"] == "chat")
    assert chat_c["transcript_status"] == "AVAILABLE"
    rnr = next(cv for cv in convs if cv["outcome"] == "Call RNR")
    assert rnr["is_connected"] is False
    d = client.get(f"/api/leads/{lead['id']}", headers=admin).json()
    d = d.get("lead", d)
    assert d["learner_profile"]["course_category"] == "Project Management"
    assert d["learner_profile"]["next_activity_date"] == "2026-12-17" or d["learner_profile"]["next_activity_date"] == "2026-12-18"


def test_dialer_transcript_lines_file(client, admin):
    """A dialer transcript export (one spoken line per row) becomes one transcript per call."""
    run(client, admin, up(client, admin, _xlsx(["Lead ID", "Full Name", "Email", "Lead Status"],
                                               [["00Q5g00000TRANS", "Tara Test", "tara@example.test", "In Conversation"]])))
    h = ["Lead ID", "Call ID", "Timestamp", "Speaker", "Text"]
    lines = [["00Q5g00000TRANS", "CA-1001", "00:00:04", "Agent", "Hi, this is Asha from the admissions team."],
             ["00Q5g00000TRANS", "CA-1001", "00:00:09", "Learner", "I work as a QA engineer."],
             ["00Q5g00000TRANS", "CA-1001", "00:00:15", "Learner", "The fee is too expensive. Can I pay in EMI?"],
             ["00Q5g00000TRANS", "CA-1002", "00:00:02", "Agent", "Calling back as promised."]]
    b = up(client, admin, _xlsx(h, lines))
    m = b["column_mapping"]
    assert m["conversation_name"] == "Call ID" and m["transcript_text"] == "Text" and m["transcript_speaker"] == "Speaker"
    s = run(client, admin, b)["summary"]
    assert s["rows"] == 2 and s["conversations_added"] == 2
    lead = client.get("/api/leads", headers=admin, params={"q": "Tara"}).json()["items"][0]
    convs = client.get(f"/api/leads/{lead['id']}/conversations", headers=admin).json()
    assert {c["conversation_name"] for c in convs} == {"CA-1001", "CA-1002"}
    assert all(c["transcript_status"] == "AVAILABLE" for c in convs)


def test_browser_helper_transcript_csv(client, admin):
    """Exact column set produced by the user's Revenue.io bulk export."""
    run(client, admin, up(client, admin, _xlsx(["Lead ID", "Full Name", "Email", "Lead Status", "Conversation Name"],
                                               [["00Q5g00000HELPR", "Hari Test", "hari@example.test", "In Conversation",
                                                 "rc600000001"]])))
    h = ["Conversation Name", "Lead ID", "Lead Name", "Rep", "Call Date/Time", "Duration", "Timestamp", "Speaker", "Text"]
    lines = [["rc600000001", "00Q5g00000HELPR", "Test, Hari", "Asha R", "12/1/2026 11:23am", "6m 12s", "00:04", "Asha", "Hello Hari"],
             ["rc600000001", "00Q5g00000HELPR", "Test, Hari", "Asha R", "12/1/2026 11:23am", "6m 12s", "00:09", "Hari", "Is EMI possible?"]]
    b = up(client, admin, _xlsx(h, lines))
    m = b["column_mapping"]
    assert (m["conversation_name"], m["call_datetime"], m["call_duration"], m["transcript_time"], m["transcript_speaker"],
            m["transcript_text"]) == ("Conversation Name", "Call Date/Time", "Duration", "Timestamp", "Speaker", "Text")
    s = run(client, admin, b)["summary"]
    assert s["rows"] == 1 and s["outcomes"] == {"updated": 1}, s
    lead = client.get("/api/leads", headers=admin, params={"q": "Hari"}).json()["items"][0]
    assert lead["name"] == "Hari Test"  # transcript file never renames the lead
    conv = client.get(f"/api/leads/{lead['id']}/conversations", headers=admin).json()
    assert len(conv) == 1 and conv[0]["transcript_status"] == "AVAILABLE" and conv[0]["duration_seconds"] == 372
    assert "[00:09] Hari: Is EMI possible?" in conv[0]["transcripts"][0]["content"]
    assert conv[0]["occurred_at"].startswith("2026-12-01")  # ambiguous date in a dialer file is read as MM/DD
