// Super Admin console: user management, roles & permissions, audit log, security command centre, outbox.
// Every action checks permissions on the server, refuses to act on equal/higher-ranked accounts, protects the
// Super Admin, requires a reason (and a fresh password confirmation for sensitive steps) and is audited.
import { ADMIN_PERMS, PERMISSIONS, audit, auditPayload, currentUser, hasPerm, isAdmin, permsOf, requireRecentAuth, revokeAllSessions, roleRank } from "../auth";
import { getConfig } from "../config";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { hmac, timingSafeEq } from "../iam/crypto";
import { USER_ROLE_SQL, userOut } from "../iam/out";
import { appUrl, fullName, notify, sendEmail, setStatus } from "../iam/services";
import { EMAIL_RE, checkEmailDomain, issueToken, loadUser, newUserCode } from "./iam_auth";
import { sessionOut } from "./iam_account";

const NAME_RE = /^[^<>{}"`\\]{1,80}$/;

function reasonOf(b: Row): string {
  const r = typeof b?.reason === "string" ? b.reason.trim() : "";
  if (r.length < 3 || r.length > 500) throw new HttpError(422, "Please give a reason (3 to 500 characters)");
  return r;
}

/** Anonymise accounts whose deletion grace period has passed. Lead history stays linked to the anonymous row. */
export async function purgeDeleted(db: Db): Promise<number> {
  const due = await db.all("users", "SELECT * FROM users WHERE status = 'deleted' AND purge_after IS NOT NULL AND purge_after < ?", now().toISOString());
  for (const u of due.slice(0, 20)) {
    for (const t of ["mfa_authenticators", "recovery_codes", "trusted_devices", "auth_tokens", "user_avatars", "sessions"])
      await db.exec(`DELETE FROM ${t} WHERE user_id = ?`, u.id);
    await db.update("users", u, { email: `deleted-${u.user_code || u.id}@deleted.invalid`.toLowerCase(), full_name: "Deleted user", first_name: "Deleted",
      last_name: "user", mobile: null, country: null, pending_email: null, password_hash: "!", has_avatar: false, prefs: {}, registered_ip: null,
      registered_ua: null, purge_after: null, sf_user_name: null });
    await db.exec("UPDATE deletion_requests SET status = 'purged' WHERE user_id = ? AND status = 'approved'", u.id);
    await audit(db, null, "user_purged", "user", u.id, { user_code: u.user_code });
  }
  return Math.min(due.length, 20);
}

export function iamAdminRoutes(r: Router, db: Db) {
  const can = async (req: Request, ...perms: string[]) => {
    const u = await currentUser(db, req);
    if (!perms.some(p => hasPerm(u, p as any))) throw new HttpError(403, "You do not have permission for this action");
    return u;
  };
  /** Loads the target and enforces: not yourself (for status/role), the Super Admin is protected, rank must be lower. */
  const target = async (actor: Row, id: string, o: { self?: boolean; protectSuper?: boolean } = {}) => {
    const t = await loadUser(db, "u.id = ?", intParam(id, "uid"));
    if (!t) throw new HttpError(404, "User not found");
    if (!o.self && t.id === actor.id) throw new HttpError(400, "You cannot do this to your own account");
    if (o.protectSuper !== false && isAdmin(t) && t.id !== actor.id) throw new HttpError(403, "The Super Admin account is protected");
    if (t.id !== actor.id && roleRank(t) >= roleRank(actor)) throw new HttpError(403, "You can only manage accounts with a lower role than yours");
    return t;
  };

  // ---------------------------------------------------------------- dashboard
  r.get("/api/iam/stats", async ({ req }) => {
    await can(req, "manage_users", "manage_security");
    await purgeDeleted(db);
    const day = new Date(Date.now() - 86_400_000).toISOString();
    const [byStatus, mfa, sess, fails, recent] = await db.many([
      [null, "SELECT status, count(*) AS n FROM users GROUP BY status"],
      [null, "SELECT mfa_enabled AS m, count(*) AS n FROM users WHERE status <> 'deleted' GROUP BY mfa_enabled"],
      [null, "SELECT count(*) AS n FROM sessions WHERE kind = 'full' AND expires_at > ?", now().toISOString()],
      [null, "SELECT sum(event = 'login_failed') AS failed, sum(severity IN ('warn','high')) AS suspicious FROM login_history WHERE at > ?", day],
      [null, `SELECT a.at, a.action, a.status, a.reason, a.target_user_id, u.full_name AS actor FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
              WHERE a.actor_id IS NOT NULL AND a.action NOT IN ('login','login_failed','mfa_failed') ORDER BY a.at DESC LIMIT 10`]]);
    const s = Object.fromEntries(byStatus.map(x => [x.status, Number(x.n)]));
    const total = byStatus.reduce((a, x) => a + Number(x.n), 0);
    return { total_users: total, active: s.active || 0, inactive: (s.deactivated || 0), blocked: s.blocked || 0, suspended: s.suspended || 0,
      locked: s.locked || 0, pending_verification: s.pending_verification || 0, pending_approval: s.pending_approval || 0,
      deletion_requested: s.deletion_requested || 0, deleted: s.deleted || 0,
      mfa_enabled: Number(mfa.find(x => x.m)?.n || 0), mfa_disabled: Number(mfa.find(x => !x.m)?.n || 0), active_sessions: Number(sess[0].n),
      failed_logins_24h: Number(fails[0].failed || 0), suspicious_24h: Number(fails[0].suspicious || 0), recent_admin_actions: recent };
  });

  // ---------------------------------------------------------------- users
  const SORTS: Record<string, string> = { name: "u.full_name", email: "u.email", created: "u.created_at", last_login: "u.last_login_at", status: "u.status", role: "u.iam_role" };
  function userFilter(url: URL): [string, unknown[]] {
    const w: string[] = ["u.status <> 'unclaimed'"], a: unknown[] = [];  // unclaimed = ISM data kept, no login yet
    const q = (url.searchParams.get("q") || "").trim().toLowerCase().slice(0, 100);
    if (q) { w.push("(lower(u.full_name) LIKE ? OR u.email LIKE ? OR lower(u.user_code) LIKE ? OR u.mobile LIKE ?)"); a.push(...Array(4).fill(`%${q}%`)); }
    for (const [p, col] of [["status", "u.status"], ["role", "u.iam_role"], ["country", "u.country"]] as const) {
      const v = url.searchParams.get(p); if (v) { w.push(`${col} = ?`); a.push(v); }
    }
    const mfa = url.searchParams.get("mfa"); if (mfa === "on" || mfa === "off") w.push(`u.mfa_enabled = ${mfa === "on" ? 1 : 0}`);
    return [w.join(" AND "), a];
  }
  const userRowOut = (u: Row) => ({ ...userOut(u), failed_logins: Number(u.failed_logins || 0), active_sessions: Number(u.n_sessions || 0) });
  const LIST_SQL = `SELECT u.*, r.permissions AS r_perms, r.rank AS r_rank,
      (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.kind = 'full' AND s.expires_at > ?) AS n_sessions
    FROM users u LEFT JOIN roles r ON r.key = u.iam_role`;

  r.get("/api/iam/users", async ({ req, url }) => {
    await can(req, "manage_users");
    const [w, a] = userFilter(url);
    const sort = SORTS[url.searchParams.get("sort") || "name"] || "u.full_name";
    const dir = url.searchParams.get("dir") === "desc" ? "DESC" : "ASC";
    const size = Math.min(Math.max(Number(url.searchParams.get("page_size")) || 25, 1), 100);
    const page = Math.max(Number(url.searchParams.get("page")) || 1, 1);
    const [rows, cnt] = await db.many([
      ["users", `${LIST_SQL} WHERE ${w} ORDER BY ${sort} ${dir}, u.id LIMIT ? OFFSET ?`, now().toISOString(), ...a, size, (page - 1) * size],
      [null, `SELECT count(*) AS n FROM users u WHERE ${w}`, ...a]]);
    return { items: rows.map(userRowOut), total: Number(cnt[0].n), page, page_size: size };
  });

  r.get("/api/iam/users/export.csv", async ({ req, url }) => {
    const actor = await currentUser(db, req);
    if (!hasPerm(actor, "manage_users") || !hasPerm(actor, "export")) throw new HttpError(403, "You do not have permission to export users");
    const [w, a] = userFilter(url);
    const rows = await db.all("users", `${LIST_SQL} WHERE ${w} ORDER BY u.full_name LIMIT 5000`, now().toISOString(), ...a);
    const esc = (v: unknown) => { let s = v == null ? "" : String(v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const cols = ["user_code", "first_name", "last_name", "email", "mobile", "country", "iam_role", "status", "mfa_enabled", "created_at", "last_login_at", "last_activity_at", "failed_logins", "active_sessions"];
    const csv = [cols.join(","), ...rows.map(userRowOut).map((u: Row) => cols.map(c => esc(u[c])).join(","))].join("\n");
    await audit(db, actor.id, "users_exported", "user", null, { rows: rows.length, filters: Object.fromEntries(url.searchParams) });
    return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="leadlens-users.csv"', "Cache-Control": "no-store" } });
  });

  r.post("/api/iam/users", async ({ req, env }) => {
    const actor = await can(req, "manage_users");
    const body = await readJson(req);
    const { v } = new V(body).str("first_name", { req: true, min: 1, max: 80, pattern: NAME_RE }).str("last_name", { req: true, min: 1, max: 80, pattern: NAME_RE })
      .str("email", { req: true, max: 254, pattern: EMAIL_RE }).str("mobile", { max: 20, pattern: /^(\+?[0-9 ()-]{6,20})?$/ }).str("country", { max: 60 })
      .str("iam_role", { def: "standard" }).str("sf_user_name", { max: 255 }).done();
    const email = v.email.trim().toLowerCase();
    checkEmailDomain(await getConfig(db), email);
    if (await db.scalar("SELECT id FROM users WHERE email = ?", email)) throw new HttpError(409, "A user with this email already exists");
    const role = await db.first("roles", "SELECT * FROM roles WHERE key = ?", v.iam_role || "standard");
    if (!role || role.key === "super_admin") throw new HttpError(422, "Unknown role");
    if (Number(role.rank) >= roleRank(actor)) throw new HttpError(403, "You can only assign roles lower than your own");
    const u = await db.insert("users", { email, first_name: v.first_name.trim(), last_name: v.last_name.trim(), full_name: fullName(v.first_name.trim(), v.last_name.trim()),
      mobile: v.mobile?.trim() || null, country: v.country?.trim() || null, role: "ism", iam_role: role.key, password_hash: "!", is_active: false,
      status: "pending_verification", user_code: newUserCode(), sf_user_name: (v.sf_user_name || "").trim() || null });
    await db.insert("status_history", { user_id: u.id, new_status: "pending_verification", reason: "created by administrator", actor_id: actor.id });
    const token = await issueToken(db, u.id, "invite", 7 * 24 * 60);
    await sendEmail(db, env, email, "You're invited to LeadLens", `Hi ${u.first_name},\n\n${actor.full_name} created a LeadLens account for you (User ID ${u.user_code}).\n`
      + `Set your password here (this also confirms your email):\n${appUrl(env, req)}/reset-password?token=${token}&invite=1\n\nThe link expires in 7 days.`, "invite");
    await audit(db, actor.id, "user_created", "user", u.id, { email, iam_role: role.key });
    return userOut(u);
  }, 201);

  r.get("/api/iam/users/{uid}", async ({ req, params }) => {
    const actor = await can(req, "manage_users");
    const u = await loadUser(db, "u.id = ?", intParam(params.uid, "uid"));
    if (!u) throw new HttpError(404, "User not found");
    const t = now().toISOString();
    const [sess, devs, hist, sh, notes, aud, dels] = await db.many([
      [null, "SELECT * FROM sessions WHERE user_id = ? AND kind = 'full' AND expires_at > ? ORDER BY last_seen_at DESC", u.id, t],
      [null, "SELECT id, device, ip, location, created_at, last_used_at, expires_at FROM trusted_devices WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?", u.id, t],
      [null, "SELECT event, severity, ip, device, location, new_device, at FROM login_history WHERE user_id = ? ORDER BY at DESC LIMIT 50", u.id],
      [null, "SELECT h.old_status, h.new_status, h.reason, h.at, a.full_name AS actor FROM status_history h LEFT JOIN users a ON a.id = h.actor_id WHERE h.user_id = ? ORDER BY h.at DESC LIMIT 50", u.id],
      [null, "SELECT n.id, n.note, n.at, a.full_name AS author FROM admin_notes n JOIN users a ON a.id = n.author_id WHERE n.user_id = ? ORDER BY n.at DESC", u.id],
      [null, "SELECT a.at, a.action, a.status, a.reason, a.details, u.full_name AS actor FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id WHERE a.target_user_id = ? ORDER BY a.at DESC LIMIT 50", u.id],
      [null, "SELECT * FROM deletion_requests WHERE user_id = ? ORDER BY created_at DESC", u.id]]);
    return { user: { ...userOut(u), failed_logins: Number(u.failed_logins || 0), registered_ip: u.registered_ip, locked_until: iso(u.locked_until),
      deleted_at: iso(u.deleted_at), purge_after: iso(u.purge_after), extra_permissions: u.extra_permissions || [] },
      sessions: sess.map(s => sessionOut(s)), trusted_devices: devs, login_history: hist, status_history: sh, notes,
      audit: aud.map(a => ({ ...a, details: JSON.parse(a.details || "{}") })), deletion_requests: dels,
      can_manage: u.id !== actor.id && !isAdmin(u) && roleRank(u) < roleRank(actor) };
  });

  r.patch("/api/iam/users/{uid}", async ({ req, params, env }) => {
    const actor = await can(req, "manage_users");
    const body = await readJson(req);
    const u = await target(actor, params.uid, { self: true });
    const reason = reasonOf(body);
    const { set } = new V(body).str("first_name", { min: 1, max: 80, pattern: NAME_RE }).str("last_name", { min: 1, max: 80, pattern: NAME_RE })
      .str("email", { max: 254, pattern: EMAIL_RE }).str("mobile", { max: 20, pattern: /^(\+?[0-9 ()-]{6,20})?$/ }).str("country", { max: 60 })
      .str("sf_user_name", { max: 255 }).dt("account_expires_at").str("reason").done();
    const upd: Row = {};
    for (const k of ["first_name", "last_name"]) if (k in set) upd[k] = String(set[k]).trim();
    for (const k of ["mobile", "country", "sf_user_name"]) if (k in set) upd[k] = (set[k] || "").trim() || null;
    if ("account_expires_at" in set) upd.account_expires_at = set.account_expires_at;
    if (upd.first_name || upd.last_name) upd.full_name = fullName(upd.first_name ?? u.first_name, upd.last_name ?? u.last_name);
    const before = Object.fromEntries(Object.keys(upd).map(k => [k, u[k] instanceof Date ? iso(u[k]) : u[k]]));
    await db.update("users", u, upd);
    if (set.email && set.email.trim().toLowerCase() !== u.email) {  // the new address must be verified before it applies
      const email = set.email.trim().toLowerCase();
      if (await db.scalar("SELECT id FROM users WHERE email = ?", email)) throw new HttpError(409, "A user with this email already exists");
      const token = await issueToken(db, u.id, "email_change", 24 * 60, email);
      await db.update("users", u, { pending_email: email });
      await sendEmail(db, env, email, "Confirm your LeadLens email", `An administrator changed your LeadLens email to this address. Confirm it:\n${appUrl(env, req)}/verify-email?token=${token}`, "email_change");
      await notify(db, env, u, "security_email_change", `An administrator requested a change of your email to ${email}.`);
    }
    await audit(db, actor.id, "user_updated", "user", u.id, { before, after: upd, email_change: set.email || undefined }, null, { reason });
    return userOut(u);
  });

  const ACTIONS: Record<string, { to: string; from?: string[]; perm?: string }> = {
    approve: { to: "active", from: ["pending_approval"] },
    activate: { to: "active", from: ["deactivated", "pending_approval", "locked"] },
    unlock: { to: "active", from: ["locked"] },
    unblock: { to: "active", from: ["blocked"] },
    reinstate: { to: "active", from: ["suspended"] },
    block: { to: "blocked" },
    suspend: { to: "suspended" },
    deactivate: { to: "deactivated" },
    reject: { to: "deactivated", from: ["pending_approval", "pending_verification"] },
  };
  r.post("/api/iam/users/{uid}/status", async ({ req, params, env }) => {
    const actor = await can(req, "manage_users");
    const body = await readJson(req);
    const u = await target(actor, params.uid);
    const reason = reasonOf(body);
    const act = ACTIONS[String(body?.action)];
    if (!act) throw new HttpError(422, "Unknown action");
    if (act.from && !act.from.includes(u.status)) throw new HttpError(409, `Cannot ${body.action} an account that is ${u.status.replace(/_/g, " ")}`);
    if (["deleted", "deletion_requested"].includes(u.status)) throw new HttpError(409, "Use the deletion controls for this account");
    if (act.to === "active" && u.status === "pending_verification") throw new HttpError(409, "The user must verify their email first");
    const old = u.status;
    await setStatus(db, u, act.to, actor.id, reason);
    if (act.to === "active") await db.update("users", u, { failed_logins: 0, locked_until: null });
    else await db.exec("UPDATE trusted_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", now().toISOString(), u.id);
    await audit(db, actor.id, `user_${body.action}`, "user", u.id, { from: old, to: act.to }, null, { reason });
    await notify(db, env, u, "security_status", act.to === "active" ? "Your LeadLens account is active." : `Your LeadLens account was ${act.to.replace(/_/g, " ")}. Contact your administrator if you have questions.`);
    return userOut(u);
  });

  r.post("/api/iam/users/{uid}/password-reset", async ({ req, params, env }) => {
    const actor = await can(req, "manage_users");
    const body = await readJson(req);
    const u = await target(actor, params.uid);
    const reason = reasonOf(body);
    if (body.force_change === true) { await db.update("users", u, { must_change_password: true }); }
    if (body.send_link !== false) {
      const token = await issueToken(db, u.id, "reset_password", 24 * 60);
      await sendEmail(db, env, u.email, "Reset your LeadLens password", `Your administrator asked you to set a new password:\n${appUrl(env, req)}/reset-password?token=${token}\n\nExpires in 24 hours.`, "admin_reset");
    }
    if (body.revoke_sessions === true) await revokeAllSessions(db, u.id);
    await audit(db, actor.id, body.force_change ? "password_change_forced" : "password_reset_sent", "user", u.id, { link: body.send_link !== false, revoke: !!body.revoke_sessions }, null, { reason });
    return { ok: true };
  });

  r.post("/api/iam/users/{uid}/mfa-reset", async ({ req, params, env }) => {
    const actor = await can(req, "manage_security", "manage_users");
    requireRecentAuth(actor);
    const body = await readJson(req);
    const u = await target(actor, params.uid);
    const reason = reasonOf(body);
    if (body.identity_verified !== true) throw new HttpError(422, "Confirm that you verified the person's identity");
    for (const t of ["mfa_authenticators", "recovery_codes"]) await db.exec(`DELETE FROM ${t} WHERE user_id = ?`, u.id);
    await db.exec("UPDATE trusted_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", now().toISOString(), u.id);
    await db.update("users", u, { mfa_enabled: false });
    await revokeAllSessions(db, u.id);
    await audit(db, actor.id, "mfa_reset", "user", u.id, { identity_verified: true }, null, { reason });
    await notify(db, env, u, "security_mfa", "An administrator reset two-step sign-in on your account. Set up your authenticator app at your next sign-in.");
    return { ok: true };
  });

  r.post("/api/iam/users/{uid}/sessions/revoke", async ({ req, params, env }) => {
    const actor = await can(req, "manage_users", "manage_security");
    const body = await readJson(req);
    const u = await target(actor, params.uid);
    const reason = reasonOf(body);
    if (body.sid) await db.exec("DELETE FROM sessions WHERE user_id = ? AND sid = ?", u.id, String(body.sid));
    else await revokeAllSessions(db, u.id);
    if (body.devices === true) await db.exec("UPDATE trusted_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", now().toISOString(), u.id);
    await audit(db, actor.id, body.sid ? "session_revoked" : "sessions_revoked_all", "user", u.id, { devices: !!body.devices }, null, { reason });
    await notify(db, env, u, "security_sessions", body.sid ? "An administrator signed out one of your sessions." : "An administrator signed you out on all devices.");
    return { ok: true };
  });

  r.post("/api/iam/users/{uid}/role", async ({ req, params, env }) => {
    const actor = await can(req, "manage_users");
    requireRecentAuth(actor);
    const body = await readJson(req);
    const u = await target(actor, params.uid);
    const reason = reasonOf(body);
    const role = await db.first("roles", "SELECT * FROM roles WHERE key = ?", String(body.iam_role || u.iam_role));
    if (!role || role.key === "super_admin") throw new HttpError(422, "Unknown role");
    if (Number(role.rank) >= roleRank(actor)) throw new HttpError(403, "You can only assign roles lower than your own");
    const extra: string[] = Array.isArray(body.extra_permissions) ? [...new Set(body.extra_permissions.map(String))] as string[] : (u.extra_permissions || []);
    const mine = permsOf(actor);
    for (const p of extra) {
      if (!(PERMISSIONS as readonly string[]).includes(p)) throw new HttpError(422, `Unknown permission ${p}`);
      if (!mine.has(p)) throw new HttpError(403, "You cannot grant a permission you do not have");
    }
    const rolePerms: string[] = role.permissions || [];
    if ((ADMIN_PERMS as string[]).some(p => rolePerms.includes(p) || extra.includes(p)) && !isAdmin(actor))
      throw new HttpError(403, "Only the Super Admin can grant administrative privileges");
    const before = { iam_role: u.iam_role, extra_permissions: u.extra_permissions };
    await db.update("users", u, { iam_role: role.key, extra_permissions: extra });
    await revokeAllSessions(db, u.id);  // new privileges apply from a fresh sign-in
    await audit(db, actor.id, "role_changed", "user", u.id, { before, after: { iam_role: role.key, extra_permissions: extra } }, null, { reason });
    await notify(db, env, u, "security_role", `Your LeadLens role is now ${role.name}${extra.length ? ` (+ ${extra.join(", ")})` : ""}.`);
    return userOut({ ...u, r_perms: role.permissions, r_rank: role.rank });
  });

  r.post("/api/iam/users/{uid}/notes", async ({ req, params }) => {
    const actor = await can(req, "manage_users");
    const u = await loadUser(db, "u.id = ?", intParam(params.uid, "uid"));
    if (!u) throw new HttpError(404, "User not found");
    const { v } = new V(await readJson(req)).str("note", { req: true, min: 1, max: 2000 }).done();
    await db.insert("admin_notes", { user_id: u.id, author_id: actor.id, note: v.note });
    await audit(db, actor.id, "admin_note_added", "user", u.id);
    return { ok: true };
  });

  r.post("/api/iam/users/{uid}/delete", async ({ req, params, env }) => {
    const actor = await can(req, "manage_users");
    if (!hasPerm(actor, "delete")) throw new HttpError(403, "You do not have permission to delete accounts");
    requireRecentAuth(actor);
    const body = await readJson(req);
    const u = await target(actor, params.uid);
    const reason = reasonOf(body);
    if (u.status === "deleted") throw new HttpError(409, "Already deleted");
    const days = Number((await getConfig(db)).iam_deletion_grace_days || 30);
    const purge = new Date(Date.now() + days * 86_400_000);
    await setStatus(db, u, "deleted", actor.id, reason);
    await db.update("users", u, { deleted_at: now(), purge_after: purge });
    await db.exec("UPDATE trusted_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", now().toISOString(), u.id);
    await db.exec("UPDATE deletion_requests SET status = 'approved', decided_by_id = ?, decided_at = ?, purge_after = ? WHERE user_id = ? AND status = 'pending'",
      actor.id, now().toISOString(), purge.toISOString(), u.id);
    await audit(db, actor.id, "user_soft_deleted", "user", u.id, { purge_after: purge.toISOString() }, null, { reason });
    await notify(db, env, u, "security_deletion", `Your LeadLens account was deleted. It can be restored until ${purge.toDateString()}.`);
    return userOut(u);
  });

  r.post("/api/iam/users/{uid}/restore", async ({ req, params, env }) => {
    const actor = await can(req, "manage_users");
    requireRecentAuth(actor);
    const body = await readJson(req);
    const u = await target(actor, params.uid);
    const reason = reasonOf(body);
    if (!["deleted", "deletion_requested"].includes(u.status) || (u.status === "deleted" && !u.purge_after)) throw new HttpError(409, "This account cannot be restored");
    await setStatus(db, u, "active", actor.id, reason);
    await db.update("users", u, { deleted_at: null, purge_after: null });
    await db.exec("UPDATE deletion_requests SET status = 'restored', decided_by_id = ?, decided_at = ? WHERE user_id = ? AND status IN ('pending','approved')", actor.id, now().toISOString(), u.id);
    await audit(db, actor.id, "user_restored", "user", u.id, undefined, null, { reason });
    await notify(db, env, u, "security_status", "Your LeadLens account was restored.");
    return userOut(u);
  });

  r.get("/api/iam/deletion-requests", async ({ req }) => {
    await can(req, "manage_users");
    return db.raw(`SELECT d.*, u.full_name, u.user_code, u.email, u.status AS user_status FROM deletion_requests d JOIN users u ON u.id = d.user_id
      ORDER BY d.status = 'pending' DESC, d.created_at DESC LIMIT 200`);
  });

  r.post("/api/iam/purge", async ({ req }) => {
    const actor = await can(req, "manage_users");
    if (!hasPerm(actor, "delete")) throw new HttpError(403, "You do not have permission for this action");
    return { purged: await purgeDeleted(db) };
  });

  // ---------------------------------------------------------------- roles
  r.get("/api/iam/roles", async ({ req }) => {
    await can(req, "manage_users", "manage_roles");
    const [roles, counts] = await db.many([[null, "SELECT * FROM roles ORDER BY rank DESC"], [null, "SELECT iam_role, count(*) AS n FROM users WHERE status <> 'deleted' GROUP BY iam_role"]]);
    const c = Object.fromEntries(counts.map(x => [x.iam_role, Number(x.n)]));
    return { permissions: PERMISSIONS, roles: roles.map(x => ({ ...x, permissions: JSON.parse(x.permissions), is_system: !!x.is_system, users: c[x.key] || 0 })) };
  });
  r.post("/api/iam/roles", async ({ req }) => {
    const actor = await can(req, "manage_roles");
    requireRecentAuth(actor);
    const body = await readJson(req);
    const { v } = new V(body).str("key", { req: true, pattern: /^[a-z][a-z0-9_]{2,31}$/ }).str("name", { req: true, min: 2, max: 60, pattern: NAME_RE })
      .str("description", { max: 300 }).int("rank", { req: true, ge: 1, le: 99 }).done();
    const perms: string[] = Array.isArray(body.permissions) ? [...new Set(body.permissions.map(String))] as string[] : [];
    const existing = await db.first("roles", "SELECT * FROM roles WHERE key = ?", v.key);
    if (existing?.is_system) throw new HttpError(403, "Built-in roles cannot be changed");
    const mine = permsOf(actor);
    for (const p of perms) {
      if (!(PERMISSIONS as readonly string[]).includes(p)) throw new HttpError(422, `Unknown permission ${p}`);
      if (!mine.has(p)) throw new HttpError(403, "You cannot grant a permission you do not have");
    }
    if (v.rank >= roleRank(actor)) throw new HttpError(403, "A role must rank below your own");
    await db.exec(`INSERT INTO roles (key, name, description, permissions, rank, is_system, created_at) VALUES (?,?,?,?,?,0,?)
      ON CONFLICT(key) DO UPDATE SET name = excluded.name, description = excluded.description, permissions = excluded.permissions, rank = excluded.rank`,
      v.key, v.name, v.description || null, JSON.stringify(perms), v.rank, now().toISOString());
    if (existing) await db.exec("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE iam_role = ?)", v.key);
    await audit(db, actor.id, existing ? "role_updated" : "role_created", "role", v.key, { before: existing ? { permissions: existing.permissions, rank: existing.rank } : null, after: { permissions: perms, rank: v.rank } });
    return { ok: true };
  }, 201);
  r.post("/api/iam/roles/{key}/delete", async ({ req, params }) => {
    const actor = await can(req, "manage_roles");
    requireRecentAuth(actor);
    const role = await db.first("roles", "SELECT * FROM roles WHERE key = ?", params.key);
    if (!role) throw new HttpError(404, "Role not found");
    if (role.is_system) throw new HttpError(403, "Built-in roles cannot be deleted");
    if (Number(await db.scalar("SELECT count(*) FROM users WHERE iam_role = ?", role.key))) throw new HttpError(409, "Move the users to another role first");
    await db.exec("DELETE FROM roles WHERE key = ?", role.key);
    await audit(db, actor.id, "role_deleted", "role", role.key);
    return { ok: true };
  });

  // ---------------------------------------------------------------- audit log (read-only; DB triggers forbid edits)
  r.get("/api/iam/audit", async ({ req, url, env }) => {
    await can(req, "manage_security");
    const w: string[] = ["1=1"], a: unknown[] = [];
    const p = (k: string) => url.searchParams.get(k);
    if (p("from")) { w.push("a.at >= ?"); a.push(p("from")); }
    if (p("to")) { w.push("a.at <= ?"); a.push(p("to") + "T23:59:59.999Z"); }
    if (p("action")) { w.push("a.action LIKE ?"); a.push(`%${p("action")}%`); }
    if (p("status")) { w.push("a.status = ?"); a.push(p("status")); }
    if (p("user")) { w.push("(a.actor_id = ? OR a.target_user_id = ?)"); a.push(Number(p("user")) || 0, Number(p("user")) || 0); }
    const size = Math.min(Number(p("page_size")) || 100, 500), page = Math.max(Number(p("page")) || 1, 1);
    const [rows, cnt] = await db.many([
      [null, `SELECT a.*, u.full_name AS actor, t.full_name AS target FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id LEFT JOIN users t ON t.id = a.target_user_id
              WHERE ${w.join(" AND ")} ORDER BY a.at DESC, a.id DESC LIMIT ? OFFSET ?`, ...a, size, (page - 1) * size],
      [null, `SELECT count(*) AS n FROM audit_logs a WHERE ${w.join(" AND ")}`, ...a]]);
    const out: Row[] = [];
    for (const x of rows) {
      const details = JSON.parse(x.details || "{}");
      let integrity: "verified" | "tampered" | "unsigned" = "unsigned";
      if (x.sig) { try { integrity = timingSafeEq(await hmac(env, auditPayload({ ...x, details })), x.sig) ? "verified" : "tampered"; } catch { integrity = "unsigned"; } }
      out.push({ id: x.id, at: x.at, actor: x.actor, target: x.target, target_user_id: x.target_user_id, action: x.action, entity: x.entity, entity_id: x.entity_id,
        status: x.status, reason: x.reason, details, ip: x.ip, user_agent: x.user_agent, integrity });
    }
    return { items: out, total: Number(cnt[0].n), page, page_size: size };
  });

  // ---------------------------------------------------------------- security command centre
  r.get("/api/iam/security", async ({ req, url }) => {
    await can(req, "manage_security");
    const p = (k: string) => url.searchParams.get(k);
    const from = p("from") || new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10);
    const to = (p("to") || new Date().toISOString().slice(0, 10)) + "T23:59:59.999Z";
    const w: string[] = ["h.at >= ?", "h.at <= ?"], a: unknown[] = [from, to];
    if (p("severity")) { w.push("h.severity = ?"); a.push(p("severity")); }
    if (p("event")) { w.push("h.event = ?"); a.push(p("event")); }
    if (p("user")) { w.push("h.user_id = ?"); a.push(Number(p("user")) || 0); }
    const t = now().toISOString();
    const [trend, events, locked, mfa, sess, devices, admin, pending, dels] = await db.many([
      [null, `SELECT substr(h.at, 1, 10) AS day, sum(h.event = 'login_success') AS success, sum(h.event = 'login_failed') AS failed,
              sum(h.event = 'mfa_failed') AS mfa_failed, sum(h.severity IN ('warn','high')) AS suspicious FROM login_history h WHERE ${w.join(" AND ")} GROUP BY day ORDER BY day`, ...a],
      [null, `SELECT h.*, u.full_name, u.user_code FROM login_history h LEFT JOIN users u ON u.id = h.user_id WHERE ${w.join(" AND ")} ORDER BY h.at DESC LIMIT 200`, ...a],
      [null, "SELECT id, full_name, user_code, locked_until, failed_logins FROM users WHERE status = 'locked' ORDER BY locked_until DESC"],
      [null, `SELECT sum(mfa_enabled) AS on_, count(*) AS total, sum(CASE WHEN mfa_enabled = 0 AND (role = 'admin' OR iam_role IN (SELECT key FROM roles WHERE permissions LIKE '%manage_%')) THEN 1 ELSE 0 END) AS admins_without
              FROM users WHERE status NOT IN ('deleted')`],
      [null, "SELECT s.sid, s.device, s.ip, s.location, s.created_at, s.last_seen_at, u.full_name, u.user_code FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.kind = 'full' AND s.expires_at > ? ORDER BY s.last_seen_at DESC LIMIT 200", t],
      [null, "SELECT h.at, h.device, h.location, h.ip, u.full_name, u.user_code FROM login_history h JOIN users u ON u.id = h.user_id WHERE h.new_device = 1 AND h.at >= ? ORDER BY h.at DESC LIMIT 50", from],
      [null, `SELECT a.at, a.action, a.status, a.reason, u.full_name AS actor, t.full_name AS target FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id LEFT JOIN users t ON t.id = a.target_user_id
              WHERE a.actor_id IS NOT NULL AND a.actor_id IS NOT a.target_user_id AND a.at >= ? ORDER BY a.at DESC LIMIT 50`, from],
      [null, "SELECT id, full_name, user_code, email, created_at, country FROM users WHERE status = 'pending_approval' ORDER BY created_at"],
      [null, "SELECT d.id, d.created_at, d.reason, u.full_name, u.user_code, u.id AS user_id FROM deletion_requests d JOIN users u ON u.id = d.user_id WHERE d.status = 'pending'"]]);
    const alerts = events.filter(e => e.severity === "high" || e.severity === "warn").slice(0, 30)
      .map(e => ({ at: e.at, severity: e.severity, message: `${e.event.replace(/_/g, " ")}${e.full_name ? ` · ${e.full_name}` : e.identifier ? ` · ${e.identifier}` : ""}${e.ip ? ` · ${e.ip}` : ""}` }));
    if (Number(mfa[0].admins_without)) alerts.unshift({ at: t, severity: "high", message: `${mfa[0].admins_without} administrator account(s) without an authenticator (they must set one up at next sign-in)` });
    return { range: { from, to: to.slice(0, 10) }, trend, events, alerts, locked, active_sessions: sess, new_devices: devices, admin_actions: admin,
      pending_approvals: pending, deletion_requests: dels,
      mfa: { enabled: Number(mfa[0].on_ || 0), total: Number(mfa[0].total || 0), admins_without: Number(mfa[0].admins_without || 0) } };
  });

  // ---------------------------------------------------------------- email outbox (only when no email provider is set)
  r.get("/api/iam/outbox", async ({ req }) => {
    const actor = await currentUser(db, req);
    if (!isAdmin(actor)) throw new HttpError(403, "Super Admin only");
    return db.raw("SELECT id, to_email, subject, body, purpose, created_at, sent_at, provider_status FROM email_outbox ORDER BY id DESC LIMIT 200");
  });
  r.post("/api/iam/outbox/{oid}/sent", async ({ req, params }) => {
    const actor = await currentUser(db, req);
    if (!isAdmin(actor)) throw new HttpError(403, "Super Admin only");
    await db.exec("UPDATE email_outbox SET sent_at = ?, body = '(forwarded by admin)' WHERE id = ?", now().toISOString(), intParam(params.oid, "oid"));
    await audit(db, actor.id, "outbox_forwarded", "email_outbox", params.oid);
    return { ok: true };
  });
}
