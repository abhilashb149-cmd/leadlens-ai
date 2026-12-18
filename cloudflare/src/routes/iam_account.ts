// My Account: profile, email change, password, authenticator MFA, recovery codes, sessions, trusted devices,
// login history, personal data download and deletion request. Users can never change their own role,
// permissions or account status here.
import { audit, currentUser, hashPassword, hasPerm, mfaRequired, requireRecentAuth, revokeAllSessions, verifyPassword } from "../auth";
import { getConfig } from "../config";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, json, readJson } from "../http";
import { USER_ROLE_SQL, userOut } from "../iam/out";
import { endpointAllowed, pushToUser, vapidKeys } from "../iam/webpush";
import { appUrl, checkPassword, fullName, limit, loginEvent, notify, sendEmail, setStatus } from "../iam/services";
import { EMAIL_RE, checkSecondFactor, confirmEnroll, issueToken, replaceRecoveryCodes, startEnroll } from "./iam_auth";

const NAME_RE = /^[^<>{}"`\\]{1,80}$/;
const MAX_AVATAR = 200 * 1024;

/** Accepts only real PNG/JPEG/WebP images (magic bytes checked), up to 200 KB. SVG/HTML are rejected. */
export function parseAvatar(dataUrl: unknown): { mime: string; b64: string } {
  const m = typeof dataUrl === "string" ? dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/) : null;
  if (!m) throw new HttpError(422, "Profile picture must be a PNG, JPEG or WebP image");
  const bytes = Uint8Array.from(atob(m[2].slice(0, 64)), c => c.charCodeAt(0));
  const size = Math.floor(m[2].length * 3 / 4);
  if (size > MAX_AVATAR) throw new HttpError(413, "Profile picture must be 200 KB or smaller");
  const sig = m[1] === "image/png" ? bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    : m[1] === "image/jpeg" ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  if (!sig) throw new HttpError(422, "That file is not a valid image");
  return { mime: m[1], b64: m[2] };
}

export const sessionOut = (s: Row, currentSid?: string) => ({ sid: s.sid, device: s.device, ip: s.ip, location: s.location,
  created_at: s.created_at, last_seen_at: s.last_seen_at, expires_at: s.expires_at, current: s.sid === currentSid, remembered: !!s.trusted_device_id });

export function iamAccountRoutes(r: Router, db: Db) {
  const me = (req: Request) => currentUser(db, req);

  r.get("/api/account/me", async ({ req, env }) => {
    const u = await me(req);
    return { ...userOut(u), mfa_required: mfaRequired(u, await getConfig(db), env) };
  });

  r.patch("/api/account/profile", async ({ req }) => {
    const u = await me(req);
    const { set } = new V(await readJson(req)).str("first_name", { min: 1, max: 80, pattern: NAME_RE }).str("last_name", { min: 1, max: 80, pattern: NAME_RE })
      .str("mobile", { max: 20, pattern: /^(\+?[0-9 ()-]{6,20})?$/ }).str("country", { max: 60, pattern: /^[^<>{}"`\\]{0,60}$/ }).obj("prefs").done();
    const upd: Row = {};
    for (const k of ["first_name", "last_name"]) if (k in set) upd[k] = String(set[k]).trim();
    for (const k of ["mobile", "country"]) if (k in set) upd[k] = (set[k] || "").trim() || null;  // optional: may be cleared
    if ("prefs" in set) upd.prefs = { security_emails: set.prefs.security_emails !== false, product_emails: !!set.prefs.product_emails };
    if (upd.first_name || upd.last_name) upd.full_name = fullName(upd.first_name ?? u.first_name, upd.last_name ?? u.last_name);
    const before = Object.fromEntries(Object.keys(upd).map(k => [k, u[k]]));
    await db.update("users", u, upd);
    await audit(db, u.id, "profile_updated", "user", u.id, { before, after: upd });
    if ("mobile" in upd) await notify(db, db.env!, u, "security_mobile_changed", "The mobile number on your account was changed.");
    return userOut(u);
  });

  r.post("/api/account/avatar", async ({ req }) => {
    const u = await me(req);
    const a = parseAvatar((await readJson(req))?.data_url);
    await db.exec(`INSERT INTO user_avatars (user_id, mime, data, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(user_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`, u.id, a.mime, a.b64, now().toISOString());
    await db.update("users", u, { has_avatar: true });
    await audit(db, u.id, "avatar_updated", "user", u.id);
    return userOut(u);
  });
  r.post("/api/account/avatar/remove", async ({ req }) => {
    const u = await me(req);
    await db.exec("DELETE FROM user_avatars WHERE user_id = ?", u.id);
    await db.update("users", u, { has_avatar: false });
    return userOut(u);
  });
  // Served as an image with nosniff and a sandbox CSP, to the user or to user managers only.
  r.get("/api/users/{uid}/avatar", async ({ req, params }) => {
    const u = await me(req);
    const id = Number(params.uid);
    if (id !== u.id && !hasPerm(u, "manage_users")) throw new HttpError(404, "Not found");
    const a = (await db.raw("SELECT mime, data FROM user_avatars WHERE user_id = ?", id))[0];
    if (!a) throw new HttpError(404, "Not found");
    return new Response(Uint8Array.from(atob(a.data), c => c.charCodeAt(0)), { headers: { "Content-Type": a.mime, "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, max-age=300" } });
  });

  r.post("/api/account/email", async ({ req, env }) => {
    const u = await me(req);
    const { v } = new V(await readJson(req)).str("new_email", { req: true, max: 254, pattern: EMAIL_RE }).str("password", { req: true, max: 200 }).done();
    if (!(await verifyPassword(v.password, u.password_hash))) throw new HttpError(400, "Current password is incorrect");
    await limit(db, `email-change:${u.id}`, 3, 3600);
    const email = v.new_email.trim().toLowerCase();
    if (email !== u.email && !(await db.scalar("SELECT id FROM users WHERE email = ?", email))) {
      const token = await issueToken(db, u.id, "email_change", 24 * 60, email);
      await db.update("users", u, { pending_email: email });
      await sendEmail(db, env, email, "Confirm your new LeadLens email", `Confirm this address for your LeadLens account:\n${appUrl(env, req)}/verify-email?token=${token}\n\nExpires in 24 hours.`, "email_change");
      await notify(db, env, u, "security_email_change", `A change of your account email to ${email} was requested.`);
      await audit(db, u.id, "email_change_requested", "user", u.id, { to: email });
    }
    return { ok: true, message: "We sent a confirmation link to the new address. The change applies once you open it." };
  });

  const changePassword = async ({ req, env }: any) => {
    const u = await me(req);
    const { v } = new V(await readJson(req)).str("current_password", { req: true, max: 200 }).str("new_password", { req: true, max: 200 }).done();
    if (!(await verifyPassword(v.current_password, u.password_hash))) {
      await loginEvent(db, u.id, "password_change_failed", { severity: "warn" }); await db.commit();
      throw new HttpError(400, "Current password is incorrect");
    }
    if (v.new_password === v.current_password) throw new HttpError(400, "Choose a new password that differs from the current one");
    await checkPassword(env, await getConfig(db), v.new_password, [u.first_name, u.last_name, String(u.email).split("@")[0]]);
    await db.update("users", u, { password_hash: await hashPassword(v.new_password), must_change_password: false, password_changed_at: now() });
    await revokeAllSessions(db, u.id, u.s_sid);  // other devices are signed out
    await db.exec("UPDATE sessions SET reauth_at = ? WHERE sid = ?", now().toISOString(), u.s_sid);
    await audit(db, u.id, "password_changed", "user", u.id);
    await notify(db, env, u, "security_password", "Your password was changed. Other devices were signed out.");
    return { ok: true };
  };
  r.post("/api/account/password", changePassword);
  r.post("/api/auth/change-password", changePassword);  // legacy path

  r.post("/api/account/reauth", async ({ req, env }) => {
    const u = await me(req);
    const body = await readJson(req);
    await limit(db, `reauth:${u.id}`, 10, 900);
    if (!(await verifyPassword(String(body?.password || ""), u.password_hash))) throw new HttpError(400, "Password is incorrect");
    if (u.mfa_enabled) await checkSecondFactor(db, env, u, body.code, body.recovery_code);
    await db.exec("UPDATE sessions SET reauth_at = ? WHERE sid = ?", now().toISOString(), u.s_sid);
    return { ok: true, valid_minutes: 10 };
  });

  r.get("/api/account/mfa", async ({ req, env }) => {
    const u = await me(req);
    const [auths, left] = await db.many([
      ["mfa_authenticators", "SELECT id, type, label, created_at, last_used_at FROM mfa_authenticators WHERE user_id = ? AND confirmed_at IS NOT NULL", u.id],
      [null, "SELECT count(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL", u.id]]);
    return { enabled: !!u.mfa_enabled, required: mfaRequired(u, await getConfig(db), env), recovery_codes_left: Number(left[0].n),
      authenticators: auths.map(a => ({ id: a.id, type: a.type, label: a.label, created_at: iso(a.created_at), last_used_at: iso(a.last_used_at) })),
      passkeys_supported: false };
  });
  r.post("/api/account/mfa/setup/start", async ({ req, env }) => {
    const u = await me(req);
    if (u.mfa_enabled) requireRecentAuth(u);  // replacing a device needs a fresh confirmation
    return startEnroll(db, env, u);
  });
  r.post("/api/account/mfa/setup/confirm", async ({ req, env }) => {
    const u = await me(req);
    if (u.mfa_enabled) requireRecentAuth(u);
    return { ok: true, recovery_codes: await confirmEnroll(db, env, u, (await readJson(req))?.code) };
  });
  r.post("/api/account/mfa/disable", async ({ req, env }) => {
    const u = await me(req);
    if (mfaRequired(u, await getConfig(db), env)) throw new HttpError(400, "Two-step sign-in is required for your account and cannot be turned off");
    requireRecentAuth(u);
    await db.exec("DELETE FROM mfa_authenticators WHERE user_id = ?", u.id);
    await db.exec("DELETE FROM recovery_codes WHERE user_id = ?", u.id);
    await db.update("users", u, { mfa_enabled: false });
    await audit(db, u.id, "mfa_disabled", "user", u.id);
    await notify(db, env, u, "security_mfa", "Two-step sign-in was turned off for your account.");
    return { ok: true };
  });
  r.post("/api/account/mfa/recovery-codes", async ({ req, env }) => {
    const u = await me(req);
    if (!u.mfa_enabled) throw new HttpError(400, "Set up an authenticator app first");
    requireRecentAuth(u);
    const codes = await replaceRecoveryCodes(db, u.id);
    await audit(db, u.id, "recovery_codes_regenerated", "user", u.id);
    await notify(db, env, u, "security_mfa", "New recovery codes were created. The old ones no longer work.");
    return { ok: true, recovery_codes: codes };
  });

  // ------------------------------------------------ phones that get sign-in approval notifications
  r.get("/api/account/push/key", async ({ env }) => ({ public_key: (await vapidKeys(db, env)).publicKey }));
  r.get("/api/account/push-devices", async ({ req }) => {
    const u = await me(req);
    return db.raw("SELECT id, label, created_at, last_used_at FROM push_devices WHERE user_id = ? ORDER BY id DESC", u.id);
  });
  r.post("/api/account/push-devices", async ({ req, env }) => {
    const u = await me(req);
    const { v } = new V(await readJson(req)).str("endpoint", { req: true, max: 1000 }).str("p256dh", { req: true, max: 200 }).str("auth", { req: true, max: 100 })
      .str("label", { max: 120 }).done();
    if (!endpointAllowed(v.endpoint, env)) throw new HttpError(422, "This browser's notification service is not supported");
    await db.exec("DELETE FROM push_devices WHERE endpoint = ?", v.endpoint);
    if (Number(await db.scalar("SELECT count(*) FROM push_devices WHERE user_id = ? AND endpoint <> ?", u.id, v.endpoint)) >= 5) throw new HttpError(409, "Remove a phone first (up to 5)");
    await db.exec("INSERT INTO push_devices (user_id, endpoint, p256dh, auth, label, created_at, failures) VALUES (?,?,?,?,?,?,0)",
      u.id, v.endpoint, v.p256dh, v.auth, (v.label || db.meta?.device || "Phone").slice(0, 120), now().toISOString());
    await audit(db, u.id, "push_device_added", "user", u.id, { label: v.label || db.meta?.device });
    await notify(db, env, u, "security_push_device", "A device was added for sign-in approvals.");
    return { ok: true };
  }, 201);
  r.post("/api/account/push-devices/{id}/delete", async ({ req, params }) => {
    const u = await me(req);
    await db.exec("DELETE FROM push_devices WHERE id = ? AND user_id = ?", Number(params.id) || 0, u.id);
    await audit(db, u.id, "push_device_removed", "user", u.id);
    return { ok: true };
  });
  r.post("/api/account/push-devices/test", async ({ req, env }) => {
    const u = await me(req);
    await limit(db, `push-test:${u.id}`, 10, 3600, "Too many test notifications. Try again later");
    const sent = await pushToUser(db, env, u.id, { kind: "test", title: "LeadLens", body: "Sign-in approvals will appear here." }, appUrl(env, req));
    return { ok: true, sent };
  });

  r.get("/api/account/sessions", async ({ req }) => {
    const u = await me(req);
    const [sess, devs] = await db.many([
      [null, "SELECT * FROM sessions WHERE user_id = ? AND kind = 'full' AND expires_at > ? ORDER BY last_seen_at DESC", u.id, now().toISOString()],
      [null, "SELECT id, device, ip, location, created_at, last_used_at, expires_at FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?", u.id, now().toISOString()]]);
    return { sessions: sess.map(s => sessionOut(s, u.s_sid)), trusted_devices: devs };
  });
  r.post("/api/account/sessions/{sid}/revoke", async ({ req, params }) => {
    const u = await me(req);
    await db.exec("DELETE FROM sessions WHERE user_id = ? AND sid = ?", u.id, params.sid);  // scoped to the caller (no IDOR)
    await audit(db, u.id, "session_revoked", "user", u.id, { own: params.sid === u.s_sid });
    return { ok: true };
  });
  r.post("/api/account/sessions/revoke-all", async ({ req }) => {
    const u = await me(req);
    await revokeAllSessions(db, u.id, u.s_sid);
    await audit(db, u.id, "sessions_revoked_all", "user", u.id);
    return { ok: true };
  });
  r.post("/api/account/devices/{did}/revoke", async ({ req, params }) => {
    const u = await me(req);
    await db.exec("UPDATE trusted_devices SET revoked_at = ? WHERE user_id = ? AND id = ?", now().toISOString(), u.id, Number(params.did) || 0);
    await audit(db, u.id, "trusted_device_revoked", "user", u.id);
    return { ok: true };
  });

  r.get("/api/account/history", async ({ req }) => {
    const u = await me(req);
    return db.raw("SELECT event, severity, ip, device, location, new_device, at FROM login_history WHERE user_id = ? ORDER BY at DESC LIMIT 100", u.id);
  });

  r.get("/api/account/export", async ({ req }) => {
    const u = await me(req);
    await limit(db, `export-self:${u.id}`, 5, 3600);
    const [hist, sess, notes, aud, devs] = await db.many([
      [null, "SELECT event, ip, device, location, at FROM login_history WHERE user_id = ? ORDER BY at DESC LIMIT 1000", u.id],
      [null, "SELECT device, ip, location, created_at, last_seen_at FROM sessions WHERE user_id = ? AND kind = 'full'", u.id],
      [null, "SELECT kind, message, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 500", u.id],
      [null, "SELECT action, entity, at, ip FROM audit_logs WHERE actor_id = ? OR target_user_id = ? ORDER BY at DESC LIMIT 1000", u.id, u.id],
      [null, "SELECT device, location, created_at, revoked_at FROM trusted_devices WHERE user_id = ?", u.id]]);
    await audit(db, u.id, "personal_data_exported", "user", u.id);
    const data = { exported_at: now().toISOString(), profile: userOut(u), registration: { ip: u.registered_ip, terms_accepted_at: iso(u.terms_accepted_at),
      privacy_accepted_at: iso(u.privacy_accepted_at) }, login_history: hist, sessions: sess, trusted_devices: devs, notifications: notes, account_activity: aud };
    return json(data, 200, { "Content-Disposition": `attachment; filename="leadlens-my-data-${u.user_code}.json"` });
  });

  r.post("/api/account/delete-request", async ({ req, env }) => {
    const u = await me(req);
    const { v } = new V(await readJson(req)).str("password", { req: true, max: 200 }).str("reason", { max: 500 }).done();
    if (!(await verifyPassword(v.password, u.password_hash))) throw new HttpError(400, "Password is incorrect");
    if (u.role === "admin") throw new HttpError(400, "The Super Admin account cannot be deleted");
    await db.insert("deletion_requests", { user_id: u.id, requested_by_id: u.id, reason: v.reason || null });
    await setStatus(db, u, "deletion_requested", u.id, "user asked for deletion");  // also signs out everywhere
    const admins = await db.all("users", `${USER_ROLE_SQL} WHERE u.status = 'active' AND (u.role = 'admin' OR r.permissions LIKE '%manage_users%')`);
    for (const a of admins) await notify(db, env, a, "iam_deletion_request", `${u.full_name} (${u.user_code}) asked for their account to be deleted.`, false);
    await notify(db, env, u, "security_deletion", "We received your account deletion request. You have been signed out.");
    await audit(db, u.id, "deletion_requested", "user", u.id, { reason: v.reason || null });
    return { ok: true };
  });
}
