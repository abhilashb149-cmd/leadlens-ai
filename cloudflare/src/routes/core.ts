// Auth, users, notifications, admin config/audit/jobs/integrations, URL tool, health.
// Mirror of backend/app/routers/core.py.
import { audit, currentUser, hashPassword, requireAdmin } from "../auth";
import { DEFAULTS, getConfig, setConfig } from "../config";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { SalesforceUrlError, normalise, validateHost } from "../sfurl";
import { scanTatBreaches } from "../services/leads";
import { refreshPromiseStatus } from "../services/followups";

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export { userOut } from "../iam/out";
import { userOut } from "../iam/out";
import { newUserCode } from "./iam_auth";

export function coreRoutes(r: Router, db: Db) {
  r.get("/api/health", async () => ({ status: "ok", time: now().toISOString() }));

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
    const [first, ...rest] = v.full_name.trim().split(/\s+/);
    const u = await db.insert("users", { email, full_name: v.full_name.trim(), role: "ism", password_hash: await hashPassword(v.password),
      must_change_password: true, sf_user_name: (v.sf_user_name || "").trim() || null, user_code: newUserCode(), first_name: first,
      last_name: rest.join(" ") || null, status: "active", iam_role: "standard", email_verified_at: now() });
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
    if ("is_active" in set) upd.status = set.is_active ? "active" : "deactivated";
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
      if (!(k in DEFAULTS) || k === "iam_test_skip_mfa") throw new HttpError(422, `Unknown setting ${k}`);
      if (k === "iam_mfa_policy" && !["admins", "all"].includes(val as string)) throw new HttpError(422, "iam_mfa_policy must be admins or all");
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
