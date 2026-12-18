// Column kinds for the IAM tables/columns added by migrations/0001_iam.sql. Merged into the generated
// model.json by db.ts so the unit-of-work Db can insert/update them like any other table.
type Kind = "datetime" | "json" | "bool" | "number" | "int" | "text";
const t = (s: string) => Object.fromEntries(s.split(/\s+/).filter(Boolean).map(p => p.split(":"))) as Record<string, Kind>;

export const IAM_COLUMNS: Record<string, Record<string, Kind>> = {
  users: t(`user_code:text first_name:text last_name:text mobile:text country:text status:text iam_role:text extra_permissions:json
    email_verified_at:datetime pending_email:text mfa_enabled:bool failed_logins:int locked_until:datetime account_expires_at:datetime
    last_activity_at:datetime password_changed_at:datetime deleted_at:datetime purge_after:datetime registered_ip:text registered_ua:text
    terms_accepted_at:datetime privacy_accepted_at:datetime prefs:json has_avatar:bool designation:text`),
  login_approvals: t("id:int user_id:int pending_sid:text status:text device:text ip:text location:text created_at:datetime expires_at:datetime decided_at:datetime decided_sid:text push_token_hash:text"),
  push_devices: t("id:int user_id:int endpoint:text p256dh:text auth:text label:text created_at:datetime last_used_at:datetime failures:int"),
  audit_logs: t("target_user_id:int status:text reason:text user_agent:text sig:text"),
  mfa_authenticators: t("id:int user_id:int type:text label:text secret_enc:text credential_id:text public_key:text confirmed_at:datetime last_step:int created_at:datetime last_used_at:datetime"),
  recovery_codes: t("id:int user_id:int code_hash:text used_at:datetime created_at:datetime"),
  trusted_devices: t("id:int user_id:int token_hash:text device:text ip:text location:text created_at:datetime last_used_at:datetime expires_at:datetime revoked_at:datetime"),
  login_history: t("id:int user_id:int identifier:text event:text severity:text ip:text user_agent:text device:text location:text new_device:bool detail:text at:datetime"),
  auth_tokens: t("id:int user_id:int purpose:text token_hash:text new_email:text created_at:datetime expires_at:datetime used_at:datetime ip:text"),
  status_history: t("id:int user_id:int old_status:text new_status:text reason:text actor_id:int at:datetime"),
  admin_notes: t("id:int user_id:int author_id:int note:text at:datetime"),
  deletion_requests: t("id:int user_id:int requested_by_id:int reason:text status:text created_at:datetime decided_by_id:int decided_at:datetime purge_after:datetime"),
  job_runs: t("id:int job:text trigger:text actor_id:int started_at:datetime finished_at:datetime status:text result:json error:text"),
  payments: t(`id:int lead_id:int kind:text amount:number currency:text due_date:datetime paid_at:datetime method:text reference:text
    instalment_no:int note:text created_by_id:int created_at:datetime voided_at:datetime voided_by_id:int void_reason:text`),
  lead_aliases: t("id:int sf_lead_id:text lead_id:int created_at:datetime"),
  lead_merges: t("id:int kept_lead_id:int merged_lead_id:int merged_sf_lead_id:text decision:text snapshot:json moved:json actor_id:int created_at:datetime note:text undone_at:datetime undone_by_id:int"),
  course_catalog: t("aliases:json"),
  saved_views: t("id:int user_id:int name:text page:text filters:json shared:bool created_at:datetime archived_at:datetime"),
  allocation_rules: t("id:int name:text method:text match_country:text match_course:text pool:json priority:int active:bool last_index:int created_by_id:int created_at:datetime updated_at:datetime"),
  coaching_notes: t("id:int user_id:int author_id:int focus:text note:text follow_up_on:datetime created_at:datetime"),
  call_reviews: t("id:int conversation_id:int lead_id:int ism_id:int reviewer_id:int scores:json overall:number notes:text evidence:text created_at:datetime superseded_at:datetime superseded_by_id:int"),
  recycle_bin: t("id:int table_name:text row_id:int label:text data:json reason:text deleted_by_id:int deleted_at:datetime restored_at:datetime restored_by_id:int"),
  automations: t("id:int name:text rule:text action:text params:json active:bool created_by_id:int created_at:datetime updated_at:datetime last_run_at:datetime last_result:json"),
  notifications: t("pushed_at:datetime"),
  email_outbox: t("id:int to_email:text subject:text body:text purpose:text created_at:datetime sent_at:datetime provider_status:text"),
};

export const IAM_DEFAULTS: Record<string, Record<string, unknown>> = {
  users: { status: "active", iam_role: "standard", extra_permissions: [], mfa_enabled: false, failed_logins: 0, prefs: {}, has_avatar: false },
  audit_logs: { status: "success" },
  mfa_authenticators: { type: "totp", last_step: 0, created_at: "$now" },
  recovery_codes: { created_at: "$now" },
  trusted_devices: { created_at: "$now" },
  login_history: { severity: "info", new_device: false, at: "$now" },
  auth_tokens: { created_at: "$now" },
  status_history: { at: "$now" },
  admin_notes: { at: "$now" },
  deletion_requests: { status: "pending", created_at: "$now" },
  email_outbox: { created_at: "$now" },
  login_approvals: { status: "pending", created_at: "$now" },
  job_runs: { status: "running", started_at: "$now" },
  payments: { currency: "INR", created_at: "$now" },
  lead_aliases: { created_at: "$now" },
  lead_merges: { created_at: "$now" },
  saved_views: { created_at: "$now", shared: false, filters: {} },
  allocation_rules: { created_at: "$now", active: false, last_index: -1, priority: 100, pool: [] },
  coaching_notes: { created_at: "$now" },
  call_reviews: { created_at: "$now", scores: {} },
  recycle_bin: { deleted_at: "$now" },
  automations: { created_at: "$now", active: false, params: {} },
};
