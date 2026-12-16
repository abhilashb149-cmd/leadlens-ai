"""Synthetic demo data for local evaluation. Contains NO real customer data."""
import csv
import io
import os
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from .models import CourseCatalog, Role, User
from .security import hash_password
from .services import ingestion
from .services.app_config import get_config

DEMO_PW = os.getenv("LEADLENS_DEMO_PASSWORD", "DemoPassword1!")


def seed(db) -> str:
    admin = db.scalar(select(User).where(User.role == Role.admin.value))
    if not admin:
        admin = User(email="admin@demo.local", full_name="Demo Admin", role="admin", password_hash=hash_password(DEMO_PW))
        db.add(admin)
    isms = {}
    for email, name, sf in (("asha@demo.local", "Asha Rao", "Asha R"), ("ben@demo.local", "Ben Joy", "Ben J")):
        u = db.scalar(select(User).where(User.email == email))
        if not u:
            u = User(email=email, full_name=name, role="ism", password_hash=hash_password(DEMO_PW), sf_user_name=sf)
            db.add(u)
        isms[sf] = u
    if not db.scalar(select(CourseCatalog).where(CourseCatalog.sku == "DS-PG")):
        db.add(CourseCatalog(sku="DS-PG", name="Post Graduate Program in Data Science", list_price=60000, currency="INR",
                             duration="11 months", eligibility="Bachelor's degree; basic programming helpful",
                             exam_details="Capstone + module assessments", batch_info={"weekend": True},
                             verified_at=datetime.now(timezone.utc), verified_by_id=None))
    db.flush()
    now = datetime.now(timezone.utc).astimezone(timezone(timedelta(hours=5, minutes=30)))
    f = lambda d: d.strftime("%d/%m/%Y %H:%M")  # noqa: E731
    H = ["Lead ID", "Learner Name", "Email", "Mobile", "Country", "Cluster", "Lead Owner", "Lead Status", "Assigned Date",
         "Course", "SKU", "Created Date", "Conversation Name", "Conversation URL", "Call Date", "Call Duration",
         "Call Outcome", "Transcript", "Call Summary", "Report Date"]
    url = "https://simplilearn.lightning.force.com/lightning/r/{}/view"
    tx = ("Agent: Hi, this is Asha from the admissions team. Learner: I work as a QA engineer with 5 years of experience. "
          "I want to move into data science. The fee of Rs 45,000 is too expensive for me right now. Can I pay in EMI? "
          "Is there a weekend batch? Agent: I will send you the EMI options and check if a 10% discount is possible. "
          "Learner: I need to discuss with my wife, I will decide next week.")
    rows = [
        ["DEMO-001", "Ravi Kumar", "ravi@example.com", "+919800000001", "India", "South", "Asha R", "In Conversation",
         f(now - timedelta(days=6)), "Data Science PG", "DS-PG", f(now - timedelta(days=7)), "rc524924643",
         url.format("a1Te200000SUoDlEAL"), f(now - timedelta(days=4)), "00:12:30", "Connected", tx, "", f(now)],
        ["DEMO-002", "Meera Shah", "meera@example.com", "+919800000002", "India", "West", "Asha R", "New",
         f(now - timedelta(minutes=40)), "Cloud Architect", "", f(now - timedelta(hours=1)), "", "", "", "", "", "", "", f(now)],
        ["DEMO-003", "John Mathew", "john@example.com", "+971500000003", "UAE", "GCC", "Ben J", "Attempting Contact",
         f(now - timedelta(days=5)), "PMP", "", f(now - timedelta(days=5)), "rc100000001", url.format("a1Te200000SUoDm"),
         f(now - timedelta(days=4, hours=2)), "0", "No Answer", "", "", f(now)],
        ["DEMO-004", "Sara Iyer", "sara@example.com", "+919800000004", "India", "South", "Ben J", "On Hold",
         f(now - timedelta(days=20)), "Data Science PG", "DS-PG", f(now - timedelta(days=21)), "rc100000002",
         url.format("a1Te200000SUoDn"), f(now - timedelta(days=12)), "00:05:10", "Connected", "",
         "Learner asked to call back after her exams next month.", f(now)],
        ["DEMO-005", "Arjun Das", "arjun@example.com", "+919800000005", "India", "East", "Asha R", "Not Interested",
         f(now - timedelta(days=30)), "Cyber Security", "", f(now - timedelta(days=31)), "rc100000003",
         url.format("a1Te200000SUoDo"), f(now - timedelta(days=25)), "00:01:20", "Connected",
         "Learner: I have already enrolled with another institute. Please don't call me again.", "", f(now)],
        ["DEMO-006", "Lina Paul", "lina@example.com", "+919800000006", "India", "North", "Ben J", "Converted",
         f(now - timedelta(days=40)), "Data Science PG", "DS-PG", f(now - timedelta(days=41)), "", "", "", "", "", "", "",
         f(now)],
    ]
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(H)
    w.writerows(rows)
    cfg = get_config(db)
    b = ingestion.store_upload(db, filename="demo_salesforce_report.csv", data=buf.getvalue().encode(), user=admin,
                               upload_dir=os.getenv("LEADLENS_UPLOAD_DIR", "./data/uploads"))
    res = ingestion.process_batch(db, b, b.column_mapping, cfg, admin, report_generated_at=None, dry_run=False)
    db.commit()
    return f"Demo seeded: {res['summary']['outcomes']}. Logins: admin@demo.local / asha@demo.local / ben@demo.local, " \
           f"password from LEADLENS_DEMO_PASSWORD (default DemoPassword1!)"
