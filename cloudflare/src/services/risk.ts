// Revenue at Risk (mirror of backend/app/services/risk.py): explainable, evidence-based.
// Values come only from approved quotes or catalog list prices.
import { Db, Row, now as utcnow } from "../db";
import { Ev, gatherMany, holdMonitor, openFacts, protectionChecks } from "../engine";
import { money, tatStatus } from "./leads";

const DAY = 86400_000;

function leadValue(ev: Ev): [number | null, string | null, string] {
  const approved = ev.quotes.filter(q => q.status === "approved");
  if (approved.length) { const q = approved[approved.length - 1]; return [Number(q.amount), q.currency, `Approved quote #${q.id}`]; }
  const c = ev.course;
  if (c && c.list_price) return [Number(c.list_price), c.currency, `Catalog list price for ${c.sku}`];
  return [null, null, "Value unknown (no approved quote or catalog price) — not estimated"];
}

export function assess(ev: Ev, cfg: Row, now: Date): Row[] {
  const lead = ev.lead;
  const [value, cur, basis] = leadValue(ev);
  const thr = cfg.high_value_threshold;
  const high = value !== null && value >= Number(thr[cur!] ?? thr.default);
  const items: Row[] = [];
  const add = (kind: string, urgency: string, reason: string, evidence: unknown[], intervention: string) => items.push({
    lead_id: lead.id, lead_name: lead.name, stage: lead.stage, owner_id: lead.owner_id, kind, urgency, reason, evidence, intervention,
    value: value !== null ? money(value) : null, currency: cur, value_basis: basis });
  if (lead.no_contact) return [];
  const sev = high ? "high" : "medium";
  if (lead.stage === "IC") {
    const connected = ev.conversations.filter(c => c.is_connected && c.occurred_at);
    const last: Date | null = connected.length ? connected[0].occurred_at : null;
    const future = ev.tasks.some(t => t.status === "open" && t.due_at >= now);
    if (last && now.getTime() - last.getTime() > Number(cfg.ic_followup_sla_hours) * 3600_000 && !future)
      add("ic_no_timely_followup", sev, `${high ? "High-value " : ""}IC lead with no follow-up for ${Math.floor((now.getTime() - last.getTime()) / DAY)} days and none scheduled`,
        [`Last connected conversation ${last.toISOString().slice(0, 10)}`], "Schedule and make a follow-up call today");
    const concerns = openFacts(ev, "objection");
    if (concerns.length && last && concerns[concerns.length - 1].created_at < new Date(now.getTime() - 2 * DAY))
      add("unresolved_concern", sev, "Important learner concern remains unresolved", [concerns[concerns.length - 1].evidence_quote], "Address the concern with approved information");
  }
  if (lead.stage === "OH") {
    const mon = holdMonitor(ev, cfg, now);
    if (mon.issues.some((i: Row) => i.code === "overdue_followup")) add("oh_overdue", sev, "On Hold follow-up is overdue", mon.issues.map((i: Row) => i.detail), "Make the agreed follow-up now");
  }
  if (lead.stage === "NEW") {
    const st = tatStatus(lead, cfg, now);
    if (st.state === "breached") add("tat_breach", "high", "New lead breached the first-attempt TAT", [`Deadline ${String(st.deadline).slice(0, 16)}`], "Call immediately; escalate if unassigned");
  }
  if (["IC", "OH", "REACTIVATED", "AI_REACTIVATED"].includes(lead.stage))
    for (const c of protectionChecks(ev, cfg, now))
      if (["quote_conflict", "quote_unapproved", "quote_expired", "price_mention_unverified"].includes(c.code))
        add("quote_risk", c.status === "BLOCKED" ? "high" : "medium", c.message, c.evidence.map((e: Row) => e.quote ?? null).slice(0, 3), "Manager to verify and confirm the correct quote");
  for (const p of ev.promises)
    if (p.status === "broken" || (p.status === "open" && p.promised_for < now))
      add("missed_promise", sev, "Follow-up promise to learner was missed", [`'${p.promise_text.slice(0, 100)}' due ${p.promised_for.toISOString().slice(0, 16).replace("T", " ")}`],
        "Contact the learner, acknowledge the delay and deliver the promise");
  if (lead.stage === "CONVERTED") {
    const issues = (((lead.stage_details || {}).CONVERTED || {}).service_issues || []).filter((i: Row) => i && typeof i === "object" && (i.status ?? "open") === "open");
    if (issues.length) add("converted_service_issue", "medium", "Converted learner has unresolved service issues", issues.map((i: Row) => i.description ?? null),
      "Resolve the service issue (retention/refund risk)");
  }
  return items;
}

export function summarise(items: Row[]): Row {
  const order: Record<string, number> = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => order[a.urgency] - order[b.urgency] || (b.value ? Number(b.value) : 0) - (a.value ? Number(a.value) : 0));
  const totals: Record<string, number> = {};
  const counted = new Set<number>();
  for (const i of items) if (i.value && !counted.has(i.lead_id)) { totals[i.currency] = (totals[i.currency] || 0) + Number(i.value); counted.add(i.lead_id); }
  return {
    items, leads_at_risk: new Set(items.map(i => i.lead_id)).size,
    value_at_risk_by_currency: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, money(v)])),
    leads_with_unknown_value: new Set(items.filter(i => !i.value).map(i => i.lead_id)).size,
    method: "Rules over evidence (follow-up gaps, overdue holds, TAT breaches, quote validity, missed promises, unresolved concerns, service issues). Values only from approved quotes or catalog list prices; never estimated from lead age.",
  };
}

export async function revenueAtRisk(db: Db, leads: Row[], cfg: Row, evs?: Map<number, Ev>): Promise<Row> {
  const now = utcnow();
  const E = evs || await gatherMany(db, leads, true);
  return summarise(leads.flatMap(l => assess(E.get(l.id)!, cfg, now)));
}
