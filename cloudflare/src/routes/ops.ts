// Phases 2, 3, 9 and 10: saved views, bulk actions with preview, allocation rules, automation rules, follow-up push
// reminders, backup download, retention policy and integration sync history.
// Nothing here deletes data. Views and rules are archived or switched off, never removed.
import { audit, currentUser, isAdmin, requireAdmin } from "../auth";
import { getConfig, setConfig } from "../config";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { pushToUser } from "../iam/webpush";
import { appUrl } from "../iam/services";
import * as svc from "../services/leads";
import { runJobs } from "../services/jobs";
import { AUTOMATION_ACTIONS, AUTOMATION_RULES, applyAllocation, planAllocation, runAutomations } from "../services/ops";

const ints = (x: unknown, max: number, field: string): number[] => {
  if (!Array.isArray(x) || !x.length || x.length > max || !x.every(n => Number.isInteger(n) && n > 0))
    throw new HttpError(422, "Validation failed", [{ field, message: `Give 1 to ${max} ids` }]);
  return [...new Set(x as number[])];
};

const ruleOut = (r: Row, names: Record<number, string>) => ({ id: r.id, name: r.name, method: r.method, match_country: r.match_country,
  match_course: r.match_course, pool: (r.pool || []).map((id: number) => ({ id, name: names[id] ?? `#${id}` })), priority: r.priority,
  active: !!r.active, created_at: iso(r.created_at), updated_at: iso(r.updated_at) });
const autoOut = (a: Row) => ({ id: a.id, name: a.name, rule: a.rule, rule_label: (AUTOMATION_RULES as Row)[a.rule], action: a.action,
  action_label: (AUTOMATION_ACTIONS as Row)[a.action], params: a.params || {}, active: !!a.active, last_run_at: iso(a.last_run_at),
  last_result: a.last_result, created_at: iso(a.created_at) });

/** Tables never included in a backup download: sign-in secrets and keys. Restore uses D1 Time Travel instead. */
const BACKUP_SKIP = /^(sqlite_|_cf_|d1_)|^(sessions|auth_tokens|mfa_authenticators|recovery_codes|trusted_devices|server_keys|push_devices|login_approvals)$/;
const BACKUP_STRIP = ["password_hash", "secret_enc", "encrypted_credentials", "token_hash", "code_hash", "push_token_hash"];

export const RETENTION_DEFAULT = { audit_log_years: 7, login_history_months: 12, transcripts_months: 24, notifications_months: 6,
  deleted_accounts_days: 30, note: "Policy only. Nothing is deleted automatically; deletions need a separate approved change." };

export function opsRoutes(r: Router, db: Db) {
  // ---------------------------------------------------------------- saved views (Phase 2)
  r.get("/api/views", async ({ req, url }) => {
    const u = await currentUser(db, req);
    const page = url.searchParams.get("page") || "leads";
    const rows = await db.all("saved_views", `SELECT v.*, u.full_name AS owner FROM saved_views v JOIN users u ON u.id = v.user_id
      WHERE v.page = ? AND v.archived_at IS NULL AND (v.user_id = ? OR v.shared = 1) ORDER BY v.name`, page, u.id);
    return rows.map(v => ({ id: v.id, name: v.name, page: v.page, filters: v.filters, shared: !!v.shared, mine: v.user_id === u.id, owner: v.owner }));
  });
  r.post("/api/views", async ({ req }) => {
    const u = await currentUser(db, req);
    const { v } = new V(await readJson(req)).str("name", { req: true, min: 1, max: 60 }).str("page", { def: "leads", max: 30 })
      .obj("filters", { req: true }).bool("shared", { def: false }).done();
    if (v.shared && !isAdmin(u)) throw new HttpError(403, "Only admins can share a view with everyone");
    const row = await db.insert("saved_views", { user_id: u.id, name: v.name, page: v.page, filters: v.filters, shared: !!v.shared });
    return { id: row.id };
  }, 201);
  r.post("/api/views/{id}/archive", async ({ req, params }) => {
    const u = await currentUser(db, req);
    const row = await db.get("saved_views", intParam(params.id));
    if (!row || (row.user_id !== u.id && !isAdmin(u))) throw new HttpError(404, "View not found");
    await db.update("saved_views", row, { archived_at: now() });
    return { ok: true };
  });

  // ---------------------------------------------------------------- bulk actions (Phase 2)
  // Admin only, at most 10 leads per call (the screen sends larger selections in batches). preview=true runs the change,
  // reports what would happen, and throws it away.
  r.post("/api/leads/bulk", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const b = await readJson(req);
    const ids = ints(b?.lead_ids, 10, "lead_ids");
    const { v } = new V(b).str("action", { req: true, pattern: /^(assign|stage)$/ }).int("to_user_id").str("to_stage", { max: 30 })
      .str("reason", { req: true, min: 3, max: 500 }).bool("preview", { def: true }).obj("details", { def: {} }).done();
    const leads = await db.all("leads", `SELECT * FROM leads WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids);
    const to = v.action === "assign" ? await db.get("users", v.to_user_id) : null;
    if (v.action === "assign" && !to) throw new HttpError(422, "Choose the ISM to assign to");
    if (v.action === "stage" && !(svc.STAGES as readonly string[]).includes(v.to_stage)) throw new HttpError(422, "Choose a valid stage");
    const results: Row[] = [];
    for (const lead of leads) {
      const before = { owner_id: lead.owner_id, stage: lead.stage };
      try {
        const changed = v.action === "assign" ? await svc.assignLead(db, lead, to, { actor: admin, reason: v.reason, source: "bulk" })
          : await svc.changeStage(db, lead, v.to_stage, { actor: admin, reason: v.reason, details: v.details || {}, source: "manual" });
        results.push({ lead_id: lead.id, name: lead.name, before, ok: true, changed: !!changed });
      } catch (e) { results.push({ lead_id: lead.id, name: lead.name, before, ok: false, error: (e as Error).message }); }
    }
    for (const id of ids) if (!leads.some(l => l.id === id)) results.push({ lead_id: id, ok: false, error: "Lead not found" });
    if (v.preview) db.discard();
    else await audit(db, admin.id, "bulk_" + v.action, "lead", null, { lead_ids: ids, to_user_id: v.to_user_id, to_stage: v.to_stage,
      reason: v.reason, ok: results.filter(x => x.ok).length });
    return { preview: !!v.preview, results };
  });

  // ---------------------------------------------------------------- allocation rules (Phase 2)
  const names = async () => Object.fromEntries((await db.raw("SELECT id, full_name FROM users")).map((u: Row) => [u.id, u.full_name]));
  r.get("/api/admin/allocation", async ({ req }) => {
    await requireAdmin(db, req);
    const [rules, isms, unassigned] = await db.many([["allocation_rules", "SELECT * FROM allocation_rules ORDER BY priority, id"],
      [null, "SELECT id, full_name, email FROM users WHERE role = 'ism' AND is_active = 1 AND deleted_at IS NULL ORDER BY full_name"],
      [null, "SELECT COUNT(*) AS n FROM leads WHERE owner_id IS NULL AND stage IN ('NEW','REACTIVATED','AI_REACTIVATED')"]]);
    const nm = Object.fromEntries(isms.map((u: Row) => [u.id, u.full_name]));
    return { rules: rules.map(x => ruleOut(x, nm)), isms, unassigned: Number(unassigned[0].n) };
  });
  r.post("/api/admin/allocation", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const b = await readJson(req);
    const pool = ints(b?.pool, 50, "pool");
    const { v } = new V(b).int("id").str("name", { req: true, min: 1, max: 80 }).str("method", { req: true, pattern: /^(round_robin|least_load)$/ })
      .str("match_country", { max: 60 }).str("match_course", { max: 120 }).int("priority", { def: 100, ge: 1, le: 1000 })
      .bool("active", { def: false }).done();
    const vals = { name: v.name, method: v.method, match_country: v.match_country || null, match_course: v.match_course || null, pool,
      priority: v.priority ?? 100, active: !!v.active };
    let row;
    if (v.id) {
      row = await db.get("allocation_rules", v.id);
      if (!row) throw new HttpError(404, "Rule not found");
      await db.update("allocation_rules", row, { ...vals, updated_at: now() });
    } else row = await db.insert("allocation_rules", { ...vals, created_by_id: admin.id });
    await audit(db, admin.id, v.id ? "allocation_rule_updated" : "allocation_rule_created", "allocation_rule", row.id, vals);
    return ruleOut(row, await names());
  });
  r.post("/api/admin/allocation/run", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).bool("preview", { def: true }).int("rule_id").done();
    if (v.preview) {
      const p = await planAllocation(db, { ruleId: v.rule_id ?? undefined });
      return { preview: true, assigned: p.plan.map(x => ({ lead_id: x.lead.id, lead: x.lead.name, to: x.to.full_name, rule: x.rule.name })), skipped: p.skipped };
    }
    const res = await applyAllocation(db, admin, { ruleId: v.rule_id ?? undefined });
    await audit(db, admin.id, "allocation_run", "lead", null, { assigned: res.assigned.length });
    return { preview: false, ...res };
  });

  // ---------------------------------------------------------------- automations (Phase 9)
  r.get("/api/admin/automations", async ({ req }) => {
    await requireAdmin(db, req);
    return { automations: (await db.all("automations", "SELECT * FROM automations ORDER BY id")).map(autoOut),
      rules: AUTOMATION_RULES, actions: AUTOMATION_ACTIONS };
  });
  r.post("/api/admin/automations", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).int("id").str("name", { req: true, min: 1, max: 80 })
      .str("rule", { req: true, pattern: /^(stale_stage|overdue_tasks|high_value_idle)$/ })
      .str("action", { req: true, pattern: /^(notify_owner|notify_admin|create_task)$/ }).obj("params", { def: {} }).bool("active", { def: false }).done();
    const p = v.params || {};
    const params = { hours: Math.min(Math.max(Number(p.hours) || 24, 1), 720), stage: p.stage ? String(p.stage).toUpperCase().slice(0, 30) : undefined,
      min_value: p.min_value != null ? Number(p.min_value) : undefined, title: p.title ? String(p.title).slice(0, 200) : undefined,
      due_in_hours: p.due_in_hours != null ? Math.min(Math.max(Number(p.due_in_hours), 1), 168) : undefined };
    if (v.rule === "stale_stage" && !(svc.STAGES as readonly string[]).includes(params.stage || "")) throw new HttpError(422, "Choose the stage to watch");
    const vals = { name: v.name, rule: v.rule, action: v.action, params, active: !!v.active };
    let row;
    if (v.id) {
      row = await db.get("automations", v.id);
      if (!row) throw new HttpError(404, "Automation not found");
      await db.update("automations", row, { ...vals, updated_at: now() });
    } else row = await db.insert("automations", { ...vals, created_by_id: admin.id });
    await audit(db, admin.id, v.id ? "automation_updated" : "automation_created", "automation", row.id, vals);
    return autoOut(row);
  });
  r.post("/api/admin/automations/{id}/run", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const id = intParam(params.id);
    if (!(await db.get("automations", id))) throw new HttpError(404, "Automation not found");
    const res = await runAutomations(db, now(), { onlyId: id, actor: admin });
    await audit(db, admin.id, "automation_run", "automation", id, res);
    return res;
  });

  // ---------------------------------------------------------------- push reminders (Phase 3), called by the scheduler
  const schedulerOnly = async (req: Request) => {
    const sent = req.headers.get("X-Scheduler-Token") || "";
    const row = (await db.raw("SELECT value FROM server_keys WHERE name = 'scheduler_token'"))[0];
    if (!row || sent.length !== String(row.value).length || !timingSafe(sent, String(row.value))) throw new HttpError(403, "Forbidden");
  };
  // The leadlens-scheduler Worker only keeps time: every 15 minutes it calls this, so the checks always run the app's current code.
  r.post("/api/internal/run-jobs", async ({ req }) => {
    await schedulerOnly(req);
    return await runJobs(db, "schedule");
  });
  r.post("/api/internal/push-reminders", async ({ req, env }) => {
    await schedulerOnly(req);
    const due = await db.all("notifications", `SELECT * FROM notifications WHERE kind IN ('task_reminder','task_escalation') AND pushed_at IS NULL
      AND created_at >= ? ORDER BY id LIMIT 8`, new Date(Date.now() - 2 * 3600_000));
    let pushed = 0;
    for (const n of due) {
      try { pushed += await pushToUser(db, env, n.user_id, { kind: n.kind, tag: `ll-n-${n.id}`, title: "LeadLens follow-up", body: n.message,
        url: n.lead_id ? `/leads/${n.lead_id}` : "/followups" }, appUrl(env, req)); } catch { /* a failed push still marks the row so it is not retried forever */ }
      await db.update("notifications", n, { pushed_at: now() });
    }
    return { notifications: due.length, pushed };
  });

  // ---------------------------------------------------------------- backup, retention, sync history (Phase 10)
  r.get("/api/admin/backup", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const tables = (await db.raw("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((t: Row) => String(t.name))
      .filter(t => !BACKUP_SKIP.test(t));
    const data = await db.many(tables.map(t => [null, `SELECT * FROM "${t}"`] as [null, string]));
    const out: Row = {};
    tables.forEach((t, i) => { out[t] = data[i].map((row: Row) => { const c = { ...row }; for (const k of BACKUP_STRIP) delete c[k]; return c; }); });
    await audit(db, admin.id, "backup_downloaded", "system", null, { tables: tables.length });
    return new Response(JSON.stringify({ app: "LeadLens.AI", made_at: now().toISOString(), excluded: "sign-in secrets, sessions and keys", tables: out }), {
      headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="leadlens-backup-${now().toISOString().slice(0, 10)}.json"`,
        "Cache-Control": "no-store" } });
  });
  r.get("/api/admin/retention", async ({ req }) => {
    await requireAdmin(db, req);
    const cfg = await getConfig(db);
    const [counts] = await db.many([[null, `SELECT (SELECT COUNT(*) FROM audit_logs) AS audit_logs, (SELECT COUNT(*) FROM login_history) AS login_history,
      (SELECT COUNT(*) FROM transcripts) AS transcripts, (SELECT COUNT(*) FROM notifications) AS notifications`]]);
    return { policy: { ...RETENTION_DEFAULT, ...(cfg.retention_policy || {}), note: RETENTION_DEFAULT.note }, counts: counts[0] };
  });
  r.put("/api/admin/retention", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).int("audit_log_years", { req: true, ge: 1, le: 20 }).int("login_history_months", { req: true, ge: 1, le: 120 })
      .int("transcripts_months", { req: true, ge: 1, le: 120 }).int("notifications_months", { req: true, ge: 1, le: 120 })
      .int("deleted_accounts_days", { req: true, ge: 7, le: 365 }).done();
    await setConfig(db, "retention_policy", v, admin.id);
    await audit(db, admin.id, "retention_policy_set", "system", null, v);
    return { policy: { ...v, note: RETENTION_DEFAULT.note } };
  });
  r.get("/api/admin/sync-history", async ({ req }) => {
    await requireAdmin(db, req);
    const [imports, jobs] = await db.many([
      [null, "SELECT id, filename, status, row_count, uploaded_at, committed_at, error FROM import_batches ORDER BY id DESC LIMIT 20"],
      ["job_runs", "SELECT * FROM job_runs ORDER BY id DESC LIMIT 30"]]);
    const okJobs = jobs.filter(j => j.status === "ok"), badJobs = jobs.filter(j => j.status !== "ok");
    return { salesforce_reports: { last_success: imports.find((i: Row) => i.status === "committed")?.uploaded_at ?? null, history: imports },
      scheduler: { last_success: iso(okJobs[0]?.started_at), last_failure: iso(badJobs[0]?.started_at),
        history: jobs.map(j => ({ id: j.id, trigger: j.trigger, status: j.status, started_at: iso(j.started_at), result: j.result, error: j.error })) },
      integrations: [{ name: "Salesforce API", status: "not connected", note: "Reports are uploaded by hand until API access is approved." },
        { name: "Dialer / call recordings", status: "not connected", note: "Recording links come from the report." },
        { name: "Email delivery", status: "not connected", note: "Emails wait in the outbox until a provider is set up." }] };
  });
}

function timingSafe(a: string, b: string) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
