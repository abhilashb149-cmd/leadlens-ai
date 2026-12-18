// Sign-up, email verification, sign-in with authenticator (TOTP) MFA, recovery codes, trusted devices,
// forgot/reset password. Public errors are generic and never reveal whether an account exists.
import { COOKIE, audit, bearer, clearCookie, createSession, currentUser, endSession, hashPassword, isPrivileged, mfaRequired,
  randomToken, revokeAllSessions, sessionCookie, verifyPassword } from "../auth";
import { getConfig } from "../config";
import { Db, Row, iso, now, sha } from "../db";
import { HttpError, Router, V, intParam, json, readJson } from "../http";
import { base32, decrypt, encrypt, newRecoveryCodes, normRecovery, randomBytes, verifyTotp } from "../iam/crypto";
import { USER_ROLE_SQL, userOut } from "../iam/out";
import { pushToUser } from "../iam/webpush";
import { appUrl, captchaEnabled, checkCaptcha, checkPassword, fullName, hit, hits, limit, loginEvent, notify, sendEmail, setStatus } from "../iam/services";

export const EMAIL_RE = /^[^@\s<>"']{1,64}@[^@\s<>"']+\.[^@\s<>"']{2,}$/;
const NAME_RE = /^[^<>{}"`\\]{1,80}$/;
const TD_COOKIE = "__Host-ll_td";
const DUMMY_HASH = "pbkdf2_sha256$100000$00000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000";
const GENERIC_LOGIN = "Incorrect email/User ID or password";

export const newUserCode = () => "LL-" + randomToken(4).toUpperCase();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function issueToken(db: Db, userId: number, purpose: string, minutes: number, newEmail: string | null = null) {
  const token = randomToken(32);
  await db.exec("UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL", now().toISOString(), userId, purpose);
  await db.insert("auth_tokens", { user_id: userId, purpose, token_hash: await sha(token), new_email: newEmail,
    expires_at: new Date(Date.now() + minutes * 60_000), ip: db.meta?.ip ?? null });
  return token;
}
async function takeToken(db: Db, token: unknown, purposes: string[]): Promise<Row> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new HttpError(400, "This link is invalid or has expired");
  const t = await db.first("auth_tokens", "SELECT * FROM auth_tokens WHERE token_hash = ?", await sha(token));
  if (!t || t.used_at || t.expires_at < now() || !purposes.includes(t.purpose)) throw new HttpError(400, "This link is invalid or has expired");
  await db.update("auth_tokens", t, { used_at: now() });
  return t;
}

function cookieOf(req: Request, name: string) {
  const m = (req.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name.replace(/-/g, "\\-")}=([a-f0-9]{64})`));
  return m ? m[1] : null;
}

/** JSON response with any number of Set-Cookie headers. */
function withCookies(data: unknown, cookies: string[], status = 200) {
  const res = json(data, status);
  for (const c of cookies) res.headers.append("Set-Cookie", c);
  return res;
}

export async function loadUser(db: Db, where: string, ...args: unknown[]) {
  return db.first("users", `${USER_ROLE_SQL} WHERE ${where}`, ...args);
}

async function finishLogin(db: Db, env: Env, u: Row, extraCookies: string[] = [], trustedId: number | null = null, extra: Row = {}) {
  const m = db.meta!;
  const seen = Number(await db.scalar("SELECT count(*) FROM login_history WHERE user_id = ? AND event = 'login_success' AND device = ? AND COALESCE(location,'') = ?",
    u.id, m.device, m.location || ""));
  const before = Number(await db.scalar("SELECT count(*) FROM login_history WHERE user_id = ? AND event = 'login_success'", u.id));
  const newDevice = before > 0 && seen === 0;
  const token = await createSession(db, env, u.id, m, "full", undefined, trustedId);
  await db.update("users", u, { last_login_at: now(), failed_logins: 0, locked_until: null });
  await loginEvent(db, u.id, "login_success", { newDevice, severity: newDevice ? "notice" : "info" });
  await audit(db, u.id, "login", "user", u.id, { device: m.device, location: m.location, new_device: newDevice });
  if (newDevice) await notify(db, env, u, "security_new_device", `New sign-in to your LeadLens account from ${m.device}${m.location ? ` (${m.location})` : ""}.`);
  const body: Row = { ok: true, user: userOut(u), ...extra };
  if (env.LEADLENS_TEST_MODE === "1") { body.access_token = token; body.token_type = "bearer"; }  // tests use bearer; browsers use the HttpOnly cookie
  return withCookies(body, [sessionCookie(token, env), ...extraCookies]);
}

/** Only the company's own work email domains may sign up or be invited (iam_allowed_email_domains; empty = any). */
export function checkEmailDomain(cfg: Record<string, any>, email: string) {
  const domains: string[] = (cfg.iam_allowed_email_domains || []).map((d: string) => String(d).toLowerCase().replace(/^@/, ""));
  if (domains.length && !domains.includes(email.split("@")[1]))
    throw new HttpError(422, `Use your Simplilearn work email (${domains.map(d => "@" + d).join(" or ")})`);
}

async function pendingSession(db: Db, token: unknown, kinds: string[]): Promise<Row> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new HttpError(401, "Sign-in step expired. Please sign in again");
  const s = await db.first("users", `SELECT ${"u.*, s.sid AS s_sid, s.kind AS s_kind, r.permissions AS r_perms, r.rank AS r_rank"} FROM sessions s
    JOIN users u ON u.id = s.user_id LEFT JOIN roles r ON r.key = u.iam_role WHERE s.token_hash = ? AND s.expires_at > ?`, await sha(token), now().toISOString());
  if (!s || !kinds.includes(s.s_kind) || s.status !== "active") throw new HttpError(401, "Sign-in step expired. Please sign in again");
  return s;
}

// ---------------------------------------------------------------- MFA helpers (shared with My Account)
export async function startEnroll(db: Db, env: Env, u: Row) {
  await db.exec("DELETE FROM mfa_authenticators WHERE user_id = ? AND confirmed_at IS NULL", u.id);
  const secret = randomBytes(20);
  await db.insert("mfa_authenticators", { user_id: u.id, type: "totp", label: "Authenticator app", secret_enc: await encrypt(env, secret) });
  const b32 = base32(secret);
  const label = `LeadLens:${encodeURIComponent(u.email)}`;
  return { secret: b32, otpauth_uri: `otpauth://totp/${label}?secret=${b32}&issuer=LeadLens&algorithm=SHA1&digits=6&period=30` };
}

export async function confirmEnroll(db: Db, env: Env, u: Row, code: string): Promise<string[]> {
  const a = await db.first("mfa_authenticators", "SELECT * FROM mfa_authenticators WHERE user_id = ? AND type = 'totp' AND confirmed_at IS NULL ORDER BY id DESC LIMIT 1", u.id);
  if (!a) throw new HttpError(400, "Start the authenticator setup again");
  const step = await verifyTotp(await decrypt(env, a.secret_enc), String(code || "").replace(/\s/g, ""));
  if (step === null) { await loginEvent(db, u.id, "mfa_setup_failed", { severity: "warn" }); throw new HttpError(400, "That code did not match. Check the time on your phone and try again"); }
  await db.exec("DELETE FROM mfa_authenticators WHERE user_id = ? AND type = 'totp' AND id <> ?", u.id, a.id);  // device replacement
  await db.update("mfa_authenticators", a, { confirmed_at: now(), last_step: step, last_used_at: now() });
  const codes = await replaceRecoveryCodes(db, u.id);
  const had = !!u.mfa_enabled;
  await db.update("users", u, { mfa_enabled: true });
  await audit(db, u.id, had ? "mfa_replaced" : "mfa_enrolled", "user", u.id);
  await notify(db, env, u, "security_mfa", had ? "Your authenticator app was replaced." : "Two-step sign-in with an authenticator app is now on.");
  return codes;
}

export async function replaceRecoveryCodes(db: Db, userId: number): Promise<string[]> {
  const codes = newRecoveryCodes(10);
  await db.exec("DELETE FROM recovery_codes WHERE user_id = ?", userId);
  for (const c of codes) await db.insert("recovery_codes", { user_id: userId, code_hash: await sha(userId, normRecovery(c)) });
  return codes;  // shown to the user once; only hashes are stored
}

/** Verifies a 6-digit code (replay-protected) or a single-use recovery code. */
export async function checkSecondFactor(db: Db, env: Env, u: Row, code?: string | null, recovery?: string | null): Promise<"totp" | "recovery"> {
  if (recovery) {
    const h = await sha(u.id, normRecovery(recovery));
    const rc = await db.first("recovery_codes", "SELECT * FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL", u.id, h);
    if (!rc) throw new HttpError(400, "That recovery code is not valid");
    await db.update("recovery_codes", rc, { used_at: now() });
    const left = Number(await db.scalar("SELECT count(*) FROM recovery_codes WHERE user_id = ? AND used_at IS NULL", u.id)) - 1;
    await notify(db, env, u, "security_recovery_code", `A recovery code was used to sign in. ${left} code${left === 1 ? "" : "s"} left.`);
    return "recovery";
  }
  const auths = await db.all("mfa_authenticators", "SELECT * FROM mfa_authenticators WHERE user_id = ? AND type = 'totp' AND confirmed_at IS NOT NULL", u.id);
  for (const a of auths) {
    const step = await verifyTotp(await decrypt(env, a.secret_enc), String(code || "").replace(/\s/g, ""), Number(a.last_step || 0));
    if (step !== null) { await db.update("mfa_authenticators", a, { last_step: step, last_used_at: now() }); return "totp"; }
  }
  throw new HttpError(400, "That code did not match (codes can be used only once)");
}

// ---------------------------------------------------------------- routes
export function iamAuthRoutes(r: Router, db: Db) {
  r.get("/api/auth/config", async ({ env }) => {
    const cfg = await getConfig(db);
    return { registration_open: !!cfg.iam_registration_open, requires_approval: !!cfg.iam_registration_requires_approval,
      mfa_policy: cfg.iam_mfa_policy, captcha_site_key: captchaEnabled(env) ? env.TURNSTILE_SITE_KEY : null, min_password_length: 12 };
  });

  r.post("/api/auth/register", async ({ req, env, ip }) => {
    const cfg = await getConfig(db);
    if (!cfg.iam_registration_open) throw new HttpError(403, "Sign-up is closed. Ask your administrator for an invitation");
    const body = await readJson(req);
    if (typeof body?.name === "string" && !body.first_name) {  // one "Name" box on the form: last word is the last name
      const parts = body.name.trim().split(/\s+/).filter(Boolean);
      body.first_name = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0] || "";
      body.last_name = parts.length > 1 ? parts[parts.length - 1] : "-";
    }
    const { v } = new V(body).str("first_name", { req: true, min: 1, max: 80, pattern: NAME_RE }).str("last_name", { req: true, min: 1, max: 80, pattern: NAME_RE })
      .str("designation", { req: true, min: 2, max: 100, pattern: /^[\p{L}\p{N} .,&()\/'-]+$/u })
      .str("email", { req: true, max: 254, pattern: EMAIL_RE }).str("password", { req: true, max: 200 }).str("confirm_password", { req: true, max: 200 })
      .bool("accept_terms", { req: true }).bool("accept_privacy", { req: true })
      .str("mobile", { max: 20, pattern: /^\+?[0-9 ()-]{6,20}$/ }).str("country", { max: 60, pattern: NAME_RE }).done();
    if (!v.accept_terms || !v.accept_privacy) throw new HttpError(422, "Please accept the Terms and the Privacy Policy");
    if (v.password !== v.confirm_password) throw new HttpError(422, "Passwords do not match");
    await limit(db, `reg-ip:${ip}`, 5, 3600, "Too many sign-ups from this network. Try again later");
    await checkCaptcha(env, body.captcha, ip);
    const email = v.email.trim().toLowerCase();
    checkEmailDomain(cfg, email);
    await checkPassword(env, cfg, v.password, [v.first_name, v.last_name, email.split("@")[0]]);
    const msg = { ok: true, message: "Check your inbox: if this email can be used, we have sent a verification link." };
    const existing = await db.first("users", "SELECT * FROM users WHERE email = ? OR pending_email = ?", email, email);
    if (existing && existing.status === "unclaimed" && existing.email === email) {
      // An ISM's leads were kept under this email; signing up claims them. Email verification still proves it is theirs.
      await db.update("users", existing, { full_name: fullName(v.first_name.trim(), v.last_name.trim()), first_name: v.first_name.trim(),
        last_name: v.last_name.trim(), mobile: v.mobile?.trim() || null, country: v.country?.trim() || null, role: "ism", iam_role: "standard",
        designation: v.designation.trim(), password_hash: await hashPassword(v.password), status: "pending_verification", must_change_password: false, mfa_enabled: false,
        registered_ip: db.meta!.ip, registered_ua: db.meta!.ua, terms_accepted_at: now(), privacy_accepted_at: now(), password_changed_at: now(),
        email_verified_at: null, deleted_at: null, purge_after: null });
      await db.insert("status_history", { user_id: existing.id, old_status: "unclaimed", new_status: "pending_verification", reason: "self sign-up (claimed)", actor_id: existing.id });
      const token = await issueToken(db, existing.id, "verify_email", 24 * 60);
      await sendEmail(db, env, email, "Verify your LeadLens email", `Hi ${existing.first_name},\n\nConfirm your email to finish creating your LeadLens account `
        + `(your User ID is ${existing.user_code}):\n${appUrl(env, req)}/verify-email?token=${token}\n\nThe link works once and expires in 24 hours.`, "verify_email");
      await audit(db, existing.id, "user_registered", "user", existing.id, { claimed: true, mobile_given: !!v.mobile, country_given: !!v.country });
      return msg;
    }
    if (existing) {  // same answer as success, so sign-up cannot be used to find out who has an account
      await sendEmail(db, env, email, "LeadLens sign-up attempt", "Someone tried to create a LeadLens account with this email. You already have one. "
        + `If you forgot your password, use ${appUrl(env, req)}/forgot-password.`, "register_duplicate");
      return msg;
    }
    const m = db.meta!;
    const u = await db.insert("users", { email, full_name: fullName(v.first_name.trim(), v.last_name.trim()), first_name: v.first_name.trim(),
      last_name: v.last_name.trim(), mobile: v.mobile?.trim() || null, country: v.country?.trim() || null, role: "ism", iam_role: "standard",
      designation: v.designation.trim(), password_hash: await hashPassword(v.password), is_active: false, status: "pending_verification", user_code: newUserCode(),
      registered_ip: m.ip, registered_ua: m.ua, terms_accepted_at: now(), privacy_accepted_at: now(), password_changed_at: now() });
    await db.insert("status_history", { user_id: u.id, old_status: null, new_status: "pending_verification", reason: "self sign-up", actor_id: u.id });
    const token = await issueToken(db, u.id, "verify_email", 24 * 60);
    await sendEmail(db, env, email, "Verify your LeadLens email", `Hi ${u.first_name},\n\nConfirm your email to finish creating your LeadLens account `
      + `(your User ID is ${u.user_code}):\n${appUrl(env, req)}/verify-email?token=${token}\n\nThe link works once and expires in 24 hours.`, "verify_email");
    await audit(db, u.id, "user_registered", "user", u.id, { mobile_given: !!u.mobile, country_given: !!u.country });
    return msg;
  }, 202);

  r.post("/api/auth/verify-email", async ({ req, env }) => {
    const body = await readJson(req);
    const t = await takeToken(db, body?.token, ["verify_email", "email_change"]);
    const u = (await loadUser(db, "u.id = ?", t.user_id))!;
    const cfg = await getConfig(db);
    if (t.purpose === "email_change") {
      if (await db.scalar("SELECT id FROM users WHERE email = ? AND id <> ?", t.new_email, u.id)) throw new HttpError(409, "This email is already in use");
      const old = u.email;
      await db.update("users", u, { email: t.new_email, pending_email: null, email_verified_at: now() });
      await sendEmail(db, env, old, "Your LeadLens email was changed", `The email on your LeadLens account was changed to ${t.new_email}. If this was not you, contact your administrator now.`, "email_changed");
      await notify(db, env, u, "security_email_changed", "Your account email was changed.", false);
      await audit(db, u.id, "email_changed", "user", u.id, { from: old, to: t.new_email });
      return { ok: true, status: u.status, message: "Your new email is confirmed." };
    }
    await db.update("users", u, { email_verified_at: now() });
    if (u.status === "pending_verification") await setStatus(db, u, cfg.iam_registration_requires_approval ? "pending_approval" : "active", u.id, "email verified");
    await audit(db, u.id, "email_verified", "user", u.id);
    if (u.status === "pending_approval") {
      const admin = await db.first("users", "SELECT * FROM users WHERE role = 'admin'");
      if (admin) await notify(db, env, admin, "iam_pending_approval", `${u.full_name} (${u.user_code}) signed up and is waiting for approval.`, false);
    }
    return { ok: true, status: u.status, message: u.status === "active" ? "Email verified. You can sign in now." : "Email verified. An administrator will approve your account." };
  });

  r.post("/api/auth/resend-verification", async ({ req, env, ip }) => {
    const { v } = new V(await readJson(req)).str("email", { req: true, max: 254 }).done();
    const email = v.email.trim().toLowerCase();
    await limit(db, `resend-ip:${ip}`, 5, 3600);
    await limit(db, `resend:${email}`, 3, 3600);
    const u = await db.first("users", "SELECT * FROM users WHERE email = ? AND status = 'pending_verification'", email);
    if (u) {
      const token = await issueToken(db, u.id, "verify_email", 24 * 60);
      await sendEmail(db, env, email, "Verify your LeadLens email", `Confirm your email: ${appUrl(env, req)}/verify-email?token=${token}\n\nExpires in 24 hours.`, "verify_email");
    }
    return { ok: true, message: "If that account is waiting for verification, we sent a new link." };
  });

  r.post("/api/auth/login", async ({ req, env, ip }) => {
    const body = await readJson(req);
    const { v } = new V(body).str("identifier", { max: 254 }).str("email", { max: 254 }).str("password", { req: true, max: 200 }).done();
    const key = String(v.identifier || v.email || "").trim().toLowerCase();
    if (!key) throw new HttpError(422, "Validation failed", [{ field: "identifier", message: "Field required" }]);
    const cfg = await getConfig(db);
    const [ipFails, idFails] = [await hits(db, `ip:${ip}`, 900), await hits(db, key, 900)];
    if (ipFails >= 50) throw new HttpError(429, "Too many failed attempts; try again later");
    if (idFails >= 5 && !captchaEnabled(env)) throw new HttpError(429, "Too many failed attempts; try again later");
    if (idFails >= Number(cfg.iam_captcha_after_failures || 3)) await checkCaptcha(env, body.captcha, ip);
    if (idFails > 0) await sleep(Math.min(idFails * 300, 3000));  // progressive delay (wall time, not CPU)
    const u = await loadUser(db, /^ll-[0-9a-f]{8}$/.test(key) ? "u.user_code = ?" : "u.email = ?", /^ll-/.test(key) ? key.toUpperCase() : key);
    const ok = await verifyPassword(v.password, u?.password_hash || DUMMY_HASH);  // same work whether or not the account exists
    const t = now();
    if (u && u.status === "locked" && u.locked_until && u.locked_until < t) await setStatus(db, u, "active", null, "lock expired");
    if (!u || !ok) {
      await hit(db, key); await hit(db, `ip:${ip}`);
      await loginEvent(db, u?.id ?? null, "login_failed", { identifier: u ? undefined : key.slice(0, 80), severity: idFails >= 3 ? "warn" : "info" });
      if (u) {
        const n = Number(u.failed_logins || 0) + 1;
        await db.update("users", u, { failed_logins: n });
        if (n >= Number(cfg.iam_lockout_threshold || 10) && u.status === "active" && u.role !== "admin") {
          await db.update("users", u, { locked_until: new Date(t.getTime() + Number(cfg.iam_lockout_minutes || 30) * 60_000) });
          await setStatus(db, u, "locked", null, `${n} failed sign-in attempts`);
          await loginEvent(db, u.id, "account_locked", { severity: "high" });
          await notify(db, env, u, "security_locked", `Your account was locked for ${cfg.iam_lockout_minutes} minutes after ${n} failed sign-in attempts.`);
        }
      }
      await audit(db, u?.id ?? null, "login_failed", "user", u ? u.id : key.slice(0, 64), undefined, ip, { status: "failure" });
      await db.commit();  // keep the failure record although the request fails
      throw new HttpError(401, GENERIC_LOGIN);
    }
    // Password is right: account state may now be shown.
    const blocked: Record<string, string> = {
      pending_verification: "Please verify your email first. Check your inbox for the link (email_unverified)",
      pending_approval: "Your account is waiting for administrator approval",
      locked: "Your account is temporarily locked. Try again later or reset your password",
    };
    if (u.status !== "active" || (u.account_expires_at && u.account_expires_at < t)) {
      await loginEvent(db, u.id, "login_blocked", { severity: "warn", detail: u.status });
      await db.commit();
      throw new HttpError(403, blocked[u.status] || "This account cannot sign in. Contact your administrator");
    }
    await db.exec("DELETE FROM login_failures WHERE email = ?", key);
    if (u.mfa_enabled) {
      // A remembered device skips the code for regular users only; administrators always enter a code.
      const td = cookieOf(req, TD_COOKIE);
      if (td && !isPrivileged(u)) {
        const dev = await db.first("trusted_devices", "SELECT * FROM trusted_devices WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ?",
          await sha(td), u.id, t.toISOString());
        if (dev) { await db.update("trusted_devices", dev, { last_used_at: t }); return finishLogin(db, env, u, [], dev.id); }
      }
      const tok = await createSession(db, env, u.id, db.meta, "mfa", 5);
      return { mfa_required: true, mfa_token: tok, can_remember_device: !isPrivileged(u) };
    }
    if (mfaRequired(u, cfg, env)) {
      const tok = await createSession(db, env, u.id, db.meta, "enroll", 15);
      return { mfa_setup_required: true, mfa_token: tok };
    }
    return finishLogin(db, env, u);
  });

  r.post("/api/auth/mfa/verify", async ({ req, env }) => {
    const body = await readJson(req);
    const u = await pendingSession(db, body?.mfa_token, ["mfa"]);
    if (await hits(db, `mfa:${u.s_sid}`, 600) >= 5) {
      await db.exec("DELETE FROM sessions WHERE sid = ?", u.s_sid); await db.commit();
      throw new HttpError(429, "Too many wrong codes. Please sign in again");
    }
    try { await checkSecondFactor(db, env, u, body.code, body.recovery_code); }
    catch (e) {
      db.discard();
      await hit(db, `mfa:${u.s_sid}`);
      await loginEvent(db, u.id, "mfa_failed", { severity: "warn" });
      await audit(db, u.id, "mfa_failed", "user", u.id, undefined, null, { status: "failure" });
      await db.commit();
      throw e;
    }
    return completeSecondStep(u, body.remember_device === true);
  });

  async function completeSecondStep(u: Row, remember: boolean) {
    await db.exec("DELETE FROM sessions WHERE sid = ?", u.s_sid);
    const cookies: string[] = [];
    let trusted: number | null = null;
    if (remember && !isPrivileged(u)) {
      const cfg = await getConfig(db);
      const days = Number(cfg.iam_trusted_device_days || 30);
      const tok = randomToken(32);
      const d = await db.insert("trusted_devices", { user_id: u.id, token_hash: await sha(tok), device: db.meta!.device, ip: db.meta!.ip,
        location: db.meta!.location, expires_at: new Date(Date.now() + days * 86_400_000) });
      trusted = d.id;
      cookies.push(`${TD_COOKIE}=${tok}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${days * 86400}`);
      await audit(db, u.id, "trusted_device_added", "user", u.id, { device: d.device });
    }
    return finishLogin(db, db.env!, u, cookies, trusted);
  }

  // ------------------------------------------------ approve the sign-in from another signed-in device
  // LeadLens cannot push into Google or Microsoft Authenticator (those apps only show codes). Instead the
  // request pops up on any device where the person is already signed in to LeadLens; the code stays the fallback.
  const otherSessions = (u: Row) => db.scalar("SELECT count(*) FROM sessions WHERE user_id = ? AND kind = 'full' AND expires_at > ?", u.id, now().toISOString());

  r.post("/api/auth/mfa/approval/request", async ({ req, env }) => {
    const body = await readJson(req);
    const u = await pendingSession(db, body?.mfa_token, ["mfa"]);
    const phones = Number(await db.scalar("SELECT count(*) FROM push_devices WHERE user_id = ?", u.id));
    if (Number(await otherSessions(u)) === 0 && phones === 0) return { available: false };
    if (await hits(db, `approval:${u.s_sid}`, 600) >= 5) throw new HttpError(429, "Too many approval requests. Enter the code from your authenticator app");
    await hit(db, `approval:${u.s_sid}`);
    await db.exec("UPDATE login_approvals SET status = 'expired' WHERE pending_sid = ? AND status = 'pending'", u.s_sid);
    const secs = Number((await getConfig(db)).iam_login_approval_seconds || 60);
    const tapToken = randomToken(24);  // travels only inside the encrypted phone notification
    const a = await db.insert("login_approvals", { user_id: u.id, pending_sid: u.s_sid, device: db.meta!.device, ip: db.meta!.ip, location: db.meta!.location,
      expires_at: new Date(Date.now() + secs * 1000), push_token_hash: await sha(tapToken) });
    await loginEvent(db, u.id, "approval_requested", { severity: "info" });
    let pushed = 0;
    if (phones) {
      await db.commit();  // the approval must exist before the phone can answer it
      pushed = await pushToUser(db, env, u.id, { kind: "login_approval", id: a.id, t: tapToken, device: a.device, location: a.location,
        at: new Date().toISOString(), expires_at: iso(a.expires_at) }, appUrl(env, req));
    }
    return { available: true, approval_id: a.id, expires_at: iso(a.expires_at), seconds: secs, phones: pushed };
  });

  r.post("/api/auth/mfa/approval/status", async ({ req }) => {
    const body = await readJson(req);
    const u = await pendingSession(db, body?.mfa_token, ["mfa"]);
    const a = await db.first("login_approvals", "SELECT * FROM login_approvals WHERE pending_sid = ? ORDER BY id DESC LIMIT 1", u.s_sid);
    if (!a) return { status: "none" };
    if (a.status === "approved") {
      await db.update("login_approvals", a, { status: "used" });
      await audit(db, u.id, "mfa_approved_on_device", "user", u.id, { approval_id: a.id });
      return completeSecondStep(u, body.remember_device === true);
    }
    if (a.status === "pending" && new Date(a.expires_at).getTime() < Date.now()) { await db.update("login_approvals", a, { status: "expired" }); return { status: "expired" }; }
    return { status: a.status };  // pending | denied | expired
  });

  // Approve / Deny straight from the phone notification (or the page it opens), without being signed in there.
  async function byToken(id: unknown, t: unknown) {
    if (typeof t !== "string" || t.length < 20) throw new HttpError(404, "This sign-in request was not found");
    const a = await db.first("login_approvals", "SELECT * FROM login_approvals WHERE id = ? AND push_token_hash = ?", Number(id) || 0, await sha(t));
    if (!a) throw new HttpError(404, "This sign-in request was not found");
    return a;
  }
  r.post("/api/auth/approvals/by-token", async ({ req, env }) => {
    const body = await readJson(req);
    await limit(db, `appr-tok:${db.meta?.ip}`, 30, 600, "Too many attempts. Try again later");
    const a = await byToken(body?.id, body?.t);
    const open = a.status === "pending" && new Date(a.expires_at).getTime() > Date.now();
    if (body?.decision === undefined)  // just look
      return { status: open ? "pending" : a.status === "pending" ? "expired" : a.status, device: a.device, location: a.location, created_at: iso(a.created_at), expires_at: iso(a.expires_at) };
    if (!open) throw new HttpError(409, "This sign-in request has expired");
    const ok = body.decision === "approve";
    await db.update("login_approvals", a, { status: ok ? "approved" : "denied", decided_at: now(), decided_sid: "phone" });
    await audit(db, a.user_id, ok ? "login_approved" : "login_denied", "user", a.user_id, { approval_id: a.id, device: a.device, location: a.location, via: "phone" });
    if (!ok) { const u = await loadUser(db, "u.id = ?", a.user_id); if (u) await notify(db, env, u, "security_login_denied", `You denied a sign-in to LeadLens from ${a.device || "a new device"}. If that wasn't you, change your password.`); }
    return { ok: true, status: ok ? "approved" : "denied" };
  });

  r.get("/api/auth/approvals/pending", async ({ req }) => {
    const u = await currentUser(db, req);
    const rows = await db.all("login_approvals", "SELECT * FROM login_approvals WHERE user_id = ? AND status = 'pending' AND expires_at > ? ORDER BY id DESC LIMIT 3",
      u.id, now().toISOString());
    return rows.map(a => ({ id: a.id, device: a.device, location: a.location, ip: a.ip, created_at: iso(a.created_at), expires_at: iso(a.expires_at) }));
  });

  r.post("/api/auth/approvals/{aid}", async ({ req, params, env }) => {
    const u = await currentUser(db, req);
    const body = await readJson(req);
    const a = await db.first("login_approvals", "SELECT * FROM login_approvals WHERE id = ? AND user_id = ?", intParam(params.aid, "aid"), u.id);
    if (!a || a.status !== "pending" || new Date(a.expires_at).getTime() < Date.now()) throw new HttpError(409, "This sign-in request has expired");
    const ok = body?.approve === true;
    await db.update("login_approvals", a, { status: ok ? "approved" : "denied", decided_at: now(), decided_sid: u.s_sid });
    await audit(db, u.id, ok ? "login_approved" : "login_denied", "user", u.id, { approval_id: a.id, device: a.device, location: a.location });
    if (!ok) await notify(db, env, u, "security_login_denied", `You denied a sign-in to LeadLens from ${a.device || "a new device"}. If that wasn't you, change your password.`);
    return { ok: true, status: ok ? "approved" : "denied" };
  });

  r.post("/api/auth/mfa/enroll/start", async ({ req, env }) => {
    const u = await pendingSession(db, (await readJson(req))?.mfa_token, ["enroll"]);
    return startEnroll(db, env, u);
  });

  r.post("/api/auth/mfa/enroll/confirm", async ({ req, env }) => {
    const body = await readJson(req);
    const u = await pendingSession(db, body?.mfa_token, ["enroll"]);
    if (await hits(db, `mfa:${u.s_sid}`, 900) >= 8) throw new HttpError(429, "Too many wrong codes. Please sign in again");
    let codes: string[];
    try { codes = await confirmEnroll(db, env, u, body.code); }
    catch (e) { db.discard(); await hit(db, `mfa:${u.s_sid}`); await db.commit(); throw e; }
    await db.exec("DELETE FROM sessions WHERE sid = ?", u.s_sid);
    return finishLogin(db, env, u, [], null, { recovery_codes: codes });
  });

  // Lost phone and no recovery codes: the password is proven, so ask an administrator to verify identity and reset MFA.
  r.post("/api/auth/mfa/recovery-request", async ({ req, env }) => {
    const u = await pendingSession(db, (await readJson(req))?.mfa_token, ["mfa"]);
    await limit(db, `mfa-recovery:${u.id}`, 2, 86400, "A request was already sent today");
    const admins = await db.all("users", `${USER_ROLE_SQL} WHERE u.status = 'active' AND (u.role = 'admin' OR r.permissions LIKE '%manage_security%')`);
    for (const a of admins) await notify(db, env, a, "iam_mfa_recovery", `${u.full_name} (${u.user_code}) lost their authenticator and asks for an MFA reset. Verify their identity before resetting.`, false);
    await loginEvent(db, u.id, "mfa_recovery_requested", { severity: "notice" });
    await audit(db, u.id, "mfa_recovery_requested", "user", u.id);
    return { ok: true, message: "Your administrator has been asked to verify your identity and reset your authenticator." };
  });

  r.post("/api/auth/logout", async ({ req }) => {
    const t = bearer(req);
    if (t) {
      const s = await db.first("sessions", "SELECT user_id FROM sessions WHERE token_hash = ?", await sha(t));
      await endSession(db, t);
      if (s) await loginEvent(db, s.user_id, "logout");
    }
    return withCookies({ ok: true }, [clearCookie()]);
  });

  r.get("/api/auth/me", async ({ req }) => userOut(await currentUser(db, req)));

  r.post("/api/auth/forgot-password", async ({ req, env, ip }) => {
    const body = await readJson(req);
    const { v } = new V(body).str("email", { req: true, max: 254 }).done();
    const email = v.email.trim().toLowerCase();
    await limit(db, `forgot-ip:${ip}`, 10, 3600);
    await checkCaptcha(env, body.captcha, ip);
    const u = await db.first("users", "SELECT * FROM users WHERE email = ? AND status IN ('active','locked')", email);
    if (u && await hits(db, `forgot:${email}`, 3600) < 3) {
      await hit(db, `forgot:${email}`);
      const token = await issueToken(db, u.id, "reset_password", 30);
      await sendEmail(db, env, email, "Reset your LeadLens password", `Use this link to choose a new password:\n${appUrl(env, req)}/reset-password?token=${token}\n\n`
        + "It works once and expires in 30 minutes. If you did not ask for this, ignore this email.", "reset_password");
      await audit(db, u.id, "password_reset_requested", "user", u.id);
    }
    return { ok: true, message: "If an account uses that email, we sent a reset link." };
  });

  // Also used by admin invitations (purpose "invite": sets the first password and verifies the email).
  r.post("/api/auth/reset-password", async ({ req, env }) => {
    const body = await readJson(req);
    const { v } = new V(body).str("token", { req: true }).str("password", { req: true, max: 200 }).str("confirm_password", { req: true, max: 200 }).done();
    if (v.password !== v.confirm_password) throw new HttpError(422, "Passwords do not match");
    const t = await takeToken(db, v.token, ["reset_password", "invite"]);
    const u = (await loadUser(db, "u.id = ?", t.user_id))!;
    await checkPassword(env, await getConfig(db), v.password, [u.first_name, u.last_name, String(u.email).split("@")[0]]);
    if (await verifyPassword(v.password, u.password_hash)) throw new HttpError(422, "Choose a password you have not used here before");
    await db.update("users", u, { password_hash: await hashPassword(v.password), must_change_password: false, password_changed_at: now(), failed_logins: 0, locked_until: null });
    if (t.purpose === "invite") {
      await db.update("users", u, { email_verified_at: u.email_verified_at || now() });
      if (u.status === "pending_verification") await setStatus(db, u, "active", null, "invitation accepted");
    } else if (u.status === "locked") await setStatus(db, u, "active", null, "password reset");
    await revokeAllSessions(db, u.id);
    await db.exec("UPDATE trusted_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", now().toISOString(), u.id);
    await notify(db, env, u, "security_password", t.purpose === "invite" ? "Your LeadLens password was set." : "Your LeadLens password was reset. All devices were signed out.");
    await audit(db, u.id, t.purpose === "invite" ? "invitation_accepted" : "password_reset", "user", u.id);
    return { ok: true, message: "Password saved. You can sign in now." };
  });
}

export { COOKIE };
