// Evidence-based lead intelligence (mirror of backend/app/intelligence/engine.py): Revenue Protection checks,
// stage workflows, Next Best Action, calling preparation, freshness and confidence.
// - Only evidence in the database is used; missing evidence is disclosed and lowers confidence.
// - The engine never changes price, discount, payment, refund/retake, course/SKU or stage. It only recommends.
// - Explicit no-contact instructions BLOCK any contact recommendation.
import { Db, Row, iso, now as utcnow } from "./db";
import { callingWindow, localParts } from "./services/callingHours";
import { addEvent, money, tatStatus } from "./services/leads";

export const ENGINE_VERSION = "rules-1.0";
const COMMERCIAL_PROMISE_WORDS = ["discount", "%", "refund", "retake", "guarantee", "free", "waive", "emi", "scholarship", "price", "fee", "cashback", "extend"];
const CONTACT_ACTIONS = new Set(["call_now", "call_at_window", "send_approved_info", "clarify_eligibility", "resolve_concern", "answer_question",
  "fulfil_promise", "confirm_decision", "follow_up_call", "switch_channel", "rediscovery_call", "re_engage", "verify_contact_details",
  "explore_next_certification", "resolve_service_issue", "revisit_issue"]);
const DAY = 86400_000, HOUR = 3600_000;

export function parse(d: unknown): Date | null {
  if (!d) return null;
  const s = String(d).trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?([+-]\d{2}:?\d{2}|Z)?$/.test(s)) return null;
  let t = s.length === 10 ? s + "T00:00:00" : s.replace(" ", "T");
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(t)) t += "Z";
  const x = new Date(t);
  return isNaN(x.getTime()) ? null : x;
}
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const ymdhm = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
const days = (a: Date, b: Date) => (a.getTime() - b.getTime()) / DAY;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
/** Python dict repr, e.g. {'morning': 2}. */
const pyDict = (o: Row) => Object.keys(o).length ? "{" + Object.entries(o).map(([k, v]) => `'${k}': ${v}`).join(", ") + "}" : "{}";
const pyRound = (x: number) => { const f = Math.floor(x), d = x - f; return d > 0.5 ? f + 1 : d < 0.5 ? f : (f % 2 === 0 ? f : f + 1); };

// ---------------------------------------------------------------- evidence
export type Ev = Row & { lead: Row; conversations: Row[]; transcripts: Row[]; summaries: Row[]; facts: Row[]; facts_by_type: Record<string, Row[]>;
  quotes: Row[]; promises: Row[]; tasks: Row[]; actions: Row[]; stages: Row[]; course: Row | null; duplicates: number[]; last_batch: Row | null;
  owner: Row | null; field_history: Row[] };

/** Evidence for many leads in ONE D1 round trip. `light` skips transcript/summary text (reports, risk). */
export async function gatherMany(db: Db, leads: Row[], light = false): Promise<Map<number, Ev>> {
  const out = new Map<number, Ev>();
  if (!leads.length) return out;
  const ids = JSON.stringify(leads.map(l => l.id));
  const IN = "IN (SELECT value FROM json_each(?))";
  const convIds = `IN (SELECT id FROM conversations WHERE lead_id ${IN})`;
  const emails = JSON.stringify([...new Set(leads.map(l => l.email).filter(Boolean))]);
  const phones = JSON.stringify([...new Set(leads.map(l => l.phone).filter(Boolean))]);
  const skus = JSON.stringify([...new Set(leads.map(l => l.sku).filter(Boolean))]);
  // light mode (reports, revenue at risk across all leads): only the columns the analysis reads
  const ccols = light ? "id, lead_id, channel, conversation_name, occurred_at, duration_seconds, outcome, is_attempt, is_connected, ism_id, transcript_status, normalized_url" : "*";
  const fcols = light ? "id, lead_id, conversation_id, fact_type, value, evidence_quote, evidence_source, extracted_by, status, created_at, resolved_at" : "*";
  const tcols = light ? "id, conversation_id, completeness, retrieved_at, '' AS content" : "*";
  const scols = light ? "id, conversation_id, created_at, '' AS summary" : "*";
  const [convs, tx, sm, facts, quotes, promises, tasks, actions, stages, courses, dupRows, batch, users, fh] = await db.many([
    ["conversations", `SELECT ${ccols} FROM conversations WHERE lead_id ${IN} ORDER BY occurred_at IS NULL, occurred_at DESC, id DESC`, ids],
    ["transcripts", `SELECT ${tcols} FROM transcripts WHERE conversation_id ${convIds} ORDER BY id`, ids],
    ["conversation_summaries", `SELECT ${scols} FROM conversation_summaries WHERE conversation_id ${convIds} ORDER BY id`, ids],
    ["lead_facts", `SELECT ${fcols} FROM lead_facts WHERE lead_id ${IN} ORDER BY id`, ids],
    ["commercial_quotes", `SELECT * FROM commercial_quotes WHERE lead_id ${IN} ORDER BY id`, ids],
    ["follow_up_promises", `SELECT * FROM follow_up_promises WHERE lead_id ${IN} ORDER BY id`, ids],
    ["follow_up_tasks", `SELECT * FROM follow_up_tasks WHERE lead_id ${IN} ORDER BY id`, ids],
    ["follow_up_actions", `SELECT * FROM follow_up_actions WHERE lead_id ${IN} ORDER BY id`, ids],
    ["lead_stage_history", `SELECT * FROM lead_stage_history WHERE lead_id ${IN} ORDER BY changed_at, id`, ids],
    ["course_catalog", `SELECT * FROM course_catalog WHERE sku IN (SELECT value FROM json_each(?))`, skus],
    [null, `SELECT id, email, phone FROM leads WHERE email IN (SELECT value FROM json_each(?)) OR phone IN (SELECT value FROM json_each(?))`, emails, phones],
    ["import_batches", "SELECT * FROM import_batches WHERE status = 'committed' ORDER BY committed_at DESC LIMIT 1"],
    ["users", "SELECT * FROM users"],
    ["lead_field_history", light ? "SELECT * FROM lead_field_history WHERE 0" : `SELECT * FROM lead_field_history WHERE lead_id ${IN} ORDER BY changed_at DESC, id DESC`, ...(light ? [] : [ids])],
  ] as [string | null, string, ...unknown[]][]);
  const group = (rows: Row[], key = "lead_id") => { const m = new Map<number, Row[]>(); for (const r of rows) { if (!m.has(r[key])) m.set(r[key], []); m.get(r[key])!.push(r); } return m; };
  const C = group(convs), F = group(facts), Q = group(quotes), P = group(promises), T = group(tasks), A = group(actions), S = group(stages), H = group(fh);
  const convLead = new Map(convs.map(c => [c.id, c.lead_id]));
  const TX = new Map<number, Row[]>(), SM = new Map<number, Row[]>();
  for (const t of tx) { const l = convLead.get(t.conversation_id)!; if (!TX.has(l)) TX.set(l, []); TX.get(l)!.push(t); }
  for (const s of sm) { const l = convLead.get(s.conversation_id)!; if (!SM.has(l)) SM.set(l, []); SM.get(l)!.push(s); }
  const courseBySku = new Map(courses.map(c => [c.sku, c]));
  const userById = new Map(users.map(u => [u.id, u]));
  for (const lead of leads) {
    const fs = F.get(lead.id) || [];
    const byType: Record<string, Row[]> = {};
    for (const f of fs) (byType[f.fact_type] ||= []).push(f);
    out.set(lead.id, {
      lead, conversations: C.get(lead.id) || [], transcripts: TX.get(lead.id) || [], summaries: SM.get(lead.id) || [], facts: fs, facts_by_type: byType,
      quotes: Q.get(lead.id) || [], promises: P.get(lead.id) || [], tasks: T.get(lead.id) || [], actions: A.get(lead.id) || [],
      stages: S.get(lead.id) || [], course: lead.sku ? courseBySku.get(lead.sku) ?? null : null,
      duplicates: dupRows.filter(d => d.id !== lead.id && ((lead.email && d.email === lead.email) || (lead.phone && d.phone === lead.phone))).map(d => d.id),
      last_batch: batch[0] ?? null, owner: lead.owner_id ? userById.get(lead.owner_id) ?? null : null,
      field_history: (H.get(lead.id) || []).slice(0, 50),
    });
  }
  return out;
}

export async function gather(db: Db, lead: Row): Promise<Ev> {
  return (await gatherMany(db, [lead])).get(lead.id)!;
}

const factEv = (f: Row) => ({ type: "fact", fact_id: f.id, fact_type: f.fact_type, quote: f.evidence_quote || f.value, source: f.evidence_source,
  conversation_id: f.conversation_id, extracted_by: f.extracted_by, status: f.status });
const convEv = (c: Row) => ({ type: "conversation", conversation_id: c.id, name: c.conversation_name, channel: c.channel, occurred_at: iso(c.occurred_at),
  outcome: c.outcome, connected: !!c.is_connected, transcript_status: c.transcript_status, url: c.normalized_url });

export function openFacts(ev: Ev, ...types: string[]): Row[] {
  return types.flatMap(t => (ev.facts_by_type[t] || []).filter(f => f.status === "open"));
}

// ---------------------------------------------------------------- freshness & confidence
export function freshness(ev: Ev, cfg: Row, now: Date): Row {
  const lead = ev.lead;
  const counts: Record<string, number> = {};
  for (const c of ev.conversations) counts[c.transcript_status] = (counts[c.transcript_status] || 0) + 1;
  const lastRetrieved = ev.transcripts.reduce<Date | null>((m, t) => (!m || t.retrieved_at > m ? t.retrieved_at : m), null);
  const staleCut = new Date(now.getTime() - Number(cfg.data_stale_hours) * HOUR);
  const course = ev.course;
  const courseCurrent = !!(course && course.verified_at && course.verified_at >= new Date(now.getTime() - Number(cfg.course_info_stale_days) * DAY));
  const approved = ev.quotes.filter(q => q.status === "approved");
  return {
    last_salesforce_import: ev.last_batch ? iso(ev.last_batch.committed_at) : null,
    lead_data_as_of: iso(lead.data_as_of),
    lead_data_stale: !lead.data_as_of || lead.data_as_of < staleCut,
    last_transcript_retrieved: iso(lastRetrieved),
    total_conversations: ev.conversations.length,
    transcript_availability: counts,
    transcripts_available: (counts.AVAILABLE || 0) + (counts.PARTIAL || 0),
    quote_verified: approved.length > 0 && approved.every(q => !q.valid_until || q.valid_until >= now),
    course_info_current: courseCurrent,
  };
}

// ---------------------------------------------------------------- revenue protection
export function protectionChecks(ev: Ev, cfg: Row, now: Date): Row[] {
  const lead = ev.lead;
  const sd = lead.stage_details || {};
  const checks: Row[] = [];
  const add = (code: string, status: string, message: string, evidence: Row[] = [], requires_approval = false) => {
    const seen = new Set(), uniq: Row[] = [];
    for (const e of evidence) { const k = e && typeof e === "object" ? e.quote : e; if (!seen.has(k)) { seen.add(k); uniq.push(e); } }
    checks.push({ code, status, message, evidence: uniq, requires_approval });
  };
  if (!lead.sf_lead_id) add("identity", "CAUTION", "Lead has no Salesforce Lead ID; identity cannot be cross-checked");
  else if (ev.duplicates.length) add("identity", "CAUTION", `Possible duplicate profiles share this email/phone: [${ev.duplicates.join(", ")}]`);
  else add("identity", "VERIFIED", "Lead identity matched on stable Salesforce Lead ID");
  const ncUntil: Date | null = lead.no_contact_until;
  if (lead.no_contact) add("no_contact", "BLOCKED", "Explicit no-contact instruction on record; contact recommendations blocked", [{ type: "lead_flag", quote: lead.no_contact_reason }]);
  else if (ncUntil && ncUntil > now) add("no_contact", "BLOCKED", `Learner-requested no-contact period until ${ymd(ncUntil)}`);
  else if (sd.no_contact_signal) {
    const sig = sd.no_contact_signal;
    add("no_contact", "BLOCKED", "A conversation contains a possible no-contact request; a human must confirm before any contact",
      [{ type: "quote", quote: sig.quote ?? null, conversation_id: sig.conversation_id ?? null }], true);
  } else {
    const ncp = parse((sd.OH || {}).no_contact_until);
    if (lead.stage === "OH" && ncp && ncp > now) add("no_contact", "BLOCKED", `Agreed no-contact period during hold until ${ymd(ncp)}`);
  }
  const convs = ev.conversations;
  const nTx = convs.filter(c => ["AVAILABLE", "PARTIAL"].includes(c.transcript_status)).length;
  const nSum = convs.filter(c => c.transcript_status === "SUMMARY_ONLY").length;
  if (!convs.length) add("conversation_evidence", "CAUTION", "No conversation records available; analysis uses lead fields only");
  else if (nTx === 0) add("conversation_evidence", "CAUTION", "No transcript was read. Analysis is based on " + (nSum ? "summaries and " : "") + "structured Salesforce data only.");
  else if (nTx < convs.length) add("conversation_evidence", "CAUTION", `Transcripts available for ${nTx} of ${convs.length} conversations`);
  else add("conversation_evidence", "VERIFIED", `Transcripts available for all ${nTx} conversations`);
  if (convs.some(c => c.transcript_status === "PARTIAL")) add("partial_transcript", "CAUTION", "At least one transcript is partial");
  if (!lead.data_as_of) add("data_freshness", "CAUTION", "Lead has never been refreshed from a Salesforce report");
  else if (lead.data_as_of < new Date(now.getTime() - Number(cfg.data_stale_hours) * HOUR)) add("data_freshness", "CAUTION", `Salesforce data is from ${ymdhm(lead.data_as_of)} UTC (stale)`);
  else add("data_freshness", "VERIFIED", "Salesforce data is current");
  const course = ev.course;
  if (lead.sku && !course) add("course_sku", "CAUTION", `SKU ${lead.sku} is not in the approved course catalog; verify before quoting`);
  else if (course && !course.is_active) add("course_sku", "BLOCKED", `SKU ${course.sku} is inactive in the catalog; do not offer it`, [], true);
  else if (course && (!course.verified_at || course.verified_at < new Date(now.getTime() - Number(cfg.course_info_stale_days) * DAY)))
    add("course_sku", "CAUTION", "Course details (eligibility, curriculum, duration, exam, batch) are unverified or stale; verify before sharing");
  else if (course) add("course_sku", "VERIFIED", `Course ${course.sku} details verified ${ymd(course.verified_at)}`);
  else add("course_sku", "CAUTION", "No course/SKU recorded for this lead");
  const active = ev.quotes.filter(q => ["approved", "pending_approval", "discussed"].includes(q.status));
  const bySku = new Map<string, Map<string, [string, string]>>();
  for (const q of active) {
    const k = q.sku || "-";
    if (!bySku.has(k)) bySku.set(k, new Map());
    const a = money(q.amount)!;
    bySku.get(k)!.set(`${a}|${q.currency}`, [a, q.currency]);
  }
  const conflicts = [...bySku].filter(([, v]) => v.size > 1);
  if (conflicts.length) add("quote_conflict", "BLOCKED", "Conflicting prices on record: " + conflicts.map(([k, v]) => `${k}: ` +
    [...v.values()].sort((x, y) => Number(x[0]) - Number(y[0]) || x[1].localeCompare(y[1])).map(([a, c]) => `${c} ${a}`).join(", ")).join("; ")
    + ". Do not quote any price until a manager confirms the correct one.", [], true);
  for (const q of active) {
    if (q.status === "pending_approval") add("quote_unapproved", "CAUTION", `Quote #${q.id} (${q.currency} ${money(q.amount)}) awaits Admin approval`, [], true);
    if (q.valid_until && q.valid_until < now) add("quote_expired", "CAUTION", `Quote #${q.id} expired on ${ymd(q.valid_until)}; re-verify`);
    if (q.status === "approved" && q.created_at < new Date(now.getTime() - Number(cfg.quote_stale_days) * DAY) && !q.valid_until)
      add("quote_stale", "CAUTION", `Quote #${q.id} is older than ${cfg.quote_stale_days} days`);
  }
  const approvedAmounts = new Set(ev.quotes.filter(q => q.status === "approved").map(q => `${pyRound(Number(q.amount))}|${q.currency}`));
  if (course && course.list_price) approvedAmounts.add(`${pyRound(Number(course.list_price))}|${course.currency}`);
  const unsupported = openFacts(ev, "price_discussed").filter(f => {
    const i = f.value.indexOf(" ");
    const cur = i < 0 ? f.value : f.value.slice(0, i), amt = i < 0 ? "" : f.value.slice(i + 1);
    if (!/^\d+(\.\d+)?$/.test(amt)) return false;
    return !approvedAmounts.has(`${pyRound(Number(amt))}|${cur}`);
  });
  if (unsupported.length) add("price_mention_unverified", "CAUTION", "Prices mentioned in conversations do not match any approved quote or catalog price; verify before referring to them",
    unsupported.slice(0, 5).map(factEv), true);
  const risky = openFacts(ev, "promise_by_ism", "discount_discussed", "refund_or_retake")
    .filter(f => f.fact_type !== "promise_by_ism" || COMMERCIAL_PROMISE_WORDS.some(w => f.value.toLowerCase().includes(w)));
  if (risky.length) add("commercial_commitment", "CAUTION", "Commercial commitments (discount/refund/retake/payment) were discussed; they require human/Admin review before being honoured or repeated",
    risky.slice(0, 5).map(factEv), true);
  if (lead.stage === "OH") {
    const oh = sd.OH || {};
    const miss = ["hold_reason", "learner_timeline", "expected_followup_date", "agreed_next_action"].filter(k => !oh[k]);
    if (miss.length) add("hold_info", "CAUTION", `On Hold information missing: ${miss.join(", ")}`);
  }
  if (!lead.owner_id) add("ownership", "CAUTION", "Lead has no assigned ISM");
  return checks;
}

export const overallStatus = (checks: Row[]) => {
  const st = new Set(checks.map(c => c.status));
  return st.has("BLOCKED") ? "BLOCKED" : st.has("CAUTION") ? "CAUTION" : "VERIFIED";
};

export function confidence(ev: Ev, checks: Row[], fresh: Row): [number, number, string[]] {
  const lead = ev.lead, convs = ev.conversations;
  const comp = [!!lead.sf_lead_id && !ev.duplicates.length, convs.length > 0, fresh.transcripts_available > 0,
    convs.some(c => ["AVAILABLE", "PARTIAL", "SUMMARY_ONLY"].includes(c.transcript_status)), !!ev.course, !!lead.owner_id,
    !fresh.lead_data_stale, !!(lead.phone || lead.email)];
  const completeness = comp.filter(Boolean).length / comp.length;
  let conf = 0.92;
  const lim: string[] = [];
  if (!convs.length) { conf -= 0.35; lim.push("No conversation records; recommendations rely on lead fields only."); }
  else if (fresh.transcripts_available === 0) { conf -= comp[3] ? 0.25 : 0.3; lim.push("AI did not read any actual conversation transcript."); }
  else if (fresh.transcripts_available < convs.length) { conf -= 0.1; lim.push("Some conversations have no transcript."); }
  if (fresh.lead_data_stale) { conf -= 0.12; lim.push("Salesforce data may be stale."); }
  if (!ev.course) { conf -= 0.05; lim.push("Course details not verified against the catalog."); }
  if (checks.some(c => c.code === "quote_conflict")) { conf -= 0.1; lim.push("Conflicting prices on record."); }
  if (ev.duplicates.length) { conf -= 0.08; lim.push("Possible duplicate profile."); }
  if (ev.facts.some(f => f.extracted_by === "rule_engine")) lim.push("Some facts were machine-extracted from text and should be confirmed by the ISM.");
  return [r3(Math.max(0.05, Math.min(conf, 0.95))), r3(completeness), lim];
}

// ---------------------------------------------------------------- helpers for stage workflows
export function contactStats(ev: Ev, lead: Row, cfg: Row, now: Date): Row {
  const attempts = ev.conversations.filter(c => c.is_attempt && c.occurred_at);
  const connected = attempts.filter(c => c.is_connected);
  const lastConn = connected.reduce<Date | null>((m, c) => (!m || c.occurred_at > m ? c.occurred_at : m), null);
  const since = attempts.filter(c => !lastConn || c.occurred_at > lastConn);
  const win = callingWindow(lead.country, now, cfg);
  const slots: Record<string, number> = {}, channels: Record<string, number> = {};
  for (const c of attempts) {
    const h = localParts(c.occurred_at, win.timezone).h;
    const k = h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
    slots[k] = (slots[k] || 0) + 1;
  }
  for (const c of attempts) channels[c.channel] = (channels[c.channel] || 0) + 1;
  const lastAttempt = attempts.reduce<Date | null>((m, c) => (!m || c.occurred_at > m ? c.occurred_at : m), null);
  return {
    total_attempts: attempts.length, connected: connected.length, unanswered: attempts.length - connected.length,
    attempts_since_last_connection: since.length, attempts_last_24h: attempts.filter(c => c.occurred_at >= new Date(now.getTime() - 24 * HOUR)).length,
    last_attempt_at: iso(lastAttempt), last_connected_at: iso(lastConn), time_slots_tried: slots, channels_tried: channels,
    phone_invalid: !!lead.phone_invalid, preferred_channel: lead.preferred_channel, preferred_contact_time: lead.preferred_contact_time, calling_window: win,
  };
}

const rec = (action_code: string, title: string, why: string, evidence: Row[] | null, goal: string, capture_next: string[], history: Row[] | null = null,
  requires_approval = false): Row => ({ action_code, title, why, evidence: evidence || [], relevant_history: history || [], goal, capture_next, requires_approval });

type Out = [Row, Row];

// ---------------------------------------------------------------- stage workflows
function analyseNew(ev: Ev, cfg: Row, now: Date): Out {
  const lead = ev.lead;
  const tat = tatStatus(lead, cfg, now);
  const win = callingWindow(lead.country, now, cfg);
  const insights = { tat, calling_window: win, contact: contactStats(ev, lead, cfg, now) };
  const evl = [{ type: "lead_field", field: "assigned_at", value: iso(lead.assigned_at) }];
  if (["met", "breached_then_attempted"].includes(tat.state))
    return [insights, rec("follow_up_call", "Continue contact attempts and move the stage once connected", `First attempt made (${tat.state.replace(/_/g, " ")}); lead is still New.`, evl,
      "Make a successful connection and update the stage to ATC or IC.", ["Connection outcome", "Preferred contact time", "Course interest confirmation"])];
  if (!win.within_hours)
    return [insights, rec("call_at_window", `Call when calling hours open (${win.next_window_start})`,
      `Learner's local time (${win.local_time.slice(11, 16)} ${win.timezone}) is outside permitted calling hours. TAT state: ${tat.state}.`, evl,
      "Make the first attempt at the earliest permitted time.", ["Attempt outcome (connected vs not answered)", "Preferred contact time"])];
  if (tat.state === "breached")
    return [insights, rec("call_now", "Call now — first-attempt TAT breached", `Assigned at ${lead.assigned_at.toISOString().slice(11, 16)} UTC; no attempt within ${cfg.new_tat_minutes} minutes.`,
      evl, "Make the first attempt immediately and record whether it connected.", ["Attempt outcome", "Reason for delay"])];
  return [insights, rec("call_now", `Call now — ${tat.minutes_remaining ?? null} min left in first-attempt TAT`, "New lead within calling hours with no attempt yet.", evl,
    "Make the first attempt within TAT and qualify the enquiry.", ["Attempt outcome", "Learner goal", "Course interest", "Preferred contact time"])];
}

function analyseAtc(ev: Ev, cfg: Row, now: Date): Out {
  const lead = ev.lead;
  const cs = contactStats(ev, lead, cfg, now);
  const daysIn = days(now, lead.stage_changed_at);
  const insights = { contact: cs, days_in_atc: r1(daysIn), recovery_mode: daysIn >= Number(cfg.atc_recovery_days) };
  const evidence = ev.conversations.slice(0, 5).map(convEv);
  const slots = cs.time_slots_tried;
  const untried = ["morning", "afternoon", "evening"].filter(s => !slots[s]);
  const alt = ["whatsapp", "email"].filter(c => !cs.channels_tried[c]);
  const win = cs.calling_window;
  if (lead.phone_invalid) return [insights, rec("verify_contact_details", "Verify contact details via email/WhatsApp — number invalid",
    "A previous attempt recorded an invalid or wrong number; further calls will not work.", evidence, "Obtain a valid phone number or an alternative channel.", ["Correct phone number", "Preferred channel"])];
  if (cs.attempts_since_last_connection >= Number(cfg.atc_fatigue_attempts)) return [insights, rec("switch_channel",
    `Stop calling — send one approved message on ${alt[0] || "an alternate channel"} and review for Inactive`,
    `${cs.attempts_since_last_connection} unanswered attempts since the last connection. Further calling risks contact fatigue.`, evidence,
    "Get a response on a channel the learner prefers, or close the loop respectfully.", ["Any reply", "Preferred channel/time", "Stage review decision"])];
  if (cs.attempts_last_24h >= Number(cfg.atc_max_attempts_per_day)) return [insights, rec("wait", "Pause calls today — daily attempt limit reached",
    `${cs.attempts_last_24h} attempts in the last 24 hours.`, evidence, `Retry tomorrow in a different time slot (${untried.join(", ") || "a new slot"}).`, ["Next attempt outcome"])];
  if (insights.recovery_mode) {
    const slot = lead.preferred_contact_time || untried[0] || null;
    const approach: string[] = [];
    if (slot) approach.push(["morning", "afternoon", "evening"].includes(slot) ? `call in the ${slot}` : `call at ${slot}`);
    if (alt.length) approach.push(`send a short approved ${alt[0]} message first`);
    const chans = Object.keys(cs.channels_tried).length ? pyDict(cs.channels_tried) : "none";
    return [insights, rec(alt.length ? "switch_channel" : "call_at_window", "ATC recovery: " + (approach.join(" and ") || "try a different time"),
      `${pyRound(daysIn)} days in ATC with ${cs.total_attempts} attempts (${cs.connected} connected); slots tried: ${Object.keys(slots).length ? pyDict(slots) : "none"}; channels tried: ${chans}.`,
      evidence, "Reach the learner using a timing/channel not yet tried, without repetitive calling.", ["Response channel", "Best time to call", "Whether the learner is still interested"])];
  }
  if (!win.within_hours) return [insights, rec("call_at_window", `Next attempt when calling hours open (${win.next_window_start})`,
    "Outside permitted calling hours for the learner's country.", evidence, "Attempt at a permitted time.", ["Attempt outcome"])];
  return [insights, rec("call_now", "Make the next contact attempt" + (untried.length ? ` (try ${untried[0]})` : ""), `${cs.total_attempts} attempts so far, ${cs.connected} connected.`,
    evidence, "Connect and move the conversation to IC.", ["Attempt outcome", "Preferred contact time"])];
}

const promiseStatus = (ev: Ev, now: Date) => ev.promises.filter(p => p.status === "open")
  .map(p => ({ id: p.id, text: p.promise_text, promised_for: iso(p.promised_for), overdue: p.promised_for < now }));

function analyseIc(ev: Ev, cfg: Row, now: Date): Out {
  const lead = ev.lead;
  const F = (...t: string[]) => openFacts(ev, ...t);
  const objections = F("objection"), questions = F("question"), ismPromises = F("promise_by_ism"), learnerCommit = F("learner_commitment");
  const timeline = F("decision_timeline"), makers = F("decision_maker"), competitors = F("competitor");
  const reqs = F("eligibility", "exam_requirement", "batch_requirement", "duration_requirement", "curriculum_interest");
  const price = F("price_discussed", "discount_discussed", "payment_plan");
  const promises = promiseStatus(ev, now);
  const connected = ev.conversations.filter(c => c.is_connected && c.occurred_at);
  const lastConn: Date | null = connected.length ? connected[0].occurred_at : null;
  const sla = Number(cfg.ic_followup_sla_hours) * HOUR;
  const futureTask = ev.tasks.some(t => t.status === "open" && t.due_at >= now);
  const insights = {
    background: F("background").map(f => f.value), goals: F("goal").map(f => f.value), course: lead.course_interest, sku: lead.sku,
    requirements: reqs.map(factEv), decision_timeline: timeline.map(factEv), decision_makers: makers.map(factEv), objections: objections.map(factEv),
    competitors: competitors.map(factEv), commercials: price.map(factEv), ism_promises: ismPromises.map(factEv), learner_commitments: learnerCommit.map(factEv),
    open_questions: questions.map(factEv), tracked_promises: promises, conversations_analysed: ev.conversations.length, last_connected_at: iso(lastConn),
    purchase_intent_signals: [...learnerCommit, ...timeline].map(factEv),
    guardrails: ["Do not offer a new discount; only approved quotes may be referenced.", "Do not repeat information already delivered (see call prep 'do not repeat').",
      "Do not invent learner requirements beyond the evidence listed."],
  };
  const overdue = promises.filter(p => p.overdue);
  if (overdue.length || ismPromises.length) {
    const target: string = overdue.length ? overdue[0].text : ismPromises[ismPromises.length - 1].value;
    return [insights, rec("fulfil_promise", "Deliver what was promised: " + target.slice(0, 120),
      "An ISM commitment to the learner is still open" + (overdue.length ? " and overdue" : "") + ". Unkept promises damage trust and conversion.",
      [...ismPromises.slice(-3).map(factEv), ...overdue.map(p => ({ type: "promise", ...p }))],
      "Fulfil the promise, confirm the learner received it, then progress the decision.", ["Confirmation the learner received it", "Learner reaction", "Next decision step"],
      null, COMMERCIAL_PROMISE_WORDS.some(w => target.toLowerCase().includes(w)))];
  }
  if (reqs.some(f => f.fact_type === "eligibility") && !(ev.course && ev.course.eligibility)) {
    const f = reqs.find(x => x.fact_type === "eligibility")!;
    return [insights, rec("clarify_eligibility", "Clarify course eligibility using verified catalog details", "Eligibility was raised but verified eligibility details are not on record.",
      [factEv(f)], "Confirm whether the learner is eligible, with verified information.", ["Learner's qualification/experience", "Eligibility outcome"])];
  }
  if (objections.length) {
    const o = objections[objections.length - 1];
    return [insights, rec("resolve_concern", "Resolve the learner's concern: " + o.value.slice(0, 120), `The most recent open objection has not been resolved (${objections.length} open).`,
      objections.slice(-3).map(factEv), "Address this specific concern with approved information (no new discount).", ["Whether the concern is resolved", "Any remaining objection", "Decision timeline"])];
  }
  if (questions.length) {
    const q = questions[questions.length - 1];
    return [insights, rec("answer_question", "Answer the learner's open question: " + q.value.slice(0, 120), "The learner asked a question that has not been marked resolved.",
      questions.slice(-3).map(factEv), "Answer accurately using verified information.", ["Learner's response", "Readiness to proceed"])];
  }
  if (timeline.length || learnerCommit.length) {
    const src = learnerCommit.length ? learnerCommit : timeline;
    return [insights, rec("confirm_decision", "Confirm the learner's decision as discussed", "The learner indicated a decision point/timeline.", [factEv(src[src.length - 1])],
      "Confirm the decision and next step (enrolment or specific blocker).", ["Decision", "Payment readiness", "Decision-maker involvement"])];
  }
  if (lastConn && now.getTime() - lastConn.getTime() > sla && !futureTask)
    return [insights, rec("follow_up_call", "Follow up now — no follow-up within SLA", `Last connected conversation was ${r1(days(now, lastConn))} days ago and no future follow-up is scheduled.`,
      [convEv(connected[0])], "Re-establish momentum and capture the current decision status.", ["Current interest level", "Open concerns", "Decision timeline"])];
  if (!ev.conversations.length || !ev.conversations.some(c => ["AVAILABLE", "PARTIAL", "SUMMARY_ONLY"].includes(c.transcript_status)))
    return [insights, rec("revisit_issue", "Run a structured discovery call — conversation content unavailable", "No transcript or summary is available, so the learner's needs are not evidenced.",
      [], "Capture goals, background, course fit, timeline, and concerns.", ["Background", "Goal", "Course fit", "Decision timeline", "Concerns"])];
  return [insights, rec("confirm_decision", "Confirm readiness and next step", "No open concerns, questions or promises are recorded.",
    ev.conversations.slice(0, 2).map(convEv), "Agree the next concrete step.", ["Decision", "Timeline"])];
}

export function holdMonitor(ev: Ev, cfg: Row, now: Date): Row {
  const lead = ev.lead;
  const oh = (lead.stage_details || {}).OH || {};
  const issues: Row[] = [];
  const s = (v: unknown) => (v === null || v === undefined ? "" : String(v)).trim();
  const missing = ["hold_reason", "learner_timeline", "expected_followup_date", "agreed_next_action"].filter(k => !s(oh[k]));
  if (missing.length) issues.push({ code: "missing_hold_info", detail: `Missing: ${missing.join(", ")}` });
  const reason = s(oh.hold_reason).toLowerCase();
  if (reason && (reason.length < 8 || ["na", "n/a", "hold", "later", "busy", "none", "-"].includes(reason)))
    issues.push({ code: "unclear_hold_reason", detail: `Hold reason '${oh.hold_reason}' is unclear` });
  const due = parse(oh.expected_followup_date);
  const dueMinus = due ? new Date(due.getTime() - DAY) : null;
  const acted = dueMinus ? ev.actions.filter(a => a.occurred_at >= dueMinus) : [];
  const contactedAfter = dueMinus ? ev.conversations.filter(c => c.occurred_at && c.occurred_at >= dueMinus) : [];
  if (due && due < now && !acted.length && !contactedAfter.length) issues.push({ code: "overdue_followup", detail: `Follow-up was due ${ymd(due)} with no recorded action` });
  const ext = parseInt(String(oh.extensions ?? 0), 10) || 0;
  if (ext > Number(cfg.oh_max_extensions)) issues.push({ code: "repeated_extensions", detail: `Hold extended ${ext} times` });
  for (const p of ev.promises) if (p.status === "open" && p.promised_for < now)
    issues.push({ code: "promise_mismatch", detail: `Promised '${p.promise_text.slice(0, 80)}' for ${ymd(p.promised_for)} but not kept` });
  const started = parse(oh.hold_started_at) || lead.stage_changed_at;
  if (ext > Number(cfg.oh_max_extensions) || (started && days(now, started) > 60)) issues.push({ code: "review_stage", detail: "Hold is prolonged; review whether another stage fits" });
  return { hold: oh, issues, valid: !issues.length, expected_followup_date: iso(due) };
}

function analyseOh(ev: Ev, cfg: Row, now: Date): Out {
  const mon = holdMonitor(ev, cfg, now);
  const oh = mon.hold;
  const due = parse(oh.expected_followup_date);
  const codes = new Set(mon.issues.map((i: Row) => i.code));
  const pv = (v: unknown) => (v === undefined || v === null ? "None" : String(v));
  const evl = [{ type: "hold_info", quote: `Reason: ${pv(oh.hold_reason)}; timeline: ${pv(oh.learner_timeline)}; agreed next: ${pv(oh.agreed_next_action)}` }];
  let r: Row;
  if (codes.has("review_stage")) r = rec("escalate_to_manager", "Review this hold with a manager — prolonged or repeatedly extended", mon.issues.map((i: Row) => i.detail).join("; "), evl,
    "Decide whether to keep on hold, re-engage, or move to another stage, with evidence.", ["Stage decision", "Updated learner timeline"]);
  else if (codes.has("missing_hold_info") || codes.has("unclear_hold_reason")) r = rec("complete_hold_info", "Complete the On Hold information",
    mon.issues.filter((i: Row) => ["missing_hold_info", "unclear_hold_reason"].includes(i.code)).map((i: Row) => i.detail).join("; "), evl,
    "Record a clear reason, learner timeline, follow-up date and agreed next action.", ["Hold reason", "Learner timeline", "Expected follow-up date", "Agreed next action"]);
  else if (due && due > now) r = rec("wait", `Wait until the agreed follow-up date (${ymd(due)})`, "The learner agreed a follow-up date; contacting earlier would ignore the agreement.", evl,
    `On ${ymd(due)}: ${pv(oh.agreed_next_action)}`, ["Outcome of the agreed follow-up"]);
  else r = rec("follow_up_call", `Follow up now as agreed: ${oh.agreed_next_action || "agreed next action"}`,
    "The agreed follow-up date has passed" + (codes.has("overdue_followup") ? " with no recorded action." : "."), evl,
    `Revisit: ${pv(oh.last_requirement || oh.hold_reason)}`, ["Whether the hold reason is resolved", "Updated timeline", "Stage decision"]);
  return [{ hold_validity: mon }, r];
}

export function classifyInactive(ev: Ev, cfg: Row, now: Date): Row {
  const lead = ev.lead;
  const explicit = ((lead.stage_details || {}).INACTIVE || {}).reason ?? null;
  const cs = contactStats(ev, lead, cfg, now);
  const reasons: Row[] = [];
  const overdue = ev.tasks.filter(t => t.status === "open" && t.due_at < now);
  const broken = ev.promises.filter(p => ["open", "broken"].includes(p.status) && p.promised_for < now);
  if (overdue.length || broken.length) reasons.push({ reason: "missed_ism_followup", evidence: [`${overdue.length} overdue tasks`, `${broken.length} unkept promises`] });
  const priceObj = openFacts(ev, "objection").filter(f => ["expensive", "afford", "cost", "price", "fee"].some(w => f.value.toLowerCase().includes(w)));
  if (priceObj.length) reasons.push({ reason: "pricing_concern", evidence: priceObj.slice(0, 3).map(f => f.evidence_quote) });
  const timing = openFacts(ev, "decision_timeline", "objection").filter(f => ["next month", "next year", "later", "no time", "busy", "after"].some(w => f.value.toLowerCase().includes(w)));
  if (timing.length) reasons.push({ reason: "unsuitable_timing", evidence: timing.slice(0, 3).map(f => f.evidence_quote) });
  const comp = openFacts(ev, "competitor", "enrolled_elsewhere");
  if (comp.length) reasons.push({ reason: "changed_course_interest", evidence: comp.slice(0, 3).map(f => f.evidence_quote) });
  if (cs.attempts_since_last_connection >= 3 && !overdue.length) reasons.push({ reason: "unresponsive_learner", evidence: [`${cs.attempts_since_last_connection} attempts since last connection`] });
  if (!reasons.length) reasons.push({ reason: explicit || "unknown", evidence: explicit ? ["Reason recorded by ISM"] : ["Insufficient evidence to determine why engagement stopped"] });
  return { recorded_reason: explicit, evidence_based_reasons: reasons, contact: cs };
}

function analyseInactive(ev: Ev, cfg: Row, now: Date): Out {
  const c = classifyInactive(ev, cfg, now);
  const primary = c.evidence_based_reasons[0].reason;
  const plans: Record<string, [string, string, string]> = {
    missed_ism_followup: ["re_engage", "Re-engage with an apology and the overdue follow-up", "The ISM's own follow-up was missed; the learner may still be interested."],
    pricing_concern: ["re_engage", "Re-engage on value and approved payment options (no new discount)", "Engagement stopped after a pricing concern."],
    unsuitable_timing: ["wait", "Re-engage at the learner's stated time", "The learner indicated timing was the issue."],
    changed_course_interest: ["re_engage", "Re-discover current interest before pitching", "Evidence suggests interest changed or alternatives were considered."],
    unresponsive_learner: ["switch_channel", "One respectful message on an untried channel; then pause", "Multiple attempts went unanswered."],
  };
  const [code, t, why] = plans[primary] ?? ["re_engage", "Re-engagement discovery touch", "Reason for inactivity is not evidenced; avoid assumptions."];
  return [{ inactivity: c }, rec(code, t, why, c.evidence_based_reasons.map((r: Row) => ({ type: "reason", quote: r.evidence.map((x: unknown) => String(x)).join("; ") })),
    "Restart a relevant conversation without generic messaging.", ["Current interest", "Reason engagement stopped", "Preferred timing"])];
}

function analyseNotInterested(ev: Ev): Out {
  const lead = ev.lead;
  const ni = (lead.stage_details || {}).NOT_INTERESTED || {};
  let reason = ni.reason ?? null;
  const evidence = openFacts(ev, "no_contact_request", "enrolled_elsewhere", "objection").slice(0, 4).map(factEv);
  if (!reason) {
    if (openFacts(ev, "no_contact_request").length) reason = "explicit_no_contact";
    else if (openFacts(ev, "enrolled_elsewhere").length) reason = "enrolled_elsewhere";
  }
  const insights = { recorded_reason: ni.reason ?? null, evidence_reason: reason, evidence };
  if (lead.no_contact || reason === "explicit_no_contact")
    return [insights, rec("respect_no_contact", "Do not contact — learner asked not to be contacted", "Explicit rejection/no-contact instruction must be respected.", evidence,
      "No outreach. Keep the record for history only.", [])];
  return [insights, rec("no_action", "No outreach — respect the learner's decision", `Not Interested reason: ${reason || "not recorded"}. LeadLens never auto-initiates persuasion; any future reactivation must be triggered by a genuine new signal.`,
    evidence, "Record the reason accurately for reporting.", ni.reason ? [] : ["Confirmed Not Interested reason"])];
}

function analyseConverted(ev: Ev): Out {
  const lead = ev.lead;
  const cv = (lead.stage_details || {}).CONVERTED || {};
  const issues = (cv.service_issues || []).filter((i: Row) => i && typeof i === "object" && (i.status ?? "open") === "open");
  const sat = String(cv.satisfaction || "").toLowerCase();
  const journey: Row = {};
  for (const k of ["purchased_sku", "enrolment_date", "course_start", "course_completion", "learning_progress", "exam_status", "satisfaction", "next_certification_interest", "referral_eligible"])
    journey[k] = cv[k] ?? null;
  journey.purchased_sku = journey.purchased_sku || lead.sku || null;
  journey.missing = Object.entries(journey).filter(([, v]) => v === null || v === "" || (Array.isArray(v) && !v.length)).map(([k]) => k);
  const insights = { journey, open_service_issues: issues };
  if (issues.length) return [insights, rec("resolve_service_issue", "Resolve the open service issue first", `${issues.length} unresolved service issue(s); no sales outreach until resolved.`,
    issues.map((i: Row) => ({ type: "service_issue", quote: i.description ?? null })), "Restore learner satisfaction.", ["Resolution", "Satisfaction after resolution"])];
  if (cv.next_certification_interest && !["low", "poor", "dissatisfied", "negative"].includes(sat))
    return [insights, rec("explore_next_certification", "Explore the learner's stated next-certification interest", "The learner expressed interest in a next certification and no service issues are open.",
      [{ type: "converted", quote: String(cv.next_certification_interest) }], "Understand fit and timing; recommend only if it adds value for the learner.", ["Fit", "Timing", "Learner goal"])];
  return [insights, rec("no_action", "No sales action — support the learning journey", "Converted learners are not automatic cross-sell targets without evidence of interest.",
    [], "Keep journey data current.", journey.missing.slice(0, 4))];
}

function analyseReactivated(ev: Ev, ai: boolean): Out {
  const lead = ev.lead;
  const sd = lead.stage_details || {};
  const rd = sd[ai ? "AI_REACTIVATED" : "REACTIVATED"] || {};
  const prior = ev.quotes.map(q => ({ id: q.id, amount: money(q.amount), currency: q.currency, status: q.status, created_at: iso(q.created_at), note: "Historical — must be reconfirmed" }));
  const since = parse(rd.reactivated_at);
  const inbound = ev.conversations.filter(c => since && c.occurred_at && c.occurred_at >= since && c.is_connected);
  const history = {
    original_enquiry: { date: iso(lead.enquiry_date), source: lead.source, course: lead.course_interest },
    previous_objections: openFacts(ev, "objection").map(factEv).slice(0, 5),
    previous_inactivity_reason: (sd.INACTIVE || {}).reason ?? null, previous_not_interested_reason: (sd.NOT_INTERESTED || {}).reason ?? null,
    previous_commercials: prior,
    trigger: ai ? { source: rd.ai_trigger_source ?? null, detail: rd.ai_trigger_detail ?? null, ai_generated: true } : rd.trigger ?? null,
    previous_stage: rd.previous_stage ?? null, learner_response_since_reactivation: inbound.length, outcome: rd.outcome ?? "pending",
  };
  const insights = { reactivation: history, learner_interest_confirmed: ai ? inbound.length > 0 : null };
  const must = ["Current needs and goals", "Course suitability", "Eligibility", "Current pricing (old quotes are historical)", "Readiness and timeline"];
  if (ai && !inbound.length) return [insights, rec("rediscovery_call", "Soft discovery touch — AI trigger is not proof of interest",
    `AI-generated reactivation trigger (${rd.ai_trigger_source ?? "None"}); the learner has not yet responded. Treat interest as unconfirmed.`,
    [{ type: "ai_trigger", quote: rd.ai_trigger_detail ?? null }], "Find out whether there is genuine current interest.", must, [history.trigger])];
  return [insights, rec("rediscovery_call", "Rediscovery call — reconfirm needs before any pitch", "Reactivated lead: treat as a new discovery informed by previous history.",
    openFacts(ev, "objection").slice(0, 3).map(factEv), "Reconfirm needs, goals, suitability, eligibility, pricing and readiness.", must, [history.original_enquiry])];
}

const ANALYSERS: Record<string, (ev: Ev, cfg: Row, now: Date) => Out> = {
  NEW: analyseNew, ATC: analyseAtc, IC: analyseIc, OH: analyseOh, INACTIVE: analyseInactive, NOT_INTERESTED: ev => analyseNotInterested(ev),
  CONVERTED: ev => analyseConverted(ev), REACTIVATED: ev => analyseReactivated(ev, false), AI_REACTIVATED: ev => analyseReactivated(ev, true),
};

// ---------------------------------------------------------------- call prep
function callPrep(ev: Ev, r: Row): Row {
  const lead = ev.lead;
  const F = (...t: string[]) => openFacts(ev, ...t);
  const convs = ev.conversations;
  const meaningful = convs.find(c => c.is_connected || ["AVAILABLE", "PARTIAL", "SUMMARY_ONLY"].includes(c.transcript_status)) ?? null;
  let snippet: string | null = null;
  if (meaningful) {
    const s = ev.summaries.find(x => x.conversation_id === meaningful.id);
    const t = ev.transcripts.find(x => x.conversation_id === meaningful.id);
    snippet = s ? s.summary : t ? t.content.slice(0, 400) : null;
  }
  const lastTs: Date | null = meaningful && meaningful.occurred_at ? meaningful.occurred_at : null;
  let changes: string[] = [];
  if (lastTs) {
    changes = [...ev.field_history.filter(h => h.changed_at > lastTs).map(h => `${h.field}: ${h.old_value ?? "None"} → ${h.new_value ?? "None"}`),
      ...ev.stages.filter(s => s.changed_at > lastTs).map(s => `Stage ${s.from_stage ?? "None"} → ${s.to_stage}`),
      ...ev.facts.filter(f => f.created_at > lastTs && (f.conversation_id === null || f.conversation_id !== meaningful!.id)).map(f => `New ${f.fact_type}: ${f.value.slice(0, 80)}`)];
  }
  const delivered = ev.facts.filter(f => ["curriculum_interest", "batch_requirement", "duration_requirement", "exam_requirement", "payment_plan", "eligibility"].includes(f.fact_type)
    && /^(agent|ism|advisor)/.test((f.evidence_quote || "").toLowerCase()));
  const quotes = ev.quotes.filter(q => q.status !== "superseded").map(q => ({ id: q.id, sku: q.sku, amount: money(q.amount), currency: q.currency,
    discount_pct: q.discount_pct === null ? null : money(q.discount_pct), status: q.status, valid_until: iso(q.valid_until) }));
  const orNull = (a: unknown[]) => (a.length ? a : null);
  const brief: Row = {
    learner_background: orNull(F("background").map(f => f.value)), learner_objective: orNull(F("goal").map(f => f.value)),
    course_and_requirements: { course: lead.course_interest, sku: lead.sku, requirements: F("eligibility", "exam_requirement", "batch_requirement", "duration_requirement", "curriculum_interest").map(f => f.value) },
    last_meaningful_conversation: meaningful ? { ...convEv(meaningful), summary_or_excerpt: snippet } : null,
    main_concern: F("objection").length ? F("objection").slice(-1)[0].value : null,
    commercials: { quotes, price_mentions: F("price_discussed").map(f => f.value), discounts_discussed: F("discount_discussed").map(f => f.value),
      payment_plans_discussed: F("payment_plan").map(f => f.value) },
    promises_already_made: [...F("promise_by_ism").map(f => f.value), ...ev.promises.filter(p => p.status === "open").map(p => p.promise_text)],
    outstanding_questions: F("question").map(f => f.value),
    changes_since_last_interaction: changes.length ? changes : meaningful ? ["No changes recorded since the last interaction"] : null,
    do_not_repeat: delivered.length ? delivered.map(f => f.value) : meaningful ? ["Avoid re-pitching topics covered in previous conversations"] : [],
    call_objective: r.goal, suggested_approach: r.title, desired_outcome: r.goal, information_to_capture: r.capture_next,
  };
  const empty = (v: unknown) => v === null || v === undefined || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && v !== null && !Object.keys(v).length);
  const missing = Object.entries(brief).filter(([, v]) => empty(v)).map(([k]) => k);
  if (brief.course_and_requirements.course === null || brief.course_and_requirements.course === undefined) missing.push("course");
  if (!convs.some(c => ["AVAILABLE", "PARTIAL"].includes(c.transcript_status))) missing.push("transcripts (brief built without reading any conversation)");
  brief.missing_information = missing;
  return brief;
}

/** Keep only claims whose quote appears verbatim in the evidence (anti-fabrication). */
export function validateClaims(raw: any, evidence: string[]): Row[] {
  const corpus = evidence.join("\n");
  const items = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? raw.claims || [] : [];
  return items.filter((c: any) => c && typeof c.quote === "string" && c.quote.length >= 8 && corpus.includes(c.quote))
    .map((c: any) => ({ claim: String(c.claim ?? "").slice(0, 300), quote: c.quote.slice(0, 500) }));
}

// ---------------------------------------------------------------- orchestration
export async function analyse(db: Db, lead: Row, cfg: Row, o: { persist?: boolean; user?: Row | null; now?: Date; ev?: Ev } = {}): Promise<Row> {
  const now = o.now || utcnow();
  const ev = o.ev || await gather(db, lead);
  const fresh = freshness(ev, cfg, now);
  const checks = protectionChecks(ev, cfg, now);
  const status = overallStatus(checks);
  const [conf, completeness, limitations] = confidence(ev, checks, fresh);
  let [insights, r] = ANALYSERS[lead.stage](ev, cfg, now);
  const blocked = checks.some(c => c.code === "no_contact" && c.status === "BLOCKED");
  if (blocked && (CONTACT_ACTIONS.has(r.action_code) || ["wait", "follow_up_call"].includes(r.action_code))) {
    const nc = checks.find(c => c.code === "no_contact")!;
    r = rec("respect_no_contact", "Respect the no-contact instruction — do not contact", nc.message, nc.evidence,
      "No outreach until the instruction is lifted by the learner (recorded by Admin).", [], null, nc.requires_approval);
  }
  if (["call_now", "follow_up_call", "fulfil_promise", "resolve_concern", "answer_question", "confirm_decision", "clarify_eligibility", "rediscovery_call"].includes(r.action_code)) {
    const win = callingWindow(lead.country, now, cfg);
    if (!win.within_hours) { r.title += ` (at next calling window ${String(win.next_window_start).slice(0, 16)})`; r.calling_window = win; }
  }
  if (checks.some(c => c.code === "quote_conflict")) (r.guardrails ||= []).push("Do not quote any price until the conflict is resolved.");
  r.requires_approval = r.requires_approval || checks.some(c => ["quote_conflict", "commercial_commitment"].includes(c.code) && c.requires_approval && c.status !== "VERIFIED");
  r.decision_status = status;
  r.confidence = conf;
  const prep = callPrep(ev, r);
  const provider = "rule_based";  // no third-party AI; a local model cannot be reached from Cloudflare
  const result: Row = {
    lead_id: lead.id, stage: lead.stage, analysed_at: now.toISOString(), engine_version: ENGINE_VERSION, provider, decision_status: status, confidence: conf,
    evidence_completeness: completeness, limitations, checks, freshness: fresh, stage_insights: insights, next_best_action: r, call_prep: prep,
    narrative: { provider, claims: [] },
    labels: { imported_facts: "Salesforce report data", calculated: "Rule calculations", ai_assessment: "Machine assessment — confirm before acting" },
  };
  if (o.persist !== false) {
    const out = JSON.parse(JSON.stringify(result));
    const a = await db.insert("ai_analyses", { lead_id: lead.id, provider, engine_version: ENGINE_VERSION, stage: lead.stage, decision_status: status, confidence: conf,
      evidence_completeness: completeness, limitations, checks: out.checks, output: out, analysed_at: now, requested_by_id: o.user ? o.user.id : null });
    db.exec("UPDATE recommendations SET status = 'superseded' WHERE lead_id = ? AND status = 'open'", lead.id);
    const rr = await db.insert("recommendations", { lead_id: lead.id, analysis_id: a.id, action_code: r.action_code, title: r.title.slice(0, 255), why: r.why,
      evidence: out.next_best_action.evidence, relevant_history: out.next_best_action.relevant_history, goal: r.goal, capture_next: r.capture_next,
      decision_status: status, requires_approval: r.requires_approval });
    result.analysis_id = a.id;
    result.recommendation_id = rr.id;
    await addEvent(db, lead, "ai_analysis", `AI analysis (${status}, confidence ${Math.round(conf * 100)}%): ${r.title.slice(0, 120)}`, {
      actorLabel: "LeadLens intelligence engine", source: "ai", occurredAt: now, refTable: "ai_analyses", refId: a.id });
  }
  return result;
}
