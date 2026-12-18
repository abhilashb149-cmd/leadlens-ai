// Test-only endpoints, mounted ONLY when the LEADLENS_TEST_MODE binding is "1" (local `wrangler pages dev`).
// They let the backend pytest suite run unchanged against this API (see backend/tests/conftest.py).
import { hashPassword } from "../auth";
import { Db } from "../db";
import { Router, readJson } from "../http";
import { scanTatBreaches } from "../services/leads";
import { getConfig } from "../config";

export function testRoutes(r: Router, db: Db) {
  r.post("/api/__test__/reset", async ({ req }) => {
    const body = await readJson(req);
    const tables = (await db.raw("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")).map(t => t.name);
    await db.d1.batch([db.d1.prepare("PRAGMA defer_foreign_keys = ON"), ...tables.map(t => db.d1.prepare(`DELETE FROM "${t}"`))]);
    for (const u of body.users || []) {
      await db.insert("users", { email: u.email, full_name: u.full_name, role: u.role, sf_user_name: u.sf_user_name ?? null,
        password_hash: await hashPassword(u.password, 1) });
    }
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
