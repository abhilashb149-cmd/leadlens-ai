// IAM services: email delivery, notifications, password policy, CAPTCHA, login history, status changes.
import { Db, Row, now } from "../db";
import { HttpError } from "../http";
import { sha1Hex } from "./crypto";

// ---------------------------------------------------------------- email
// Free options: Brevo (300 emails/day) or Resend (100/day) with EMAIL_API_KEY as a Pages secret.
// Without a provider, messages go to the email_outbox table, which the Super Admin can read and forward.
export async function sendEmail(db: Db, env: Env, to: string, subject: string, body: string, purpose: string) {
  const p = (env.EMAIL_PROVIDER || "").toLowerCase();
  if (env.LEADLENS_TEST_MODE === "1" || !p || !env.EMAIL_API_KEY) {
    await db.insert("email_outbox", { to_email: to, subject, body, purpose, provider_status: "outbox" });
    return;
  }
  const from = env.EMAIL_FROM || "LeadLens <no-reply@leadlens.pages.dev>";
  const m = from.match(/^(.*)<(.+)>$/);
  let res: Response | null = null;
  try {
    if (p === "brevo")
      res = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": env.EMAIL_API_KEY, "content-type": "application/json" },
        body: JSON.stringify({ sender: { name: (m?.[1] || "LeadLens").trim(), email: (m?.[2] || from).trim() }, to: [{ email: to }], subject, textContent: body }) });
    else if (p === "resend")
      res = await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: `Bearer ${env.EMAIL_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [to], subject, text: body }) });
  } catch (e) { console.error("email send failed", purpose); }
  // Keep a delivery record without the body (bodies can hold one-time links).
  await db.insert("email_outbox", { to_email: to, subject, body: "(sent via provider)", purpose, sent_at: res?.ok ? now() : null,
    provider_status: res ? `${p}:${res.status}` : `${p}:error` });
}

export const appUrl = (env: Env, req: Request) => (env.APP_URL || new URL(req.url).origin).replace(/\/$/, "");

/** In-app notification + email (security events). Mobile number is never needed. */
export async function notify(db: Db, env: Env, u: Row, kind: string, message: string, email = true) {
  await db.insert("notifications", { user_id: u.id, lead_id: null, kind, message, dedupe_key: `sec:${crypto.randomUUID()}` });
  if (email && u.email && !String(u.email).endsWith(".invalid")) await sendEmail(db, env, u.email, `LeadLens security: ${message.slice(0, 60)}`,
    `${message}\n\nIf this was not you, change your password and contact your LeadLens administrator.`, kind);
}

// ---------------------------------------------------------------- password policy (NIST SP 800-63B)
const COMMON = new Set(["password1234", "123456789012", "qwertyuiop12", "passwordpassword", "letmein12345", "welcome12345", "iloveyou1234",
  "admin1234567", "leadlens1234", "simplilearn1", "changeme1234", "password@123", "Password@123"].map(s => s.toLowerCase()));

export async function checkPassword(env: Env, cfg: Row, pw: string, ctx: string[] = []) {
  if (typeof pw !== "string" || pw.length < 12) throw new HttpError(422, "Password must be at least 12 characters (a passphrase is great)");
  if (pw.length > 200) throw new HttpError(422, "Password must be at most 200 characters");
  const low = pw.toLowerCase();
  if (COMMON.has(low) || /^(.)\1+$/.test(pw)) throw new HttpError(422, "This password is too common. Choose another one");
  for (const c of ctx) if (c && c.length >= 4 && low.includes(c.toLowerCase())) throw new HttpError(422, "Password must not contain your name or email");
  if (cfg.iam_breached_password_check && env.LEADLENS_TEST_MODE !== "1" && await pwned(pw))
    throw new HttpError(422, "This password has appeared in a data breach. Choose a different one");
}

/** Have I Been Pwned range API (k-anonymity: only the first 5 hex chars of the SHA-1 leave the server). Fails open. */
async function pwned(pw: string): Promise<boolean> {
  try {
    const h = await sha1Hex(pw);
    const r = await fetch(`https://api.pwnedpasswords.com/range/${h.slice(0, 5)}`, { headers: { "Add-Padding": "true" }, signal: AbortSignal.timeout(2000) });
    if (!r.ok) return false;
    const suffix = h.slice(5);
    return (await r.text()).split("\n").some(l => { const [s, n] = l.trim().split(":"); return s === suffix && Number(n) > 0; });
  } catch { return false; }
}

// ---------------------------------------------------------------- CAPTCHA (Cloudflare Turnstile, free)
export const captchaEnabled = (env: Env) => !!(env.TURNSTILE_SECRET && env.TURNSTILE_SITE_KEY);
export async function checkCaptcha(env: Env, token: unknown, ip: string | null) {
  if (!captchaEnabled(env)) return;
  if (typeof token !== "string" || !token) throw new HttpError(400, "Please complete the security check (captcha_required)");
  const fd = new FormData();
  fd.append("secret", env.TURNSTILE_SECRET!); fd.append("response", token); if (ip) fd.append("remoteip", ip);
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: fd });
    if ((await r.json() as any).success) return;
  } catch { /* fall through */ }
  throw new HttpError(400, "Security check failed. Please try again (captcha_required)");
}

// ---------------------------------------------------------------- rate limiting (D1, shared by all instances)
export async function hits(db: Db, key: string, windowSec: number): Promise<number> {
  const t = Date.now() / 1000;
  return Number(await db.scalar("SELECT count(*) FROM login_failures WHERE email = ? AND at >= ?", key, t - windowSec));
}
export async function hit(db: Db, key: string) { await db.exec("INSERT INTO login_failures (email, at) VALUES (?, ?)", key, Date.now() / 1000); }
export async function limit(db: Db, key: string, max: number, windowSec: number, msg = "Too many requests. Please wait and try again") {
  if (await hits(db, key, windowSec) >= max) throw new HttpError(429, msg);
  await hit(db, key);
}

// ---------------------------------------------------------------- history
export async function loginEvent(db: Db, userId: number | null, event: string, o: { identifier?: string; severity?: string; newDevice?: boolean; detail?: string } = {}) {
  const m = db.meta;
  await db.insert("login_history", { user_id: userId, identifier: o.identifier ?? null, event, severity: o.severity || "info",
    ip: m?.ip ?? null, user_agent: m?.ua ?? null, device: m?.device ?? null, location: m?.location ?? null, new_device: !!o.newDevice, detail: o.detail ?? null });
}

export const STATUSES = ["pending_verification", "pending_approval", "active", "locked", "suspended", "deactivated", "deletion_requested", "deleted"] as const;

export async function setStatus(db: Db, u: Row, status: string, actorId: number | null, reason: string | null) {
  if (u.status === status) return;
  await db.insert("status_history", { user_id: u.id, old_status: u.status, new_status: status, reason, actor_id: actorId });
  await db.update("users", u, { status, is_active: status === "active" });
  if (status !== "active") await db.exec("DELETE FROM sessions WHERE user_id = ?", u.id);  // immediate revocation
}

export const fullName = (f: string, l?: string | null) => [f, l].filter(Boolean).join(" ").trim();
