// Lead profiles, stages, assignment, timeline, contact attempts, conversations, facts, quotes, catalog.
// Mirror of backend/app/routers/leads.py.
import { audit, currentUser, getLeadForUser, isAdmin, leadScope, requireAdmin } from "../auth";
import { getConfig } from "../config";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { SalesforceUrlError, normalise } from "../sfurl";
import * as svc from "../services/leads";
import { addSummary, addTranscript, markRetrieval, storeFacts, TRANSCRIPT_STATUSES } from "../services/conversations";
import { localDay } from "./management";
import { localParts } from "../services/callingHours";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const daysBetween = (a: Date, b: Date) => Math.round(((a.getTime() - b.getTime()) / 86400_000) * 10) / 10;

export function leadOut(l: Row, cfg: Row, ownerName: string | null = null): Row {
  return {
    id: l.id, lead_uid: l.lead_uid, sf_lead_id: l.sf_lead_id, name: l.name, email: l.email, phone: l.phone, country: l.country,
    cluster: l.cluster, owner_id: l.owner_id, owner_name: ownerName, stage: l.stage, stage_label: svc.STAGE_LABELS[l.stage],
    stage_changed_at: iso(l.stage_changed_at), assigned_at: iso(l.assigned_at), enquiry_date: iso(l.enquiry_date), source: l.source,
    course_interest: l.course_interest, sku: l.sku, last_activity_at: iso(l.last_activity_at), enrolment_status: l.enrolment_status,
    first_attempt_at: iso(l.first_attempt_at), first_connected_at: iso(l.first_connected_at), no_contact: !!l.no_contact,
    no_contact_reason: l.no_contact_reason, no_contact_until: iso(l.no_contact_until), phone_invalid: !!l.phone_invalid,
    preferred_channel: l.preferred_channel, preferred_contact_time: l.preferred_contact_time, stage_details: l.stage_details,
    learner_profile: l.learner_profile, data_as_of: iso(l.data_as_of),
    deal_value: l.estimated_value ?? null, collected_amount: l.collected_amount ?? null, value_currency: l.value_currency ?? null,
    tat: l.stage === "NEW" ? svc.tatStatus(l, cfg) : null, days_in_stage: daysBetween(now(), l.stage_changed_at),
  };
}

export const DIALER_ID_RE = /\b(rc\d{6,})\b/i;

/** Link to the dialer's own page for this call (opened by the user; never fetched here). */
export function dialerLink(name: string | null, cfg: Row): string | null {
  const tpl = String(cfg.dialer_conversation_url || "");
  if (!name || !/^rc\d{6,}$/i.test(name) || !tpl.startsWith("https://") || !tpl.includes("{name}")) return null;
  return tpl.replace("{name}", name.toLowerCase());
}

/** Transcripts, summaries and sources for many conversations in one round trip. */
export async function convChildren(db: Db, ids: number[]): Promise<Map<number, [Row[], Row[], Row[]]>> {
  const m = new Map<number, [Row[], Row[], Row[]]>(ids.map(i => [i, [[], [], []]]));
  if (!ids.length) return m;
  const j = JSON.stringify(ids);
  const res = await db.many([
    ["transcripts", "SELECT * FROM transcripts WHERE conversation_id IN (SELECT value FROM json_each(?)) ORDER BY id", j],
    ["conversation_summaries", "SELECT * FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?)) ORDER BY id", j],
    ["conversation_sources", "SELECT * FROM conversation_sources WHERE conversation_id IN (SELECT value FROM json_each(?)) ORDER BY id", j]]);
  res.forEach((rows, k) => rows.forEach(r => m.get(r.conversation_id)?.[k].push(r)));
  for (const k of ["transcripts", "conversation_summaries", "conversation_sources"] as const)
    for (const r of db.pending[k] || []) { const e = m.get(r.conversation_id); if (e) e[k === "transcripts" ? 0 : k === "conversation_summaries" ? 1 : 2].push(r); }
  return m;
}

export async function convOut(db: Db, c: Row, cfg: Row, full = true, pre?: [Row[], Row[], Row[]]): Promise<Row> {
  const [tx, sm, src] = pre ?? (await convChildren(db, [c.id])).get(c.id)!;
  return {
    id: c.id, channel: c.channel, conversation_name: c.conversation_name, sf_record_id: c.sf_record_id,
    dialer_url: dialerLink(c.conversation_name, cfg), original_url: c.original_url, normalized_url: c.normalized_url,
    occurred_at: iso(c.occurred_at), duration_seconds: c.duration_seconds, outcome: c.outcome, is_attempt: !!c.is_attempt,
    is_connected: !!c.is_connected, transcript_status: c.transcript_status, notes: c.notes,
    transcripts: tx.map(t => ({ id: t.id, content: full ? t.content : t.content.slice(0, 300), completeness: t.completeness, source: t.source_type,
      retrieved_at: iso(t.retrieved_at) })),
    summaries: sm.map(s => ({ id: s.id, summary: s.summary, source: s.source_type, created_at: iso(s.created_at) })),
    sources: src.map(s => ({ type: s.source_type, status: s.retrieval_status, detail: s.detail, at: iso(s.retrieved_at), batch_id: s.batch_id })),
  };
}

export const quoteOut = (q: Row) => ({ id: q.id, sku: q.sku, amount: svc.money(q.amount), currency: q.currency,
  discount_pct: q.discount_pct === null ? null : svc.money(q.discount_pct), payment_plan: q.payment_plan, valid_until: iso(q.valid_until),
  status: q.status, source: q.source, notes: q.notes, evidence_quote: q.evidence_quote, created_at: iso(q.created_at), approved_at: iso(q.approved_at) });

const courseOut = (c: Row) => ({ id: c.id, sku: c.sku, name: c.name, eligibility: c.eligibility, curriculum: c.curriculum, duration: c.duration,
  exam_details: c.exam_details, batch_info: c.batch_info, policies: c.policies, list_price: c.list_price === null ? null : svc.money(c.list_price),
  currency: c.currency, is_active: !!c.is_active, verified_at: iso(c.verified_at), aliases: Array.isArray(c.aliases) ? c.aliases : [] });

const ISM_FIELDS = new Set(["preferred_channel", "preferred_contact_time", "learner_profile"]);
const SF_ID = /^[A-Za-z0-9_\-]{3,64}$/;
const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

async function ownerName(db: Db, id: number | null) {
  return id ? (await db.scalar("SELECT full_name FROM users WHERE id = ?", id)) ?? null : null;
}

export function leadRoutes(r: Router, db: Db) {
  r.get("/api/stages", async () => svc.STAGES.map(s => ({ code: s, label: svc.STAGE_LABELS[s] })));

  r.get("/api/leads", async ({ req, url }) => {
    const user = await currentUser(db, req);
    const p = url.searchParams;
    const [w, a] = leadScope(user);
    const where = [w], args: unknown[] = [...a];
    const q = p.get("q");
    if (q && q.length > 100) throw new HttpError(422, "Validation failed", [{ field: "q", message: "String should have at most 100 characters" }]);
    if (p.get("stage")) { where.push("l.stage = ?"); args.push(p.get("stage")); }
    if (p.get("owner_id") && isAdmin(user)) { where.push("l.owner_id = ?"); args.push(intParam(p.get("owner_id"), "owner_id")); }
    if (p.get("country")) { where.push("l.country = ?"); args.push(p.get("country")); }
    if (p.get("cluster")) { where.push("l.cluster = ?"); args.push(p.get("cluster")); }
    // Created-in-period filter (local report days), the same rule Team pulse uses, so its counts open as the same list.
    if (p.get("from") || p.get("to")) {
      const from = p.get("from") || "0000-01-01", to = p.get("to") || "9999-12-31";
      if (!DAY.test(from) || !DAY.test(to)) throw new HttpError(422, "from/to must be YYYY-MM-DD");
      const off = localParts(new Date(), (await getConfig(db)).report_timezone || "Asia/Kolkata").offsetMin;
      where.push(`${localDay("l.enquiry_date", off)} BETWEEN ? AND ?`); args.push(from, to);
    }
    if (q) {
      // name, email, phone (any formatting), Lead ID, or a call's rc… ID
      const like = `%${q.trim()}%`;
      const digits = q.replace(/\D/g, "");
      let cond = "l.name LIKE ? OR l.email LIKE ? OR l.phone LIKE ? OR l.sf_lead_id LIKE ? OR l.id IN (SELECT lead_id FROM conversations WHERE lower(conversation_name) = lower(?))";
      args.push(like, like, like, like, q.trim());
      if (digits.length >= 6) { cond += " OR replace(l.phone, '+', '') LIKE ?"; args.push(`%${digits.slice(-10)}%`); }
      where.push(`(${cond})`);
    }
    const W = where.join(" AND ");
    const total = await db.scalar(`SELECT count(*) FROM leads l WHERE ${W}`, ...args);
    const page = Math.max(Number(p.get("page") || 1), 1);
    const size = Math.max(1, Math.min(Number(p.get("page_size") || 50), 200));
    const rows = await db.all("leads", `SELECT * FROM leads l WHERE ${W} ORDER BY l.stage_changed_at DESC LIMIT ? OFFSET ?`, ...args, size, (page - 1) * size);
    const cfg = await getConfig(db);
    const names = Object.fromEntries((await db.raw("SELECT id, full_name FROM users")).map(u => [u.id, u.full_name]));
    return { total, page: Number(p.get("page") || 1), items: rows.map(l => leadOut(l, cfg, names[l.owner_id] ?? null)) };
  });

  r.get("/api/leads/summary", async ({ req }) => {
    const user = await currentUser(db, req);
    const cfg = await getConfig(db);
    const [w, a] = leadScope(user);
    const counts = Object.fromEntries((await db.raw(`SELECT stage, count(*) AS n FROM leads l WHERE ${w} GROUP BY stage`, ...a)).map(x => [x.stage, x.n]));
    const tat = (await db.all("leads", `SELECT * FROM leads l WHERE stage = 'NEW' AND ${w}`, ...a))
      .map(l => ({ lead_id: l.id, name: l.name, ...svc.tatStatus(l, cfg) }) as Row);
    return { stages: svc.STAGES.map(s => ({ code: s, label: svc.STAGE_LABELS[s], count: counts[s] ?? 0 })),
      tat_alerts: tat.filter(t => ["breached", "due_soon"].includes(t.state)), tat_upcoming: tat.filter(t => t.state === "pending") };
  });

  r.post("/api/leads", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).str("sf_lead_id", { max: 64, pattern: SF_ID }).str("name", { req: true, min: 1, max: 255 })
      .str("email", { max: 255 }).str("phone", { max: 64 }).str("country", { max: 64 }).str("cluster", { max: 64 })
      .str("course_interest", { max: 255 }).str("sku", { max: 128 }).str("source", { max: 128 }).dt("enquiry_date").int("owner_id").done();
    if (v.sf_lead_id && await db.scalar("SELECT id FROM leads WHERE sf_lead_id = ?", v.sf_lead_id))
      throw new HttpError(409, "Lead with this Salesforce ID already exists");
    const dup: string[] = [], dargs: unknown[] = [];
    if (v.email) { dup.push("email = ?"); dargs.push(v.email.toLowerCase()); }
    if (v.phone) { dup.push("phone = ?"); dargs.push(v.phone); }
    if (dup.length && await db.scalar(`SELECT id FROM leads WHERE ${dup.join(" OR ")}`, ...dargs))
      throw new HttpError(409, "A lead with this email/phone already exists (duplicate profile prevented)");
    const { owner_id, ...data } = v;
    if (data.email) data.email = data.email.toLowerCase();
    const lead = await db.insert("leads", { ...data, stage_details: {}, learner_profile: {} });
    await db.insert("lead_stage_history", { lead_id: lead.id, to_stage: lead.stage, source: "manual", changed_by_id: admin.id, reason: "Created manually" });
    await svc.addEvent(db, lead, "lead_created", "Lead created manually", { actor: admin });
    if (owner_id) await svc.assignLead(db, lead, await db.get("users", owner_id), { actor: admin, reason: "Initial assignment" });
    await audit(db, admin.id, "lead_created", "lead", lead.id);
    return leadOut(lead, await getConfig(db));
  }, 201);

  r.get("/api/leads/{id}", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const out = leadOut(lead, await getConfig(db), await ownerName(db, lead.owner_id));
    out.assignments = (await db.all("lead_assignments", "SELECT * FROM lead_assignments WHERE lead_id = ? ORDER BY assigned_at, id", lead.id))
      .map(a => ({ from_user_id: a.from_user_id, to_user_id: a.to_user_id, at: iso(a.assigned_at), reason: a.reason, source: a.source, handover: a.handover }));
    out.stage_history = (await db.all("lead_stage_history", "SELECT * FROM lead_stage_history WHERE lead_id = ? ORDER BY changed_at, id", lead.id))
      .map(h => ({ from: h.from_stage, to: h.to_stage, at: iso(h.changed_at), reason: h.reason, source: h.source, details: h.details }));
    out.field_history = (await db.all("lead_field_history", "SELECT * FROM lead_field_history WHERE lead_id = ? ORDER BY changed_at DESC, id DESC LIMIT 200", lead.id))
      .map(h => ({ field: h.field, old: h.old_value, new: h.new_value, at: iso(h.changed_at), source: h.source }));
    return out;
  });

  r.patch("/api/leads/{id}", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { set } = new V(await readJson(req)).str("preferred_channel", { max: 32 }).str("preferred_contact_time", { max: 64 }).obj("learner_profile")
      .str("name", { max: 255 }).str("email", { max: 255 }).str("phone", { max: 64 }).str("country", { max: 64 }).str("cluster", { max: 64 })
      .str("course_interest", { max: 255 }).str("sku", { max: 128 }).str("enrolment_status", { max: 64 }).str("correction_reason", { max: 500 }).done();
    const data: Row = { ...set };
    const reason = data.correction_reason ?? null;
    delete data.correction_reason;
    const forbidden = Object.keys(data).filter(k => !ISM_FIELDS.has(k)).sort();
    if (forbidden.length && !isAdmin(user)) throw new HttpError(403, `ISMs cannot change: ${forbidden.join(", ")}`);
    if ("learner_profile" in data) {
      const prof = { ...(lead.learner_profile || {}), ...(data.learner_profile || {}) };
      delete data.learner_profile;
      await db.update("leads", lead, { learner_profile: prof });
      await svc.addEvent(db, lead, "profile_updated", "Learner profile updated", { actor: user });
    }
    const changed = await svc.applyFieldChanges(db, lead, data, { source: "manual", actor: user });
    if (changed.length) await audit(db, user.id, "lead_updated", "lead", lead.id, { fields: changed, reason });
    return leadOut(lead, await getConfig(db));
  });

  r.post("/api/leads/{id}/stage", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("to_stage", { req: true }).str("reason", { max: 2000 }).obj("details", { def: {} }).done();
    await svc.changeStage(db, lead, v.to_stage, { actor: user, reason: v.reason, details: v.details || {} });
    await audit(db, user.id, "stage_changed", "lead", lead.id, { to: v.to_stage });
    return leadOut(lead, await getConfig(db));
  });

  r.post("/api/leads/{id}/hold/extend", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("new_followup_date", { req: true }).str("reason", { req: true, min: 1, max: 1000 }).done();
    await svc.extendHold(db, lead, v.new_followup_date, v.reason, user);
    return leadOut(lead, await getConfig(db));
  });

  r.post("/api/leads/{id}/assign", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), admin);
    const { v } = new V(await readJson(req)).int("to_user_id", { req: true }).str("reason", { max: 1000 }).done();
    const to = await db.get("users", v.to_user_id);
    if (!to) throw new HttpError(404, "User not found");
    const a = await svc.assignLead(db, lead, to, { actor: admin, reason: v.reason });
    await audit(db, admin.id, "lead_assigned", "lead", lead.id, { to: to.id });
    return { lead: leadOut(lead, await getConfig(db), to.full_name), handover: a ? a.handover : null };
  });

  r.get("/api/leads/{id}/timeline", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    return (await db.all("lead_timeline_events", "SELECT * FROM lead_timeline_events WHERE lead_id = ? ORDER BY occurred_at DESC, id DESC", lead.id))
      .map(e => ({ id: e.id, type: e.event_type, at: iso(e.occurred_at), recorded_at: iso(e.recorded_at), actor: e.actor_label, source: e.source,
        summary: e.summary, data: e.data, ref: e.ref_table ? { table: e.ref_table, id: e.ref_id } : null }));
  });

  r.post("/api/leads/{id}/notes", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("text", { req: true, min: 1, max: 10000 }).done();
    const ev = await svc.addEvent(db, lead, "ism_note", v.text.slice(0, 2000), { actor: user, data: { full_text: v.text } });
    const n = await storeFacts(db, lead, null, v.text, "ism_note", user);
    return { event_id: ev.id, facts_extracted: n };
  }, 201);

  r.post("/api/leads/{id}/attempts", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("channel", { def: "call" }).str("outcome", { req: true }).dt("occurred_at")
      .int("duration_seconds", { ge: 0, le: 36000 }).str("notes", { max: 5000 }).done();
    if (lead.no_contact && ["call", "whatsapp", "sms", "email"].includes(v.channel)) throw new HttpError(409, "Lead has an explicit no-contact instruction");
    const conv = await svc.recordContactAttempt(db, lead, { actor: user, channel: v.channel, outcome: v.outcome, occurredAt: v.occurred_at,
      durationSeconds: v.duration_seconds, notes: v.notes });
    return { conversation_id: conv.id, connected: !!conv.is_connected, lead: leadOut(lead, await getConfig(db)) };
  }, 201);

  r.post("/api/leads/{id}/no-contact", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).bool("no_contact", { req: true }).str("reason", { req: true, min: 1, max: 1000 }).dt("until").done();
    if (!v.no_contact && !isAdmin(user)) throw new HttpError(403, "Only Admin can lift a no-contact instruction (learner-initiated contact only)");
    const sd: Row = { ...(lead.stage_details || {}) };
    if (!v.no_contact) delete sd.no_contact_signal;
    else if (sd.no_contact_signal) sd.no_contact_signal = { ...sd.no_contact_signal, confirmed: true };
    await db.update("leads", lead, { no_contact: v.no_contact && v.until === null, no_contact_until: v.no_contact ? v.until : null,
      no_contact_reason: v.reason, stage_details: sd });
    await svc.addEvent(db, lead, "no_contact_" + (v.no_contact ? "set" : "lifted"), v.reason, { actor: user, data: { until: iso(v.until) } });
    await audit(db, user.id, "no_contact_changed", "lead", lead.id, { no_contact: v.no_contact, reason: v.reason, until: iso(v.until) });
    return leadOut(lead, await getConfig(db));
  });

  r.patch("/api/leads/{id}/converted", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const val = new V(await readJson(req));
    for (const f of ["purchased_sku", "enrolment_date", "course_start", "course_completion", "learning_progress", "exam_status", "satisfaction",
      "next_certification_interest"]) val.str(f);
    const { set } = val.bool("referral_eligible").str("add_service_issue", { max: 2000 }).int("resolve_service_issue_index").done();
    if (lead.stage !== "CONVERTED") throw new HttpError(409, "Lead is not Converted");
    const sd: Row = { ...(lead.stage_details || {}) };
    const cv: Row = { ...(sd.CONVERTED || {}) };
    const data: Row = { ...set };
    const issue = data.add_service_issue, resolve = data.resolve_service_issue_index;
    delete data.add_service_issue; delete data.resolve_service_issue_index;
    Object.assign(cv, data);
    const issues = [...(cv.service_issues || [])];
    if (issue) issues.push({ description: issue, status: "open", raised_at: now().toISOString(), by: user.id });
    if (resolve !== undefined && resolve !== null) {
      if (!(resolve >= 0 && resolve < issues.length)) throw new HttpError(422, "Invalid service issue index");
      issues[resolve] = { ...issues[resolve], status: "resolved", resolved_at: now().toISOString() };
    }
    cv.service_issues = issues;
    sd.CONVERTED = cv;
    await db.update("leads", lead, { stage_details: sd });
    await svc.addEvent(db, lead, "post_enrolment_update", "Post-enrolment details updated", { actor: user, data: set });
    return leadOut(lead, await getConfig(db));
  });

  // ------------------------------------------------------------ conversations
  r.get("/api/leads/{id}/conversations", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const cfg = await getConfig(db);
    const rows = await db.all("conversations", "SELECT * FROM conversations WHERE lead_id = ? ORDER BY occurred_at IS NULL, occurred_at DESC", lead.id);
    const kids = await convChildren(db, rows.map(c => c.id));
    return Promise.all(rows.map(c => convOut(db, c, cfg, true, kids.get(c.id))));
  });

  r.post("/api/leads/{id}/conversations", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("channel", { def: "call" }).str("conversation_name", { max: 64 }).str("url", { max: 2048 })
      .dt("occurred_at").int("duration_seconds", { ge: 0, le: 36000 }).str("outcome", { max: 48 }).bool("connected", { def: false })
      .str("transcript", { max: 500000 }).str("summary", { max: 50000 }).done();
    const cfg = await getConfig(db);
    let rec: ReturnType<typeof normalise> | null = null;
    if (v.url) {
      try { rec = normalise(v.url, cfg.salesforce_host); } catch (e) {
        if (e instanceof SalesforceUrlError) throw new HttpError(422, `Conversation URL rejected: ${e.message}`);
        throw e;
      }
      if (await db.scalar("SELECT id FROM conversations WHERE sf_record_key = ?", rec!.record_key))
        throw new HttpError(409, "This Salesforce conversation record already exists");
    }
    const c = await db.insert("conversations", { lead_id: lead.id, channel: v.channel, conversation_name: v.conversation_name,
      sf_record_id: rec?.record_id ?? null, sf_record_key: rec?.record_key ?? null, original_url: rec?.original_url ?? null,
      normalized_url: rec?.normalized_url ?? null, occurred_at: v.occurred_at || now(), duration_seconds: v.duration_seconds,
      outcome: v.outcome, is_connected: v.connected, ism_id: user.id, transcript_status: "RECORD_ONLY" });
    await db.insert("conversation_sources", { conversation_id: c.id, source_type: "manual", retrieval_status: "RECORD_ONLY", detail: `Entered by ${user.full_name}` });
    await svc.updateContactMarkers(db, lead, c.occurred_at, !!c.is_connected, c.outcome);
    await svc.addEvent(db, lead, "conversation", `${title(c.channel)} recorded: ${c.outcome || "no outcome"}`, { actor: user,
      occurredAt: c.occurred_at, refTable: "conversations", refId: c.id });
    if (v.transcript) await addTranscript(db, c, lead, v.transcript, { sourceType: "manual", actor: user });
    if (v.summary) await addSummary(db, c, lead, v.summary, { sourceType: "manual", actor: user });
    return convOut(db, c, cfg);
  }, 201);

  async function convForUser(cid: number, user: Row): Promise<[Row, Row]> {
    const c = await db.get("conversations", cid);
    if (!c) throw new HttpError(404, "Conversation not found");
    return [c, await getLeadForUser(db, c.lead_id, user)];
  }

  r.post("/api/conversations/{cid}/transcript", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const [c, lead] = await convForUser(intParam(params.cid, "cid"), user);
    const { v } = new V(await readJson(req)).str("content", { req: true, min: 1, max: 500000 }).bool("partial", { def: false }).done();
    const added = await addTranscript(db, c, lead, v.content, { sourceType: "manual", partial: v.partial, actor: user });
    return { added, transcript_status: c.transcript_status };
  }, 201);

  r.post("/api/conversations/{cid}/summary", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const [c, lead] = await convForUser(intParam(params.cid, "cid"), user);
    const { v } = new V(await readJson(req)).str("content", { req: true, min: 1, max: 500000 }).bool("partial", { def: false }).done();
    const added = await addSummary(db, c, lead, v.content, { sourceType: "manual", actor: user });
    return { added, transcript_status: c.transcript_status };
  }, 201);

  r.post("/api/conversations/{cid}/retrieval-status", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const [c] = await convForUser(intParam(params.cid, "cid"), admin);
    const { v } = new V(await readJson(req)).str("status", { req: true }).str("detail", { req: true, max: 1000 }).done();
    if (!TRANSCRIPT_STATUSES.includes(v.status)) throw new HttpError(422, `status must be one of [${TRANSCRIPT_STATUSES.map(s => `'${s}'`).join(", ")}]`);
    await markRetrieval(db, c, v.status, "manual", v.detail);
    return { transcript_status: c.transcript_status };
  });

  // ------------------------------------------------------------ facts
  r.get("/api/leads/{id}/facts", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    return (await db.all("lead_facts", "SELECT * FROM lead_facts WHERE lead_id = ? ORDER BY id DESC", lead.id))
      .map(f => ({ id: f.id, type: f.fact_type, value: f.value, quote: f.evidence_quote, source: f.evidence_source, conversation_id: f.conversation_id,
        status: f.status, extracted_by: f.extracted_by, created_at: iso(f.created_at) }));
  });

  r.post("/api/leads/{id}/facts", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("fact_type", { req: true, max: 40 }).str("value", { req: true, min: 1, max: 2000 })
      .str("evidence_quote", { max: 2000 }).int("conversation_id").done();
    if (v.conversation_id) {
      const c = await db.get("conversations", v.conversation_id);
      if (!c || c.lead_id !== lead.id) throw new HttpError(422, "Conversation does not belong to this lead");
    }
    const f = await db.insert("lead_facts", { lead_id: lead.id, conversation_id: v.conversation_id, fact_type: v.fact_type, value: v.value,
      evidence_quote: v.evidence_quote, evidence_source: "ism_note", extracted_by: "manual", created_by_id: user.id });
    await svc.addEvent(db, lead, "fact_recorded", `${v.fact_type}: ${v.value.slice(0, 120)}`, { actor: user, refTable: "lead_facts", refId: f.id });
    return { id: f.id };
  }, 201);

  r.patch("/api/facts/{fid}", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const f = await db.get("lead_facts", intParam(params.fid, "fid"));
    const { v } = new V(await readJson(req)).str("status", { req: true }).done();
    if (!f) throw new HttpError(404, "Not found");
    const lead = await getLeadForUser(db, f.lead_id, user);
    if (!["open", "resolved", "superseded", "rejected"].includes(v.status)) throw new HttpError(422, "Invalid status");
    await db.update("lead_facts", f, { status: v.status, resolved_at: v.status !== "open" ? now() : null });
    await svc.addEvent(db, lead, "fact_status", `${f.fact_type} marked ${v.status}: ${f.value.slice(0, 100)}`, { actor: user, refTable: "lead_facts", refId: f.id });
    return { ok: true };
  });

  // ------------------------------------------------------------ quotes (AI never changes these)
  r.get("/api/leads/{id}/quotes", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    return (await db.all("commercial_quotes", "SELECT * FROM commercial_quotes WHERE lead_id = ? ORDER BY id DESC", lead.id)).map(quoteOut);
  });

  r.post("/api/leads/{id}/quotes", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("sku", { max: 128 }).num("amount", { req: true, gt: 0 }).str("currency", { req: true, min: 3, max: 8 })
      .num("discount_pct", { ge: 0, le: 100 }).str("payment_plan", { max: 255 }).dt("valid_until").str("status", { def: "pending_approval" })
      .int("evidence_conversation_id").str("evidence_quote", { max: 2000 }).str("notes", { max: 2000 }).done();
    if (!["pending_approval", "discussed"].includes(v.status)) throw new HttpError(422, "New quotes must be pending_approval or discussed; only Admin approves");
    const q = await db.insert("commercial_quotes", { lead_id: lead.id, ...v, currency: v.currency.toUpperCase(), amount: Number(Number(v.amount).toFixed(2)),
      source: "manual", created_by_id: user.id });
    const amt = svc.money(q.amount), disc = q.discount_pct ? svc.money(q.discount_pct) : null;
    await svc.addEvent(db, lead, "quote_" + v.status, `Quote ${q.currency} ${amt}` + (disc ? ` (${disc}% discount)` : "") + ` — ${v.status}`, {
      actor: user, refTable: "commercial_quotes", refId: q.id });
    await audit(db, user.id, "quote_created", "commercial_quote", q.id, { ...v, valid_until: iso(v.valid_until) });
    return quoteOut(q);
  }, 201);

  r.post("/api/quotes/{qid}/{decision}", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const decision = params.decision;
    if (!["approve", "reject"].includes(decision)) throw new HttpError(404, "Not found");
    const body = await req.text();
    const { v } = new V(body ? JSON.parse(body) : {}).str("note", { max: 1000 }).done();
    const q = await db.get("commercial_quotes", intParam(params.qid, "qid"));
    if (!q) throw new HttpError(404, "Quote not found");
    const lead = (await db.get("leads", q.lead_id))!;
    if (decision === "approve") {
      for (const o of await db.all("commercial_quotes", `SELECT * FROM commercial_quotes WHERE lead_id = ? AND sku IS ? AND id != ?
          AND status IN ('approved','discussed','pending_approval')`, q.lead_id, q.sku, q.id))
        await db.update("commercial_quotes", o, { status: "superseded" });
      await db.update("commercial_quotes", q, { status: "approved", approved_by_id: admin.id, approved_at: now() });
    } else await db.update("commercial_quotes", q, { status: "rejected" });
    await db.update("commercial_quotes", q, { notes: ((q.notes || "") + `\n[${decision}] ${v.note || ""}`).trim() });
    await svc.addEvent(db, lead, `quote_${decision}d`, `Quote #${q.id} ${q.currency} ${svc.money(q.amount)} ${decision}d`, { actor: admin,
      refTable: "commercial_quotes", refId: q.id });
    await audit(db, admin.id, `quote_${decision}d`, "commercial_quote", q.id);
    return quoteOut(q);
  });

  // ------------------------------------------------------------ course catalog
  r.get("/api/catalog", async ({ req }) => {
    await currentUser(db, req);
    return (await db.all("course_catalog", "SELECT * FROM course_catalog ORDER BY sku")).map(courseOut);
  });

  r.post("/api/catalog", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).str("sku", { req: true, min: 1, max: 128 }).str("name", { req: true, min: 1, max: 255 })
      .str("eligibility").str("curriculum").str("duration").str("exam_details").obj("batch_info", { def: {} }).str("policies")
      .num("list_price", { ge: 0 }).str("currency").bool("is_active", { def: true }).bool("mark_verified", { def: false }).done();
    const { mark_verified, ...data } = v;
    let c = await db.first("course_catalog", "SELECT * FROM course_catalog WHERE sku = ?", v.sku);
    if (!c) c = await db.insert("course_catalog", data);
    else await db.update("course_catalog", c, data);
    if (mark_verified) await db.update("course_catalog", c, { verified_at: now(), verified_by_id: admin.id });
    await audit(db, admin.id, "course_upserted", "course_catalog", c.id, { sku: c.sku, verified: mark_verified });
    return courseOut(c);
  }, 201);
}
