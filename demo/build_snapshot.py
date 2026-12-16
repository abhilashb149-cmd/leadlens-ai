"""Build the static demo snapshot by driving the REAL backend with synthetic (fake) data.

Run from backend/:  python ../demo/build_snapshot.py
Writes frontend/src/demo/snapshot.json. Contains no real customer data.
"""
import csv
import io
import json
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone

TMP = tempfile.mkdtemp()
os.environ["LEADLENS_DATABASE_URL"] = f"sqlite:///{TMP}/demo.db"
os.environ["LEADLENS_UPLOAD_DIR"] = f"{TMP}/up"
os.environ["LEADLENS_SCHEDULER"] = "0"
os.environ["LEADLENS_BCRYPT_ROUNDS"] = "4"
sys.path.insert(0, os.getcwd())

from fastapi.testclient import TestClient  # noqa: E402

from app.db import Base, SessionLocal, engine  # noqa: E402
from app.main import app  # noqa: E402
from app.models import User  # noqa: E402
from app.security import hash_password  # noqa: E402

PW = "DemoPassword1!"
Base.metadata.create_all(engine)
with SessionLocal() as db:
    db.add_all([User(email="admin@demo.local", full_name="Demo Admin", role="admin", password_hash=hash_password(PW)),
                User(email="asha@demo.local", full_name="Asha Rao", role="ism", password_hash=hash_password(PW), sf_user_name="Asha R"),
                User(email="ben@demo.local", full_name="Ben Joy", role="ism", password_hash=hash_password(PW), sf_user_name="Ben J")])
    db.commit()
c = TestClient(app)


def login(e):
    return {"Authorization": "Bearer " + c.post("/api/auth/login", json={"email": e, "password": PW}).json()["access_token"]}


A, ASHA, BEN = login("admin@demo.local"), login("asha@demo.local"), login("ben@demo.local")
ok = lambda r: (r.status_code < 300) or sys.exit(f"{r.request.url} {r.status_code} {r.text}")  # noqa: E731

for sku, name, price, dur, elig in [("DS-PG", "Post Graduate Program in Data Science", "60000", "11 months", "Bachelor's degree; basic programming helpful"),
                                    ("PMP", "PMP Certification Training", "25000", "6 weeks", "35 hours PM education + 3 years PM experience"),
                                    ("CLOUD-ARCH", "Cloud Architect Masters", "48000", "8 months", "Basic IT background"),
                                    ("CYBER", "Cyber Security Expert", "42000", "6 months", "Basic networking knowledge")]:
    ok(c.post("/api/catalog", headers=A, json={"sku": sku, "name": name, "list_price": price, "currency": "INR", "duration": dur,
                                               "eligibility": elig, "exam_details": "Module assessments + capstone",
                                               "batch_info": {"weekend": True, "weekday": True}, "mark_verified": True}))

IST = timezone(timedelta(hours=5, minutes=30))
now = datetime.now(IST)
f = lambda d: d.strftime("%d/%m/%Y %H:%M")  # noqa: E731
URL = "https://simplilearn.lightning.force.com/lightning/r/{}/view"
TX1 = ("Agent: Hi Ravi, this is Asha from admissions. Learner: I work as a QA engineer with 5 years of experience. "
       "I want to move into data science. The fee of Rs 45,000 is too expensive for me right now. Can I pay in EMI? "
       "Is there a weekend batch? Agent: I will send you the EMI options and check if a 10% discount is possible. "
       "Learner: I need to discuss with my wife, I will decide next week.")
TX7 = ("Agent: Hello Neha, following up on the cloud program. Learner: I am a system administrator and my goal is a "
       "promotion to cloud architect. I am concerned that the duration of 8 months is too long. "
       "Is the AWS exam voucher included? Agent: I'll share the curriculum and the exam details today.")
H = ["Lead ID", "Learner Name", "Email", "Mobile", "Country", "Cluster", "Lead Owner", "Lead Status", "Assigned Date", "Course",
     "SKU", "Created Date", "Conversation Name", "Conversation URL", "Call Date", "Call Duration", "Call Outcome", "Transcript",
     "Call Summary", "Report Date"]
D = lambda **k: now - timedelta(**k)  # noqa: E731
rows = [
    ["DEMO-001", "Ravi Kumar", "ravi@example.com", "+919800000001", "India", "South", "Asha R", "In Conversation", f(D(days=6)), "Data Science PG", "DS-PG", f(D(days=7)), "rc524924643", URL.format("a1Te200000SUoDlEAL"), f(D(days=3)), "00:12:30", "Connected", TX1, "", f(now)],
    ["DEMO-002", "Meera Shah", "meera@example.com", "+919800000002", "India", "West", "Asha R", "New", f(D(minutes=22)), "Cloud Architect", "CLOUD-ARCH", f(D(minutes=30)), "", "", "", "", "", "", "", f(now)],
    ["DEMO-003", "John Mathew", "john@example.com", "+971500000003", "UAE", "GCC", "Ben J", "Attempting Contact", f(D(days=5)), "PMP", "PMP", f(D(days=5)), "rc100000001", URL.format("a1Te200000SUoDm"), f(D(days=4, hours=2)), "0", "No Answer", "", "", f(now)],
    ["DEMO-004", "Sara Iyer", "sara@example.com", "+919800000004", "India", "South", "Ben J", "In Conversation", f(D(days=20)), "Data Science PG", "DS-PG", f(D(days=21)), "rc100000002", URL.format("a1Te200000SUoDn"), f(D(days=12)), "00:05:10", "Connected", "", "Learner asked to call back after her exams next month.", f(now)],
    ["DEMO-005", "Arjun Das", "arjun@example.com", "+919800000005", "India", "East", "Asha R", "In Conversation", f(D(days=30)), "Cyber Security", "CYBER", f(D(days=31)), "rc100000003", URL.format("a1Te200000SUoDo"), f(D(days=25)), "00:01:20", "Connected", "Learner: I have already enrolled with another institute. Please don't call me again.", "", f(now)],
    ["DEMO-006", "Lina Paul", "lina@example.com", "+919800000006", "India", "North", "Ben J", "Converted", f(D(days=40)), "Data Science PG", "DS-PG", f(D(days=41)), "rc100000004", URL.format("a1Te200000SUoDp"), f(D(days=35)), "00:15:00", "Connected", "", "Enrolled in the weekend batch after EMI approval.", f(now)],
    ["DEMO-007", "Neha Gupta", "neha@example.com", "+919800000007", "India", "North", "Asha R", "In Conversation", f(D(days=9)), "Cloud Architect", "CLOUD-ARCH", f(D(days=10)), "rc100000005", URL.format("a1Te200000SUoDq"), f(D(days=1)), "00:09:40", "Connected", TX7, "", f(now)],
    ["DEMO-008", "Vikram Rao", "vikram@example.com", "+919800000008", "India", "South", "Ben J", "Attempting Contact", f(D(days=2)), "PMP", "PMP", f(D(days=2)), "", "", "", "", "", "", "", f(now)],
    ["DEMO-009", "Priya Nair", "priya@example.com", "+6590000009", "Singapore", "APAC", "Asha R", "In Conversation", f(D(days=50)), "Data Science PG", "DS-PG", f(D(days=55)), "rc100000006", URL.format("a1Te200000SUoDr"), f(D(days=45)), "00:07:00", "Connected", "", "Learner said the price was too expensive and stopped responding.", f(now)],
    ["DEMO-010", "Tom Wilson", "tom@example.com", "+447700000010", "UK", "EMEA", "Ben J", "In Conversation", f(D(days=60)), "Cyber Security", "CYBER", f(D(days=62)), "rc100000007", URL.format("a1Te200000SUoDs"), f(D(days=58)), "00:06:00", "Connected", "", "Interested but busy until next quarter.", f(now)],
    ["DEMO-011", "Fatima Khan", "fatima@example.com", "+971500000011", "UAE", "GCC", "Asha R", "In Conversation", f(D(days=90)), "PMP", "PMP", f(D(days=92)), "rc100000008", URL.format("a1Te200000SUoDt"), f(D(days=80)), "00:04:00", "Connected", "", "Timing was not right; asked to reconnect later.", f(now)],
    ["DEMO-012", "Kiran Patel", "kiran@example.com", "+919800000012", "India", "West", "Ben J", "New", f(D(minutes=55)), "Data Science PG", "DS-PG", f(D(hours=1)), "", "", "", "", "", "", "", f(now)],
]
buf = io.StringIO()
w = csv.writer(buf)
w.writerow(H)
w.writerows(rows)
b = c.post("/api/imports", headers=A, files={"file": ("salesforce_daily_report.csv", buf.getvalue().encode(), "text/csv")}).json()
ok(c.post(f"/api/imports/{b['id']}/commit", headers=A, json={"mapping": b["column_mapping"]}))

ids = {l["sf_lead_id"]: l["id"] for l in c.get("/api/leads?page_size=200", headers=A).json()["items"]}
owner = lambda sf: ASHA if sf in ("DEMO-001", "DEMO-002", "DEMO-005", "DEMO-007", "DEMO-009", "DEMO-011") else BEN  # noqa: E731
iso = lambda d: d.astimezone(timezone.utc).isoformat()  # noqa: E731
L = lambda sf, path, body=None, h=None, m="POST": ok(c.request(m, f"/api/leads/{ids[sf]}{path}", headers=h or owner(sf), json=body))  # noqa: E731

# Ravi (IC): promise + quotes (conflict) + task
L("DEMO-001", "/promises", {"promise_text": "Send EMI options and confirm discount eligibility", "promised_for": iso(D(days=2))})
L("DEMO-001", "/quotes", {"sku": "DS-PG", "amount": "45000", "currency": "INR", "status": "discussed", "notes": "Mentioned on call"})
L("DEMO-001", "/quotes", {"sku": "DS-PG", "amount": "54000", "currency": "INR", "discount_pct": "10", "payment_plan": "6-month EMI"})
# Meera (NEW): nothing yet (TAT running). Kiran (NEW): breached TAT
# John (ATC): many unanswered attempts
for i in range(9):
    L("DEMO-003", "/attempts", {"outcome": "no_answer", "occurred_at": iso(D(days=4, hours=i % 3 * 2, minutes=i * 7))})
# Vikram (ATC): invalid number
L("DEMO-008", "/attempts", {"outcome": "invalid_number", "occurred_at": iso(D(days=1))})
# Sara -> OH with structured info, overdue
L("DEMO-004", "/stage", {"to_stage": "OH", "reason": "Exams", "details": {"hold_reason": "University exams until end of month",
  "learner_timeline": "Decide after exams", "last_requirement": "Weekend batch, EMI", "expected_followup_date": D(days=3).date().isoformat(),
  "agreed_next_action": "Call to confirm batch and EMI"}})
L("DEMO-004", "/hold/extend", {"new_followup_date": D(days=2).date().isoformat(), "reason": "Exam date moved"})
# Arjun -> Not Interested (explicit no contact)
L("DEMO-005", "/stage", {"to_stage": "NOT_INTERESTED", "reason": "Enrolled elsewhere and asked not to be called",
                         "details": {"reason": "explicit_no_contact", "note": "Please don't call me again"}})
# Lina converted journey
L("DEMO-006", "/converted", {"purchased_sku": "DS-PG", "enrolment_date": D(days=34).date().isoformat(), "course_start": D(days=20).date().isoformat(),
                             "learning_progress": "35%", "exam_status": "Not yet scheduled", "satisfaction": "Good",
                             "add_service_issue": "Cannot access recorded sessions in the LMS"}, m="PATCH")
# Neha IC: promise and approved quote, recent
L("DEMO-007", "/promises", {"promise_text": "Share curriculum and AWS exam details", "promised_for": iso(D(hours=-20))})
L("DEMO-007", "/quotes", {"sku": "CLOUD-ARCH", "amount": "48000", "currency": "INR", "payment_plan": "Full payment"})
# Priya -> Inactive
L("DEMO-009", "/stage", {"to_stage": "INACTIVE", "reason": "No response for 6 weeks", "details": {"reason": "pricing_concern"}})
# Tom -> Inactive then Reactivated
L("DEMO-010", "/stage", {"to_stage": "INACTIVE", "reason": "Busy", "details": {"reason": "unsuitable_timing"}})
L("DEMO-010", "/stage", {"to_stage": "REACTIVATED", "reason": "Learner replied", "details": {"trigger": "Learner replied to the Q1 batch email asking for dates"}})
# Fatima -> Inactive then AI Reactivated
L("DEMO-011", "/stage", {"to_stage": "INACTIVE", "reason": "Timing", "details": {"reason": "unsuitable_timing"}})
L("DEMO-011", "/stage", {"to_stage": "AI_REACTIVATED", "reason": "Engagement signal", "details": {
    "ai_trigger_source": "Email engagement model", "ai_trigger_detail": "Opened 3 PMP newsletters and clicked the batch calendar"}})
# Approve Neha's quote; run monitors
qid = c.get(f"/api/leads/{ids['DEMO-007']}/quotes", headers=A).json()[0]["id"]
ok(c.post(f"/api/quotes/{qid}/approve", headers=A, json={"note": "List price"}))
ok(c.post("/api/admin/jobs/run", headers=A))
for sf in ids:
    ok(c.post(f"/api/leads/{ids[sf]}/analyse", headers=owner(sf)))

snap: dict = {"generated_at": datetime.now(timezone.utc).isoformat(), "roles": {}}
for role, h in (("admin", A), ("asha", ASHA), ("ben", BEN)):
    S = {}
    g = lambda p: S.__setitem__(p, c.get("/api" + p, headers=h).json())  # noqa: E731
    for p in ("/auth/me", "/leads/summary", "/revenue-at-risk", "/followups/tracker", "/notifications", "/users", "/catalog", "/reports",
              "/transcripts/missing"):
        g(p)
    S["/leads"] = c.get("/api/leads?page_size=200", headers=h).json()
    for st in ("NEW", "ATC", "IC", "OH", "INACTIVE", "NOT_INTERESTED", "CONVERTED", "REACTIVATED", "AI_REACTIVATED"):
        g(f"/reports?stage={st}")
    for item in S["/leads"]["items"]:
        lid = item["id"]
        for sub in ("", "/timeline", "/conversations", "/followups", "/quotes", "/facts", "/analysis/latest", "/analyses", "/call-prep"):
            g(f"/leads/{lid}{sub}")
    if role == "admin":
        for u in S["/users"]:
            if u["role"] == "ism":
                g(f"/reports?owner_id={u['id']}")
        for p in ("/imports", "/imports/fields", "/admin/config", "/admin/integrations", "/admin/audit?limit=300"):
            g(p)
        bid = S["/imports"][0]["id"]
        S["error_report"] = c.get(f"/api/imports/{bid}/error-report.csv", headers=h).text
    snap["roles"][role] = S
out = os.path.join(os.path.dirname(__file__), "..", "frontend", "src", "demo", "snapshot.json")
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "w") as fh:
    json.dump(snap, fh, separators=(",", ":"))
print("wrote", out, os.path.getsize(out) // 1024, "KB;", len(ids), "leads")
