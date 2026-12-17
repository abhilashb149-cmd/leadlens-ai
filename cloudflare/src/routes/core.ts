// Auth, users, notifications, admin config/audit/jobs/integrations, URL tool, health.
// Mirror of backend/app/routers/core.py.
import { audit, createSession, currentUser, endSession, bearer, hashPassword, requireAdmin, verifyPassword } from "../auth";
import { DEFAULTS, getConfig, setConfig } from "../config";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { SalesforceUrlError, normalise, validateHost } from "../sfurl";
import { scanTatBreaches } from "../services/leads";
import { refreshPromiseStatus } from "../services/followups";

const MAX_FAILS = 5, WINDOW = 900;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const userOut = (u: Row) => ({ id: u.id, email: u.email, full_name: u.full_name, role: u.role, is_active: !!u.is_active,
  sf_user_name: u.sf_user_name ?? null, last_login_at: iso(u.last_login_at), must_change_password: !!u.must_change_password });

export function coreRoutes(r: Router, db: Db) {
  r.get("/api/health", async () => ({ status: "ok", time: now().toISOString() }));

  r.post("/api/auth/login", async ({ req, env, ip }) => {
    const { v } = new V(await readJson(req)).str("email", { req: true, max: 255 }).str("password", { req: true, max: 200 }).done();
    const key = v.email.trim().toLowerCase();
    const t = Date.now() / 1000;
    await db.exec("DELETE FROM login_failures WHERE at < ?", t - WINDOW);
    if (Number(await db.scalar("SELECT count(*) FROM login_failures WHERE email = ? AND at >= ?", key, t - WINDOW)) >= MAX_FAILS)
      throw new HttpError(429, "Too many failed attempts; try again later");
    const user = await db.first("users", "SELECT * FROM users WHERE email = ?", key);
    if (!user || !user.is_active || !(await verifyPassword(v.password, user.password_hash))) {
      await db.exec("INSERT INTO login_failures (email, at) VALUES (?, ?)", key, t);
      await audit(db, user ? user.id : null, "login_failed", "user", key, undefined, ip);
      await db.commit();  // keep the failure record although the request fails
      throw new HttpError(401, "Invalid email or password");
    }
    await db.exec("DELETE FROM login_failures WHERE email = ?", key);
    await db.update("users", user, { last_login_at: now() });
    await audit(db, user.id, "login", "user", user.id, undefined, ip);
    return { access_token: await createSession(db, env, user.id), token_type: "bearer", user: userOut(user) };
  });

  r.post("/api/auth/logout", async ({ req }) => {
    const t = bearer(req);
    if (t) await endSession(db, t);
    return { ok: true };
  });

  r.get("/api/auth/me", async ({ req }) => userOut(await currentUser(db, req)));

  r.post("/api/auth/change-password", async ({ req }) => {
    const user = await currentUser(db, req);
    const { v } = new V(await readJson(req)).str("current_password", { req: true }).str("new_password", { req: true, min: 10, max: 200 }).done();
    if (!(await verifyPassword(v.current_password, user.password_hash))) throw new HttpError(400, "Current password is incorrect");
    if (v.new_password === v.current_password) throw new HttpError(400, "Choose a new password that differs from the current one");
    await db.update("users", user, { password_hash: await hashPassword(v.new_password), must_change_password: false });
    await audit(db, user.id, "password_changed", "user", user.id);
    return { ok: true };
  });

  r.get("/api/users", async ({ req }) => {
    const user = await currentUser(db, req);
    if (user.role !== "admin") return [userOut(user)];
    return (await db.all("users", "SELECT * FROM users ORDER BY role, full_name")).map(userOut);
  });

  r.post("/api/users", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).str("email", { req: true, max: 255, pattern: EMAIL_RE })
      .str("full_name", { req: true, min: 1, max: 255 }).str("password", { req: true, min: 10, max: 200 })
      .str("sf_user_name", { max: 255 }).done();
    const email = v.email.trim().toLowerCase();
    if (await db.scalar("SELECT id FROM users WHERE email = ?", email)) throw new HttpError(409, "A user with this email already exists");
    const u = await db.insert("users", { email, full_name: v.full_name.trim(), role: "ism", password_hash: await hashPassword(v.password),
      must_change_password: true, sf_user_name: (v.sf_user_name || "").trim() || null });
    await audit(db, admin.id, "user_created", "user", u.id, { email, role: "ism" });
    return userOut(u);
  }, 201);

  r.patch("/api/users/{uid}", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const u = await db.get("users", intParam(params.uid, "uid"));
    const { set } = new V(await readJson(req)).str("full_name", { max: 255 }).str("sf_user_name", { max: 255 })
      .bool("is_active").str("password", { min: 10, max: 200 }).done();
    if (!u) throw new HttpError(404, "User not found");
    if (u.role === "admin" && set.is_active === false) throw new HttpError(400, "The Admin account cannot be deactivated");
    const changes: Row = { ...set };
    const upd: Row = {};
    if ("password" in changes) {
      upd.password_hash = await hashPassword(changes.password);
      upd.must_change_password = u.id !== admin.id;  // a temporary password issued by the Admin
      changes.password = "reset";
    }
    for (const [k, val] of Object.entries(changes)) if (k !== "password") upd[k] = val;
    await db.update("users", u, upd);
    if (set.is_active === false || "password" in set) await db.exec("DELETE FROM sessions WHERE user_id = ?", u.id);
    await audit(db, admin.id, "user_updated", "user", u.id, changes);
    return userOut(u);
  });

  r.get("/api/notifications", async ({ req }) => {
    const user = await currentUser(db, req);
    return (await db.all("notifications", "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100", user.id))
      .map(n => ({ id: n.id, lead_id: n.lead_id, kind: n.kind, message: n.message, created_at: iso(n.created_at), read: n.read_at !== null }));
  });

  r.post("/api/notifications/{nid}/read", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const n = await db.get("notifications", intParam(params.nid, "nid"));
    if (!n || n.user_id !== user.id) throw new HttpError(404, "Not found");
    await db.update("notifications", n, { read_at: now() });
    return { ok: true };
  });

  r.post("/api/tools/normalise-url", async ({ req }) => {
    await currentUser(db, req);
    const body = await readJson(req);
    const cfg = await getConfig(db);
    try {
      return { ...normalise(String(body?.url ?? "").slice(0, 2048), cfg.salesforce_host),
        note: "Normalisation only: it does not grant transcript access or bypass Salesforce login." };
    } catch (e) {
      if (e instanceof SalesforceUrlError) throw new HttpError(422, e.message);
      throw e;
    }
  });

  r.get("/api/admin/config", async ({ req }) => { await requireAdmin(db, req); return getConfig(db); });

  r.put("/api/admin/config", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).obj("values", { req: true }).done();
    const typeName = (x: unknown) => Array.isArray(x) ? "list" : x === null ? "NoneType" : typeof x === "object" ? "dict"
      : typeof x === "boolean" ? "bool" : typeof x === "number" ? (Number.isInteger(x) ? "int" : "float") : "str";
    for (let [k, val] of Object.entries(v.values as Row)) {
      if (!(k in DEFAULTS)) throw new HttpError(422, `Unknown setting ${k}`);
      const want = typeName(DEFAULTS[k]), got = typeName(val);
      if (want !== got && !(["int", "float"].includes(want) && ["int", "float"].includes(got)))
        throw new HttpError(422, `Setting ${k} must be ${want}`);
      if (k === "salesforce_host") {
        try { val = validateHost(val as string); } catch (e) { throw new HttpError(422, (e as Error).message); }
      }
      if (k === "ai_provider" && !["rule_based", "local_model"].includes(val as string))
        throw new HttpError(422, "ai_provider must be rule_based or local_model (no third-party AI)");
      await setConfig(db, k, val, admin.id);
    }
    await audit(db, admin.id, "config_updated", "app_config", null, v.values);
    return getConfig(db);
  });

  r.get("/api/admin/audit", async ({ req, url }) => {
    await requireAdmin(db, req);
    const limit = Math.min(Number(url.searchParams.get("limit") || 200), 1000);
    const action = url.searchParams.get("action");
    const rows = action
      ? await db.all("audit_logs", "SELECT * FROM audit_logs WHERE action = ? ORDER BY at DESC, id DESC LIMIT ?", action, limit)
      : await db.all("audit_logs", "SELECT * FROM audit_logs ORDER BY at DESC, id DESC LIMIT ?", limit);
    const names = Object.fromEntries((await db.raw("SELECT id, full_name FROM users")).map(u => [u.id, u.full_name]));
    return rows.map(a => ({ id: a.id, at: iso(a.at), actor: names[a.actor_id] ?? null, action: a.action, entity: a.entity,
      entity_id: a.entity_id, details: a.details, ip: a.ip }));
  });

  r.post("/api/admin/jobs/run", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const res = { tat_breaches: await scanTatBreaches(db, await getConfig(db)), promises_marked_broken: await refreshPromiseStatus(db) };
    await audit(db, admin.id, "jobs_run", "system", null, res);
    return res;
  });

  r.get("/api/admin/integrations", async ({ req }) => {
    await requireAdmin(db, req);
    const rows = await db.all("salesforce_connections", "SELECT * FROM salesforce_connections");
    return {
      connections: rows.map(c => ({ id: c.id, provider: c.provider, instance_host: c.instance_host, status: c.status, auth_type: c.auth_type,
        scopes: c.scopes, has_credentials: !!c.encrypted_credentials, notes: c.notes })),
      adapters: [
        { name: "salesforce_report_upload", status: "active", detail: "Daily CSV/XLSX uploads" },
        { name: "salesforce_api", status: "blocked_pending_approval", detail: "OAuth adapter scaffolded; requires company approval, a Connected App and least-privilege credentials. Not active." },
        { name: "dialer_api", status: "blocked_pending_approval", detail: "For transcripts held by the calling platform; requires provider access and approval." },
        { name: "browser_assisted", status: "disabled", detail: "Limited approved fallback only; never uses copied cookies or passwords." },
      ],
    };
  });
}
