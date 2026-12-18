// Follow-up Promise Tracker: promises (to learner) vs internal tasks vs actual actions (with evidence).
// Mirror of backend/app/services/followups.py.
import { Db, Row, iso, now } from "../db";
import { bad } from "../http";
import { addEvent } from "./leads";

const PROMISE_GRACE = 2 * 3600_000;
export const ymdhm = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
const ymd = (d: Date) => d.toISOString().slice(0, 10);

async function ownConv(db: Db, lead: Row, cid: number): Promise<Row> {
  const c = await db.get("conversations", cid);
  if (!c || c.lead_id !== lead.id) bad("Evidence conversation does not belong to this lead");
  return c!;
}

export async function createPromise(db: Db, lead: Row, user: Row, text: string, promisedFor: Date,
                                    evidenceConversationId: number | null = null, createTask = true): Promise<Row> {
  if (!text.trim()) bad("Promise text required");
  if (evidenceConversationId) await ownConv(db, lead, evidenceConversationId);
  const p = await db.insert("follow_up_promises", { lead_id: lead.id, promise_text: text.trim(), promised_for: promisedFor,
    made_by_id: user.id, evidence_conversation_id: evidenceConversationId });
  await addEvent(db, lead, "promise_made", `Promise to learner: ${text.slice(0, 120)} (by ${ymdhm(promisedFor)} UTC)`, {
    actor: user, refTable: "follow_up_promises", refId: p.id });
  if (createTask) await createTask_(db, lead, user, `Fulfil promise: ${text.slice(0, 200)}`, promisedFor, p.id);
  return p;
}

export async function createTask_(db: Db, lead: Row, user: Row, title: string, dueAt: Date, promiseId: number | null = null): Promise<Row> {
  const t = await db.insert("follow_up_tasks", { lead_id: lead.id, promise_id: promiseId, title: title.slice(0, 255), due_at: dueAt,
    original_due_at: dueAt, assigned_to_id: lead.owner_id ?? null, created_by_id: user.id });
  await addEvent(db, lead, "task_scheduled", `Follow-up scheduled: ${title.slice(0, 120)} (due ${ymdhm(dueAt)} UTC)`, {
    actor: user, refTable: "follow_up_tasks", refId: t.id });
  return t;
}

export async function postponeTask(db: Db, lead: Row, task: Row, user: Row, newDue: Date, reason: string) {
  if (task.status !== "open") bad("Only open tasks can be postponed");
  if (!reason.trim()) bad("Postponement reason required");
  const old: Date = task.due_at;
  await db.update("follow_up_tasks", task, { due_at: newDue, postpone_count: task.postpone_count + 1 });
  await addEvent(db, lead, "task_postponed", `Follow-up postponed ${ymd(old)} → ${ymd(newDue)}: ${reason}`, {
    actor: user, refTable: "follow_up_tasks", refId: task.id, data: { postpone_count: task.postpone_count } });
}

/** Completing a task records only that the task was closed — NOT that the learner was contacted. */
export async function completeTask(db: Db, lead: Row, task: Row, user: Row) {
  if (task.status !== "open") bad("Task is not open");
  await db.update("follow_up_tasks", task, { status: "completed", completed_at: now(), completed_by_id: user.id });
  await addEvent(db, lead, "task_completed", `Task marked complete: ${task.title.slice(0, 120)}`, {
    actor: user, refTable: "follow_up_tasks", refId: task.id });
}

export async function recordAction(db: Db, lead: Row, user: Row, o: { action_type: string; occurred_at: Date; outcome: string | null;
  learner_contacted: boolean; task_id?: number | null; promise_id?: number | null; evidence_conversation_id?: number | null }): Promise<Row> {
  if (!["call", "email", "whatsapp", "other"].includes(o.action_type)) bad("Invalid action type");
  if (o.occurred_at.getTime() > Date.now() + 5 * 60_000) bad("Action cannot be in the future");
  let verified = false, contacted = o.learner_contacted;
  if (o.evidence_conversation_id) {
    const c = await ownConv(db, lead, o.evidence_conversation_id);
    verified = true;
    contacted = !!c.is_connected;  // the conversation record is the evidence, not the claim
  }
  const task = o.task_id ? await db.get("follow_up_tasks", o.task_id) : null;
  if (o.task_id && (!task || task.lead_id !== lead.id)) bad("Task not found for this lead");
  const promise = o.promise_id ? await db.get("follow_up_promises", o.promise_id)
    : task && task.promise_id ? await db.get("follow_up_promises", task.promise_id) : null;
  if (o.promise_id && (!promise || promise.lead_id !== lead.id)) bad("Promise not found for this lead");
  const a = await db.insert("follow_up_actions", { lead_id: lead.id, task_id: o.task_id ?? null, promise_id: promise ? promise.id : null,
    action_type: o.action_type, occurred_at: o.occurred_at, outcome: o.outcome, learner_contacted: contacted,
    evidence_conversation_id: o.evidence_conversation_id ?? null, evidence_verified: verified, recorded_by_id: user.id });
  if (promise && ["open", "kept_unverified"].includes(promise.status) && contacted) {
    const status = verified ? (o.occurred_at.getTime() <= promise.promised_for.getTime() + PROMISE_GRACE ? "kept" : "kept_late") : "kept_unverified";
    await db.update("follow_up_promises", promise, { status, resolved_at: o.occurred_at });
  }
  await addEvent(db, lead, "follow_up_action", `Follow-up ${o.action_type}: ${o.outcome || "no outcome"}`
    + (contacted ? " — learner contacted" : " — learner NOT contacted") + (verified ? "" : " (unverified: no conversation evidence)"), {
    actor: user, occurredAt: o.occurred_at, refTable: "follow_up_actions", refId: a.id });
  return a;
}

export async function refreshPromiseStatus(db: Db, at?: Date): Promise<number> {
  const t = at || now();
  let n = 0;
  for (const p of await db.all("follow_up_promises", "SELECT * FROM follow_up_promises WHERE status = 'open' AND promised_for < ?",
    new Date(t.getTime() - PROMISE_GRACE))) {
    await db.update("follow_up_promises", p, { status: "broken", resolved_at: t });
    const lead = await db.get("leads", p.lead_id);
    await addEvent(db, lead!, "promise_broken", `Promise not kept: ${p.promise_text.slice(0, 120)}`, { actorLabel: "Promise tracker",
      source: "system", refTable: "follow_up_promises", refId: p.id });
    n++;
  }
  return n;
}

/** leadIds null = all leads (Admin). */
export async function tracker(db: Db, leadIds: number[] | null, at?: Date): Promise<Row> {
  const t = at || now();
  const scoped = async (table: string) => leadIds === null
    ? db.all(table, `SELECT * FROM ${table} ORDER BY id`)
    : leadIds.length ? db.all(table, `SELECT * FROM ${table} WHERE lead_id IN (SELECT value FROM json_each(?)) ORDER BY id`, JSON.stringify(leadIds)) : [];
  const promises = await scoped("follow_up_promises"), tasks = await scoped("follow_up_tasks"), actions = await scoped("follow_up_actions");
  const acted = new Set(actions.filter(a => a.task_id && a.learner_contacted).map(a => a.task_id));
  // Lead names, so every row can show who it is about (one query for all leads referenced).
  const ids = [...new Set([...promises, ...tasks].map(x => x.lead_id))];
  const names = new Map((ids.length ? await db.all("leads", "SELECT id, name FROM leads WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)) : [])
    .map(l => [l.id, l.name]));
  const row = (p: Row) => ({ id: p.id, lead_id: p.lead_id, lead_name: names.get(p.lead_id) ?? null, text: p.promise_text, promised_for: iso(p.promised_for), status: p.status });
  const trow = (x: Row) => ({ id: x.id, lead_id: x.lead_id, lead_name: names.get(x.lead_id) ?? null, title: x.title, due_at: iso(x.due_at), original_due_at: iso(x.original_due_at),
    postpone_count: x.postpone_count, status: x.status });
  const totalP = promises.filter(p => p.status !== "cancelled" && (p.status !== "open" || p.promised_for < t)).length;
  const kept = promises.filter(p => ["kept", "kept_late"].includes(p.status)).length;
  return {
    broken_promises: promises.filter(p => p.status === "broken" || (p.status === "open" && p.promised_for < t)).map(row),
    overdue_tasks: tasks.filter(x => x.status === "open" && x.due_at < t).map(trow),
    repeated_postponements: tasks.filter(x => x.postpone_count >= 2).map(trow),
    completed_without_contact_evidence: tasks.filter(x => x.status === "completed" && !acted.has(x.id)).map(trow),
    open_promises: promises.filter(p => p.status === "open" && p.promised_for >= t).map(row),
    kept_unverified: promises.filter(p => p.status === "kept_unverified").map(row),
    adherence: { due_promises: totalP, kept, kept_on_time: promises.filter(p => p.status === "kept").length,
      rate: totalP ? Math.round((kept / totalP) * 1000) / 1000 : null },
  };
}
