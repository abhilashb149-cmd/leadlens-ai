"""Rule-based, evidence-first fact extraction from transcripts/summaries/notes.

Every fact carries the verbatim sentence it came from. Nothing is inferred beyond the text.
Extracted facts are labelled extracted_by="rule_engine" so the UI shows them as machine-assessed.
"""
from __future__ import annotations

import hashlib
import re

AGENT_PREFIX = re.compile(r"^\s*(agent|ism|advisor|counsel+or|rep|sales|me)\s*[:\-]", re.I)
LEARNER_PREFIX = re.compile(r"^\s*(learner|customer|lead|student|prospect|caller|client)\s*[:\-]", re.I)
MONEY = re.compile(r"(?P<cur>₹|rs\.?|inr|usd|us\$|\$|aed|£|gbp|€|eur|sgd)\s?(?P<amt>\d[\d,]*(?:\.\d+)?)"
                   r"|(?P<amt2>\d[\d,]*(?:\.\d+)?)\s?(?P<cur2>inr|rupees|usd|dollars|aed|dirhams|gbp|pounds|eur|euros)", re.I)
CUR_MAP = {"₹": "INR", "rs": "INR", "rs.": "INR", "inr": "INR", "rupees": "INR", "usd": "USD", "us$": "USD",
           "$": "USD", "dollars": "USD", "aed": "AED", "dirhams": "AED", "£": "GBP", "gbp": "GBP",
           "pounds": "GBP", "€": "EUR", "eur": "EUR", "euros": "EUR", "sgd": "SGD"}

RULES: list[tuple[str, re.Pattern, str]] = [
    ("no_contact_request", re.compile(r"\b(don'?t|do not|stop|never)\s+(call|contact|message|email|whatsapp)|remove my (number|details)|unsubscribe", re.I), "learner"),
    ("enrolled_elsewhere", re.compile(r"\b(already|have)\s+(enrolled|joined|bought|purchased|signed up)\b", re.I), "any"),
    ("discount_discussed", re.compile(r"\b\d{1,2}\s?%\s?(off|discount)|\bdiscount|\bcoupon|\bscholarship", re.I), "any"),
    ("payment_plan", re.compile(r"\b(emi|instal+ments?|payment plan|pay in parts|part payment|loan)\b", re.I), "any"),
    ("competitor", re.compile(r"\b(other (institute|provider|platform|course)|another (institute|provider|course)|competitor|cheaper elsewhere|coursera|upgrad|great learning|edureka|udemy|udacity)\b", re.I), "any"),
    ("objection", re.compile(r"\b(too (expensive|costly|long)|can'?t afford|not affordable|expensive|worried|concern(ed)?|not sure|doubt|no time|too busy|not convinced|hesitant)\b", re.I), "learner"),
    ("decision_timeline", re.compile(r"\b(next (week|month|quarter|year)|this (week|month|weekend)|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday|end of)|after (my |the )?(salary|exam|bonus|appraisal|holidays?)|in \d+ (days?|weeks?|months?)|tomorrow)\b", re.I), "any"),
    ("decision_maker", re.compile(r"\b(my (wife|husband|spouse|manager|boss|parents?|father|mother|dad|mom|company|employer|hr)|discuss (it )?with|ask my|need approval)\b", re.I), "learner"),
    ("eligibility", re.compile(r"\b(eligib\w*|prerequisite|qualif(y|ication)|degree required|experience required)\b", re.I), "any"),
    ("exam_requirement", re.compile(r"\b(exam|certification test|voucher|retake|pass rate)\b", re.I), "any"),
    ("batch_requirement", re.compile(r"\b(batch|weekend class|weekday class|cohort|start date|schedule|timings?)\b", re.I), "any"),
    ("duration_requirement", re.compile(r"\b(duration|how long|\d+\s?(weeks?|months?) (course|program))\b", re.I), "any"),
    ("curriculum_interest", re.compile(r"\b(curriculum|syllabus|modules?|topics covered|projects?)\b", re.I), "any"),
    ("background", re.compile(r"\b(i (work|am working) (as|in|at)|i'?m an? \w+|i am an? \w+|years of experience|my (role|job|background))\b", re.I), "learner"),
    ("goal", re.compile(r"\b(i want to|my goal|looking to|career (switch|change|growth)|promotion|upskill|get a job|transition)\b", re.I), "learner"),
    ("refund_or_retake", re.compile(r"\b(refund|money back|retake|guarantee)\b", re.I), "any"),
]
PROMISE_AGENT = re.compile(r"\b(i('| wi)ll|i will|we('| wi)ll|we will|let me)\s+(send|share|call|check|confirm|arrange|get back|email|whatsapp|follow up|apply|hold|block)\b", re.I)
LEARNER_COMMIT = re.compile(r"\b(i('| wi)ll|i will|i can)\s+(pay|enrol+|join|decide|confirm|call you|get back|discuss|check)\b", re.I)
SPLIT = re.compile(r"(?<=[.!?])\s+|\n+")


# Dialer transcripts label lines "[m:ss] Full Name: text". A named speaker who shares a name with the
# lead is the learner; any other named speaker is the ISM.
NAMED_LINE = re.compile(r"^\s*\[\d{1,2}(?::\d{2}){1,2}\]\s*([^:\[\]]{2,60}?)\s*:")
TS_PREFIX = re.compile(r"^\s*\[[\d:]+\]\s*")


def _name_tokens(s: str) -> set[str]:
    return {t for t in re.split(r"[^a-z0-9]+", (s or "").lower()) if len(t) >= 3}


def _speaker(line: str, lead_tokens: set[str] = frozenset()) -> str:
    body = TS_PREFIX.sub("", line, count=1)
    if AGENT_PREFIX.match(body):
        return "agent"
    if LEARNER_PREFIX.match(body):
        return "learner"
    m = NAMED_LINE.match(line)
    if m and lead_tokens:
        return "learner" if _name_tokens(m.group(1)) & lead_tokens else "agent"
    return "unknown"


def sha(*parts) -> str:
    return hashlib.sha256("\x1f".join(str(p) for p in parts).encode()).hexdigest()


def extract_facts(text: str, evidence_source: str, lead_name: str = "") -> list[dict]:
    """Return [{fact_type, value, evidence_quote, speaker}] from text."""
    if not text:
        return []
    lead_tokens = _name_tokens(lead_name)
    facts: list[dict] = []
    speaker = "unknown"
    for raw in SPLIT.split(text):
        sent = raw.strip()
        if len(sent) < 3:
            continue
        sp = _speaker(sent, lead_tokens)
        if sp != "unknown":
            speaker = sp
        quote = sent[:500]
        for m in MONEY.finditer(sent):
            cur = (m.group("cur") or m.group("cur2") or "").lower()
            amt = (m.group("amt") or m.group("amt2") or "").replace(",", "")
            facts.append({"fact_type": "price_discussed", "value": f"{CUR_MAP.get(cur, cur.upper())} {amt}",
                          "evidence_quote": quote, "speaker": speaker})
        for ftype, rx, who in RULES:
            if rx.search(sent) and (who == "any" or speaker in (who, "unknown")):
                facts.append({"fact_type": ftype, "value": sent[:240], "evidence_quote": quote, "speaker": speaker})
        if PROMISE_AGENT.search(sent) and speaker in ("agent", "unknown") and evidence_source != "ism_note_learner":
            facts.append({"fact_type": "promise_by_ism", "value": sent[:240], "evidence_quote": quote,
                          "speaker": speaker})
        if LEARNER_COMMIT.search(sent) and speaker == "learner":
            facts.append({"fact_type": "learner_commitment", "value": sent[:240], "evidence_quote": quote,
                          "speaker": speaker})
        if sent.endswith("?") and speaker == "learner":
            facts.append({"fact_type": "question", "value": sent[:240], "evidence_quote": quote,
                          "speaker": speaker})
    return facts
