// Management reporting (mirror of backend/app/services/reports.py). Each section declares whether it is
// imported fact, calculated metric or AI assessment. All evidence is loaded in one batched D1 round trip.
import { Db, Row, iso, now as utcnow } from "../db";
import { classifyInactive, gatherMany, holdMonitor, openFacts } from "../engine";
import { tracker } from "./followups";
import { STAGES, tatStatus } from "./leads";
import { revenueAtRisk } from "./risk";

const DAY = 86400_000;
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const r1 = (x: number) => Math.round(x * 10) / 10;
const inc = (o: Row, k: string, n = 1) => { o[k] = (o[k] || 0) + n; };

export async function filteredLeads(db: Db, user: Row, f: Row): Promise<Row[]> {
  const w: string[] = [], a: unknown[] = [];
  if (user.role !== "admin") { w.push("owner_id = ?"); a.push(user.id); }
  else if (f.owner_id) { w.push("owner_id = ?"); a.push(Number(f.owner_id)); }
  for (const c of ["stage", "country", "cluster"]) if (f[c]) { w.push(`${c} = ?`); a.push(f[c]); }
  if (f.date_from) { w.push("enquiry_date >= ?"); a.push(f.date_from); }
  if (f.date_to) { w.push("enquiry_date <= ?"); a.push(f.date_to); }
  return db.all("leads", `SELECT * FROM leads ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY id`, ...a);
}

export async function build(db: Db, user: Row, f: Row, cfg: Row): Promise<Row> {
  const now = utcnow();
  const leads = await filteredLeads(db, user, f);
  const ids = leads.map(l => l.id);
  const evs = await gatherMany(db, leads, true);
  const isAdmin = user.role === "admin";
  const J = JSON.stringify(ids);
  const hist: string[] = ["lead_id IN (SELECT value FROM json_each(?))", "from_stage IS NOT NULL"], ha: unknown[] = [J];
  if (f.date_from) { hist.push("changed_at >= ?"); ha.push(f.date_from); }
  if (f.date_to) { hist.push("changed_at <= ?"); ha.push(f.date_to); }
  const [hrows, tsrows, batches, recrows] = await db.many([
    [null, `SELECT from_stage, to_stage FROM lead_stage_history WHERE ${hist.join(" AND ")}`, ...ha],
    [null, "SELECT transcript_status AS s, count(*) AS n FROM conversations WHERE lead_id IN (SELECT value FROM json_each(?)) GROUP BY transcript_status", J],
    ["import_batches", isAdmin ? "SELECT * FROM import_batches ORDER BY uploaded_at DESC LIMIT 10" : "SELECT * FROM import_batches WHERE 0"],
    [null, "SELECT status, action_code, count(*) AS n FROM recommendations WHERE lead_id IN (SELECT value FROM json_each(?)) GROUP BY status, action_code", J],
  ]);
  const dist: Row = {}, ageing: Record<string, number[]> = {}, movement: Row = {}, tat: Row = {};
  for (const l of leads) { inc(dist, l.stage); (ageing[l.stage] ||= []).push((now.getTime() - l.stage_changed_at.getTime()) / DAY); }
  for (const h of hrows) inc(movement, `${h.from_stage}→${h.to_stage}`);
  const mins: number[] = [];
  for (const l of leads) {
    const st = tatStatus(l, cfg, now);
    if (["unassigned", "not_applicable"].includes(st.state)) continue;
    inc(tat, st.state);
    if ("minutes_to_first_attempt" in st) mins.push(st.minutes_to_first_attempt);
  }
  const byStage = (s: string) => leads.filter(l => l.stage === s);
  const atc = byStage("ATC"), ic = byStage("IC"), oh = byStage("OH"), conv = byStage("CONVERTED");
  const atcConvs = atc.flatMap(l => evs.get(l.id)!.conversations.filter(c => c.is_attempt));
  const atcConnected = atcConvs.filter(c => c.is_connected).length;
  const sla = Number(cfg.ic_followup_sla_hours) * 3600_000;
  const timely = (l: Row) => {
    const e = evs.get(l.id)!;
    const c = e.conversations.filter(x => x.is_connected && x.occurred_at);
    return c.length > 0 && (now.getTime() - c[0].occurred_at.getTime() <= sla || e.tasks.some(t => t.status === "open" && t.due_at >= now));
  };
  const ohMon = oh.map(l => holdMonitor(evs.get(l.id)!, cfg, now));
  const ohIssues: Row = {};
  for (const m of ohMon) for (const i of m.issues) inc(ohIssues, i.code);
  const inactiveRec: Row = {}, inactiveEv: Row = {}, ni: Row = {}, react: Row = {};
  for (const l of byStage("INACTIVE")) {
    inc(inactiveRec, ((l.stage_details || {}).INACTIVE || {}).reason || "not_recorded");
    inc(inactiveEv, classifyInactive(evs.get(l.id)!, cfg, now).evidence_based_reasons[0].reason);
  }
  for (const l of byStage("NOT_INTERESTED")) inc(ni, ((l.stage_details || {}).NOT_INTERESTED || {}).reason || "not_recorded");
  for (const l of leads) for (const k of ["REACTIVATED", "AI_REACTIVATED"]) { const d = (l.stage_details || {})[k]; if (d) inc(react, `${k}:${d.outcome ?? "pending"}`); }
  const convCv = conv.map(l => (l.stage_details || {}).CONVERTED || {});
  const exam: Row = {};
  for (const cv of convCv) inc(exam, cv.exam_status || "unknown");
  const tstatus: Row = Object.fromEntries(tsrows.map(r => [r.s, r.n]));
  const recs: Row = {};
  for (const r of ids.length ? recrows : []) (recs[r.action_code] ||= {})[r.status] = r.n;
  const risk = await revenueAtRisk(db, leads, cfg, evs);
  delete risk.items;
  const ageingOut: Row = {};
  for (const [s, v] of Object.entries(ageing)) ageingOut[s] = { avg: r1(v.reduce((a, b) => a + b, 0) / v.length), median: r1(median(v)), max: r1(Math.max(...v)) };
  const out: Row = {
    filters: f, generated_at: now.toISOString(), lead_count: leads.length,
    stage_distribution: { type: "imported", data: Object.fromEntries(STAGES.map(s => [s, dist[s] || 0])) },
    stage_ageing_days: { type: "calculated", data: ageingOut },
    stage_movement: { type: "imported", data: movement },
    new_tat_compliance: { type: "calculated", data: { ...tat, median_minutes_to_first_attempt: mins.length ? median(mins) : null } },
    atc_effectiveness: { type: "calculated", data: { leads: atc.length, attempts: atcConvs.length, connected: atcConnected,
      connect_rate: atcConvs.length ? Math.round((atcConnected / atcConvs.length) * 1000) / 1000 : null,
      in_recovery: atc.filter(l => Math.floor((now.getTime() - l.stage_changed_at.getTime()) / DAY) >= Number(cfg.atc_recovery_days)).length,
      recovered_to_ic: movement["ATC→IC"] || 0 } },
    ic_followup_quality: { type: "calculated", data: { leads: ic.length, timely_followup: ic.filter(timely).length,
      with_unresolved_concerns: ic.filter(l => openFacts(evs.get(l.id)!, "objection").length).length,
      open_concerns: ic.reduce((n, l) => n + openFacts(evs.get(l.id)!, "objection").length, 0) } },
    oh_validity: { type: "calculated", data: { leads: oh.length, valid: ohMon.filter(m => m.valid).length, issues: ohIssues } },
    inactive_reasons: { type: "imported+ai", data: { recorded: inactiveRec, evidence_assessed: inactiveEv } },
    not_interested_reasons: { type: "imported", data: ni },
    reactivation_outcomes: { type: "calculated", data: react },
    converted_journey: { type: "imported", data: { converted: conv.length,
      with_open_service_issues: convCv.filter(cv => (cv.service_issues || []).some((i: Row) => i && typeof i === "object" && (i.status ?? "open") === "open")).length,
      exam_status: exam, next_certification_interest: convCv.filter(cv => cv.next_certification_interest).length } },
    promise_adherence: { type: "calculated", data: (await tracker(db, ids)).adherence },
    revenue_at_risk: { type: "ai", data: risk },
    transcript_completeness: { type: "calculated", data: tstatus },
    import_completeness: { type: "imported", data: batches.map(b => ({ batch: b.batch_code, file: b.filename, uploaded_at: iso(b.uploaded_at), status: b.status,
      rows: b.row_count, outcomes: (b.summary || {}).outcomes ?? null, flags: (b.summary || {}).flags ?? null })) },
    ai_recommendation_outcomes: { type: "ai", data: recs },
  };
  if (isAdmin) {
    const users = await db.raw("SELECT id, full_name FROM users");
    const names = Object.fromEntries(users.map(u => [u.id, u.full_name]));
    const per = new Map<number, Row>();
    for (const l of leads) {
      const k = l.owner_id || 0;
      if (!per.has(k)) per.set(k, { leads: 0, stages: {}, tat_breached: 0 });
      const p = per.get(k)!;
      p.leads++; inc(p.stages, l.stage); p.tat_breached += tatStatus(l, cfg, now).state === "breached" ? 1 : 0;
    }
    const data: Row[] = [];
    for (const [k, v] of per) {
      const tr = await trackerFromEv([...evs.values()].filter(e => (e.lead.owner_id || 0) === k), now);
      data.push({ owner_id: k, owner: names[k] ?? "Unassigned", leads: v.leads, stages: v.stages, tat_breached: v.tat_breached, ...tr });
    }
    out.ism_visibility = { type: "calculated", data };
  }
  return out;
}

/** broken_promises / overdue_tasks counts from already-loaded evidence (same rules as tracker()). */
async function trackerFromEv(evs: Row[], now: Date) {
  const promises = evs.flatMap(e => e.promises), tasks = evs.flatMap(e => e.tasks);
  return { broken_promises: promises.filter(p => p.status === "broken" || (p.status === "open" && p.promised_for < now)).length,
    overdue_tasks: tasks.filter(t => t.status === "open" && t.due_at < now).length };
}
