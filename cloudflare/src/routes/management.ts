// Management dashboard (from the first leadlens.pages.dev build): pipeline, ISM performance, months, stuck
// leads and why leads were lost, for leads created in a period. One round trip. ISMs see their own leads.
// Closures are also counted by close date (the date the lead reached Converted), so a December lead closed in
// January counts toward January. Junk and duplicate leads are kept apart: not lost, and not in conversion rates.
import { currentUser, isAdmin, leadScope } from "../auth";
import { getConfig } from "../config";
import { Db, Row } from "../db";
import { HttpError, Router, intParam } from "../http";
import { localParts } from "../services/callingHours";
import { STAGE_LABELS } from "../services/leads";

export const JUNK_SF = ["Duplicate", "Junk Lead"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SF = "json_extract(l.learner_profile, '$.sf_status')";
export const JUNK = `(COALESCE(${SF}, '') IN ('${JUNK_SF.join("','")}'))`;
export const LOST = `(l.stage = 'NOT_INTERESTED' AND NOT ${JUNK})`;
export const CLOSED = "l.stage = 'CONVERTED'";
/** A lead's local calendar day for a timestamp column, in the report's time zone. */
export const localDay = (col: string, off: number) => `date(${col}, '${off >= 0 ? "+" : ""}${off} minutes')`;

export function managementRoutes(r: Router, db: Db) {
  r.get("/api/dashboard/management", async ({ req, url }) => {
    const user = await currentUser(db, req);
    const p = url.searchParams;
    const from = p.get("from") || "0000-01-01", to = p.get("to") || "9999-12-31";
    if (!DATE.test(from) || !DATE.test(to)) throw new HttpError(422, "from/to must be YYYY-MM-DD");
    const age = Math.max(1, Math.min(365, Number(p.get("age") || 7) || 7));
    const owner = p.get("owner_id") && isAdmin(user) ? intParam(p.get("owner_id"), "owner_id") : null;
    const cfg = await getConfig(db);
    const off = localParts(new Date(), cfg.report_timezone || "Asia/Kolkata").offsetMin;  // dates in the report's time zone
    const created = localDay("l.enquiry_date", off), closedDay = localDay("l.stage_changed_at", off);
    const [w, a] = leadScope(user);
    const S = `${w} AND (? IS NULL OR l.owner_id = ?)`, sArgs = [...a, owner, owner];       // scope only
    // No period = all time: every lead counts, including ones without an enquiry date, so the totals match Today and Leads.
    const allTime = !p.get("from") && !p.get("to");
    const W = allTime ? S : `${S} AND ${created} BETWEEN ? AND ?`, args = allTime ? sArgs : [...sArgs, from, to];  // created in period
    const C = `${S} AND ${CLOSED} AND ${closedDay} BETWEEN ? AND ?`, cArgs = [...sArgs, from, to];  // closed in period
    // Going cold: days since the lead last moved stage or was last worked, whichever is later.
    const touched = "max(l.stage_changed_at, COALESCE(l.last_activity_at, l.stage_changed_at))";
    const [funnel, byOwner, monthly, ageing, lost, totals, closedBy, closedMonthly, closedTot, fresh] = await db.many([
      [null, `SELECT COALESCE(${SF}, l.stage) AS status, l.stage, count(*) AS n FROM leads l WHERE ${W} GROUP BY 1, 2 ORDER BY n DESC`, ...args],
      [null, `SELECT l.owner_id, COALESCE(u.full_name, '(none)') AS owner, count(*) AS total, sum(${CLOSED}) AS converted, sum(${LOST}) AS lost,
              sum(${JUNK}) AS junk, sum(NOT ${CLOSED} AND NOT ${LOST} AND NOT ${JUNK}) AS open,
              sum(NOT ${CLOSED} AND NOT ${LOST} AND NOT ${JUNK} AND julianday('now') - julianday(${touched}) >= ?) AS stuck
              FROM leads l LEFT JOIN users u ON u.id = l.owner_id
              WHERE ${W} GROUP BY l.owner_id ORDER BY converted DESC, total DESC`, age, ...args],
      [null, `SELECT substr(${created}, 1, 7) AS month, count(*) AS total, sum(${CLOSED}) AS converted, sum(${JUNK}) AS junk FROM leads l
              WHERE ${W} AND l.enquiry_date IS NOT NULL GROUP BY month ORDER BY month`, ...args],
      [null, `SELECT l.id, l.name, l.stage, COALESCE(${SF}, l.stage) AS status, u.full_name AS owner,
              CAST(julianday('now') - julianday(${touched}) AS INTEGER) AS days
              FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE ${W} AND NOT ${CLOSED} AND NOT ${LOST} AND NOT ${JUNK}
              AND julianday('now') - julianday(${touched}) >= ? ORDER BY days DESC LIMIT 100`, ...args, age],
      [null, `SELECT l.id, l.name, l.stage, COALESCE(${SF}, l.stage) AS status, u.full_name AS owner, l.course_interest AS course,
              json_extract(l.stage_details, '$.NOT_INTERESTED.reason') AS picked, json_extract(l.stage_details, '$.NOT_INTERESTED.note') AS picked_note,
              (SELECT s.summary FROM conversation_summaries s JOIN conversations c ON c.id = s.conversation_id
               WHERE c.lead_id = l.id AND s.summary LIKE '%Pain points:%' ORDER BY c.occurred_at DESC, s.id DESC LIMIT 1) AS reason
              FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE ${W} AND ${LOST} ORDER BY l.data_as_of DESC LIMIT 500`, ...args],
      [null, `SELECT count(*) AS leads, sum(${CLOSED}) AS converted, sum(${LOST}) AS lost, sum(${JUNK}) AS junk,
              (SELECT count(*) FROM conversations c WHERE c.lead_id IN (SELECT l.id FROM leads l WHERE ${W})) AS calls,
              (SELECT count(*) FROM conversations c WHERE c.transcript_status IN ('AVAILABLE','PARTIAL')
                 AND c.lead_id IN (SELECT l.id FROM leads l WHERE ${W})) AS transcribed
              FROM leads l WHERE ${W}`, ...args, ...args, ...args],
      [null, `SELECT l.owner_id, COALESCE(u.full_name, '(none)') AS owner, count(*) AS closed, sum(COALESCE(l.estimated_value, 0)) AS revenue,
              sum(COALESCE(l.collected_amount, 0)) AS collected FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE ${C} GROUP BY l.owner_id`, ...cArgs],
      [null, `SELECT substr(${closedDay}, 1, 7) AS month, count(*) AS closed FROM leads l WHERE ${C} GROUP BY month ORDER BY month`, ...cArgs],
      [null, `SELECT count(*) AS closed, sum(COALESCE(l.estimated_value, 0)) AS revenue, sum(COALESCE(l.collected_amount, 0)) AS collected,
              sum(l.estimated_value IS NULL) AS no_value FROM leads l WHERE ${C}`, ...cArgs],
      [null, `SELECT max(l.data_as_of) AS data_as_of, (SELECT max(uploaded_at) FROM import_batches WHERE status = 'committed') AS last_upload
              FROM leads l WHERE ${S}`, ...sArgs]]);
    const reason = (s: string | null) => (s ? s.slice(s.indexOf("Pain points:") + 12).trim() : null);
    const cb = new Map(closedBy.map(x => [x.owner_id, x]));
    const months = new Map<string, Row>();
    for (const m of monthly) months.set(m.month, { ...m, closed: 0 });
    for (const m of closedMonthly) months.set(m.month, { month: m.month, total: 0, converted: 0, junk: 0, ...(months.get(m.month) || {}), closed: m.closed });
    const ct = closedTot[0] as Row;
    // ISMs who closed leads in the period but have no leads created in it still belong on the leaderboard.
    const owners = [...byOwner];
    for (const x of closedBy) if (!owners.some(o => o.owner_id === x.owner_id))
      owners.push({ owner_id: x.owner_id, owner: x.owner, total: 0, converted: 0, lost: 0, junk: 0, open: 0, stuck: 0 });
    return {
      totals: { ...Object.fromEntries(Object.entries(totals[0] as Row).map(([k, v]) => [k, Number(v || 0)])),
        closed_in_period: Number(ct.closed || 0), revenue_in_period: Number(ct.revenue || 0), collected_in_period: Number(ct.collected || 0),
        closed_without_value: Number(ct.no_value || 0) },
      funnel: funnel.map(f => ({ status: f.status, label: f.status === f.stage ? STAGE_LABELS[f.stage] ?? f.stage : f.status, stage: f.stage, n: f.n,
        junk: JUNK_SF.includes(f.status) })),
      by_owner: owners.map(o => ({ ...o, closed_in_period: Number(cb.get(o.owner_id)?.closed || 0),
        revenue_in_period: Number(cb.get(o.owner_id)?.revenue || 0), collected_in_period: Number(cb.get(o.owner_id)?.collected || 0) })),
      monthly: [...months.values()].sort((x, y) => String(x.month).localeCompare(String(y.month))),
      ageing, ageing_total: owners.reduce((n, o) => n + Number(o.stuck || 0), 0), lost: lost.map(x => ({ ...x, reason: reason(x.reason) })),
      lost_rule: "Not Interested. Junk and duplicate leads are counted apart and left out of conversion rates.",
      data_as_of: fresh[0]?.data_as_of ?? null, last_upload: fresh[0]?.last_upload ?? null,
    };
  });
}
