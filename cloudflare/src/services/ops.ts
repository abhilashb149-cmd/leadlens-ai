// Phases 2, 3 and 9: automatic lead allocation, follow-up reminders and escalation, and simple automation rules.
// All of these only add rows (assignments, notifications, tasks, timeline events). Nothing is deleted.
// They run from the leadlens-scheduler Worker every 15 minutes and from admin buttons. Every run stays inside the
// 50-query budget by loading what it needs in batched queries first.
import { Db, Row, now } from "../db";
import { assignLead, addEvent } from "./leads";

const OPEN_STAGES = ["NEW", "ATC", "IC", "OH", "REACTIVATED", "AI_REACTIVATED"];
const lc = (x: unknown) => String(x ?? "").trim().toLowerCase();

// ------------------------------------------------------------------ Phase 2: allocation
/** Which active ISM each unassigned lead would go to, by the first matching active rule (lowest priority number first). */
export async function planAllocation(db: Db, o: { limit?: number; onlyActive?: boolean; ruleId?: number } = {}) {
  const limit = Math.min(o.limit ?? 10, 15);
  const [rules, leads, isms, load] = await db.many([
    ["allocation_rules", "SELECT * FROM allocation_rules ORDER BY priority, id"],
    ["leads", "SELECT * FROM leads WHERE owner_id IS NULL AND stage IN ('NEW','REACTIVATED','AI_REACTIVATED') ORDER BY created_at LIMIT 200"],
    [null, "SELECT id, full_name FROM users WHERE role = 'ism' AND is_active = 1 AND deleted_at IS NULL"],
    [null, `SELECT owner_id, COUNT(*) AS n FROM leads WHERE owner_id IS NOT NULL AND stage IN (${OPEN_STAGES.map(() => "?").join(",")}) GROUP BY owner_id`, ...OPEN_STAGES]]);
  const active = new Map(isms.map((u: Row) => [u.id, u]));
  const counts = new Map<number, number>(load.map((x: Row) => [x.owner_id, Number(x.n)]));
  const use = rules.filter(r => (o.ruleId ? r.id === o.ruleId : true) && (o.onlyActive ? r.active : true));
  const cursor = new Map<number, number>(use.map(r => [r.id, Number(r.last_index)]));
  const plan: { lead: Row; rule: Row; to: Row }[] = [];
  const skipped: { lead_id: number; reason: string }[] = [];
  for (const lead of leads) {
    if (plan.length >= limit) break;
    const rule = use.find(r => (!r.match_country || lc(lead.country).includes(lc(r.match_country)))
      && (!r.match_course || lc(lead.course_interest).includes(lc(r.match_course))));
    if (!rule) continue;
    const pool = (Array.isArray(rule.pool) ? rule.pool : []).map(Number).filter((id: number) => active.has(id));
    if (!pool.length) { skipped.push({ lead_id: lead.id, reason: `Rule "${rule.name}" has no active ISM in its pool` }); continue; }
    let pick: number;
    if (rule.method === "least_load") pick = pool.reduce((a: number, b: number) => ((counts.get(b) ?? 0) < (counts.get(a) ?? 0) ? b : a));
    else { const i = ((cursor.get(rule.id) ?? -1) + 1) % pool.length; cursor.set(rule.id, i); pick = pool[i]; }
    counts.set(pick, (counts.get(pick) ?? 0) + 1);
    plan.push({ lead, rule, to: active.get(pick)! });
  }
  return { plan, skipped, cursor, rules: use };
}

export async function applyAllocation(db: Db, actor: Row | null, o: { onlyActive?: boolean; ruleId?: number; limit?: number } = {}) {
  const { plan, skipped, cursor, rules } = await planAllocation(db, o);
  const users = plan.length ? await db.all("users", `SELECT * FROM users WHERE id IN (${[...new Set(plan.map(p => p.to.id))].join(",")})`) : [];
  const byId = new Map(users.map(u => [u.id, u]));
  for (const p of plan) await assignLead(db, p.lead, byId.get(p.to.id)!, { actor, reason: `Allocation rule: ${p.rule.name}`, source: "allocation" });
  for (const r of rules) if (cursor.get(r.id) !== Number(r.last_index)) await db.update("allocation_rules", r, { last_index: cursor.get(r.id) });
  return { assigned: plan.map(p => ({ lead_id: p.lead.id, lead: p.lead.name, to: p.to.full_name, rule: p.rule.name })), skipped };
}

// ------------------------------------------------------------------ Phase 3: reminders, escalation, postponement alerts
/** Adds in-app notifications (deduplicated). Task reminders are also pushed to the ISM's phone by the app afterwards. */
export async function followupAlerts(db: Db, at = now()) {
  const soon = new Date(at.getTime() + 20 * 60_000), dayAgo = new Date(at.getTime() - 24 * 3600_000), hourAgo = new Date(at.getTime() - 3600_000);
  const [tasks, admins, keys] = await db.many([
    ["follow_up_tasks", `SELECT t.*, l.name AS lead_name FROM follow_up_tasks t JOIN leads l ON l.id = t.lead_id
      WHERE t.status = 'open' AND (t.due_at <= ? OR t.postpone_count >= 3) ORDER BY t.due_at LIMIT 300`, soon],
    [null, "SELECT id FROM users WHERE role = 'admin' AND is_active = 1"],
    [null, "SELECT dedupe_key FROM notifications WHERE created_at >= ? AND (dedupe_key LIKE 'remind:%' OR dedupe_key LIKE 'esc:%' OR dedupe_key LIKE 'postpone:%')",
      new Date(at.getTime() - 40 * 86400_000)]]);
  const seen = new Set(keys.map((k: Row) => k.dedupe_key));
  const add = async (userId: number, leadId: number, kind: string, message: string, key: string) => {
    if (seen.has(key)) return false;
    seen.add(key);
    await db.insert("notifications", { user_id: userId, lead_id: leadId, kind, message, dedupe_key: key });
    return true;
  };
  let reminders = 0, escalations = 0, postponements = 0;
  for (const t of tasks) {
    const due = t.due_at as Date, who = t.assigned_to_id;
    if (who && due >= hourAgo && due <= soon
        && await add(who, t.lead_id, "task_reminder", `Due ${due <= at ? "now" : "soon"}: ${t.title} (${t.lead_name})`, `remind:${t.id}:${due.toISOString()}`)) reminders++;
    if (due < dayAgo) for (const a of admins)
      if (await add(a.id, t.lead_id, "task_escalation", `Overdue over 24 hours: ${t.title} (${t.lead_name})`, `esc:${t.id}:${due.toISOString()}:${a.id}`)) escalations++;
    if (Number(t.postpone_count) >= 3) for (const a of admins)
      if (await add(a.id, t.lead_id, "task_postponed", `Postponed ${t.postpone_count} times: ${t.title} (${t.lead_name})`, `postpone:${t.id}:${t.postpone_count}:${a.id}`)) postponements++;
  }
  return { reminders, escalations, postponements };
}

// ------------------------------------------------------------------ Phase 9: automation rules
export const AUTOMATION_RULES = {
  stale_stage: "Leads in a stage with no activity for a number of hours",
  overdue_tasks: "Follow-up tasks overdue by a number of hours",
  high_value_idle: "Open leads worth at least an amount with no activity for a number of hours",
};
export const AUTOMATION_ACTIONS = { notify_owner: "Notify the lead's ISM", notify_admin: "Notify admins", create_task: "Create a follow-up task for the ISM" };

async function matches(db: Db, a: Row, at: Date): Promise<Row[]> {
  const p = a.params || {};
  const cutoff = new Date(at.getTime() - Math.max(1, Number(p.hours) || 24) * 3600_000);
  if (a.rule === "stale_stage")
    return db.all("leads", "SELECT * FROM leads WHERE stage = ? AND COALESCE(last_activity_at, stage_changed_at, created_at) < ? AND no_contact = 0 LIMIT 25",
      String(p.stage || "ATC"), cutoff);
  if (a.rule === "high_value_idle")
    return db.all("leads", `SELECT * FROM leads WHERE stage IN (${OPEN_STAGES.map(() => "?").join(",")}) AND estimated_value >= ?
      AND COALESCE(last_activity_at, stage_changed_at, created_at) < ? AND no_contact = 0 LIMIT 25`, ...OPEN_STAGES, Number(p.min_value) || 50000, cutoff);
  return db.all("leads", `SELECT l.* FROM leads l WHERE EXISTS (SELECT 1 FROM follow_up_tasks t WHERE t.lead_id = l.id AND t.status = 'open' AND t.due_at < ?) LIMIT 25`, cutoff);
}

export async function runAutomations(db: Db, at = now(), o: { onlyId?: number; actor?: Row | null } = {}) {
  const autos = await db.all("automations", o.onlyId ? "SELECT * FROM automations WHERE id = ?" : "SELECT * FROM automations WHERE active = 1 LIMIT 10",
    ...(o.onlyId ? [o.onlyId] : []));
  if (!autos.length) return { automations: 0, actions: 0 };
  const day = at.toISOString().slice(0, 10);
  const [admins, keys, openTasks] = await db.many([
    [null, "SELECT id FROM users WHERE role = 'admin' AND is_active = 1"],
    [null, "SELECT dedupe_key FROM notifications WHERE dedupe_key LIKE 'auto:%' AND created_at >= ?", new Date(at.getTime() - 3 * 86400_000)],
    [null, "SELECT DISTINCT lead_id FROM follow_up_tasks WHERE status = 'open'"]]);
  const seen = new Set(keys.map((k: Row) => k.dedupe_key));
  const hasTask = new Set(openTasks.map((t: Row) => t.lead_id));
  let actions = 0;
  for (const a of autos) {
    let done = 0;
    for (const lead of await matches(db, a, at)) {
      const key = `auto:${a.id}:${lead.id}:${day}`;
      const msg = `${a.name}: ${lead.name}`;
      if (a.action === "create_task") {
        if (!lead.owner_id || hasTask.has(lead.id)) continue;
        const due = new Date(at.getTime() + Math.max(1, Number(a.params?.due_in_hours) || 4) * 3600_000);
        const t = await db.insert("follow_up_tasks", { lead_id: lead.id, assigned_to_id: lead.owner_id, title: String(a.params?.title || a.name).slice(0, 200),
          due_at: due, original_due_at: due, created_by_id: o.actor?.id ?? null });
        await addEvent(db, lead, "task_created", `Task created by automation "${a.name}"`, { actorLabel: "Automation", source: "automation",
          refTable: "follow_up_tasks", refId: t.id });
        hasTask.add(lead.id); done++;
      } else {
        const targets = a.action === "notify_owner" ? (lead.owner_id ? [lead.owner_id] : []) : admins.map((x: Row) => x.id);
        for (const uid of targets) {
          const k = `${key}:${uid}`;
          if (seen.has(k)) continue;
          seen.add(k);
          await db.insert("notifications", { user_id: uid, lead_id: lead.id, kind: "automation", message: msg, dedupe_key: k });
          done++;
        }
      }
    }
    await db.update("automations", a, { last_run_at: at, last_result: { actions: done } });
    actions += done;
  }
  return { automations: autos.length, actions };
}
