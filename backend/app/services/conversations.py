"""Conversation evidence: transcripts, summaries, availability status, provenance, fact extraction."""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..intelligence.extraction import extract_facts, sha
from ..models import (Conversation, ConversationSource, ConversationSummary, Lead, LeadFact, Transcript,
                      TranscriptStatus, User)
from .leads import add_event

_RANK = {TranscriptStatus.AVAILABLE.value: 6, TranscriptStatus.PARTIAL.value: 5,
         TranscriptStatus.SUMMARY_ONLY.value: 4, TranscriptStatus.RECORD_ONLY.value: 3,
         TranscriptStatus.ACCESS_DENIED.value: 2, TranscriptStatus.RETRIEVAL_FAILED.value: 1,
         TranscriptStatus.NOT_FOUND.value: 0}


def upgrade_status(conv: Conversation, new_status: str):
    """Never downgrade: a later row lacking a transcript must not hide an existing one."""
    if _RANK.get(new_status, -1) > _RANK.get(conv.transcript_status, -1):
        conv.transcript_status = new_status


def store_facts(db: Session, lead: Lead, conv: Conversation | None, text: str, evidence_source: str,
                actor: User | None = None, extracted_by: str = "rule_engine") -> int:
    n = 0
    for f in extract_facts(text, evidence_source, lead.name or ""):
        h = sha(lead.id, f["fact_type"], f["evidence_quote"])
        if db.scalar(select(LeadFact.id).where(LeadFact.content_sha256 == h, LeadFact.lead_id == lead.id)):
            continue
        db.add(LeadFact(lead_id=lead.id, conversation_id=conv.id if conv else None, fact_type=f["fact_type"],
                        value=f["value"], evidence_quote=f["evidence_quote"], evidence_source=evidence_source,
                        extracted_by=extracted_by, created_by_id=actor.id if actor else None, content_sha256=h))
        n += 1
        if f["fact_type"] == "no_contact_request" and f["speaker"] in ("learner", "unknown"):
            # Flag for human confirmation; do not silently assume. Contact recs get BLOCKED meanwhile.
            sd = dict(lead.stage_details or {})
            sd["no_contact_signal"] = {"quote": f["evidence_quote"], "conversation_id": conv.id if conv else None}
            lead.stage_details = sd
    return n


def add_transcript(db: Session, conv: Conversation, lead: Lead, content: str, *, source_type: str,
                   partial: bool = False, batch_id: int | None = None, actor: User | None = None) -> bool:
    content = (content or "").strip()
    if not content:
        return False
    h = sha(content)
    if db.scalar(select(Transcript.id).where(Transcript.conversation_id == conv.id, Transcript.content_sha256 == h)):
        return False
    status = TranscriptStatus.PARTIAL.value if partial else TranscriptStatus.AVAILABLE.value
    db.add(Transcript(conversation_id=conv.id, content=content, content_sha256=h, completeness=status,
                      source_type=source_type, batch_id=batch_id, created_by_id=actor.id if actor else None))
    if partial and conv.transcript_status == TranscriptStatus.AVAILABLE.value:
        pass
    else:
        upgrade_status(conv, status)
    db.add(ConversationSource(conversation_id=conv.id, source_type=source_type, batch_id=batch_id,
                              retrieval_status=status, detail="Transcript supplied in source data"))
    store_facts(db, lead, conv, content, "transcript", actor)
    add_event(db, lead, "transcript_added", f"Transcript added ({status.lower()}) for "
              f"{conv.conversation_name or 'conversation #' + str(conv.id)}", actor=actor,
              actor_label=None if actor else "Salesforce import", source="import" if batch_id else "manual",
              ref_table="conversations", ref_id=conv.id)
    return True


def add_summary(db: Session, conv: Conversation, lead: Lead, summary: str, *, source_type: str,
                batch_id: int | None = None, actor: User | None = None) -> bool:
    summary = (summary or "").strip()
    if not summary:
        return False
    h = sha(summary)
    if db.scalar(select(ConversationSummary.id).where(ConversationSummary.conversation_id == conv.id,
                                                      ConversationSummary.content_sha256 == h)):
        return False
    db.add(ConversationSummary(conversation_id=conv.id, summary=summary, source_type=source_type,
                               content_sha256=h, batch_id=batch_id, created_by_id=actor.id if actor else None))
    upgrade_status(conv, TranscriptStatus.SUMMARY_ONLY.value)
    store_facts(db, lead, conv, summary, "summary", actor)
    return True


def mark_retrieval(db: Session, conv: Conversation, status: str, source_type: str, detail: str,
                   actor: User | None = None):
    """Record a retrieval attempt outcome (e.g. ACCESS_DENIED from a future adapter)."""
    if status not in _RANK:
        raise ValueError("unknown status")
    db.add(ConversationSource(conversation_id=conv.id, source_type=source_type, retrieval_status=status,
                              detail=detail))
    if status in (TranscriptStatus.ACCESS_DENIED.value, TranscriptStatus.RETRIEVAL_FAILED.value,
                  TranscriptStatus.NOT_FOUND.value):
        if conv.transcript_status in (TranscriptStatus.RECORD_ONLY.value, TranscriptStatus.NOT_FOUND.value,
                                      TranscriptStatus.RETRIEVAL_FAILED.value, TranscriptStatus.ACCESS_DENIED.value):
            conv.transcript_status = status
    else:
        upgrade_status(conv, status)
