// Admin-configurable rules with safe defaults (mirror of backend/app/services/app_config.py).
import { Db } from "./db";

export const DEFAULTS: Record<string, any> = {
  salesforce_host: "simplilearn.lightning.force.com",
  new_tat_minutes: 30,
  tat_warning_minutes: 10,
  atc_recovery_days: 3,
  atc_max_attempts_per_day: 3,
  atc_fatigue_attempts: 8,
  ic_followup_sla_hours: 48,
  oh_max_extensions: 2,
  quote_stale_days: 14,
  course_info_stale_days: 90,
  data_stale_hours: 36,
  high_value_threshold: { INR: 50000, USD: 600, AED: 2200, GBP: 500, EUR: 550, default: 600 },
  calling_hours: {
    default: { tz: "UTC", start: "09:00", end: "20:00", days: [0, 1, 2, 3, 4, 5] },
    india: { tz: "Asia/Kolkata", start: "09:00", end: "21:00", days: [0, 1, 2, 3, 4, 5, 6] },
    "united states": { tz: "America/New_York", start: "09:00", end: "20:00", days: [0, 1, 2, 3, 4, 5] },
    "united arab emirates": { tz: "Asia/Dubai", start: "09:00", end: "21:00", days: [0, 1, 2, 3, 4, 5, 6] },
    "united kingdom": { tz: "Europe/London", start: "09:00", end: "20:00", days: [0, 1, 2, 3, 4, 5] },
    singapore: { tz: "Asia/Singapore", start: "09:00", end: "21:00", days: [0, 1, 2, 3, 4, 5] },
    australia: { tz: "Australia/Sydney", start: "09:00", end: "20:00", days: [0, 1, 2, 3, 4] },
    canada: { tz: "America/Toronto", start: "09:00", end: "20:00", days: [0, 1, 2, 3, 4, 5] },
  },
  country_aliases: { in: "india", ind: "india", us: "united states", usa: "united states", uae: "united arab emirates",
    ae: "united arab emirates", uk: "united kingdom", gb: "united kingdom", sg: "singapore", au: "australia", ca: "canada" },
  report_timezone: "Asia/Kolkata",
  date_order: "DMY",
  connected_min_seconds: 20,
  stage_value_map: {},
  transcript_date_order: "MDY",
  dialer_conversation_url: "https://analytics.revenue.io/conversations/{name}",
  ai_provider: "rule_based",
  // Identity & access (IAM)
  iam_mfa_policy: "admins",                 // "admins" (mandatory for anyone who manages users/roles/security/settings) | "all"
  iam_registration_open: true,              // anyone may sign up (email verification is always required)
  iam_registration_requires_approval: true, // new sign-ups wait in Pending Approval until an admin activates them
  iam_allowed_email_domains: ["simplilearn.net", "simplilearn.com"],  // only these work emails can sign up or be invited; empty = any domain
  iam_login_approval_seconds: 90,           // how long a sign-in approval request waits on the person's other signed-in device
  iam_idle_timeout_minutes: 120,
  iam_trusted_device_days: 30,              // "remember this device" skips the code for non-admins only
  iam_deletion_grace_days: 30,              // soft-deleted accounts can be restored until then, then anonymised
  iam_breached_password_check: true,        // k-anonymity range check against Have I Been Pwned (free, no key)
  iam_captcha_after_failures: 3,            // Turnstile CAPTCHA after this many failures (if configured)
  iam_lockout_threshold: 10,                // failures before the account is Temporarily Locked
  iam_lockout_minutes: 30,
  iam_test_skip_mfa: false,                 // honoured ONLY by local test runs (LEADLENS_TEST_MODE); cannot be set via the API
  // Phases 6 and 10: open-pipeline stage weights (null = built-in defaults) and the data retention policy (policy only).
  stage_weights: null,
  retention_policy: null,
};

const cache = new WeakMap<Db, Record<string, any>>();

export async function getConfig(db: Db): Promise<Record<string, any>> {
  const hit = cache.get(db);
  if (hit) return Object.assign(structuredClone(hit), structuredClone(written.get(db) || {}));
  const cfg = structuredClone(DEFAULTS);
  for (const r of await db.all("app_config", "SELECT * FROM app_config")) {
    const v = r.value;
    cfg[r.key] = v && typeof v === "object" && !Array.isArray(v) && "v" in v ? v.v : v;
  }
  cache.set(db, cfg);
  return Object.assign(structuredClone(cfg), structuredClone(written.get(db) || {}));  // values set earlier in this request
}

const written = new WeakMap<Db, Record<string, unknown>>();

export async function setConfig(db: Db, key: string, value: unknown, userId: number) {
  if (!(key in DEFAULTS)) throw new Error(key);
  if (!written.has(db)) written.set(db, {});
  written.get(db)![key] = value;
  const row = await db.get("app_config", key, "key");
  if (row) await db.update("app_config", row, { value: { v: value }, updated_by_id: userId }, "key");
  else await db.insert("app_config", { key, value: { v: value }, updated_by_id: userId });
}
