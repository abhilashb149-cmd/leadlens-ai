"""LeadLens.AI data model. History tables are append-only; nothing is deleted on stage/owner change."""
from __future__ import annotations

import enum
import uuid
from datetime import datetime
from decimal import Decimal

from sqlalchemy import (JSON, Boolean, ForeignKey, Index, Integer, Numeric, String, Text,
                        UniqueConstraint, text)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .db import Base, UTCDateTime, utcnow


def new_uid() -> str:
    return uuid.uuid4().hex


class Role(str, enum.Enum):
    admin = "admin"
    ism = "ism"


class Stage(str, enum.Enum):
    NEW = "NEW"
    ATC = "ATC"
    IC = "IC"
    OH = "OH"
    INACTIVE = "INACTIVE"
    NOT_INTERESTED = "NOT_INTERESTED"
    CONVERTED = "CONVERTED"
    REACTIVATED = "REACTIVATED"
    AI_REACTIVATED = "AI_REACTIVATED"


STAGE_LABELS = {
    Stage.NEW: "New", Stage.ATC: "Attempting Contact", Stage.IC: "In Conversation", Stage.OH: "On Hold",
    Stage.INACTIVE: "Inactive", Stage.NOT_INTERESTED: "Not Interested", Stage.CONVERTED: "Converted",
    Stage.REACTIVATED: "Reactivated", Stage.AI_REACTIVATED: "AI Reactivated",
}


class TranscriptStatus(str, enum.Enum):
    AVAILABLE = "AVAILABLE"
    PARTIAL = "PARTIAL"
    SUMMARY_ONLY = "SUMMARY_ONLY"
    RECORD_ONLY = "RECORD_ONLY"
    ACCESS_DENIED = "ACCESS_DENIED"
    RETRIEVAL_FAILED = "RETRIEVAL_FAILED"
    NOT_FOUND = "NOT_FOUND"


class DecisionStatus(str, enum.Enum):
    VERIFIED = "VERIFIED"
    CAUTION = "CAUTION"
    BLOCKED = "BLOCKED"


def _ts(nullable: bool = True, **kw):
    return mapped_column(UTCDateTime(), nullable=nullable, **kw)


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    full_name: Mapped[str] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(16))
    password_hash: Mapped[str] = mapped_column(String(255))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    # set when an Admin issues a temporary password; the user picks their own at next sign-in
    must_change_password: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    sf_user_name: Mapped[str | None] = mapped_column(String(255), index=True)  # name as it appears in SF reports
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    last_login_at: Mapped[datetime | None] = _ts()
    __table_args__ = (
        # Exactly one Admin can exist: enforced by the database, not just the API.
        Index("uq_single_admin", "role", unique=True,
              postgresql_where=text("role = 'admin'"), sqlite_where=text("role = 'admin'")),
    )


class Lead(Base):
    __tablename__ = "leads"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_uid: Mapped[str] = mapped_column(String(32), unique=True, default=new_uid)  # stable internal ID
    sf_lead_id: Mapped[str | None] = mapped_column(String(64), unique=True)  # stable external ID
    name: Mapped[str] = mapped_column(String(255))
    email: Mapped[str | None] = mapped_column(String(255), index=True)
    phone: Mapped[str | None] = mapped_column(String(64), index=True)
    country: Mapped[str | None] = mapped_column(String(64), index=True)
    cluster: Mapped[str | None] = mapped_column(String(64), index=True)
    owner_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), index=True)
    stage: Mapped[str] = mapped_column(String(32), default=Stage.NEW.value, index=True)
    stage_changed_at: Mapped[datetime] = _ts(False, default=utcnow)
    assigned_at: Mapped[datetime | None] = _ts()
    enquiry_date: Mapped[datetime | None] = _ts()
    source: Mapped[str | None] = mapped_column(String(128))
    course_interest: Mapped[str | None] = mapped_column(String(255))
    sku: Mapped[str | None] = mapped_column(String(128))
    last_activity_at: Mapped[datetime | None] = _ts()
    enrolment_status: Mapped[str | None] = mapped_column(String(64))
    first_attempt_at: Mapped[datetime | None] = _ts()
    first_connected_at: Mapped[datetime | None] = _ts()
    tat_breached: Mapped[bool] = mapped_column(Boolean, default=False)
    no_contact: Mapped[bool] = mapped_column(Boolean, default=False)
    no_contact_reason: Mapped[str | None] = mapped_column(Text)
    no_contact_until: Mapped[datetime | None] = _ts()
    phone_invalid: Mapped[bool] = mapped_column(Boolean, default=False)
    preferred_channel: Mapped[str | None] = mapped_column(String(32))
    preferred_contact_time: Mapped[str | None] = mapped_column(String(64))
    estimated_value: Mapped[Decimal | None] = mapped_column(Numeric(14, 2))  # only from approved quotes/catalog
    value_currency: Mapped[str | None] = mapped_column(String(8))
    stage_details: Mapped[dict] = mapped_column(JSON, default=dict)  # hold/NI/inactive/converted/reactivation info
    learner_profile: Mapped[dict] = mapped_column(JSON, default=dict)  # background, goals (evidence-backed)
    data_as_of: Mapped[datetime | None] = _ts()  # report timestamp of the newest data applied
    last_import_batch_id: Mapped[int | None] = mapped_column(ForeignKey("import_batches.id"))
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    updated_at: Mapped[datetime] = _ts(False, default=utcnow, onupdate=utcnow)

    owner: Mapped[User | None] = relationship(foreign_keys=[owner_id])


class LeadStageHistory(Base):
    __tablename__ = "lead_stage_history"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    from_stage: Mapped[str | None] = mapped_column(String(32))
    to_stage: Mapped[str] = mapped_column(String(32))
    reason: Mapped[str | None] = mapped_column(Text)
    details: Mapped[dict] = mapped_column(JSON, default=dict)
    source: Mapped[str] = mapped_column(String(32), default="manual")  # manual|import|system|ai_suggested
    changed_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("import_batches.id"))
    changed_at: Mapped[datetime] = _ts(False, default=utcnow)


class LeadAssignment(Base):
    __tablename__ = "lead_assignments"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    from_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    to_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    assigned_at: Mapped[datetime] = _ts(False, default=utcnow)
    assigned_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    reason: Mapped[str | None] = mapped_column(Text)
    handover: Mapped[dict] = mapped_column(JSON, default=dict)  # snapshot of commitments/offers/concerns/NBA
    source: Mapped[str] = mapped_column(String(32), default="manual")
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("import_batches.id"))


class LeadFieldHistory(Base):
    """Every changed lead field value is preserved (old -> new)."""
    __tablename__ = "lead_field_history"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    field: Mapped[str] = mapped_column(String(64))
    old_value: Mapped[str | None] = mapped_column(Text)
    new_value: Mapped[str | None] = mapped_column(Text)
    source: Mapped[str] = mapped_column(String(32))
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("import_batches.id"))
    changed_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    changed_at: Mapped[datetime] = _ts(False, default=utcnow)


class LeadTimelineEvent(Base):
    __tablename__ = "lead_timeline_events"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    event_type: Mapped[str] = mapped_column(String(48), index=True)
    occurred_at: Mapped[datetime] = _ts(False, default=utcnow)
    actor_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    actor_label: Mapped[str | None] = mapped_column(String(255))  # e.g. "Salesforce import", "AI engine"
    source: Mapped[str] = mapped_column(String(32), default="manual")  # import|manual|system|ai
    summary: Mapped[str] = mapped_column(Text)
    data: Mapped[dict] = mapped_column(JSON, default=dict)
    ref_table: Mapped[str | None] = mapped_column(String(64))
    ref_id: Mapped[int | None] = mapped_column(Integer)
    recorded_at: Mapped[datetime] = _ts(False, default=utcnow)
    __table_args__ = (Index("ix_timeline_lead_time", "lead_id", "occurred_at"),)


class ImportBatch(Base):
    __tablename__ = "import_batches"
    id: Mapped[int] = mapped_column(primary_key=True)
    batch_code: Mapped[str] = mapped_column(String(32), unique=True, default=new_uid)
    filename: Mapped[str] = mapped_column(String(255))
    file_sha256: Mapped[str] = mapped_column(String(64), index=True)
    stored_path: Mapped[str] = mapped_column(String(512))
    size_bytes: Mapped[int] = mapped_column(Integer)
    uploaded_by_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    uploaded_at: Mapped[datetime] = _ts(False, default=utcnow)
    report_generated_at: Mapped[datetime | None] = _ts()
    status: Mapped[str] = mapped_column(String(24), default="uploaded")  # uploaded|committed|failed
    column_mapping: Mapped[dict] = mapped_column(JSON, default=dict)
    headers: Mapped[list] = mapped_column(JSON, default=list)
    summary: Mapped[dict] = mapped_column(JSON, default=dict)
    row_count: Mapped[int] = mapped_column(Integer, default=0)
    committed_at: Mapped[datetime | None] = _ts()
    error: Mapped[str | None] = mapped_column(Text)


class ImportRow(Base):
    __tablename__ = "import_rows"
    id: Mapped[int] = mapped_column(primary_key=True)
    batch_id: Mapped[int] = mapped_column(ForeignKey("import_batches.id"), index=True)
    row_number: Mapped[int] = mapped_column(Integer)
    raw: Mapped[dict] = mapped_column(JSON, default=dict)
    normalized: Mapped[dict] = mapped_column(JSON, default=dict)
    outcome: Mapped[str] = mapped_column(String(32))  # created|updated|unchanged|stale|invalid|duplicate|conflict
    flags: Mapped[list] = mapped_column(JSON, default=list)  # incomplete, missing_transcript, ...
    messages: Mapped[list] = mapped_column(JSON, default=list)
    lead_id: Mapped[int | None] = mapped_column(ForeignKey("leads.id"))
    conversation_id: Mapped[int | None] = mapped_column(ForeignKey("conversations.id"))


class SourceRecord(Base):
    """Immutable snapshot of a source row as applied to a lead (provenance)."""
    __tablename__ = "source_records"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    batch_id: Mapped[int] = mapped_column(ForeignKey("import_batches.id"))
    source_system: Mapped[str] = mapped_column(String(32), default="salesforce_report")
    external_id: Mapped[str | None] = mapped_column(String(64))
    record_hash: Mapped[str] = mapped_column(String(64))
    report_generated_at: Mapped[datetime | None] = _ts()
    data: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = _ts(False, default=utcnow)


class Conversation(Base):
    __tablename__ = "conversations"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    channel: Mapped[str] = mapped_column(String(16), default="call")  # call|email|whatsapp|sms|other
    direction: Mapped[str | None] = mapped_column(String(16))  # outbound|inbound
    conversation_name: Mapped[str | None] = mapped_column(String(64), index=True)
    sf_record_id: Mapped[str | None] = mapped_column(String(18))  # exactly as supplied (case preserved)
    sf_record_key: Mapped[str | None] = mapped_column(String(18), unique=True)  # canonical 18-char form for matching
    original_url: Mapped[str | None] = mapped_column(Text)
    normalized_url: Mapped[str | None] = mapped_column(Text)
    occurred_at: Mapped[datetime | None] = _ts()
    duration_seconds: Mapped[int | None] = mapped_column(Integer)
    outcome: Mapped[str | None] = mapped_column(String(48))
    is_attempt: Mapped[bool] = mapped_column(Boolean, default=True)
    is_connected: Mapped[bool] = mapped_column(Boolean, default=False)
    transcript_status: Mapped[str] = mapped_column(String(24), default=TranscriptStatus.RECORD_ONLY.value)
    ism_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    notes: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    updated_at: Mapped[datetime] = _ts(False, default=utcnow, onupdate=utcnow)
    __table_args__ = (Index("ix_conv_lead_time", "lead_id", "occurred_at"),)


class ConversationSource(Base):
    __tablename__ = "conversation_sources"
    id: Mapped[int] = mapped_column(primary_key=True)
    conversation_id: Mapped[int] = mapped_column(ForeignKey("conversations.id"), index=True)
    source_type: Mapped[str] = mapped_column(String(32))  # import|manual|salesforce_api|dialer_api|browser_assisted
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("import_batches.id"))
    import_row_id: Mapped[int | None] = mapped_column(ForeignKey("import_rows.id"))
    retrieval_status: Mapped[str] = mapped_column(String(24))
    detail: Mapped[str | None] = mapped_column(Text)
    retrieved_at: Mapped[datetime] = _ts(False, default=utcnow)


class Transcript(Base):
    __tablename__ = "transcripts"
    id: Mapped[int] = mapped_column(primary_key=True)
    conversation_id: Mapped[int] = mapped_column(ForeignKey("conversations.id"), index=True)
    content: Mapped[str] = mapped_column(Text)
    content_sha256: Mapped[str] = mapped_column(String(64))
    completeness: Mapped[str] = mapped_column(String(16), default="AVAILABLE")  # AVAILABLE|PARTIAL
    source_type: Mapped[str] = mapped_column(String(32))
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("import_batches.id"))
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    retrieved_at: Mapped[datetime] = _ts(False, default=utcnow)
    __table_args__ = (UniqueConstraint("conversation_id", "content_sha256", name="uq_transcript_version"),)


class ConversationSummary(Base):
    __tablename__ = "conversation_summaries"
    id: Mapped[int] = mapped_column(primary_key=True)
    conversation_id: Mapped[int] = mapped_column(ForeignKey("conversations.id"), index=True)
    summary: Mapped[str] = mapped_column(Text)
    source_type: Mapped[str] = mapped_column(String(32))  # import|manual|ai
    content_sha256: Mapped[str] = mapped_column(String(64))
    batch_id: Mapped[int | None] = mapped_column(ForeignKey("import_batches.id"))
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    __table_args__ = (UniqueConstraint("conversation_id", "content_sha256", name="uq_summary_version"),)


class LeadFact(Base):
    """Evidence-linked facts: requirements, objections, competitor, price talk, promises, questions..."""
    __tablename__ = "lead_facts"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    conversation_id: Mapped[int | None] = mapped_column(ForeignKey("conversations.id"))
    fact_type: Mapped[str] = mapped_column(String(40), index=True)
    value: Mapped[str] = mapped_column(Text)
    evidence_quote: Mapped[str | None] = mapped_column(Text)  # verbatim text from transcript/summary/note
    evidence_source: Mapped[str] = mapped_column(String(32))  # transcript|summary|ism_note|import_field
    status: Mapped[str] = mapped_column(String(16), default="open")  # open|resolved|superseded
    extracted_by: Mapped[str] = mapped_column(String(32), default="manual")  # manual|rule_engine|ai_provider
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    resolved_at: Mapped[datetime | None] = _ts()
    content_sha256: Mapped[str | None] = mapped_column(String(64), index=True)


class CourseCatalog(Base):
    __tablename__ = "course_catalog"
    id: Mapped[int] = mapped_column(primary_key=True)
    sku: Mapped[str] = mapped_column(String(128), unique=True)
    name: Mapped[str] = mapped_column(String(255))
    eligibility: Mapped[str | None] = mapped_column(Text)
    curriculum: Mapped[str | None] = mapped_column(Text)
    duration: Mapped[str | None] = mapped_column(String(128))
    exam_details: Mapped[str | None] = mapped_column(Text)
    batch_info: Mapped[dict] = mapped_column(JSON, default=dict)
    policies: Mapped[str | None] = mapped_column(Text)
    list_price: Mapped[Decimal | None] = mapped_column(Numeric(14, 2))
    currency: Mapped[str | None] = mapped_column(String(8))
    verified_at: Mapped[datetime | None] = _ts()
    verified_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    updated_at: Mapped[datetime] = _ts(False, default=utcnow, onupdate=utcnow)


class CommercialQuote(Base):
    __tablename__ = "commercial_quotes"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    sku: Mapped[str | None] = mapped_column(String(128))
    amount: Mapped[Decimal] = mapped_column(Numeric(14, 2))
    currency: Mapped[str] = mapped_column(String(8))
    discount_pct: Mapped[Decimal | None] = mapped_column(Numeric(5, 2))
    payment_plan: Mapped[str | None] = mapped_column(String(255))
    valid_until: Mapped[datetime | None] = _ts()
    status: Mapped[str] = mapped_column(String(24), default="pending_approval")
    # pending_approval|approved|rejected|superseded|discussed(evidence only)
    source: Mapped[str] = mapped_column(String(32), default="manual")
    evidence_conversation_id: Mapped[int | None] = mapped_column(ForeignKey("conversations.id"))
    evidence_quote: Mapped[str | None] = mapped_column(Text)
    notes: Mapped[str | None] = mapped_column(Text)
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    approved_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    approved_at: Mapped[datetime | None] = _ts()


class FollowUpPromise(Base):
    """(1) What the ISM promised the learner."""
    __tablename__ = "follow_up_promises"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    promise_text: Mapped[str] = mapped_column(Text)
    promised_for: Mapped[datetime] = _ts(False)
    made_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    made_at: Mapped[datetime] = _ts(False, default=utcnow)
    evidence_conversation_id: Mapped[int | None] = mapped_column(ForeignKey("conversations.id"))
    status: Mapped[str] = mapped_column(String(16), default="open")  # open|kept|broken|cancelled
    resolved_at: Mapped[datetime | None] = _ts()


class FollowUpTask(Base):
    """(2) Internal follow-up task scheduled."""
    __tablename__ = "follow_up_tasks"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    promise_id: Mapped[int | None] = mapped_column(ForeignKey("follow_up_promises.id"))
    title: Mapped[str] = mapped_column(String(255))
    due_at: Mapped[datetime] = _ts(False)
    original_due_at: Mapped[datetime] = _ts(False)
    postpone_count: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(String(16), default="open")  # open|completed|cancelled
    assigned_to_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    created_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    completed_at: Mapped[datetime | None] = _ts()
    completed_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    __table_args__ = (Index("ix_task_status_due", "status", "due_at"),)


class FollowUpAction(Base):
    """(3) What actually happened, with evidence. Completing a task is NOT proof of contact."""
    __tablename__ = "follow_up_actions"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    task_id: Mapped[int | None] = mapped_column(ForeignKey("follow_up_tasks.id"))
    promise_id: Mapped[int | None] = mapped_column(ForeignKey("follow_up_promises.id"))
    action_type: Mapped[str] = mapped_column(String(24))  # call|email|whatsapp|other
    occurred_at: Mapped[datetime] = _ts(False)
    outcome: Mapped[str | None] = mapped_column(Text)
    learner_contacted: Mapped[bool] = mapped_column(Boolean, default=False)
    evidence_conversation_id: Mapped[int | None] = mapped_column(ForeignKey("conversations.id"))
    evidence_verified: Mapped[bool] = mapped_column(Boolean, default=False)  # linked to a real conversation record
    recorded_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    recorded_at: Mapped[datetime] = _ts(False, default=utcnow)


class AiAnalysis(Base):
    __tablename__ = "ai_analyses"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    provider: Mapped[str] = mapped_column(String(64))
    engine_version: Mapped[str] = mapped_column(String(32))
    stage: Mapped[str] = mapped_column(String(32))
    decision_status: Mapped[str] = mapped_column(String(16))
    confidence: Mapped[float] = mapped_column(Numeric(4, 3))
    evidence_completeness: Mapped[float] = mapped_column(Numeric(4, 3))
    limitations: Mapped[list] = mapped_column(JSON, default=list)
    checks: Mapped[list] = mapped_column(JSON, default=list)
    output: Mapped[dict] = mapped_column(JSON, default=dict)
    analysed_at: Mapped[datetime] = _ts(False, default=utcnow)
    requested_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))


class Recommendation(Base):
    __tablename__ = "recommendations"
    id: Mapped[int] = mapped_column(primary_key=True)
    lead_id: Mapped[int] = mapped_column(ForeignKey("leads.id"), index=True)
    analysis_id: Mapped[int] = mapped_column(ForeignKey("ai_analyses.id"))
    action_code: Mapped[str] = mapped_column(String(48))
    title: Mapped[str] = mapped_column(String(255))
    why: Mapped[str] = mapped_column(Text)
    evidence: Mapped[list] = mapped_column(JSON, default=list)
    relevant_history: Mapped[list] = mapped_column(JSON, default=list)
    goal: Mapped[str] = mapped_column(Text)
    capture_next: Mapped[list] = mapped_column(JSON, default=list)
    decision_status: Mapped[str] = mapped_column(String(16))
    requires_approval: Mapped[bool] = mapped_column(Boolean, default=False)
    status: Mapped[str] = mapped_column(String(16), default="open")  # open|accepted|dismissed|done|superseded
    outcome: Mapped[str | None] = mapped_column(Text)
    outcome_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    outcome_at: Mapped[datetime | None] = _ts()
    created_at: Mapped[datetime] = _ts(False, default=utcnow)


class Notification(Base):
    __tablename__ = "notifications"
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    lead_id: Mapped[int | None] = mapped_column(ForeignKey("leads.id"))
    kind: Mapped[str] = mapped_column(String(48))
    message: Mapped[str] = mapped_column(Text)
    dedupe_key: Mapped[str] = mapped_column(String(128), unique=True)
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
    read_at: Mapped[datetime | None] = _ts()


class AuditLog(Base):
    __tablename__ = "audit_logs"
    id: Mapped[int] = mapped_column(primary_key=True)
    actor_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), index=True)
    action: Mapped[str] = mapped_column(String(64), index=True)
    entity: Mapped[str] = mapped_column(String(64))
    entity_id: Mapped[str | None] = mapped_column(String(64))
    details: Mapped[dict] = mapped_column(JSON, default=dict)
    ip: Mapped[str | None] = mapped_column(String(64))
    at: Mapped[datetime] = _ts(False, default=utcnow, index=True)


class AppConfig(Base):
    __tablename__ = "app_config"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[dict] = mapped_column(JSON)
    updated_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    updated_at: Mapped[datetime] = _ts(False, default=utcnow, onupdate=utcnow)


class SalesforceConnection(Base):
    """Placeholder for a FUTURE authorised OAuth integration. Inactive until company approval."""
    __tablename__ = "salesforce_connections"
    id: Mapped[int] = mapped_column(primary_key=True)
    provider: Mapped[str] = mapped_column(String(32), default="salesforce")  # salesforce|dialer
    instance_host: Mapped[str] = mapped_column(String(255))
    auth_type: Mapped[str] = mapped_column(String(32), default="oauth2_jwt_bearer")
    scopes: Mapped[list] = mapped_column(JSON, default=list)
    encrypted_credentials: Mapped[str | None] = mapped_column(Text)  # never returned by the API
    status: Mapped[str] = mapped_column(String(24), default="disabled")  # disabled|pending_approval|active
    approved_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    approved_at: Mapped[datetime | None] = _ts()
    notes: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = _ts(False, default=utcnow)
