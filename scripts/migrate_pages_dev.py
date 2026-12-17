"""Copy the first leadlens.pages.dev build's data (a D1 SQL export) into the merged app.

The data goes through the merged app's own import pipeline (report rows, then Transcript Fetcher rows), so
history, timeline, facts and ownership are built exactly as for a real upload. Run it against a LOCAL
`wrangler pages dev` with LEADLENS_TEST_MODE=1 (it resets that database), then export the local D1 and load it
into the production D1.  Password hashes are carried over unchanged, so everyone keeps their password.

    python scripts/migrate_pages_dev.py backup.sql http://127.0.0.1:8788
"""
import csv
import io
import re
import sqlite3
import sys

import httpx

TEMP = "Migration-temp-password-1"


def load(path):
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(open(path, encoding="utf-8").read())
    return db


def dmy_ampm(v):
    """'1/12/2026 12:19 am' (D/M/Y, Salesforce India) -> '2026-12-01 00:19'."""
    m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})(?:\s+(\d{1,2}):(\d{2})\s*([ap]m)?)?", (v or "").strip(), re.I)
    if not m:
        return v or ""
    d, mo, y, h, mi, ap = m.groups()
    h = int(h or 0)
    if ap:
        h = h % 12 + (12 if ap.lower() == "pm" else 0)
    return f"{y}-{int(mo):02d}-{int(d):02d} {h:02d}:{int(mi or 0):02d}"


def mdy_ampm(v):
    """'12/1/2026 11:23am' (Revenue.io, M/D/Y) -> '2026-12-01 11:23'."""
    m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})\s+(\d{1,2}):(\d{2})\s*([ap]m)?", (v or "").strip(), re.I)
    if not m:
        return ""
    mo, d, y, h, mi, ap = m.groups()
    h = int(h)
    if ap:
        h = h % 12 + (12 if ap.lower() == "pm" else 0)
    return f"{y}-{int(mo):02d}-{int(d):02d} {h:02d}:{mi}"


H = ["Lead ID", "Full Name", "Email", "Phone", "Country", "Lead Status", "Lead Owner", "Primary Category of Interest",
     "Primary Course Interested", "Created Date/Time", "Last Activity", "Last Modified Date/Time", "Next Activity Date",
     "Lead Source", "UTM Source", "Total Years Of Work Experience", "Record URL", "Conversation Name",
     "Conversation Summary", "Comments", "Call Date/Time", "Call Duration"]


def report_rows(db):
    calls = {}
    for c in db.execute("SELECT * FROM calls ORDER BY lead_id, call_dt, rc_id"):
        calls.setdefault(c["lead_id"], []).append(c)
    out = []
    for l in db.execute("SELECT * FROM leads ORDER BY lead_id"):
        created = l["created_raw"] if re.match(r"^\d{4}-", l["created_raw"] or "") else dmy_ampm(l["created_raw"])
        base = {"Lead ID": l["lead_id"], "Full Name": l["name"] or "", "Email": l["email"] or "", "Phone": l["phone"] or "",
                "Country": l["country"] or "", "Lead Status": l["status"] or "", "Lead Owner": l["owner"] or "",
                "Primary Category of Interest": l["category"] or "", "Primary Course Interested": l["course"] or "",
                "Created Date/Time": created or (l["created_date"] or ""), "Last Activity": l["last_activity"] or "",
                "Last Modified Date/Time": l["last_modified"] or "", "Next Activity Date": l["next_activity"] or "",
                "Lead Source": l["source"] or "", "UTM Source": l["utm"] or "",
                "Total Years Of Work Experience": l["experience"] or "", "Record URL": l["record_url"] or ""}
        lc = calls.get(l["lead_id"], [])
        if not lc:
            out.append({**base, "Conversation Name": "", "Conversation Summary": "", "Comments": "", "Call Date/Time": "", "Call Duration": ""})
        for c in lc:
            out.append({**base, "Conversation Name": c["rc_id"], "Conversation Summary": c["summary"] or "",
                        "Comments": c["comments"] or "", "Call Date/Time": mdy_ampm(c["call_dt"]), "Call Duration": c["duration"] or ""})
    return out


def transcript_csvs(db, per=25):
    """Transcript Fetcher shape, cut into files of `per` calls."""
    lines = {}
    for t in db.execute("SELECT * FROM transcript_lines ORDER BY rc_id, seq"):
        lines.setdefault(t["rc_id"], []).append(t)
    calls = [c for c in db.execute("SELECT rc_id, transcript_status FROM calls ORDER BY rc_id")
             if c["rc_id"] in lines or c["transcript_status"] in ("No transcript", "Not recorded")]
    for i in range(0, len(calls), per):
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["Conversation Name", "Transcript Status", "Timestamp", "Speaker", "Text"])
        for c in calls[i:i + per]:
            if c["rc_id"] in lines:
                for t in lines[c["rc_id"]]:
                    w.writerow([c["rc_id"], "Transcribed", t["ts"] or "", t["speaker"] or "", t["text"] or ""])
            else:
                w.writerow([c["rc_id"], c["transcript_status"], "", "", ""])
        yield buf.getvalue()


def main(path, base):
    db = load(path)
    users = list(db.execute("SELECT * FROM users ORDER BY role = 'admin' DESC, created_at"))
    assert sum(u["role"] == "admin" for u in users) == 1, "exactly one admin expected"
    api = httpx.Client(base_url=base, timeout=120)
    seed = [{"email": u["email"].lower(), "full_name": u["name"] or u["email"], "role": u["role"],
             "sf_user_name": u["name"] if u["role"] == "ism" else None, "password": TEMP} for u in users]
    assert api.post("/api/__test__/reset", json={"users": seed}).status_code == 200
    tok = api.post("/api/auth/login", json={"email": seed[0]["email"], "password": TEMP}).json()["access_token"]
    h = {"Authorization": f"Bearer {tok}"}

    rows = report_rows(db)
    import_rows(api, h, rows)
    # Salesforce keeps some people twice (status Duplicate etc.). The merged app never creates a second lead
    # with the same email/phone on its own; these are existing, separate Salesforce records, so bring them
    # over by Lead ID and set their contact details afterwards. Later reports update them by Lead ID.
    sql = lambda s, *a: api.post("/api/__test__/sql", json={"sql": s, "args": list(a)}).json()["rows"]  # noqa: E731
    have = {r["sf_lead_id"] for r in sql("SELECT sf_lead_id FROM leads")}
    missing = [r for r in rows if r["Lead ID"] not in have]
    if missing:
        print("separate Salesforce records sharing an email/phone:", len({r["Lead ID"] for r in missing}))
        import_rows(api, h, missing, drop=("email", "phone"))
        for l in db.execute("SELECT lead_id, email, phone FROM leads WHERE lead_id IN (%s)" % ",".join("?" * len({r["Lead ID"] for r in missing})),
                            sorted({r["Lead ID"] for r in missing})):
            sql("UPDATE leads SET email = ?, phone = ? WHERE sf_lead_id = ?", (l["email"] or "").lower() or None,
                re.sub(r"[^\d+]", "", l["phone"] or "") or None, l["lead_id"])
    run_transcripts(api, h, db)
    finish(api, db, users)


def import_rows(api, h, rows, drop=()):
    first = api.post("/api/imports", headers=h, json={"filename": "pages-dev-migration.csv", "kind": "csv", "sha256": "0" * 64,
                     "size_bytes": 0, "headers": H, "preamble": [], "rows": rows[:1000], "complete": len(rows) <= 1000})
    assert first.status_code == 201, first.text
    b = first.json()
    mapping = {k: v for k, v in b["column_mapping"].items() if k not in drop}
    for i in range(1000, len(rows), 1000):
        r = api.post(f"/api/imports/{b['id']}/rows", headers=h, json={"rows": rows[i:i + 1000], "complete": i + 1000 >= len(rows)})
        assert r.status_code == 200, r.text
    start, state = 2, None
    while True:
        r = api.post(f"/api/imports/{b['id']}/commit", headers=h,
                     json={"mapping": mapping, "start": start, "size": 40, "state": state})
        assert r.status_code == 200, r.text
        j = r.json()
        if j["done"]:
            print("report:", j["summary"]["rows"], "rows", j["summary"]["outcomes"], "unmatched ISMs:", j["summary"]["unmatched_isms"])
            break
        start, state = j["next_start"], j["state"]


def run_transcripts(api, h, db):
    res = {}
    for n, text in enumerate(transcript_csvs(db)):
        r = api.post("/api/transcripts/bulk", headers=h, files=[("files", (f"Transcripts_migration_part{n + 1}.csv", text.encode(), "text/csv"))])
        assert r.status_code == 200, r.text
        for x in r.json()["results"]:
            res[x["result"]] = res.get(x["result"], 0) + 1
    print("transcripts:", res)


def finish(api, db, users):

    for u in users:  # original password hashes: everyone keeps their password
        r = api.post("/api/__test__/sql", json={"sql": "UPDATE users SET password_hash = ?, must_change_password = ?, is_active = ? WHERE email = ?",
                                               "args": [f"pbkdf2_sha256$100000${u['salt']}${u['pass_hash']}", int(u["must_change"]),
                                                        int(u["active"]), u["email"].lower()]})
        assert r.json()["ok"], r.text
    q = lambda s: api.post("/api/__test__/sql", json={"sql": s}).json()["rows"][0]["n"]  # noqa: E731
    got = {"leads": q("SELECT count(*) n FROM leads"), "calls": q("SELECT count(*) n FROM conversations WHERE channel = 'call'"),
           "transcribed_calls": q("SELECT count(*) n FROM conversations WHERE transcript_status IN ('AVAILABLE','PARTIAL')"),
           "users": q("SELECT count(*) n FROM users")}
    want = {"leads": db.execute("SELECT count(*) FROM leads").fetchone()[0], "calls": db.execute("SELECT count(*) FROM calls").fetchone()[0],
            "transcribed_calls": db.execute("SELECT count(DISTINCT rc_id) FROM transcript_lines").fetchone()[0],
            "users": len(users)}
    print("source:", want)
    print("merged:", got)
    assert got == want, "counts differ"


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
