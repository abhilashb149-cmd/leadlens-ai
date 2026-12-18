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
};

export async function getConfig(db: Db): Promise<Record<string, any>> {
  const cfg = structuredClone(DEFAULTS);
  for (const r of await db.all("app_config", "SELECT * FROM app_config")) {
    const v = r.value;
    cfg[r.key] = v && typeof v === "object" && !Array.isArray(v) && "v" in v ? v.v : v;
  }
  return Object.assign(cfg, structuredClone(written.get(db) || {}));  // values set earlier in this request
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
