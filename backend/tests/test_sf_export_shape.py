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
