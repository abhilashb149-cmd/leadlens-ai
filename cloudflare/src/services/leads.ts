// Lead lifecycle: stage transitions, assignment/handover, field history, contact attempts, timeline.
// Mirror of backend/app/services/leads.py.
import { Db, Row, iso, now, parseDt } from "../db";
import { bad } from "../http";

export const STAGES = ["NEW", "ATC", "IC", "OH", "INACTIVE", "NOT_INTERESTED", "CONVERTED", "REACTIVATED", "AI_REACTIVATED"] as const;
export const STAGE_LABELS: Record<string, string> = {
  NEW: "New", ATC: "Attempting Contact", IC: "In Conversation", OH: "On Hold", INACTIVE: "Inactive",
  NOT_INTERESTED: "Not Interested", CONVERTED: "Converted", REACTIVATED: "Reactivated", AI_REACTIVATED: "AI Reactivated",
};
export const NI_REASONS = ["course_rejection", "price", "timing", "enrolled_elsewhere", "goal_abandoned", "explicit_no_contact", "other"];
export const INACTIVE_REASONS = ["unresponsive_learner", "missed_ism_followup", "pricing_concern", "changed_course_interest",
  "unsuitable_timing", "no_purchase_intent", "other", "unknown"];
const OH_REQUIRED = ["hold_reason", "learner_timeline", "expected_followup_date", "agreed_next_action"];
export const CONTACT_OUTCOMES = ["connected", "no_answer", "busy", "voicemail", "invalid_number", "wrong_number",
  "call_back_requested", "do_not_call", "email_sent", "email_replied", "whatsapp_sent", "whatsapp_read", "whatsapp_replied", "other"];
const CONNECTED_OUTCOMES = new Set(["connected", "call_back_requested", "email_replied", "whatsapp_replied"]);

/** Python sorted(set) repr, for identical error messages. */
export const pyList = (xs: string[]) => "[" + [...xs].sort().map(x => `'${x}'`).join(", ") + "]";
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

export async function addEvent(db: Db, lead: Row, eventType: string, summary: string, o: {
  actor?: Row | null; actorLabel?: string | null; source?: string; occurredAt?: Date | null; data?: Row;
  refTable?: string | null; refId?: number | null } = {}) {
  const a = o.actor;
  return db.insert("lead_timeline_events", {
    lead_id: lead.id, event_type: eventType, summary, actor_id: a ? a.id : null,
    actor_label: o.actorLabel || (a ? `${a.full_name} (${a.role})` : "System"), source: o.source || "manual",
    occurred_at: o.occurredAt || now(), data: o.data || {}, ref_table: o.refTable ?? null, ref_id: o.refId ?? null,
  });
}

/** Python str() of a stored value (for field history). */
export function s(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "boolean") return v ? "True" : "False";
  return String(v);
}

export const TRACKED_FIELDS = ["name", "email", "phone", "country", "cluster", "enquiry_date", "source", "course_interest",
  "sku", "last_activity_at", "enrolment_status", "preferred_channel", "preferred_contact_time", "phone_invalid"];

export async function applyFieldChanges(db: Db, lead: Row, changes: Row, o: { source: string; actor?: Row | null;
  batchId?: number | null; occurredAt?: Date | null }): Promise<string[]> {
  const changed: string[] = [];
  const upd: Row = {};
  for (const [f, nv] of Object.entries(changes)) {
    if (!TRACKED_FIELDS.includes(f)) continue;
    if (s(lead[f]) === s(nv)) continue;
    await db.insert("lead_field_history", { lead_id: lead.id, field: f, old_value: s(lead[f]), new_value: s(nv),
      source: o.source, batch_id: o.batchId ?? null, changed_by_id: o.actor ? o.actor.id : null });
    upd[f] = nv;
    changed.push(f);
  }
  if (changed.length) {
    await db.update("leads", lead, upd);
    await addEvent(db, lead, "fields_updated", `Updated: ${changed.join(", ")}`, { actor: o.actor,
      actorLabel: o.actor ? null : "Salesforce import", source: o.source, occurredAt: o.occurredAt,
      data: { fields: changed, batch_id: o.batchId ?? null } });
  }
  return changed;
}

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v)).trim();

function validateStageDetails(lead: Row, to: string, details: Row, source: string): Row {
  const d: Row = { ...(details || {}) };
  if (to === "OH" && source === "manual") {
    const missing = OH_REQUIRED.filter(k => !str(d[k]));
    if (missing.length) bad(`On Hold requires: ${missing.join(", ")}`);
    if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}:\d{2}|Z)?)?$/.test(String(d.expected_followup_date)) || !parseDt(d.expected_followup_date))
      bad("expected_followup_date must be an ISO date");
    d.extensions ??= 0;
    d.hold_started_at ??= now().toISOString();
  }
  if (to === "NOT_INTERESTED" && source === "manual" && !NI_REASONS.includes(d.reason))
    bad(`Not Interested requires reason in ${pyList(NI_REASONS)}`);
  if (to === "INACTIVE" && d.reason && !INACTIVE_REASONS.includes(d.reason))
    bad(`Inactive reason must be one of ${pyList(INACTIVE_REASONS)}`);
  if (to === "REACTIVATED" || to === "AI_REACTIVATED") {
    // Never reactivate against an explicit no-contact instruction.
    if (lead.no_contact) bad("Lead has an explicit no-contact instruction; reactivation is blocked", 409);
    if (to === "REACTIVATED" && source === "manual" && !str(d.trigger)) bad("Reactivated requires a reactivation trigger");
    if (to === "AI_REACTIVATED") {
      if (!str(d.ai_trigger_source) || !str(d.ai_trigger_detail)) bad("AI Reactivated requires ai_trigger_source and ai_trigger_detail");
      d.learner_interest_confirmed = false;  // an AI trigger is never proof of interest
    }
    d.previous_stage = lead.stage;
    d.reactivated_at = now().toISOString();
    d.outcome ??= "pending";
  }
  return d;
}

export async function changeStage(db: Db, lead: Row, toStage: string, o: { actor: Row | null; reason?: string | null;
  details?: Row | null; source?: string; batchId?: number | null; occurredAt?: Date | null }): Promise<Row | null> {
  const source = o.source || "manual";
  const to = toStage;
  if (!(STAGES as readonly string[]).includes(to)) bad(`Unknown stage ${toStage}`);
  if (lead.stage === to && source !== "manual") return null;
  if (source === "manual" && o.actor && o.actor.role !== "admin") {
    if (to === "NEW") bad("Only Admin can move a lead back to New", 403);
    if (lead.stage === "CONVERTED") bad("Only Admin can change the stage of a Converted lead", 403);
  }
  const d = validateStageDetails(lead, to, o.details || {}, source);
  const prev = lead.stage;
  const when = o.occurredAt || now();
  const h = await db.insert("lead_stage_history", { lead_id: lead.id, from_stage: prev, to_stage: to, reason: o.reason ?? null,
    details: d, source, changed_by_id: o.actor ? o.actor.id : null, batch_id: o.batchId ?? null, changed_at: when });
  const sd: Row = { ...(lead.stage_details || {}) };
  if (Object.keys(d).length) sd[to] = d;
  const upd: Row = {};
  if (to === "NOT_INTERESTED" && d.reason === "explicit_no_contact") {
    upd.no_contact = true;
    upd.no_contact_reason = d.note || "Learner explicitly requested no contact";
  }
  if ((prev === "REACTIVATED" || prev === "AI_REACTIVATED") && prev in sd)
    sd[prev] = { ...sd[prev], outcome: `moved_to_${to}`, outcome_at: when.toISOString() };
  Object.assign(upd, { stage_details: sd, stage: to, stage_changed_at: when });
  await db.update("leads", lead, upd);
  await addEvent(db, lead, "stage_changed", `Stage ${prev} → ${to}` + (o.reason ? `: ${o.reason}` : ""), {
    actor: o.actor, actorLabel: o.actor ? null : "Salesforce import", source, occurredAt: when,
    data: { from: prev, to, details: d } });
  return h;
}

export async function extendHold(db: Db, lead: Row, newDate: string, reason: string, actor: Row) {
  if (lead.stage !== "OH") bad("Lead is not On Hold");
  if (!/^\d{4}-\d{2}-\d{2}/.test(newDate) || !parseDt(newDate)) bad("new follow-up date must be ISO format");
  if (!reason.trim()) bad("Extension reason required");
  const sd: Row = { ...(lead.stage_details || {}) };
  const hold: Row = { ...(sd.OH || {}) };
  const history = [...(hold.extension_history || [])];
  history.push({ from: hold.expected_followup_date ?? null, to: newDate, reason, by: actor.id, at: now().toISOString() });
  Object.assign(hold, { expected_followup_date: newDate, extensions: Number(hold.extensions || 0) + 1, extension_history: history });
  sd.OH = hold;
  await db.update("leads", lead, { stage_details: sd });
  await addEvent(db, lead, "hold_extended", `Hold extended to ${newDate}: ${reason}`, { actor, data: { extensions: hold.extensions } });
}

export const money = (v: unknown) => (v === null || v === undefined ? null : Number(v).toFixed(2));

export const HANDOVER_SQL = (where: string) => [
  ["follow_up_promises", `SELECT * FROM follow_up_promises WHERE ${where} AND status = 'open' ORDER BY id`],
  ["follow_up_tasks", `SELECT * FROM follow_up_tasks WHERE ${where} AND status = 'open' ORDER BY id`],
  ["commercial_quotes", `SELECT * FROM commercial_quotes WHERE ${where} AND status IN ('approved','pending_approval','discussed') ORDER BY id`],
  ["lead_facts", `SELECT * FROM lead_facts WHERE ${where} AND status = 'open' AND fact_type IN ('objection','concern','question','promise_by_ism') ORDER BY id`],
  ["recommendations", `SELECT * FROM recommendations WHERE ${where} AND status = 'open' ORDER BY id DESC`],
  [null, `SELECT lead_id, count(*) AS n FROM conversations WHERE ${where} GROUP BY lead_id`]] as [string | null, string][];

/** Handover inputs per lead id, loaded for many leads in one round trip (used by imports via db.memo). */
export async function preloadHandovers(db: Db, leadIds: number[]) {
  if (!leadIds.length) return;
  const where = `lead_id IN (SELECT value FROM json_each(?))`;
  const res = await db.many(HANDOVER_SQL(where).map(([t, q]) => [t, q, JSON.stringify(leadIds)] as [string | null, string, string]));
  for (const id of leadIds) {
    const pick = (i: number) => res[i].filter(r => r.lead_id === id);
    db.memo.set("handover:" + id, { promises: pick(0), tasks: pick(1), quotes: pick(2), concerns: pick(3), rec: pick(4)[0] ?? null,
      convCount: Number(pick(5)[0]?.n || 0), countedConvIds: new Set<number>() });
  }
}

export async function buildHandover(db: Db, lead: Row): Promise<Row> {
  let p = db.memo.get("handover:" + lead.id);
  if (!p) {
    const res = await db.many(HANDOVER_SQL("lead_id = ?").map(([t, q]) => [t, q, lead.id] as [string | null, string, number]));
    p = { promises: res[0], tasks: res[1], quotes: res[2], concerns: res[3], rec: res[4][0] ?? null, convCount: Number(res[5][0]?.n || 0) };
  } else {
    // conversations added earlier in this request are part of the record too
    p = { ...p, convCount: p.convCount + (db.pending.conversations || []).filter(c => c.lead_id === lead.id).length };
  }
  return {
    stage: lead.stage, conversations_on_record: p.convCount,
    open_promises: p.promises.map((x: Row) => ({ id: x.id, text: x.promise_text, promised_for: s(x.promised_for) })),
    open_tasks: p.tasks.map((t: Row) => ({ id: t.id, title: t.title, due_at: s(t.due_at) })),
    offers: p.quotes.map((q: Row) => ({ id: q.id, sku: q.sku, amount: money(q.amount), currency: q.currency,
      discount_pct: q.discount_pct === null ? null : money(q.discount_pct), status: q.status })),
    open_concerns: p.concerns.map((f: Row) => ({ id: f.id, type: f.fact_type, value: f.value })),
    recommended_next_action: p.rec ? { title: p.rec.title, why: p.rec.why } : null,
    no_contact: lead.no_contact,
  };
}

export async function notify(db: Db, userId: number, leadId: number | null, kind: string, message: string, dedupeKey: string) {
  if ((db.pending.notifications || []).some(n => n.dedupe_key === dedupeKey)
      || (!(db.memo.get("notify:fresh-assign") && dedupeKey.startsWith("assign:")) && await db.scalar("SELECT id FROM notifications WHERE dedupe_key = ?", dedupeKey))) return;
  await db.insert("notifications", { user_id: userId, lead_id: leadId, kind, message, dedupe_key: dedupeKey });
}

export async function assignLead(db: Db, lead: Row, toUser: Row | null, o: { actor: Row | null; reason?: string | null;
  source?: string; batchId?: number | null; occurredAt?: Date | null }): Promise<Row | null> {
  if (toUser && (toUser.role !== "ism" || !toUser.is_active)) bad("Leads can only be assigned to an active ISM");
  if (toUser && lead.owner_id === toUser.id) return null;
  const when = o.occurredAt || now();
  const handover = lead.id && lead.owner_id ? await buildHandover(db, lead) : {};
  const a = await db.insert("lead_assignments", { lead_id: lead.id, from_user_id: lead.owner_id ?? null,
    to_user_id: toUser ? toUser.id : null, assigned_at: when, assigned_by_id: o.actor ? o.actor.id : null,
    reason: o.reason ?? null, handover, source: o.source || "manual", batch_id: o.batchId ?? null });
  const prevOwner = lead.owner_id;
  const upd: Row = { owner_id: toUser ? toUser.id : null, assigned_at: when };
  if (lead.stage === "NEW" && !lead.first_attempt_at) upd.tat_breached = false;  // TAT restarts for the new ISM
  await db.update("leads", lead, upd);
  const kind = prevOwner ? "reassigned" : "assigned";
  await addEvent(db, lead, kind, `Lead ${kind} to ${toUser ? toUser.full_name : "nobody"}` + (o.reason ? `: ${o.reason}` : ""), {
    actor: o.actor, actorLabel: o.actor ? null : "Salesforce import", source: o.source || "manual", occurredAt: when,
    data: { from_user_id: prevOwner ?? null, to_user_id: lead.owner_id, handover } });
  if (toUser) await notify(db, toUser.id, lead.id, "lead_assigned", `${lead.name} assigned to you` + (prevOwner ? " with handover notes" : ""),
    `assign:${a.id}:${lead.id}:${when.toISOString()}`);
  return a;
}

export function contactMarkers(lead: Row, when: Date, connected: boolean, outcome: string | null): Row {
  const u: Row = {};
  if (!lead.first_attempt_at || when < lead.first_attempt_at) u.first_attempt_at = when;
  if (connected && (!lead.first_connected_at || when < lead.first_connected_at)) u.first_connected_at = when;
  if (!lead.last_activity_at || when > lead.last_activity_at) u.last_activity_at = when;
  if (outcome === "invalid_number" || outcome === "wrong_number") u.phone_invalid = true;
  return u;
}

export async function updateContactMarkers(db: Db, lead: Row, when: Date, connected: boolean, outcome: string | null) {
  const u = contactMarkers(lead, when, connected, outcome);
  if (Object.keys(u).length) await db.update("leads", lead, u);
}

export async function recordContactAttempt(db: Db, lead: Row, o: { actor: Row | null; channel: string; outcome: string;
  occurredAt?: Date | null; durationSeconds?: number | null; notes?: string | null; source?: string }): Promise<Row> {
  if (!CONTACT_OUTCOMES.includes(o.outcome)) bad(`outcome must be one of ${pyList(CONTACT_OUTCOMES)}`);
  if (!["call", "email", "whatsapp", "sms", "other"].includes(o.channel)) bad("Invalid channel");
  const when = o.occurredAt || now();
  const connected = CONNECTED_OUTCOMES.has(o.outcome);
  const conv = await db.insert("conversations", { lead_id: lead.id, channel: o.channel, direction: "outbound", occurred_at: when,
    duration_seconds: o.durationSeconds ?? null, outcome: o.outcome, is_attempt: true, is_connected: connected,
    ism_id: o.actor ? o.actor.id : null, notes: o.notes ?? null, transcript_status: "RECORD_ONLY" });
  const u = contactMarkers(lead, when, connected, o.outcome);
  if (o.outcome === "do_not_call") { u.no_contact = true; u.no_contact_reason = o.notes || "Learner asked not to be called"; }
  if (Object.keys(u).length) await db.update("leads", lead, u);
  await addEvent(db, lead, "contact_attempt", `${title(o.channel)} attempt: ${o.outcome}` + (connected ? " (connected)" : ""), {
    actor: o.actor, source: o.source || "manual", occurredAt: when, refTable: "conversations", refId: conv.id,
    data: { channel: o.channel, outcome: o.outcome, connected, notes: o.notes ?? null } });
  return conv;
}

const round1 = (x: number) => Math.round(x * 10) / 10;

export function tatStatus(lead: Row, cfg: Row, at?: Date): Row {
  const t = at || now();
  if (!lead.assigned_at) return { state: "unassigned" };
  const assigned: Date = lead.assigned_at;
  const deadline = new Date(assigned.getTime() + Number(cfg.new_tat_minutes) * 60_000);
  const fa: Date | null = lead.first_attempt_at;
  if (fa && fa.getTime() >= assigned.getTime() - 60_000) {
    const met = fa <= deadline;
    return { state: met ? "met" : "breached_then_attempted", deadline: iso(deadline), first_attempt_at: iso(fa),
      minutes_to_first_attempt: round1((fa.getTime() - assigned.getTime()) / 60_000) };
  }
  if (lead.stage !== "NEW") return { state: "not_applicable" };
  const remaining = (deadline.getTime() - t.getTime()) / 60_000;
  const state = remaining < 0 ? "breached" : remaining <= Number(cfg.tat_warning_minutes) ? "due_soon" : "pending";
  return { state, deadline: iso(deadline), minutes_remaining: round1(remaining) };
}

/** Flag and escalate first-attempt TAT breaches (notifies owner + Admin, deduplicated). */
export async function scanTatBreaches(db: Db, cfg: Row, at?: Date): Promise<number> {
  const t = at || now();
  const admin = await db.first("users", "SELECT * FROM users WHERE role = 'admin'");
  let count = 0;
  for (const lead of await db.all("leads", "SELECT * FROM leads WHERE stage = 'NEW' AND first_attempt_at IS NULL AND assigned_at IS NOT NULL")) {
    const st = tatStatus(lead, cfg, t);
    if (st.state !== "breached") continue;
    if (!lead.tat_breached) {
      await db.update("leads", lead, { tat_breached: true });
      await addEvent(db, lead, "tat_breached", "First-attempt TAT breached", { actorLabel: "TAT monitor", source: "system", data: st });
    }
    const key = `tat:${lead.id}:${lead.assigned_at.toISOString()}`;
    if (lead.owner_id) await notify(db, lead.owner_id, lead.id, "tat_breach", `First-attempt TAT breached for ${lead.name}`, key + ":o");
    if (admin) await notify(db, admin.id, lead.id, "tat_escalation", `Escalation: TAT breached for ${lead.name}`, key + ":a");
    count++;
  }
  return count;
}
