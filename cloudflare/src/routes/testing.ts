// Test-only endpoints, mounted ONLY when the LEADLENS_TEST_MODE binding is "1" (local `wrangler pages dev`).
// They let the backend pytest suite run unchanged against this API (see backend/tests/conftest.py).
import { hashPassword } from "../auth";
import { Db } from "../db";
import { Router, readJson } from "../http";
import { scanTatBreaches } from "../services/leads";
import { getConfig, setConfig } from "../config";
import { newUserCode } from "./iam_auth";

const AUDIT_TRIGGERS = [
  "audit_logs_no_update BEFORE UPDATE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END",
  "audit_logs_no_delete BEFORE DELETE ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END"];

export function testRoutes(r: Router, db: Db) {
  r.post("/api/__test__/reset", async ({ req }) => {
    const body = await readJson(req);
    const tables = (await db.raw("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")).map(t => t.name);
    await db.d1.batch([db.d1.prepare("PRAGMA defer_foreign_keys = ON"), ...AUDIT_TRIGGERS.map(t => db.d1.prepare(`DROP TRIGGER IF EXISTS ${t.split(" ")[0]}`)),
      ...tables.filter(t => t !== "roles").map(t => db.d1.prepare(`DELETE FROM "${t}"`)),
      ...AUDIT_TRIGGERS.map(t => db.d1.prepare(`CREATE TRIGGER IF NOT EXISTS ${t}`))]);
    for (const u of body.users || []) {
      const [first, ...rest] = String(u.full_name).split(" ");
      await db.insert("users", { email: u.email, full_name: u.full_name, role: u.role, sf_user_name: u.sf_user_name ?? null,
        password_hash: await hashPassword(u.password, 1), user_code: u.user_code || newUserCode(), first_name: first, last_name: rest.join(" ") || null,
        status: "active", iam_role: u.iam_role || (u.role === "admin" ? "super_admin" : "standard"), email_verified_at: new Date() });
    }
    // The legacy suite signs in with a password only; IAM tests pass enforce_mfa: true.
    await setConfig(db, "iam_test_skip_mfa", body.enforce_mfa !== true, null as any);
    await setConfig(db, "iam_allowed_email_domains", [], null as any);  // tests use @ll.test; domain tests set it back
    for (const [k, val] of Object.entries(body.config || {})) await setConfig(db, k, val, null as any);
    return { ok: true };
  });
  // Raw SQL for DB-level assertions in tests (e.g. the single-Admin unique index).
  r.post("/api/__test__/sql", async ({ req }) => {
    const { sql, args } = await readJson(req);
    try { return { ok: true, rows: await db.raw(sql, ...(args || [])) }; }
    catch (e) { return { ok: false, error: String((e as Error).message) }; }
  });
  r.post("/api/__test__/scan-tat", async () => ({ count: await scanTatBreaches(db, await getConfig(db)) }));
}
