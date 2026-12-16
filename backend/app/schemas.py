from datetime import datetime
from decimal import Decimal

from pydantic import BaseModel, ConfigDict, EmailStr, Field  # noqa: F401


class Login(BaseModel):
    email: str = Field(max_length=255)
    password: str = Field(max_length=200)


class PasswordChange(BaseModel):
    current_password: str
    new_password: str = Field(min_length=10, max_length=200)


class UserCreate(BaseModel):
    email: str = Field(max_length=255, pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
    full_name: str = Field(min_length=1, max_length=255)
    password: str = Field(min_length=10, max_length=200)
    sf_user_name: str | None = Field(default=None, max_length=255)


class UserUpdate(BaseModel):
    full_name: str | None = Field(default=None, max_length=255)
    sf_user_name: str | None = Field(default=None, max_length=255)
    is_active: bool | None = None
    password: str | None = Field(default=None, min_length=10, max_length=200)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    email: str
    full_name: str
    role: str
    is_active: bool
    sf_user_name: str | None
    last_login_at: datetime | None


class LeadCreate(BaseModel):
    sf_lead_id: str | None = Field(default=None, max_length=64, pattern=r"^[A-Za-z0-9_\-]{3,64}$")
    name: str = Field(min_length=1, max_length=255)
    email: str | None = Field(default=None, max_length=255)
    phone: str | None = Field(default=None, max_length=64)
    country: str | None = Field(default=None, max_length=64)
    cluster: str | None = Field(default=None, max_length=64)
    course_interest: str | None = Field(default=None, max_length=255)
    sku: str | None = Field(default=None, max_length=128)
    source: str | None = Field(default=None, max_length=128)
    enquiry_date: datetime | None = None
    owner_id: int | None = None


class LeadUpdate(BaseModel):
    # ISM-permitted fields
    preferred_channel: str | None = Field(default=None, max_length=32)
    preferred_contact_time: str | None = Field(default=None, max_length=64)
    learner_profile: dict | None = None
    # Admin-only corrections
    name: str | None = Field(default=None, max_length=255)
    email: str | None = Field(default=None, max_length=255)
    phone: str | None = Field(default=None, max_length=64)
    country: str | None = Field(default=None, max_length=64)
    cluster: str | None = Field(default=None, max_length=64)
    course_interest: str | None = Field(default=None, max_length=255)
    sku: str | None = Field(default=None, max_length=128)
    enrolment_status: str | None = Field(default=None, max_length=64)
    correction_reason: str | None = Field(default=None, max_length=500)


class StageChange(BaseModel):
    to_stage: str
    reason: str | None = Field(default=None, max_length=2000)
    details: dict = {}


class HoldExtend(BaseModel):
    new_followup_date: str
    reason: str = Field(min_length=1, max_length=1000)


class Assign(BaseModel):
    to_user_id: int
    reason: str | None = Field(default=None, max_length=1000)


class Note(BaseModel):
    text: str = Field(min_length=1, max_length=10000)


class Attempt(BaseModel):
    channel: str = "call"
    outcome: str
    occurred_at: datetime | None = None
    duration_seconds: int | None = Field(default=None, ge=0, le=36000)
    notes: str | None = Field(default=None, max_length=5000)


class NoContact(BaseModel):
    no_contact: bool
    reason: str = Field(min_length=1, max_length=1000)
    until: datetime | None = None


class ConvertedUpdate(BaseModel):
    purchased_sku: str | None = None
    enrolment_date: str | None = None
    course_start: str | None = None
    course_completion: str | None = None
    learning_progress: str | None = None
    exam_status: str | None = None
    satisfaction: str | None = None
    next_certification_interest: str | None = None
    referral_eligible: bool | None = None
    add_service_issue: str | None = Field(default=None, max_length=2000)
    resolve_service_issue_index: int | None = None


class ConversationCreate(BaseModel):
    channel: str = "call"
    conversation_name: str | None = Field(default=None, max_length=64)
    url: str | None = Field(default=None, max_length=2048)
    occurred_at: datetime | None = None
    duration_seconds: int | None = Field(default=None, ge=0, le=36000)
    outcome: str | None = Field(default=None, max_length=48)
    connected: bool = False
    transcript: str | None = Field(default=None, max_length=500000)
    summary: str | None = Field(default=None, max_length=50000)


class TextIn(BaseModel):
    content: str = Field(min_length=1, max_length=500000)
    partial: bool = False


class RetrievalStatus(BaseModel):
    status: str
    detail: str = Field(max_length=1000)


class FactCreate(BaseModel):
    fact_type: str = Field(max_length=40)
    value: str = Field(min_length=1, max_length=2000)
    evidence_quote: str | None = Field(default=None, max_length=2000)
    conversation_id: int | None = None


class FactUpdate(BaseModel):
    status: str


class QuoteCreate(BaseModel):
    sku: str | None = Field(default=None, max_length=128)
    amount: Decimal = Field(gt=0, max_digits=14, decimal_places=2)
    currency: str = Field(min_length=3, max_length=8)
    discount_pct: Decimal | None = Field(default=None, ge=0, le=100)
    payment_plan: str | None = Field(default=None, max_length=255)
    valid_until: datetime | None = None
    status: str = "pending_approval"  # pending_approval | discussed
    evidence_conversation_id: int | None = None
    evidence_quote: str | None = Field(default=None, max_length=2000)
    notes: str | None = Field(default=None, max_length=2000)


class QuoteDecision(BaseModel):
    note: str | None = Field(default=None, max_length=1000)


class CourseIn(BaseModel):
    sku: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=255)
    eligibility: str | None = None
    curriculum: str | None = None
    duration: str | None = None
    exam_details: str | None = None
    batch_info: dict = {}
    policies: str | None = None
    list_price: Decimal | None = Field(default=None, ge=0)
    currency: str | None = None
    is_active: bool = True
    mark_verified: bool = False


class PromiseIn(BaseModel):
    promise_text: str = Field(min_length=1, max_length=2000)
    promised_for: datetime
    evidence_conversation_id: int | None = None
    create_task: bool = True


class TaskIn(BaseModel):
    title: str = Field(min_length=1, max_length=255)
    due_at: datetime


class Postpone(BaseModel):
    new_due_at: datetime
    reason: str = Field(min_length=1, max_length=1000)


class ActionIn(BaseModel):
    action_type: str
    occurred_at: datetime
    outcome: str | None = Field(default=None, max_length=2000)
    learner_contacted: bool = False
    task_id: int | None = None
    promise_id: int | None = None
    evidence_conversation_id: int | None = None


class RecOutcome(BaseModel):
    status: str  # accepted|dismissed|done
    outcome: str | None = Field(default=None, max_length=2000)


class ImportRun(BaseModel):
    mapping: dict[str, str]
    report_generated_at: datetime | None = None


class ConfigUpdate(BaseModel):
    values: dict
