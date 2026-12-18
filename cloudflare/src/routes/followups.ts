// Follow-up promises, tasks and actions (mirror of the follow-up part of backend/app/routers/intel.py).
import { currentUser, getLeadForUser } from "../auth";
import { Db, Row, iso } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import * as fu from "../services/followups";

export async function scopedIds(db: Db, user: Row): Promise<number[]> {
  return (await db.raw("SELECT id FROM leads WHERE owner_id = ?", user.id)).map(r => r.id);
}

export function followupRoutes(r: Router, db: Db) {
  r.get("/api/followups/tracker", async ({ req }) => {
    const user = await currentUser(db, req);
    return fu.tracker(db, user.role === "admin" ? null : await scopedIds(db, user));
  });

  r.get("/api/leads/{id}/followups", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const P = await db.all("follow_up_promises", "SELECT * FROM follow_up_promises WHERE lead_id = ? ORDER BY id", lead.id);
    const T = await db.all("follow_up_tasks", "SELECT * FROM follow_up_tasks WHERE lead_id = ? ORDER BY id", lead.id);
    const A = await db.all("follow_up_actions", "SELECT * FROM follow_up_actions WHERE lead_id = ? ORDER BY id", lead.id);
    return {
      promises: P.map(p => ({ id: p.id, text: p.promise_text, promised_for: iso(p.promised_for), status: p.status, made_at: iso(p.made_at),
        evidence_conversation_id: p.evidence_conversation_id })),
      tasks: T.map(t => ({ id: t.id, title: t.title, due_at: iso(t.due_at), original_due_at: iso(t.original_due_at), postpone_count: t.postpone_count,
        status: t.status, promise_id: t.promise_id, completed_at: iso(t.completed_at) })),
      actions: A.map(a => ({ id: a.id, type: a.action_type, occurred_at: iso(a.occurred_at), outcome: a.outcome, learner_contacted: !!a.learner_contacted,
        evidence_verified: !!a.evidence_verified, task_id: a.task_id, promise_id: a.promise_id, evidence_conversation_id: a.evidence_conversation_id })),
      tracker: await fu.tracker(db, [lead.id]),
    };
  });

  r.post("/api/leads/{id}/promises", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("promise_text", { req: true, min: 1, max: 2000 }).dt("promised_for", { req: true })
      .int("evidence_conversation_id").bool("create_task", { def: true }).done();
    const p = await fu.createPromise(db, lead, user, v.promise_text, v.promised_for, v.evidence_conversation_id, v.create_task);
    return { id: p.id };
  }, 201);

  r.post("/api/leads/{id}/tasks", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("title", { req: true, min: 1, max: 255 }).dt("due_at", { req: true }).done();
    return { id: (await fu.createTask_(db, lead, user, v.title, v.due_at)).id };
  }, 201);

  async function task(tid: number, user: Row): Promise<[Row, Row]> {
    const t = await db.get("follow_up_tasks", tid);
    if (!t) throw new HttpError(404, "Task not found");
    return [t, await getLeadForUser(db, t.lead_id, user)];
  }

  r.post("/api/tasks/{tid}/postpone", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const [t, lead] = await task(intParam(params.tid, "tid"), user);
    const { v } = new V(await readJson(req)).dt("new_due_at", { req: true }).str("reason", { req: true, min: 1, max: 1000 }).done();
    await fu.postponeTask(db, lead, t, user, v.new_due_at, v.reason);
    return { ok: true, postpone_count: t.postpone_count };
  });

  r.post("/api/tasks/{tid}/complete", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const [t, lead] = await task(intParam(params.tid, "tid"), user);
    await fu.completeTask(db, lead, t, user);
    return { ok: true, note: "Task closed. Record a follow-up action with conversation evidence to prove contact." };
  });

  r.post("/api/leads/{id}/actions", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("action_type", { req: true }).dt("occurred_at", { req: true }).str("outcome", { max: 2000 })
      .bool("learner_contacted", { def: false }).int("task_id").int("promise_id").int("evidence_conversation_id").done();
    const a = await fu.recordAction(db, lead, user, v as any);
    return { id: a.id, evidence_verified: !!a.evidence_verified, learner_contacted: !!a.learner_contacted };
  }, 201);
}
