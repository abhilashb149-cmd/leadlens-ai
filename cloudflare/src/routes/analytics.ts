// Phases 4 to 8: ISM scorecards and coaching log, human call reviews, revenue intelligence, the Command Centre and
// "Ask LeadLens". Everything is read from recorded data in SQL aggregates, scoped so an ISM only sees their own leads.
// Money is kept apart: estimated deal value, committed, received and refunded are never added together.
import { audit, currentUser, isAdmin, leadScope, requireAdmin } from "../auth";
import { getConfig } from "../config";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { localParts, zonedInstant } from "../services/callingHours";
import { STAGE_LABELS } from "../services/leads";

const OPEN = ["NEW", "ATC", "IC", "OH", "REACTIVATED", "AI_REACTIVATED"];
const OPEN_SQL = `(${OPEN.map(s => `'${s}'`).join(",")})`;
export const STAGE_WEIGHTS: Record<string, number> = { NEW: 0.05, ATC: 0.1, IC: 0.3, OH: 0.5, REACTIVATED: 0.15, AI_REACTIVATED: 0.1 };
const r1 = (x: number | null) => (x === null || !isFinite(x) ? null : Math.round(x * 10) / 10);
const pct = (n: number, d: number, min = 1) => (d >= min ? r1((100 * n) / d) : null);
const money = (x: unknown) => (x === null || x === undefined ? 0 : Math.round(Number(x) * 100) / 100);

// ------------------------------------------------------------------ periods (report time zone)
export type Period = { key: string; label: string; from: Date; to: Date; prevFrom: Date; prevTo: Date; month: string | null };
export function period(kind: string | null, tz: string, at = now()): Period {
  const l = localParts(at, tz);
  const day0 = zonedInstant(l.y, l.mo, l.d, 0, 0, tz);
  if (kind === "today") {
    const prev = new Date(day0.getTime() - 86400_000);
    return { key: "today", label: "Today", from: day0, to: at, prevFrom: prev, prevTo: new Date(at.getTime() - 86400_000), month: null };
  }
  if (kind === "week") {
    const dow = (new Date(Date.UTC(l.y, l.mo - 1, l.d)).getUTCDay() + 6) % 7;  // Monday = 0
    const from = new Date(day0.getTime() - dow * 86400_000);
    return { key: "week", label: "This week", from, to: at, prevFrom: new Date(from.getTime() - 7 * 86400_000),
      prevTo: new Date(at.getTime() - 7 * 86400_000), month: null };
  }
  const from = zonedInstant(l.y, l.mo, 1, 0, 0, tz);
  const pm = l.mo === 1 ? [l.y - 1, 12] : [l.y, l.mo - 1];
  const prevFrom = zonedInstant(pm[0], pm[1], 1, 0, 0, tz);
  const elapsed = at.getTime() - from.getTime();
  return { key: "month", label: "This month", from, to: at, prevFrom, prevTo: new Date(Math.min(prevFrom.getTime() + elapsed, from.getTime())),
    month: `${l.y}-${String(l.mo).padStart(2, "0")}` };
}
/** Working days (Monday to Saturday) between two instants, at least 1. */
const workingDays = (a: Date, b: Date) => {
  let n = 0;
  for (let t = a.getTime(); t < b.getTime(); t += 86400_000) if (new Date(t + 19800_000).getUTCDay() !== 0) n++;
  return Math.max(n, 1);
};

// ------------------------------------------------------------------ Phase 4: scorecard formula
export const SCORE_FORMULA = {
  measures: [
    { key: "tat_met_pct", weight: 25, label: "First call within the TAT", how: "Leads assigned in the period whose first call came within the TAT, out of leads whose TAT has passed or that were called." },
    { key: "connect_rate_pct", weight: 20, label: "Connect rate", how: "Connected calls out of call attempts in the period." },
    { key: "task_on_time_pct", weight: 20, label: "Follow-ups done on time", how: "Tasks due in the period and completed by their due time, out of tasks due." },
    { key: "promise_kept_pct", weight: 15, label: "Promises kept", how: "Promises kept (on time or late) out of promises due in the period." },
    { key: "conversion_vs_team", weight: 20, label: "Conversion against the team", how: "The ISM's conversions per assigned lead divided by the team's, capped at 1.5 times the team rate." },
  ],
  rules: ["A measure counts only with at least 3 cases behind it; the weights of the others are scaled up.",
    "Calls per working day use Monday to Saturday, so a short week is not penalised.",
    "The score is a coaching aid, not a pay decision. Read it with the case counts beside it."],
};

function scoreOf(m: Row, teamConv: number | null) {
  const parts: [number, number | null][] = [
    [25, m.tat_met_pct], [20, m.connect_rate_pct], [20, m.task_on_time_pct], [15, m.promise_kept_pct],
    [20, m.conversion_rate_pct !== null && teamConv ? Math.min(m.conversion_rate_pct / teamConv, 1.5) / 1.5 * 100 : null]];
  const used = parts.filter(p => p[1] !== null);
  if (!used.length) return { score: null, measures_used: 0 };
  const w = used.reduce((a, p) => a + p[0], 0);
  return { score: r1(used.reduce((a, p) => a + p[0] * (p[1] as number), 0) / w), measures_used: used.length };
}

async function scorecards(db: Db, p: Period, tat: number, onlyUser: number | null) {
  const A = [p.from, p.to];
  const [isms, asg, tatRows, calls, tasks, proms, conv, paid, targets, coach] = await db.many([
    [null, "SELECT id, full_name, email, is_active FROM users WHERE role = 'ism' AND deleted_at IS NULL AND (? IS NULL OR id = ?) ORDER BY full_name", onlyUser, onlyUser],
    [null, "SELECT to_user_id AS u, COUNT(DISTINCT lead_id) AS n FROM lead_assignments WHERE assigned_at >= ? AND assigned_at < ? AND to_user_id IS NOT NULL GROUP BY to_user_id", ...A],
    [null, `SELECT owner_id AS u, SUM(CASE WHEN first_attempt_at IS NOT NULL OR assigned_at < ? THEN 1 ELSE 0 END) AS eligible,
      SUM(CASE WHEN first_attempt_at IS NOT NULL AND (julianday(first_attempt_at) - julianday(assigned_at)) * 1440 <= ? THEN 1 ELSE 0 END) AS met
      FROM leads WHERE owner_id IS NOT NULL AND assigned_at >= ? AND assigned_at < ? GROUP BY owner_id`, new Date(p.to.getTime() - tat * 60000), tat, ...A],
    [null, "SELECT ism_id AS u, SUM(is_attempt) AS attempts, SUM(is_connected) AS connected FROM conversations WHERE occurred_at >= ? AND occurred_at < ? GROUP BY ism_id", ...A],
    [null, `SELECT assigned_to_id AS u, COUNT(*) AS due, SUM(CASE WHEN status = 'completed' AND completed_at <= due_at THEN 1 ELSE 0 END) AS on_time
      FROM follow_up_tasks WHERE due_at >= ? AND due_at < ? GROUP BY assigned_to_id`, ...A],
    [null, `SELECT made_by_id AS u, SUM(CASE WHEN status IN ('kept','kept_late') THEN 1 ELSE 0 END) AS kept,
      SUM(CASE WHEN status IN ('kept','kept_late','broken') THEN 1 ELSE 0 END) AS due FROM follow_up_promises
      WHERE promised_for >= ? AND promised_for < ? GROUP BY made_by_id`, ...A],
    [null, `SELECT l.owner_id AS u, COUNT(DISTINCT h.lead_id) AS n FROM lead_stage_history h JOIN leads l ON l.id = h.lead_id
      WHERE h.to_stage = 'CONVERTED' AND h.changed_at >= ? AND h.changed_at < ? GROUP BY l.owner_id`, ...A],
    [null, `SELECT l.owner_id AS u, SUM(CASE p.kind WHEN 'received' THEN p.amount WHEN 'refund' THEN -p.amount ELSE 0 END) AS net
      FROM payments p JOIN leads l ON l.id = p.lead_id WHERE p.voided_at IS NULL AND p.paid_at >= ? AND p.paid_at < ? GROUP BY l.owner_id`, ...A],
    [null, "SELECT user_id AS u, closures, revenue, collection FROM ism_targets WHERE month = ?", p.month],
    [null, "SELECT user_id AS u, MAX(created_at) AS last, COUNT(*) AS n FROM coaching_notes GROUP BY user_id"]]);
  const by = (rows: Row[]) => new Map(rows.map(x => [x.u, x]));
  const [mA, mT, mC, mK, mP, mV, mM, mG, mH] = [asg, tatRows, calls, tasks, proms, conv, paid, targets, coach].map(by);
  const days = workingDays(p.from, p.to);
  const rows = isms.map((u: Row) => {
    const assigned = Number(mA.get(u.id)?.n ?? 0), t = mT.get(u.id), c = mC.get(u.id), k = mK.get(u.id), pr = mP.get(u.id);
    const conversions = Number(mV.get(u.id)?.n ?? 0);
    return { user_id: u.id, name: u.full_name, active: !!u.is_active, assigned, conversions,
      tat_met_pct: pct(Number(t?.met ?? 0), Number(t?.eligible ?? 0), 3), tat_cases: Number(t?.eligible ?? 0),
      attempts: Number(c?.attempts ?? 0), connected: Number(c?.connected ?? 0), attempts_per_day: r1(Number(c?.attempts ?? 0) / days),
      connect_rate_pct: pct(Number(c?.connected ?? 0), Number(c?.attempts ?? 0), 3),
      task_on_time_pct: pct(Number(k?.on_time ?? 0), Number(k?.due ?? 0), 3), tasks_due: Number(k?.due ?? 0),
      promise_kept_pct: pct(Number(pr?.kept ?? 0), Number(pr?.due ?? 0), 3), promises_due: Number(pr?.due ?? 0),
      conversion_rate_pct: pct(conversions, assigned, 3), net_collected: money(mM.get(u.id)?.net),
      target: (g => g ? { closures: g.closures, revenue: g.revenue, collection: g.collection } : null)(mG.get(u.id)),
      coaching_notes: Number(mH.get(u.id)?.n ?? 0), last_coached_at: mH.get(u.id)?.last ?? null };
  });
  const totA = rows.reduce((a, x) => a + x.assigned, 0), totV = rows.reduce((a, x) => a + x.conversions, 0);
  const teamConv = pct(totV, totA, 3);
  return { period: { key: p.key, label: p.label, from: iso(p.from), to: iso(p.to), working_days: days }, team_conversion_rate_pct: teamConv,
    formula: SCORE_FORMULA, isms: rows.map(x => ({ ...x, ...scoreOf(x, teamConv) })) };
}

export function analyticsRoutes(r: Router, db: Db) {
  const ctx = async (req: Request, url: URL) => {
    const user = await currentUser(db, req);
    const cfg = await getConfig(db);
    return { user, cfg, p: period(url.searchParams.get("period"), cfg.report_timezone || "Asia/Kolkata") };
  };

  // ---------------------------------------------------------------- Phase 4
  r.get("/api/scorecards", async ({ req, url }) => {
    const { user, cfg, p } = await ctx(req, url);
    return scorecards(db, p, Number(cfg.new_tat_minutes) || 30, isAdmin(user) ? null : user.id);
  });
  r.get("/api/coaching/{uid}", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const uid = intParam(params.uid);
    if (!isAdmin(user) && user.id !== uid) throw new HttpError(404, "Not found");
    const rows = await db.all("coaching_notes", `SELECT n.*, a.full_name AS author FROM coaching_notes n LEFT JOIN users a ON a.id = n.author_id
      WHERE n.user_id = ? ORDER BY n.created_at DESC LIMIT 50`, uid);
    return rows.map(n => ({ id: n.id, focus: n.focus, note: n.note, follow_up_on: iso(n.follow_up_on), author: n.author, created_at: iso(n.created_at) }));
  });
  r.post("/api/coaching/{uid}", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const uid = intParam(params.uid);
    const target = await db.get("users", uid);
    if (!target || target.role !== "ism") throw new HttpError(404, "ISM not found");
    const { v } = new V(await readJson(req)).str("focus", { max: 80 }).str("note", { req: true, min: 3, max: 2000 }).dt("follow_up_on").done();
    const row = await db.insert("coaching_notes", { user_id: uid, author_id: admin.id, focus: v.focus || null, note: v.note, follow_up_on: v.follow_up_on || null });
    await audit(db, admin.id, "coaching_note_added", "user", uid, { focus: v.focus });
    return { id: row.id };
  }, 201);

  // ---------------------------------------------------------------- Phase 5: human call reviews
  const CRITERIA = ["opening", "needs_discovery", "product_fit", "objection_handling", "next_step", "compliance"];
  r.get("/api/call-reviews", async ({ req }) => {
    const user = await currentUser(db, req);
    const mine = isAdmin(user) ? null : user.id;
    const [reviews, queue] = await db.many([
      [null, `SELECT r.*, u.full_name AS ism, rv.full_name AS reviewer, l.name AS lead_name, c.occurred_at, c.duration_seconds
        FROM call_reviews r JOIN conversations c ON c.id = r.conversation_id LEFT JOIN users u ON u.id = r.ism_id
        LEFT JOIN users rv ON rv.id = r.reviewer_id LEFT JOIN leads l ON l.id = r.lead_id
        WHERE r.superseded_at IS NULL AND (? IS NULL OR r.ism_id = ?) ORDER BY r.created_at DESC LIMIT 100`, mine, mine],
      [null, `SELECT c.id, c.lead_id, c.occurred_at, c.duration_seconds, c.transcript_status, u.full_name AS ism, l.name AS lead_name,
        (SELECT COUNT(*) FROM transcripts t WHERE t.conversation_id = c.id) AS has_transcript
        FROM conversations c JOIN leads l ON l.id = c.lead_id LEFT JOIN users u ON u.id = c.ism_id
        WHERE c.is_connected = 1 AND NOT EXISTS (SELECT 1 FROM call_reviews r WHERE r.conversation_id = c.id AND r.superseded_at IS NULL)
        AND (? IS NULL OR c.ism_id = ?) ORDER BY has_transcript DESC, c.duration_seconds DESC, c.occurred_at DESC LIMIT 30`, mine, mine]]);
    return { criteria: CRITERIA, reviews: reviews.map((x: Row) => ({ ...x, scores: safeJson(x.scores) })), queue,
      note: "Scores are given by a person. Automatic transcription and AI scoring wait on company approval to send call data to an AI service." };
  });
  r.get("/api/conversations/{cid}/review-context", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const cid = intParam(params.cid);
    const [conv, tr, hist] = await db.many([
      [null, `SELECT c.*, l.name AS lead_name, u.full_name AS ism FROM conversations c JOIN leads l ON l.id = c.lead_id
        LEFT JOIN users u ON u.id = c.ism_id WHERE c.id = ?`, cid],
      [null, "SELECT content, completeness FROM transcripts WHERE conversation_id = ? ORDER BY id DESC LIMIT 1", cid],
      [null, `SELECT r.id, r.overall, r.scores, r.notes, r.created_at, r.superseded_at, u.full_name AS reviewer FROM call_reviews r
        LEFT JOIN users u ON u.id = r.reviewer_id WHERE r.conversation_id = ? ORDER BY r.id DESC`, cid]]);
    if (!conv[0]) throw new HttpError(404, "Call not found");
    void admin;
    return { call: conv[0], transcript: tr[0] ?? null, history: hist.map((h: Row) => ({ ...h, scores: safeJson(h.scores) })) };
  });
  r.post("/api/conversations/{cid}/reviews", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const cid = intParam(params.cid);
    const conv = await db.get("conversations", cid);
    if (!conv) throw new HttpError(404, "Call not found");
    const b = await readJson(req);
    const scores: Row = {};
    for (const k of CRITERIA) {
      const s = Number(b?.scores?.[k]);
      if (!Number.isInteger(s) || s < 1 || s > 5) throw new HttpError(422, "Validation failed", [{ field: `scores.${k}`, message: "Score 1 to 5" }]);
      scores[k] = s;
    }
    const { v } = new V(b).str("notes", { max: 2000 }).str("evidence", { max: 1000 }).done();
    const overall = r1((Object.values(scores) as number[]).reduce((a, x) => a + x, 0) / CRITERIA.length);
    const prev = await db.all("call_reviews", "SELECT * FROM call_reviews WHERE conversation_id = ? AND superseded_at IS NULL", cid);
    const row = await db.insert("call_reviews", { conversation_id: cid, lead_id: conv.lead_id, ism_id: conv.ism_id, reviewer_id: admin.id,
      scores, overall, notes: v.notes || null, evidence: v.evidence || null });
    for (const p of prev) await db.update("call_reviews", p, { superseded_at: now(), superseded_by_id: row.id });
    await audit(db, admin.id, prev.length ? "call_review_overridden" : "call_review_added", "conversation", cid, { overall, replaced: prev.map(p => p.id) });
    return { id: row.id, overall, replaced: prev.length };
  }, 201);

  // ---------------------------------------------------------------- Phase 6: revenue intelligence
  r.get("/api/revenue", async ({ req, url }) => {
    const { user, cfg, p } = await ctx(req, url);
    const [w, a] = leadScope(user);
    const weights = { ...STAGE_WEIGHTS, ...(cfg.stage_weights || {}) };
    const nowD = now();
    const [pipe, pay, committed, targets, convNoPay, reported, quotes, idle] = await db.many([
      [null, `SELECT l.stage, COALESCE(l.value_currency, c.currency, 'INR') AS currency, COUNT(*) AS leads,
        SUM(COALESCE(l.estimated_value, c.list_price)) AS value, SUM(CASE WHEN COALESCE(l.estimated_value, c.list_price) IS NULL THEN 1 ELSE 0 END) AS no_value
        FROM leads l LEFT JOIN course_catalog c ON c.sku = l.sku WHERE ${w} AND l.stage IN ${OPEN_SQL} AND l.no_contact = 0 GROUP BY l.stage, 2`, ...a],
      [null, `SELECT p.kind, p.currency, SUM(p.amount) AS amount, COUNT(*) AS n FROM payments p JOIN leads l ON l.id = p.lead_id
        WHERE ${w} AND p.voided_at IS NULL AND ((p.kind = 'committed' AND p.created_at >= ? AND p.created_at < ?)
        OR (p.kind <> 'committed' AND p.paid_at >= ? AND p.paid_at < ?)) GROUP BY p.kind, p.currency`, ...a, p.from, p.to, p.from, p.to],
      [null, `SELECT p.lead_id, l.name, p.currency, SUM(CASE p.kind WHEN 'committed' THEN p.amount ELSE 0 END) AS committed,
        SUM(CASE p.kind WHEN 'received' THEN p.amount WHEN 'refund' THEN -p.amount ELSE 0 END) AS net,
        MIN(CASE WHEN p.kind = 'committed' THEN p.due_date END) AS first_due FROM payments p JOIN leads l ON l.id = p.lead_id
        WHERE ${w} AND p.voided_at IS NULL GROUP BY p.lead_id, p.currency HAVING committed > 0`, ...a],
      [null, `SELECT SUM(closures) AS closures, SUM(revenue) AS revenue, SUM(collection) AS collection FROM ism_targets
        WHERE month = ? AND (? IS NULL OR user_id = ?)`, p.month, isAdmin(user) ? null : user.id, isAdmin(user) ? null : user.id],
      [null, `SELECT l.id, l.name, l.stage_changed_at, l.collected_amount, u.full_name AS owner FROM leads l LEFT JOIN users u ON u.id = l.owner_id
        WHERE ${w} AND l.stage = 'CONVERTED' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.lead_id = l.id AND p.voided_at IS NULL AND p.kind = 'received')
        ORDER BY l.stage_changed_at DESC LIMIT 50`, ...a],
      [null, `SELECT COALESCE(l.value_currency, 'INR') AS currency, SUM(l.collected_amount) AS amount, COUNT(*) AS n FROM leads l WHERE ${w}
        AND l.collected_amount > 0 AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.lead_id = l.id AND p.voided_at IS NULL) GROUP BY 1`, ...a],
      [null, `SELECT q.id, q.lead_id, l.name, q.amount, q.currency, q.discount_pct, q.created_at FROM commercial_quotes q JOIN leads l ON l.id = q.lead_id
        WHERE ${w} AND q.status = 'pending_approval' ORDER BY q.created_at LIMIT 30`, ...a],
      [null, `SELECT l.id, l.name, l.stage, COALESCE(l.estimated_value, c.list_price) AS value, COALESCE(l.value_currency, c.currency, 'INR') AS currency,
        COALESCE(l.last_activity_at, l.stage_changed_at) AS last_touch, u.full_name AS owner FROM leads l LEFT JOIN course_catalog c ON c.sku = l.sku
        LEFT JOIN users u ON u.id = l.owner_id WHERE ${w} AND l.stage IN ${OPEN_SQL} AND l.no_contact = 0
        AND COALESCE(l.last_activity_at, l.stage_changed_at) < ? AND COALESCE(l.estimated_value, c.list_price) IS NOT NULL
        ORDER BY value DESC LIMIT 20`, ...a, new Date(nowD.getTime() - 7 * 86400_000)]]);
    const cur: Row = {};
    const C = (c: string) => (cur[c] ||= { currency: c, pipeline_value: 0, weighted_pipeline: 0, leads_without_value: 0, committed: 0, received: 0, refunded: 0 });
    const stages = pipe.map((x: Row) => {
      const wgt = Number(weights[x.stage] ?? 0), val = money(x.value);
      C(x.currency).pipeline_value += val; C(x.currency).weighted_pipeline += val * wgt; C(x.currency).leads_without_value += Number(x.no_value);
      return { stage: x.stage, label: STAGE_LABELS[x.stage] || x.stage, currency: x.currency, leads: Number(x.leads), value: val, weight: wgt,
        weighted: money(val * wgt), leads_without_value: Number(x.no_value) };
    });
    for (const x of pay) C(x.currency)[x.kind === "refund" ? "refunded" : x.kind] += money(x.amount);
    const totals = Object.values(cur).map((c: Row) => ({ ...c, pipeline_value: money(c.pipeline_value), weighted_pipeline: money(c.weighted_pipeline),
      net_received: money(c.received - c.refunded), forecast: money(c.received - c.refunded + c.weighted_pipeline) }));
    const overdue = committed.filter((x: Row) => x.first_due && new Date(x.first_due) < nowD && Number(x.net) < Number(x.committed))
      .map((x: Row) => ({ lead_id: x.lead_id, name: x.name, currency: x.currency, committed: money(x.committed), net_received: money(x.net),
        outstanding: money(Number(x.committed) - Number(x.net)), first_due: x.first_due }));
    return { period: { key: p.key, label: p.label, from: iso(p.from), to: iso(p.to), month: p.month }, weights, stages, totals,
      target: targets[0] && targets[0].revenue !== null ? targets[0] : null,
      reported_not_evidenced: reported.map((x: Row) => ({ currency: x.currency, amount: money(x.amount), leads: Number(x.n) })),
      leakage: { converted_without_payment: convNoPay, committed_overdue: overdue, high_value_idle: idle, discounts_waiting: quotes },
      notes: ["Actual = money received minus refunds in the period, from payment records only.",
        "Forecast = actual + weighted open pipeline. It is an estimate; stage weights are editable by an admin.",
        "Deal values come from the lead's estimate, else the course list price. Leads with neither are counted, not valued.",
        "Incentive calculations are not built: they need the company's incentive policy."] };
  });
  r.put("/api/revenue/weights", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const b = await readJson(req);
    const out: Row = {};
    for (const s of OPEN) {
      const x = Number(b?.[s]);
      if (!(x >= 0 && x <= 1)) throw new HttpError(422, "Validation failed", [{ field: s, message: "Weight 0 to 1" }]);
      out[s] = x;
    }
    const { setConfig } = await import("../config");
    await setConfig(db, "stage_weights", out, admin.id);
    await audit(db, admin.id, "stage_weights_set", "system", null, out);
    return out;
  });

  // ---------------------------------------------------------------- Phase 7: Command Centre
  r.get("/api/command-centre", async ({ req, url }) => {
    const { user, cfg, p } = await ctx(req, url);
    const [w, a] = leadScope(user);
    const tat = Number(cfg.new_tat_minutes) || 30;
    const ismC = isAdmin(user) ? "1=1" : "c.ism_id = ?", ismA = isAdmin(user) ? [] : [user.id];
    const stats = (f: Date, t: Date): [null, string, ...unknown[]] => [null, `SELECT
      (SELECT COUNT(*) FROM leads l WHERE ${w} AND COALESCE(l.enquiry_date, l.created_at) >= ? AND COALESCE(l.enquiry_date, l.created_at) < ?) AS new_leads,
      (SELECT COUNT(*) FROM leads l WHERE ${w} AND l.assigned_at >= ? AND l.assigned_at < ? AND l.first_attempt_at IS NOT NULL
        AND (julianday(l.first_attempt_at) - julianday(l.assigned_at)) * 1440 <= ?) AS tat_met,
      (SELECT COUNT(*) FROM leads l WHERE ${w} AND l.assigned_at >= ? AND l.assigned_at < ? AND (l.first_attempt_at IS NOT NULL OR l.assigned_at < ?)) AS tat_cases,
      (SELECT COALESCE(SUM(c.is_attempt), 0) FROM conversations c WHERE ${ismC} AND c.occurred_at >= ? AND c.occurred_at < ?) AS attempts,
      (SELECT COALESCE(SUM(c.is_connected), 0) FROM conversations c WHERE ${ismC} AND c.occurred_at >= ? AND c.occurred_at < ?) AS connected,
      (SELECT COUNT(DISTINCT h.lead_id) FROM lead_stage_history h JOIN leads l ON l.id = h.lead_id WHERE ${w} AND h.to_stage = 'CONVERTED'
        AND h.changed_at >= ? AND h.changed_at < ?) AS conversions,
      (SELECT COALESCE(SUM(CASE p.kind WHEN 'received' THEN p.amount WHEN 'refund' THEN -p.amount ELSE 0 END), 0) FROM payments p JOIN leads l ON l.id = p.lead_id
        WHERE ${w} AND p.voided_at IS NULL AND p.paid_at >= ? AND p.paid_at < ?) AS net_collected,
      (SELECT COUNT(*) FROM follow_up_promises pr JOIN leads l ON l.id = pr.lead_id WHERE ${w} AND pr.status = 'broken' AND pr.promised_for >= ? AND pr.promised_for < ?) AS broken_promises`,
      ...a, f, t, ...a, f, t, tat, ...a, f, t, new Date(t.getTime() - tat * 60000), ...ismA, f, t, ...ismA, f, t, ...a, f, t, ...a, f, t, ...a, f, t];
    const [curR, prevR, nowR, fresh] = await db.many([stats(p.from, p.to), stats(p.prevFrom, p.prevTo),
      [null, `SELECT (SELECT COUNT(*) FROM follow_up_tasks t JOIN leads l ON l.id = t.lead_id WHERE ${w} AND t.status = 'open' AND t.due_at < ?) AS overdue_tasks,
        (SELECT COUNT(*) FROM leads l WHERE ${w} AND l.tat_breached = 1 AND l.stage = 'NEW' AND l.first_attempt_at IS NULL) AS tat_breaches_open,
        (SELECT COUNT(*) FROM leads l WHERE ${w} AND l.owner_id IS NULL AND l.stage IN ${OPEN_SQL}) AS unassigned,
        (SELECT COUNT(*) FROM leads l WHERE ${w} AND l.stage = 'CONVERTED' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.lead_id = l.id
          AND p.voided_at IS NULL AND p.kind = 'received')) AS converted_without_payment`, ...a, now(), ...a, ...a, ...a],
      [null, "SELECT MAX(uploaded_at) AS last_import, (SELECT MAX(started_at) FROM job_runs WHERE status = 'ok') AS last_check FROM import_batches WHERE status = 'committed'"]]);
    const shape = (x: Row) => ({ new_leads: Number(x.new_leads), tat_met_pct: pct(Number(x.tat_met), Number(x.tat_cases)), attempts: Number(x.attempts),
      connected: Number(x.connected), connect_rate_pct: pct(Number(x.connected), Number(x.attempts)), conversions: Number(x.conversions),
      net_collected: money(x.net_collected), broken_promises: Number(x.broken_promises) });
    const lastImport = fresh[0]?.last_import ? new Date(fresh[0].last_import) : null;
    const staleH = Number(cfg.data_stale_hours) || 36;
    return { period: { key: p.key, label: p.label, from: iso(p.from), to: iso(p.to), previous_from: iso(p.prevFrom), previous_to: iso(p.prevTo) },
      current: shape(curR[0]), previous: shape(prevR[0]), now: Object.fromEntries(Object.entries(nowR[0]).map(([k, v]) => [k, Number(v)])),
      freshness: { last_import: lastImport ? lastImport.toISOString() : null, last_check: fresh[0]?.last_check ?? null,
        stale: !lastImport || Date.now() - lastImport.getTime() > staleH * 3600_000, stale_after_hours: staleH },
      scope: isAdmin(user) ? "All leads" : "Your leads" };
  });

  // ---------------------------------------------------------------- Phase 8: Ask LeadLens
  r.post("/api/ask", async ({ req }) => {
    const user = await currentUser(db, req);
    const { v } = new V(await readJson(req)).str("question", { req: true, min: 2, max: 300 }).done();
    const cfg = await getConfig(db);
    const q = v.question.toLowerCase();
    const pk = /\btoday\b/.test(q) ? "today" : /\bweek\b/.test(q) ? "week" : "month";
    const p = period(pk, cfg.report_timezone || "Asia/Kolkata");
    const [w, a] = leadScope(user);
    const stage = Object.entries({ new: "NEW", "attempting": "ATC", atc: "ATC", "in conversation": "IC", "on hold": "OH", inactive: "INACTIVE",
      "not interested": "NOT_INTERESTED", reactivated: "REACTIVATED" }).find(([k]) => q.includes(k))?.[1];
    const ismRows = isAdmin(user) ? await db.raw("SELECT id, full_name FROM users WHERE role = 'ism'") : [];
    const ism = ismRows.find((u: Row) => u.full_name && q.includes(String(u.full_name).toLowerCase().split(" ")[0]) && String(u.full_name).length > 2);
    const ow = ism ? " AND l.owner_id = ?" : "", oa = ism ? [ism.id] : [];
    const who = ism ? ` for ${ism.full_name}` : isAdmin(user) ? "" : " (your leads)";
    const scope = { period: { label: p.label, from: iso(p.from), to: iso(p.to) }, data: isAdmin(user) ? "All leads" : "Your leads only" };
    const leadList = async (sql: string, ...args: unknown[]) => db.raw(`SELECT l.id, l.name, l.stage FROM leads l WHERE ${w}${ow} AND ${sql} ORDER BY l.id DESC LIMIT 20`, ...a, ...oa, ...args);
    const count = async (sql: string, ...args: unknown[]) => Number(await db.scalar(`SELECT COUNT(*) FROM leads l WHERE ${w}${ow} AND ${sql}`, ...a, ...oa, ...args));
    let answer: string, records: Row[] = [], used: string;
    if (/conver(t|sion)|closure|closed|enrol/.test(q)) {
      const sql = "EXISTS (SELECT 1 FROM lead_stage_history h WHERE h.lead_id = l.id AND h.to_stage = 'CONVERTED' AND h.changed_at >= ? AND h.changed_at < ?)";
      const n = await count(sql, p.from, p.to);
      records = await leadList(sql, p.from, p.to);
      answer = `${n} lead${n === 1 ? "" : "s"} converted ${p.label.toLowerCase()}${who}.`; used = "Stage history (moves to Converted)";
    } else if (/collect|revenue|payment|received|paid/.test(q)) {
      const rows = await db.raw(`SELECT p.currency, SUM(CASE p.kind WHEN 'received' THEN p.amount WHEN 'refund' THEN -p.amount ELSE 0 END) AS net, COUNT(DISTINCT p.lead_id) AS leads
        FROM payments p JOIN leads l ON l.id = p.lead_id WHERE ${w}${ow} AND p.voided_at IS NULL AND p.paid_at >= ? AND p.paid_at < ? GROUP BY p.currency`, ...a, ...oa, p.from, p.to);
      answer = rows.length ? `Net collected ${p.label.toLowerCase()}${who}: ${rows.map((x: Row) => `${x.currency} ${money(x.net).toLocaleString("en-IN")} from ${x.leads} lead(s)`).join("; ")}.`
        : `No payments recorded ${p.label.toLowerCase()}${who}.`;
      used = "Payment records (received minus refunds; committed amounts are not counted)";
    } else if (/overdue|follow.?up|task|callback/.test(q)) {
      const sql = "EXISTS (SELECT 1 FROM follow_up_tasks t WHERE t.lead_id = l.id AND t.status = 'open' AND t.due_at < ?)";
      const n = await count(sql, now()); records = await leadList(sql, now());
      answer = `${n} lead${n === 1 ? " has" : "s have"} an overdue follow-up right now${who}.`; used = "Open follow-up tasks past their due time";
    } else if (/tat|breach|not called|no call|first call|uncalled/.test(q)) {
      const sql = "l.stage = 'NEW' AND l.first_attempt_at IS NULL AND l.owner_id IS NOT NULL";
      const n = await count(sql); records = await leadList(sql);
      answer = `${n} assigned lead${n === 1 ? " has" : "s have"} not had a first call yet${who}.`; used = "New leads with no first call attempt";
    } else if (/top|best|leader|rank/.test(q) && isAdmin(user)) {
      const rows = await db.raw(`SELECT u.full_name AS name, COUNT(DISTINCT h.lead_id) AS n FROM lead_stage_history h JOIN leads l ON l.id = h.lead_id
        JOIN users u ON u.id = l.owner_id WHERE h.to_stage = 'CONVERTED' AND h.changed_at >= ? AND h.changed_at < ? GROUP BY u.id ORDER BY n DESC LIMIT 5`, p.from, p.to);
      answer = rows.length ? `Most conversions ${p.label.toLowerCase()}: ${rows.map((x: Row, i: number) => `${i + 1}. ${x.name} (${x.n})`).join(", ")}.`
        : `No conversions recorded ${p.label.toLowerCase()}.`;
      records = []; used = "Stage history (moves to Converted) by lead owner";
    } else if (/how many|count|number of|leads/.test(q)) {
      const sql = stage ? "l.stage = ?" : "1=1";
      const args = stage ? [stage] : [];
      const n = await count(sql, ...args); records = await leadList(sql, ...args);
      answer = `${n} lead${n === 1 ? "" : "s"}${stage ? ` in ${STAGE_LABELS[stage] || stage}` : " in total"}${who}, as of now.`; used = "Lead records (current stage)";
    } else {
      const term = `%${v.question.trim().slice(0, 60)}%`;
      records = await db.raw(`SELECT l.id, l.name, l.stage FROM leads l WHERE ${w} AND (l.name LIKE ? OR l.email LIKE ? OR l.phone LIKE ? OR l.course_interest LIKE ?) LIMIT 20`, ...a, term, term, term, term);
      answer = records.length ? `I found ${records.length} lead${records.length === 1 ? "" : "s"} matching "${v.question.trim()}".`
        : `I can answer questions about leads, conversions, collections, overdue follow-ups, first calls and top ISMs. Nothing matched "${v.question.trim()}".`;
      used = "Lead search by name, email, phone or course";
    }
    return { answer, records: records.map(x => ({ id: x.id, name: x.name, stage: x.stage })), used, ...scope,
      method: "Rule-based answers from LeadLens records. No AI service is used." };
  });
}

function safeJson(x: unknown) { if (typeof x !== "string") return x; try { return JSON.parse(x); } catch { return x; } }
