// One-window leads board: every important thing about each lead in one row, computed in one request
// (a handful of batched reads), so nobody has to open each lead to see where it stands.
import { currentUser, isAdmin, leadScope } from "../auth";
import { getConfig } from "../config";
import { Db, Row } from "../db";
import { HttpError, Router } from "../http";
import * as svc from "../services/leads";

// Learner facts that say what is holding a lead back, most decisive first.
const BLOCKERS: [string, string][] = [
  ["enrolled_elsewhere", "Enrolled elsewhere"], ["competitor", "Comparing competitors"], ["objection", "Objection raised"],
  ["refund_or_retake", "Refund or retake worry"], ["price_discussed", "Price"], ["discount_discussed", "Price"],
  ["payment_plan", "Payment plan"], ["decision_maker", "Needs someone else's approval"], ["eligibility", "Eligibility"],
  ["decision_timeline", "Timing"],
];
const BLOCKER_LABEL = Object.fromEntries(BLOCKERS);
const OBJECTION_TYPES = ["objection", "competitor", "enrolled_elsewhere", "refund_or_retake", "price_discussed", "discount_discussed", "payment_plan",
  "decision_maker", "eligibility"];
const FACT_TYPES = [...new Set([...BLOCKERS.map(b => b[0]), "promise_by_ism", "goal"])];

const short = (s: unknown, n = 220) => { const t = String(s ?? "").replace(/^\[\d+:\d+\]\s*[^:]{1,60}:\s*/, "").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };

export function boardRoutes(r: Router, db: Db) {
  r.get("/api/leads/board", async ({ req, url }) => {
    const user = await currentUser(db, req);
    const p = url.searchParams;
    const [w, a] = leadScope(user);
    const q = (p.get("q") || "").trim();
    if (q.length > 100) throw new HttpError(422, "Search is limited to 100 characters");
    const cfg = await getConfig(db);
    const [leads, facts, sums, users] = await db.many([
      [null, `SELECT l.id, l.name, l.email, l.phone, l.sf_lead_id, l.stage, l.owner_id, l.country, l.cluster, l.source, l.course_interest, l.sku,
          l.estimated_value, l.value_currency, l.collected_amount, l.enquiry_date, l.last_activity_at, l.stage_changed_at, l.no_contact, l.phone_invalid,
          (SELECT COUNT(*) FROM conversations c WHERE c.lead_id = l.id) AS calls,
          (SELECT COUNT(*) FROM conversations c WHERE c.lead_id = l.id AND c.is_connected = 1) AS connected,
          (SELECT MAX(c.occurred_at) FROM conversations c WHERE c.lead_id = l.id) AS last_call_at,
          (SELECT MAX(c.occurred_at) FROM conversations c WHERE c.lead_id = l.id AND c.is_connected = 1) AS last_connected_at,
          (SELECT COUNT(*) FROM transcripts t JOIN conversations c ON c.id = t.conversation_id WHERE c.lead_id = l.id) AS transcripts,
          (SELECT COUNT(*) FROM conversations c WHERE c.lead_id = l.id AND c.is_connected = 1 AND c.transcript_status <> 'AVAILABLE') AS tx_missing,
          (SELECT t.title || '|' || t.due_at FROM follow_up_tasks t WHERE t.lead_id = l.id AND t.status = 'open' ORDER BY t.due_at LIMIT 1) AS next_task,
          (SELECT p.promise_text || '|' || p.promised_for FROM follow_up_promises p WHERE p.lead_id = l.id AND p.status = 'open' ORDER BY p.promised_for LIMIT 1) AS promise,
          (SELECT COALESCE(SUM(amount), 0) FROM payments y WHERE y.lead_id = l.id AND y.voided_at IS NULL AND y.kind = 'received') - (SELECT COALESCE(SUM(amount), 0) FROM payments y WHERE y.lead_id = l.id AND y.voided_at IS NULL AND y.kind = 'refund') AS paid
        FROM leads l WHERE ${w}`, ...a],
      [null, `SELECT f.lead_id, f.fact_type, f.value, f.created_at FROM lead_facts f JOIN leads l ON l.id = f.lead_id
        WHERE ${w} AND f.status = 'open' AND f.fact_type IN (${FACT_TYPES.map(() => "?").join(",")}) ORDER BY f.created_at DESC, f.id DESC`, ...a, ...FACT_TYPES],
      [null, `SELECT lead_id, summary FROM (SELECT c.lead_id, s.summary, ROW_NUMBER() OVER (PARTITION BY c.lead_id ORDER BY c.occurred_at DESC, s.id DESC) AS rn
        FROM conversation_summaries s JOIN conversations c ON c.id = s.conversation_id JOIN leads l ON l.id = c.lead_id WHERE ${w}) WHERE rn = 1`, ...a],
      [null, "SELECT id, full_name FROM users"],
    ]);
    const names = Object.fromEntries(users.map(u => [u.id, u.full_name]));
    const byLead = new Map<number, Row[]>();
    for (const f of facts) { const l = byLead.get(f.lead_id) || []; l.push(f); byLead.set(f.lead_id, l); }
    const summary = new Map(sums.map(s => [s.lead_id, s.summary]));
    const today = new Date().toISOString().slice(0, 10);

    let rows = leads.map(l => {
      const fs = byLead.get(l.id) || [];
      const rank = (t: string) => BLOCKERS.findIndex(b => b[0] === t);
      const blockerFact = fs.filter(f => rank(f.fact_type) >= 0).sort((x, y) => rank(x.fact_type) - rank(y.fact_type))[0];
      let blocker = blockerFact ? BLOCKER_LABEL[blockerFact.fact_type] : null;
      if (!blocker && l.no_contact) blocker = "Not reachable";
      if (!blocker && l.phone_invalid) blocker = "Wrong number";
      if (!blocker && l.calls > 0 && !l.connected) blocker = "Not connected yet";
      const [taskTitle, taskDue] = l.next_task ? String(l.next_task).split("|") : [null, null];
      const [promText, promDue] = l.promise ? String(l.promise).split("|") : [null, null];
      const lastPromise = fs.find(f => f.fact_type === "promise_by_ism");
      const timeline = fs.find(f => f.fact_type === "decision_timeline");
      const due = [taskDue, promDue].filter(Boolean).sort()[0] || null;
      const seen = new Set<string>();
      const objections = fs.filter(f => OBJECTION_TYPES.includes(f.fact_type)).map(f => ({ type: f.fact_type, text: short(f.value) }))
        .filter(o => { const k = o.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
      return {
        id: l.id, name: l.name, email: l.email, phone: l.phone, sf_lead_id: l.sf_lead_id, stage: l.stage, stage_label: svc.STAGE_LABELS[l.stage] || l.stage,
        owner_id: l.owner_id, owner_name: names[l.owner_id] ?? null, country: l.country, region: l.cluster || l.country, channel: l.source,
        course: l.course_interest || l.sku, value: l.estimated_value, currency: l.value_currency, paid: Number(l.paid) || Number(l.collected_amount) || 0,
        enquiry_date: l.enquiry_date, last_activity_at: l.last_activity_at,
        calls: l.calls, connected: l.connected, last_call_at: l.last_call_at, last_connected_at: l.last_connected_at,
        transcripts: l.transcripts, transcripts_missing: l.tx_missing,
        blocker, blocker_detail: blockerFact ? short(blockerFact.value) : null,
        next_activity: taskTitle || promText || (lastPromise ? short(lastPromise.value, 140) : null),
        next_activity_source: taskTitle ? "task" : promText ? "promise" : lastPromise ? "call" : null,
        due, overdue: !!due && due.slice(0, 10) < today,
        agreed_next_step: promText || (timeline ? short(timeline.value, 160) : null),
        last_summary: summary.has(l.id) ? short(summary.get(l.id), 400) : null,
        objections, no_contact: !!l.no_contact, phone_invalid: !!l.phone_invalid,
      };
    });

    // facets before filtering, so the chips always show what is there
    const facet = (k: string) => { const m: Record<string, number> = {}; for (const x of rows as Row[]) { const v = x[k] ?? "—"; m[v] = (m[v] || 0) + 1; } return m; };
    const facets = { stage: facet("stage"), blocker: facet("blocker"), owner_name: facet("owner_name"), channel: facet("channel"), course: facet("course") };

    const f = (k: string) => p.get(k) || "";
    if (q) {
      const s = q.toLowerCase(), dg = q.replace(/\D/g, "");
      rows = rows.filter(x => [x.name, x.email, x.sf_lead_id, x.course, x.country, x.owner_name].some(v => String(v ?? "").toLowerCase().includes(s))
        || (dg.length >= 6 && String(x.phone ?? "").replace(/\D/g, "").includes(dg.slice(-10))) || String(x.id) === q);
    }
    if (f("stage")) rows = rows.filter(x => f("stage").split(",").includes(x.stage));
    if (f("blocker")) rows = rows.filter(x => (x.blocker ?? "—") === f("blocker"));
    if (f("owner_id") && isAdmin(user)) rows = rows.filter(x => String(x.owner_id ?? "") === f("owner_id"));
    if (f("channel")) rows = rows.filter(x => (x.channel ?? "—") === f("channel"));
    if (f("course")) rows = rows.filter(x => (x.course ?? "—") === f("course"));
    if (f("due") === "overdue") rows = rows.filter(x => x.overdue);
    if (f("due") === "today") rows = rows.filter(x => x.due?.slice(0, 10) === today);
    if (f("due") === "none") rows = rows.filter(x => !x.due);
    if (f("tx") === "missing") rows = rows.filter(x => x.transcripts_missing > 0);
    if (f("tx") === "yes") rows = rows.filter(x => x.transcripts > 0);
    if (f("tx") === "none") rows = rows.filter(x => x.calls > 0 && x.transcripts === 0);
    if (f("from")) rows = rows.filter(x => String(x.enquiry_date ?? "").slice(0, 10) >= f("from"));
    if (f("to")) rows = rows.filter(x => String(x.enquiry_date ?? "").slice(0, 10) <= f("to"));

    const sort = f("sort") || "last_call_at", dir = f("dir") === "asc" ? 1 : -1;
    rows.sort((x: Row, y: Row) => { const a1 = x[sort] ?? "", b1 = y[sort] ?? ""; return (a1 > b1 ? 1 : a1 < b1 ? -1 : 0) * dir || y.id - x.id; });
    const size = Math.max(1, Math.min(Number(p.get("page_size")) || 50, 500));
    const page = Math.max(Number(p.get("page")) || 1, 1);
    const totals = {
      leads: rows.length, with_calls: rows.filter(x => x.calls > 0).length, with_transcript: rows.filter(x => x.transcripts > 0).length,
      connected_calls: rows.reduce((s, x) => s + x.connected, 0), connected_missing: rows.reduce((s, x) => s + x.transcripts_missing, 0),
      overdue: rows.filter(x => x.overdue).length,
    };
    return { total: rows.length, page, page_size: size, totals, facets, dialer_url: cfg.dialer_conversation_url || null,
      items: rows.slice((page - 1) * size, page * size) };
  });
}
