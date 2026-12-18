"""Salesforce report ingestion: mapping, validation, preview (dry-run), idempotent commit."""
from __future__ import annotations

import hashlib
import html
import os
import re
import stat
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from ..intelligence.extraction import sha
from ..models import (Conversation, ConversationSource, ImportBatch, ImportRow, Lead, Role, SourceRecord,
                      Stage, User)
from . import leads as lead_svc
from .conversations import add_summary, add_transcript, mark_retrieval, upgrade_status
from .file_parsing import parse_table, parse_table_meta, sniff_kind
from .sf_url import SalesforceUrlError, normalise

# canonical field -> header synonyms (normalised: lowercase alphanumerics)
FIELDS: dict[str, list[str]] = {
    "lead_id": ["leadid", "salesforceleadid", "sfleadid", "recordid", "id", "leadrecordid", "opportunityid"],
    "learner_name": ["learnername", "name", "fullname", "leadname", "customername", "studentname"],
    "email": ["email", "emailid", "emailaddress"],
    "phone": ["phone", "mobile", "mobilenumber", "phonenumber", "contactnumber", "contact"],
    "country": ["country", "countryname"],
    "cluster": ["cluster", "region", "team", "pod"],
    "assigned_ism": ["assignedism", "ism", "owner", "leadowner", "ownername", "assignedto", "ownerfullname"],
    "stage": ["leadstatus", "stage", "leadstage", "bucket"],  # bare "Status" = activity status
    "assigned_at": ["assignedat", "assignmentdate", "assigneddate", "assignmentdatetime", "assignedon",
                    "leadownerassigneddate", "ownerassigneddate", "leadassigneddate",
                    "assigneddatetimeviaroundrobin", "roundrobinassigneddate"],
    "course": ["course", "courseinterest", "program", "product", "coursename", "primarycourseinterested",
               "courseinterested", "primarycourse"],
    "sku": ["sku", "productcode", "coursesku"],
    "enquiry_date": ["enquirydate", "inquirydate", "createddate", "createddatetime", "leadcreateddate", "enquirydatetime"],
    "lead_source": ["leadsource", "source", "channel"],
    "last_activity_at": ["lastactivity", "lastactivitydate", "lastactivityat"],
    "last_modified_at": ["lastmodifieddatetime", "lastmodifieddate", "lastmodified", "lastmodifiedat"],
    "years_of_experience": ["yearsofexperience", "experience", "workexperience", "totalexperience",
                            "experienceyears", "totalyearsofworkexperience"],
    "course_category": ["primarycategoryofinterest", "categoryofinterest", "coursecategory", "category"],
    "next_activity_date": ["nextactivitydate", "nextactivity"],
    "lead_record_url": ["recordurl", "leadurl", "leadrecordurl", "salesforceurl"],
    # lead-level chat transcript field ("Conversation" in Simplilearn lead reports)
    "chat_transcript": ["conversation", "chattranscript", "livechattranscript", "chat"],
    # activity (Task) columns of a combined Lead + Activity report; no Task ID is exported
    "activity_subject": ["subject", "activitysubject", "tasksubject"],
    "activity_modified_at": ["lastmodifieddatetime2", "activitylastmodifieddate", "tasklastmodifieddate",
                             "lastmodifieddate"],
    "recording_url": ["recordingurl", "recordinglink"],
    "utm_source": ["utmsource"],
    "conversation_name": ["conversationname", "callname", "callid", "interactionname", "activityid",
                          "taskid"],
    "conversation_url": ["conversationurl", "url", "callurl", "conversationlink", "link", "conversationid",
                         "conversationrecordid"],
    "conversation_channel": ["conversationchannel", "interactiontype", "activitytype", "medium", "tasktype", "type"],
    "call_datetime": ["calldatetime", "calldate", "calltime", "callstarttime", "activitydate", "conversationdate",
                      "duedate"],
    "activity_status": ["activitystatus", "taskstatus", "status"],
    "call_duration": ["callduration", "duration", "durationseconds", "talktime", "calldurationinseconds"],
    "call_outcome": ["calloutcome", "outcome", "disposition", "callresult", "callstatus"],
    "transcript": ["transcript", "calltranscript", "conversationtranscript"],
    "summary": ["summary", "callsummary", "conversationsummary", "notes", "description"],
    "pain_points": ["comments", "painpoints", "objections", "painpointsobjections"],  # Revenue.io call comments
    "enrolment_status": ["enrolmentstatus", "enrollmentstatus", "enrolled", "paymentstatus"],
    # line-per-row transcript exports from the dialer (e.g. Revenue.io): grouped into one transcript per call
    "transcript_text": ["text", "linetext", "utterance", "transcripttext", "sentence"],
    "transcript_speaker": ["speaker", "speakername", "participant", "role"],
    "transcript_time": ["timestamp", "linetime", "offset", "starttime", "time"],
    "transcript_status_raw": ["transcriptstatus", "recordingstatus"],
    "report_generated_at": ["reportgeneratedat", "reportdate", "reportgenerated", "generatedat", "asof", "reporttimestamp"],
}
REQUIRED = ("lead_id",)  # or, when the export has no Lead ID column, email/phone (see IDENTITY_FIELDS)
IDENTITY_FIELDS = ("lead_id", "email", "phone")
RECOMMENDED = ("learner_name", "phone", "country", "assigned_ism", "stage", "course")
LEAD_LEVEL = ("learner_name", "email", "phone", "country", "cluster", "assigned_ism", "stage", "course", "sku",
              "enquiry_date", "lead_source", "enrolment_status", "assigned_at")
STAGE_SYNONYMS = {
    "new": Stage.NEW, "open": Stage.NEW, "attemptingcontact": Stage.ATC, "atc": Stage.ATC, "attempting": Stage.ATC,
    "contacting": Stage.ATC, "inconversation": Stage.IC, "ic": Stage.IC, "working": Stage.IC,
    "onhold": Stage.OH, "oh": Stage.OH, "hold": Stage.OH, "inactive": Stage.INACTIVE, "dormant": Stage.INACTIVE,
    "notinterested": Stage.NOT_INTERESTED, "ni": Stage.NOT_INTERESTED, "closedlost": Stage.NOT_INTERESTED,
    "converted": Stage.CONVERTED, "enrolled": Stage.CONVERTED, "closedwon": Stage.CONVERTED, "won": Stage.CONVERTED,
    "duplicate": Stage.INACTIVE, "junklead": Stage.INACTIVE, "junk": Stage.INACTIVE, "reactivated": Stage.REACTIVATED, "aireactivated": Stage.AI_REACTIVATED,
}
CONNECTED_WORDS = re.compile(r"connect|answered|spoke|interested|call ?back|follow ?up|discussed|completed", re.I)
NOT_CONNECTED_WORDS = re.compile(r"no ?answer|not ?answered|unanswered|busy|voicemail|switched ?off|unreachable|"
                                 r"invalid|wrong|not ?reachable|rnr|ringing|missed|failed|dnc|\bnc\b|\bnr\b|dnp|\bvm\b|"
                                 r"sw\.? ?off|no ?response", re.I)
LEAD_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{3,64}$")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
TAG_RE = re.compile(r"<[^>]{0,200}>")
ISO_DT_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?$")
TEXT_DATE_RE = re.compile(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})")
DATE_FIELDS = ("assigned_at", "enquiry_date", "last_activity_at", "last_modified_at", "call_datetime",
               "report_generated_at", "activity_modified_at", "next_activity_date")
NO_TRANSCRIPT_RE = re.compile(r"not ?recorded|no ?transcript|too ?short|unavailable|none", re.I)
CHAT_LINE_RE = re.compile(r"^\(\d{1,2}:\d{2}(:\d{2})? ?[AP]M\)", re.I | re.M)
AS_OF_RE = re.compile(r"\bAs of (\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)")
MIN_PHONE_DIGITS = 6


def person_name(v: str) -> str:
    """Salesforce exports names as "Last, First"; show them as "First Last"."""
    parts = [p.strip() for p in v.split(",")]
    return f"{parts[1]} {parts[0]}" if len(parts) == 2 and all(parts) else v


OPEN_ACTIVITY = re.compile(r"^(open|not ?started|planned|scheduled|in ?progress|deferred|waiting.*)$", re.I)


def clean_text(v: str) -> str:
    """Strip HTML tags/entities that Salesforce reports keep in picklist labels (e.g. PMP<sup>&reg;</sup>)."""
    return re.sub(r"\s+", " ", html.unescape(TAG_RE.sub("", v or ""))).strip()


def detect_swapped_date_columns(rows: list[dict], mapping: dict, cfg: dict) -> list[str]:
    """Excel silently turns DMY text such as 05/12/2026 into the date 12 May when the workbook locale is MDY,
    while values it cannot convert (16/12/2026) stay as text. When one column mixes real dates (all with
    day <= 12) and DMY text with a day > 12, the real dates have month and day swapped."""
    if cfg.get("date_order", "DMY") != "DMY":
        return []
    out = []
    for f in DATE_FIELDS:
        col = mapping.get(f)
        if not col:
            continue
        iso_days, text_dmy = [], 0
        for r in rows:
            val = (r.get(col) or "").strip()
            m = ISO_DT_RE.match(val)
            if m:
                iso_days.append(int(m.group(3)))
                continue
            t = TEXT_DATE_RE.match(val)
            if t and int(t.group(1)) > 12:
                text_dmy += 1
        if iso_days and text_dmy and max(iso_days) <= 12:
            out.append(f)
    return out


def group_transcript_lines(rows: list[dict], mapping: dict) -> tuple[list[dict], dict]:
    """Turn a transcript file with one spoken line per row into one row per call with the whole transcript.
    The call is identified by the conversation name/URL column; lines keep their file order."""
    key_cols = [mapping.get(f) for f in ("lead_id", "email", "phone", "conversation_name", "conversation_url")]
    tcol, scol, ccol = mapping["transcript_text"], mapping.get("transcript_speaker"), mapping.get("transcript_time")
    stcol = mapping.get("transcript_status_raw")
    if not (mapping.get("conversation_name") or mapping.get("conversation_url")):
        raise ValueError("A transcript-lines file needs the call ID column mapped (Conversation name or URL)")
    groups: dict[tuple, dict] = {}
    for r in rows:
        k = tuple((r.get(c) or "").strip() for c in key_cols if c)
        text = (r.get(tcol) or "").strip()
        g = groups.setdefault(k, {"row": dict(r), "lines": []})
        if stcol and (r.get(stcol) or "").strip() and not (g["row"].get(stcol) or "").strip():
            g["row"][stcol] = r[stcol]
        if text:
            who = (r.get(scol) or "").strip() if scol else ""
            at = (r.get(ccol) or "").strip() if ccol else ""
            g["lines"].append(f"{'[' + at + '] ' if at else ''}{who + ': ' if who else ''}{text}")
    out = []
    for g in groups.values():
        row = g["row"]
        row["__transcript__"] = "\n".join(g["lines"])
        out.append(row)
    # a transcript file only adds calls to known leads: never let it rename or re-own a lead
    keep = {"lead_id", "email", "phone", "conversation_name", "conversation_url", "conversation_channel",
            "call_datetime", "call_duration", "call_outcome", "summary", "report_generated_at", "transcript_status_raw"}
    m = {k: v for k, v in mapping.items() if k in keep}
    m["transcript"] = "__transcript__"
    return out, m


def detect_date_orders(rows: list[dict], mapping: dict, cfg: dict, transcript_file: bool) -> dict[str, str]:
    """Per date column: DMY if some value has day > 12 first, MDY if second. Ambiguous columns keep the
    configured order, except dialer transcript files (US exports) which use transcript_date_order (MDY)."""
    out = {}
    for f in DATE_FIELDS:
        col = mapping.get(f)
        if not col:
            continue
        first = second = False
        for r in rows:
            t = TEXT_DATE_RE.match((r.get(col) or "").strip())
            if t:
                first |= int(t.group(1)) > 12
                second |= int(t.group(2)) > 12
        if first and not second:
            out[f] = "DMY"
        elif second and not first:
            out[f] = "MDY"
        elif transcript_file:
            out[f] = cfg.get("transcript_date_order", "MDY")
    return out


def unswap_iso(v: str) -> str:
    m = ISO_DT_RE.match(v.strip())
    if not m:
        return v
    return f"{m.group(1)}-{m.group(3)}-{m.group(2)}" + (f"T{m.group(4)}" if m.group(4) else "")


def repair_experience(v: str) -> str:
    """Excel turns ranges like 5-8 or 12-15 into dates (2026-05-08); turn them back into the range."""
    m = ISO_DT_RE.match(v.strip())
    if m and (m.group(4) or "00:00") in ("00:00", "00:00:00"):
        return f"{int(m.group(2))}-{int(m.group(3))}"
    return v


def norm_header(h: str) -> str:
    return re.sub(r"[^a-z0-9]", "", h.lower())


def suggest_mapping(headers: list[str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    used = set()
    nh = {h: norm_header(h) for h in headers}
    for field, syns in FIELDS.items():
        for syn in [field.replace("_", "")] + syns:
            hit = next((h for h, n in nh.items() if n == syn and h not in used), None)
            if hit:
                mapping[field] = hit
                used.add(hit)
                break
    return mapping


# ---------- value parsing ----------
def parse_dt(value: str, cfg: dict) -> datetime | None:
    v = (value or "").strip()
    if not v:
        return None
    tz = ZoneInfo(cfg.get("report_timezone", "UTC"))
    try:
        d = datetime.fromisoformat(v.replace("Z", "+00:00"))
        return (d.replace(tzinfo=tz) if d.tzinfo is None else d).astimezone(timezone.utc)
    except ValueError:
        pass
    v2 = re.sub(r"\s+", " ", v.replace(",", " ")).strip().upper()
    dmy = cfg.get("date_order", "DMY") == "DMY"
    fmts_date = ["%d/%m/%Y", "%d-%m-%Y", "%d.%m.%Y"] if dmy else ["%m/%d/%Y", "%m-%d-%Y"]
    fmts_date += ["%Y/%m/%d", "%d %b %Y", "%d %B %Y", "%b %d %Y"]
    times = ["", " %H:%M", " %H:%M:%S", " %I:%M %p", " %I:%M:%S %p", " %I:%M%p"]
    for fd in fmts_date:
        for ft in times:
            try:
                return datetime.strptime(v2, fd + ft).replace(tzinfo=tz).astimezone(timezone.utc)
            except ValueError:
                continue
    raise ValueError(f"Unrecognised date/time '{value}'")


def parse_duration(value: str) -> int | None:
    v = (value or "").strip()
    if not v:
        return None
    if re.fullmatch(r"\d+(\.\d+)?", v):
        return int(float(v))
    hm = re.fullmatch(r"(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s(?:ec)?)?", v.lower())
    if hm and any(hm.groups()):
        return int(hm.group(1) or 0) * 3600 + int(hm.group(2) or 0) * 60 + int(hm.group(3) or 0)
    m = re.fullmatch(r"(?:(\d+):)?(\d{1,2}):(\d{2})", v)
    if m:
        h, mi, s = int(m.group(1) or 0), int(m.group(2)), int(m.group(3))
        return h * 3600 + mi * 60 + s
    raise ValueError(f"Unrecognised duration '{value}'")


def map_stage(value: str, cfg: dict) -> Stage | None:
    v = norm_header(value or "")
    if not v:
        return None
    extra = {norm_header(k): v2 for k, v2 in (cfg.get("stage_value_map") or {}).items()}
    if v in extra:
        return Stage(extra[v])
    return STAGE_SYNONYMS.get(v)


def classify_outcome(outcome: str | None, duration: int | None, cfg: dict) -> tuple[str | None, bool]:
    o = (outcome or "").strip()
    if o:
        if NOT_CONNECTED_WORDS.search(o):
            return o, False
        if CONNECTED_WORDS.search(o):
            return o, True
        return o, bool(duration and duration >= int(cfg["connected_min_seconds"]))
    return None, bool(duration and duration >= int(cfg["connected_min_seconds"]))


def normalise_row(raw: dict, mapping: dict, cfg: dict, batch_report_ts: datetime | None,
                  swapped: tuple | list = (), orders: dict | None = None) -> dict:
    """Return {"values":..., "errors": [...], "flags": [...]} without touching the database."""
    get = lambda f: (raw.get(mapping[f], "") if f in mapping and mapping[f] else "").strip()  # noqa: E731
    vals: dict = {}
    errors: list[str] = []
    flags: list[str] = []
    lid = get("lead_id")
    if not lid:
        if mapping.get("lead_id"):
            errors.append("Missing Lead ID")
        else:
            flags.append("no_lead_id")
    elif not LEAD_ID_RE.match(lid):
        errors.append("Lead ID has invalid characters")
    vals["lead_id"] = lid
    for f in ("learner_name", "phone", "country", "cluster", "assigned_ism", "course", "sku", "lead_source",
              "enrolment_status", "conversation_name", "call_outcome", "conversation_channel"):
        vals[f] = get(f)[:255] or None
    for f in ("learner_name", "course"):
        if vals[f]:
            vals[f] = clean_text(vals[f])[:255] or None
    if vals["learner_name"]:
        vals["learner_name"] = person_name(vals["learner_name"])
    vals["utm_source"] = get("utm_source")[:500] or None
    vals["course_category"] = clean_text(get("course_category"))[:255] or None
    vals["chat_transcript"] = get("chat_transcript") or None
    rec_url = get("lead_record_url")
    if rec_url and lid and lid[:15] not in rec_url:
        flags.append("record_url_mismatch")
    yoe = get("years_of_experience")
    vals["years_of_experience"] = repair_experience(yoe)[:60] if yoe else None
    em = get("email")
    if em and not EMAIL_RE.match(em):
        flags.append("invalid_email")
        em = ""
    vals["email"] = em.lower() or None
    if vals["phone"]:
        vals["phone"] = re.sub(r"[^\d+]", "", vals["phone"]) or None
        if vals["phone"] and len(re.sub(r"\D", "", vals["phone"])) < MIN_PHONE_DIGITS:
            flags.append("invalid_phone")
            vals["phone"] = None
    for f in DATE_FIELDS:
        try:
            raw_v = get(f)
            fcfg = {**cfg, "date_order": orders[f]} if orders and f in orders else cfg
            vals[f] = parse_dt(unswap_iso(raw_v) if f in swapped else raw_v, fcfg)
        except ValueError as e:
            vals[f] = None
            flags.append(f"invalid_{f}")
            errors.append(str(e)) if f == "report_generated_at" else None
    try:
        vals["call_duration"] = parse_duration(get("call_duration"))
    except ValueError:
        vals["call_duration"] = None
        flags.append("invalid_call_duration")
    st = get("stage")
    vals["stage"] = map_stage(st, cfg) if st else None
    if st and vals["stage"] is None:
        flags.append("unknown_stage")
    vals["stage_raw"] = st or None
    vals["sf_status"] = clean_text(st)[:60] or None  # exact Salesforce value (Duplicate, Junk Lead, ...)
    url = get("conversation_url")
    vals["conversation_url_raw"] = url[:2048] or None
    vals["sf_record"] = None
    if url:
        try:
            vals["sf_record"] = normalise(url, cfg["salesforce_host"]).__dict__
        except SalesforceUrlError as e:
            flags.append("invalid_conversation_url")
            vals["url_error"] = str(e)
    vals["transcript"] = get("transcript") or None
    vals["no_transcript_reason"] = None
    ts = get("transcript_status_raw")
    if ts and not vals["transcript"] and NO_TRANSCRIPT_RE.search(ts):
        vals["no_transcript_reason"] = ts[:120]  # e.g. "Not recorded", "No transcript" (call too short)
    pain = get("pain_points")
    vals["summary"] = "\n\n".join(x for x in (get("summary"), f"Pain points: {pain}" if pain else "") if x) or None
    subj = clean_text(get("activity_subject"))[:255]
    if subj and not (vals["conversation_name"] or vals["sf_record"]):
        # A Task row without a Task ID: key it on lead + subject + the activity's own modified time
        vals["conversation_name"] = "Task " + sha(f"{lid}|{get('email')}|{subj}|{get('activity_modified_at')}")[:12]
        vals["call_outcome"] = vals["call_outcome"] or subj
        vals["call_datetime"] = vals["call_datetime"] or vals["activity_modified_at"]
        if not vals["conversation_channel"]:
            vals["conversation_channel"] = "call" if re.search(r"call|rnr|\bnr\b|dnp|\bvm\b|\bnc\b", subj, re.I) else "other"
    vals["activity_subject"] = subj or None
    if vals["conversation_name"] and not vals["call_datetime"] and vals["activity_modified_at"]:
        vals["call_datetime"] = vals["activity_modified_at"]  # report has no call time column: use the record's date
        flags.append("call_time_from_modified_date")
    has_conv = bool(vals["conversation_name"] or vals["sf_record"] or vals["call_datetime"])
    if has_conv and OPEN_ACTIVITY.match(get("activity_status")):
        flags.append("scheduled_activity")  # an open task is a planned follow-up, never a past call attempt
        has_conv = False
    vals["has_conversation"] = has_conv
    if has_conv and not vals["transcript"]:
        flags.append("missing_transcript")
    missing = [f for f in RECOMMENDED if not vals.get(f)]
    if missing:
        flags.append("incomplete")
        vals["missing_fields"] = missing
    if vals["last_activity_at"] and vals["last_activity_at"] > datetime.now(timezone.utc):
        flags.append("future_last_activity")  # likely a scheduled task; never treated as a past touch
        vals["last_activity_at"] = None
    # row version: explicit report time, else the record's own Last Modified, else the batch time
    vals["report_ts"] = vals["report_generated_at"] or vals["last_modified_at"] or batch_report_ts
    if vals["report_ts"] is None:
        flags.append("no_report_timestamp")
    return {"values": vals, "errors": errors, "flags": flags}


# ---------- storage ----------
def store_upload(db: Session, *, filename: str, data: bytes, user: User, upload_dir: str) -> ImportBatch:
    kind = sniff_kind(filename, data[:8192])
    headers, rows, preamble = parse_table_meta(data, kind)
    as_of = next((m.group(1) for line in preamble if (m := AS_OF_RE.search(line))), None)
    digest = hashlib.sha256(data).hexdigest()
    os.makedirs(upload_dir, exist_ok=True)
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(filename))[-120:]
    path = os.path.join(upload_dir, f"{digest}.{kind}")
    if not os.path.exists(path):
        with open(path, "xb") as fh:
            fh.write(data)
        os.chmod(path, stat.S_IRUSR | stat.S_IRGRP)  # original kept immutable (read-only)
    previous = db.scalar(select(ImportBatch).where(ImportBatch.file_sha256 == digest,
                                                   ImportBatch.status == "committed"))
    batch = ImportBatch(filename=safe_name, file_sha256=digest, stored_path=path, size_bytes=len(data),
                        uploaded_by_id=user.id, headers=headers, row_count=len(rows),
                        column_mapping=suggest_mapping(headers),
                        summary={"file_previously_imported_batch": previous.batch_code if previous else None,
                                 "kind": kind, "report_as_of": as_of})
    db.add(batch)
    db.flush()
    return batch


def load_rows(batch: ImportBatch) -> list[dict]:
    with open(batch.stored_path, "rb") as fh:
        data = fh.read()
    if hashlib.sha256(data).hexdigest() != batch.file_sha256:
        raise RuntimeError("Stored original file failed integrity check")
    kind = batch.summary.get("kind") or ("xlsx" if batch.stored_path.endswith("xlsx") else "csv")
    return parse_table(data, kind)[1]


def _find_ism(db: Session, name: str | None, cache: dict) -> User | None:
    if not name:
        return None
    key = name.strip().lower()
    if key not in cache:
        cache[key] = db.scalar(select(User).where(User.role == Role.ism.value, or_(
            func.lower(User.sf_user_name) == key, func.lower(User.full_name) == key, func.lower(User.email) == key)))
    return cache[key]


def process_batch(db: Session, batch: ImportBatch, mapping: dict, cfg: dict, actor: User, *,
                  report_generated_at: datetime | None, dry_run: bool) -> dict:
    """Run the import. With dry_run the whole unit is rolled back, giving an exact preview."""
    unknown = [f for f in mapping if f not in FIELDS]
    if unknown:
        raise ValueError(f"Unknown target fields: {unknown}")
    bad_cols = [c for c in mapping.values() if c and c not in batch.headers]
    if bad_cols:
        raise ValueError(f"Mapped columns not in file: {bad_cols}")
    if not any(mapping.get(f) for f in IDENTITY_FIELDS):
        raise ValueError("Map a Lead ID column, or at least Email or Phone to identify leads")
    if report_generated_at is None and (batch.summary or {}).get("report_as_of"):
        report_generated_at = parse_dt(batch.summary["report_as_of"], cfg)  # "As of ..." line of the report
    rows = load_rows(batch)
    orig_mapping = mapping
    transcript_file = bool(mapping.get("transcript_text"))
    if transcript_file:
        rows, mapping = group_transcript_lines(rows, mapping)
    swapped = detect_swapped_date_columns(rows, mapping, cfg)
    orders = detect_date_orders(rows, mapping, cfg, transcript_file)
    sp = db.begin_nested()
    results = []
    counts: dict[str, int] = {}
    flag_counts: dict[str, int] = {}
    seen_conv: dict[str, int] = {}
    seen_lead_vals: dict[str, dict] = {}
    ism_cache: dict = {}
    try:
        for idx, raw in enumerate(rows, start=2):  # row 1 is the header
            res = _process_row(db, batch, idx, raw, mapping, cfg, actor, report_generated_at,
                               seen_conv, seen_lead_vals, ism_cache, swapped, orders, transcript_file)
            counts[res["outcome"]] = counts.get(res["outcome"], 0) + 1
            for f in res["flags"]:
                flag_counts[f] = flag_counts.get(f, 0) + 1
            results.append(res)
        unmatched: dict[str, int] = {}
        for r in results:
            if "unmatched_ism" in r["flags"]:
                nm = r["normalized"].get("assigned_ism") or ""
                unmatched[nm] = unmatched.get(nm, 0) + 1
        summary = {"rows": len(rows), "outcomes": counts, "flags": flag_counts,
                   "unmapped_columns": [h for h in batch.headers if h and h not in mapping.values()],
                   "unmatched_isms": dict(sorted(unmatched.items(), key=lambda kv: -kv[1])),
                   "date_columns_corrected": [mapping[f] for f in swapped],
                   "leads_created": counts.get("created", 0),
                   "conversations_added": sum(1 for r in results if r.get("conversation_created"))}
        if dry_run:
            sp.rollback()
        else:
            for r in results:
                db.add(ImportRow(batch_id=batch.id, row_number=r["row"], raw=r["raw"], normalized=r["normalized"],
                                 outcome=r["outcome"], flags=r["flags"], messages=r["messages"],
                                 lead_id=r.get("lead_id"), conversation_id=r.get("conversation_id")))
            sp.commit()
            batch.status = "committed"
            batch.committed_at = datetime.now(timezone.utc)
            batch.column_mapping = orig_mapping
            batch.report_generated_at = report_generated_at
            batch.summary = {**(batch.summary or {}), **summary}
    except Exception:
        if sp.is_active:
            sp.rollback()
        raise
    return {"summary": summary, "rows": results}


def _jsonable(v):
    return v.isoformat() if isinstance(v, datetime) else v


def _process_row(db, batch, idx, raw, mapping, cfg, actor, batch_ts, seen_conv, seen_lead_vals, ism_cache,
                 swapped=(), orders=None, transcript_file=False):
    n = normalise_row(raw, mapping, cfg, batch_ts, swapped, orders)
    if transcript_file:  # lead details are not expected in a dialer transcript file
        n["flags"] = [f for f in n["flags"] if f not in ("incomplete", "no_report_timestamp")]
    v, flags, msgs = n["values"], list(n["flags"]), list(n["errors"])
    out = {"row": idx, "raw": raw, "normalized": {k: _jsonable(x) for k, x in v.items()}, "flags": flags,
           "messages": msgs}
    if any(m.startswith(("Lead ID", "Missing Lead ID")) for m in n["errors"]):
        out["outcome"] = "invalid"
        return out
    if not (v["lead_id"] or v["email"] or v["phone"]):
        out["outcome"] = "invalid"
        msgs.append("Row has no Lead ID, valid email or phone to identify the lead")
        return out
    if "invalid_report_generated_at" in flags:
        out["outcome"] = "invalid"
        return out
    lid = v["lead_id"] or None
    ident = lid or (f"email:{v['email']}" if v["email"] else f"phone:{v['phone']}")
    report_ts = v["report_ts"] or batch.uploaded_at

    # --- duplicate / conflict detection within this file ---
    conv_key = (v["sf_record"]["record_key"] if v["sf_record"] else None) or v["conversation_name"]
    lead_sig = {f: _jsonable(v.get(f)) for f in LEAD_LEVEL if v.get(f) is not None}
    if ident in seen_lead_vals:
        prev = seen_lead_vals[ident]
        diffs = [f for f in lead_sig if f in prev and prev[f] != lead_sig[f]]
        if not conv_key and not diffs:
            out["outcome"] = "duplicate"
            msgs.append("Duplicate row for this lead in the same file")
            return out
        if diffs:
            flags.append("conflict_in_file")
            msgs.append(f"Conflicting values within file for: {', '.join(diffs)}; first row kept")
            lead_sig = {}  # do not apply conflicting lead-level values
    else:
        seen_lead_vals[ident] = lead_sig
    if conv_key and conv_key in seen_conv:
        out["outcome"] = "duplicate"
        msgs.append("Duplicate conversation row in the same file")
        return out

    # --- lead matching by stable ID, then duplicate-profile protection ---
    lead = db.scalar(select(Lead).where(Lead.sf_lead_id == lid)) if lid else None
    created = False
    if lead is None:
        ors = []
        if v["email"]:
            ors.append(Lead.email == v["email"])
        if v["phone"]:
            ors.append(Lead.phone == v["phone"])
        twin = db.scalar(select(Lead).where(or_(*ors)).order_by(Lead.id)) if ors else None
        if twin is not None and lid and twin.sf_lead_id and twin.sf_lead_id != lid:
            out["outcome"] = "conflict"
            flags.append("possible_duplicate_profile")
            msgs.append(f"Email/phone already belongs to lead {twin.sf_lead_id}; not created (Admin review)")
            out["lead_id"] = twin.id
            return out
        if twin is not None and not lid and v["email"] and twin.email and twin.email != v["email"]:
            out["outcome"] = "conflict"  # same phone, different email, no Lead ID: never merge two people
            flags.append("possible_duplicate_profile")
            msgs.append("Phone already belongs to another lead with a different email; not merged (Admin review)")
            out["lead_id"] = twin.id
            return out
        if twin is not None:
            lead = twin
            if lid:
                lead.sf_lead_id = lid
                msgs.append("Linked to existing profile by email/phone")
            else:
                flags.append("matched_by_contact")
        else:
            if not v["learner_name"]:
                out["outcome"] = "invalid"
                msgs.append("New lead requires learner name")
                return out
            lead = Lead(sf_lead_id=lid, name=v["learner_name"], stage=(v["stage"] or Stage.NEW).value,
                        stage_details={}, learner_profile={}, stage_changed_at=report_ts)
            db.add(lead)
            db.flush()
            created = True
            lead_svc.add_event(db, lead, "lead_created", f"Lead created from Salesforce report {batch.filename}",
                               actor_label="Salesforce import", source="import",
                               occurred_at=v["enquiry_date"] or report_ts, data={"batch": batch.batch_code})
            db.add(lead_svc.LeadStageHistory(lead_id=lead.id, from_stage=None, to_stage=lead.stage, source="import",
                                             batch_id=batch.id, changed_at=report_ts, reason="Initial import"))
    out["lead_id"] = lead.id
    stale = lead.data_as_of is not None and report_ts < lead.data_as_of and not created
    changed: list[str] = []
    if stale:
        flags.append("older_report")
        msgs.append("Report is older than data already applied; lead fields not overwritten")
    else:
        changes = {"name": v["learner_name"] if "learner_name" in lead_sig else None,
                   "email": v["email"] if "email" in lead_sig else None,
                   "phone": v["phone"] if "phone" in lead_sig else None,
                   "country": v["country"] if "country" in lead_sig else None,
                   "cluster": v["cluster"] if "cluster" in lead_sig else None,
                   "course_interest": v["course"] if "course" in lead_sig else None,
                   "sku": v["sku"] if "sku" in lead_sig else None,
                   "enquiry_date": v["enquiry_date"] if "enquiry_date" in lead_sig else None,
                   "source": v["lead_source"] if "lead_source" in lead_sig else None,
                   "enrolment_status": v["enrolment_status"] if "enrolment_status" in lead_sig else None}
        changes = {k: x for k, x in changes.items() if x is not None}  # missing optional fields never blank data
        if v["last_activity_at"] and (lead.last_activity_at is None or v["last_activity_at"] > lead.last_activity_at):
            changes["last_activity_at"] = v["last_activity_at"]
        if created:
            for k, x in changes.items():
                setattr(lead, k, x)
            changed = list(changes)
        else:
            changed = lead_svc.apply_field_changes(db, lead, changes, source="import", batch_id=batch.id,
                                                   occurred_at=report_ts)
        prof_new = {k: v[k] for k in ("years_of_experience", "utm_source", "course_category", "sf_status")
                    if v.get(k)}
        if v.get("next_activity_date"):
            prof_new["next_activity_date"] = v["next_activity_date"].date().isoformat()
        prof = dict(lead.learner_profile or {})
        prof_changed = [k for k, x in prof_new.items() if prof.get(k) != x]
        if prof_changed:
            for k in prof_changed:
                if not created:
                    db.add(lead_svc.LeadFieldHistory(lead_id=lead.id, field=f"profile.{k}", old_value=prof.get(k),
                                                     new_value=prof_new[k], source="import", batch_id=batch.id))
                prof[k] = prof_new[k]
            lead.learner_profile = prof
            if not created:
                changed.extend(f"profile.{k}" for k in prof_changed)
        if "assigned_ism" in lead_sig:
            ism = _find_ism(db, v["assigned_ism"], ism_cache)
            if ism is None:
                flags.append("unmatched_ism")
                msgs.append(f"ISM '{v['assigned_ism']}' not found; ownership unchanged")
            elif lead.owner_id != ism.id:
                lead_svc.assign_lead(db, lead, ism, actor=None, reason="Salesforce report", source="import",
                                     batch_id=batch.id, occurred_at=v["assigned_at"] or report_ts)
                changed.append("owner")
        if v["assigned_at"] and lead.assigned_at != v["assigned_at"] and "assigned_at" in lead_sig:
            if lead.assigned_at is None or "owner" in changed:
                lead.assigned_at = v["assigned_at"]
        if v["stage"] and "stage" in lead_sig and v["stage"].value != lead.stage and not created:
            if v["stage"] in (Stage.REACTIVATED, Stage.AI_REACTIVATED) and lead.no_contact:
                flags.append("blocked_reactivation_no_contact")
                msgs.append("Report shows reactivation but lead has a no-contact instruction; stage not changed")
            else:
                lead_svc.change_stage(db, lead, v["stage"].value, actor=None, reason="Salesforce report",
                                      source="import", batch_id=batch.id, occurred_at=report_ts,
                                      details={"salesforce_value": v["stage_raw"]})
                changed.append("stage")
        if lead.data_as_of is None or report_ts > lead.data_as_of:
            lead.data_as_of = report_ts
        lead.last_import_batch_id = batch.id

    # --- conversation ---
    conv_created = False
    if v["has_conversation"]:
        conv, conv_created, conv_msgs = _upsert_conversation(db, lead, v, batch, cfg, stale)
        msgs.extend(conv_msgs)
        if "Transcript stored" in conv_msgs:
            out["conversation_updated"] = True
        if conv is not None and v.get("no_transcript_reason") and conv.transcript_status != "AVAILABLE":
            if conv.transcript_status != "NOT_FOUND":
                out["conversation_updated"] = True
            mark_retrieval(db, conv, "NOT_FOUND", "dialer_export", f"Dialer: {v['no_transcript_reason']}")
            flags.append("no_transcript_in_dialer")
        if conv is None:
            flags.append("conversation_conflict")
        else:
            out["conversation_id"] = conv.id
            if conv_key:
                seen_conv[conv_key] = conv.id
    # --- lead-level chat transcript (website live chat), stored once per distinct text ---
    if v.get("chat_transcript"):
        txt = v["chat_transcript"]
        is_chat = bool(CHAT_LINE_RE.search(txt))
        key = "Chat " + sha(txt)[:12]
        if key not in seen_conv:
            cv = {**v, "sf_record": None, "conversation_name": key, "call_datetime": None, "call_duration": None,
                  "call_outcome": None, "conversation_channel": "chat",
                  "transcript": txt if is_chat else None, "summary": None if is_chat else txt}
            chat, chat_created, chat_msgs = _upsert_conversation(db, lead, cv, batch, cfg, stale)
            if chat is not None:
                seen_conv[key] = chat.id
                conv_created = conv_created or chat_created
                if chat_created:
                    msgs.append("Chat transcript stored" if is_chat else "Lead conversation note stored")
    out["conversation_created"] = conv_created

    # --- provenance snapshot (idempotent) ---
    rh = sha(sorted((k, str(x)) for k, x in raw.items()))
    if not db.scalar(select(SourceRecord.id).where(SourceRecord.lead_id == lead.id, SourceRecord.record_hash == rh)):
        db.add(SourceRecord(lead_id=lead.id, batch_id=batch.id, external_id=(lid or ident)[:64], record_hash=rh,
                            report_generated_at=report_ts, data=raw))
    if created:
        out["outcome"] = "created"
    elif "possible_duplicate_profile" in flags or "conversation_conflict" in flags:
        out["outcome"] = "conflict"
    elif stale and not conv_created:
        out["outcome"] = "stale"
    elif changed or conv_created or out.get("conversation_updated"):
        out["outcome"] = "updated"
    else:
        out["outcome"] = "unchanged"
    return out


def _upsert_conversation(db, lead, v, batch, cfg, stale):
    msgs = []
    rec = v["sf_record"]
    conv = None
    if rec:
        conv = db.scalar(select(Conversation).where(Conversation.sf_record_key == rec["record_key"]))
    if conv is None and v["conversation_name"]:
        conv = db.scalar(select(Conversation).where(Conversation.conversation_name == v["conversation_name"],
                                                    Conversation.lead_id == lead.id))
    if conv is not None and conv.lead_id != lead.id:
        msgs.append("Conversation record already linked to a different lead; not reassigned")
        return None, False, msgs
    outcome, connected = classify_outcome(v["call_outcome"], v["call_duration"], cfg)
    channel = (v.get("conversation_channel") or "call").lower()
    channel = next((c for c in ("whatsapp", "email", "sms", "chat", "call") if c in channel), "other")
    created = False
    if conv is None:
        conv = Conversation(lead_id=lead.id, channel=channel, conversation_name=v["conversation_name"],
                            sf_record_id=rec["record_id"] if rec else None,
                            sf_record_key=rec["record_key"] if rec else None,
                            original_url=rec["original_url"] if rec else None,
                            normalized_url=rec["normalized_url"] if rec else None,
                            occurred_at=v["call_datetime"], duration_seconds=v["call_duration"], outcome=outcome,
                            is_attempt=channel in ("call", "whatsapp", "email", "sms"), is_connected=connected,
                            ism_id=lead.owner_id, transcript_status="RECORD_ONLY")
        db.add(conv)
        db.flush()
        created = True
        db.add(ConversationSource(conversation_id=conv.id, source_type="import", batch_id=batch.id,
                                  retrieval_status="RECORD_ONLY", detail="Conversation record from Salesforce report"))
        if v["call_datetime"]:
            lead_svc.update_contact_markers(lead, v["call_datetime"], connected, outcome)
        label = conv.conversation_name or (rec["record_id"] if rec else f"#{conv.id}")
        lead_svc.add_event(db, lead, "conversation", f"{channel.title()} {label}: {outcome or 'no outcome recorded'}"
                           + (" (connected)" if connected else ""), actor_label="Salesforce import",
                           source="import", occurred_at=v["call_datetime"] or v["report_ts"],
                           ref_table="conversations", ref_id=conv.id,
                           data={"duration_seconds": v["call_duration"], "url": conv.normalized_url})
    elif not stale:
        if rec and not conv.sf_record_key:
            conv.sf_record_id, conv.sf_record_key = rec["record_id"], rec["record_key"]
            conv.original_url, conv.normalized_url = rec["original_url"], rec["normalized_url"]
        for f, x in (("duration_seconds", v["call_duration"]), ("outcome", outcome), ("occurred_at", v["call_datetime"])):
            if x is not None and getattr(conv, f) != x:
                setattr(conv, f, x)
        if outcome or v["call_duration"]:
            conv.is_connected = connected
    if v["transcript"]:
        if add_transcript(db, conv, lead, v["transcript"], source_type="import", batch_id=batch.id,
                          partial="[partial]" in v["transcript"].lower()):
            msgs.append("Transcript stored")
    if v["summary"]:
        add_summary(db, conv, lead, v["summary"], source_type="import", batch_id=batch.id)
    if not v["transcript"] and not v["summary"]:
        upgrade_status(conv, "RECORD_ONLY")
    return conv, created, msgs
