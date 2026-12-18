// Management dashboard (from the first leadlens.pages.dev build): pipeline, ISM performance, months, stuck
// leads and why leads were lost, for leads created in a period. One round trip. ISMs see their own leads.
import { currentUser, isAdmin, leadScope } from "../auth";
import { getConfig } from "../config";
import { Db, Row } from "../db";
import { HttpError, Router, intParam } from "../http";
import { localParts } from "../services/callingHours";
import { STAGE_LABELS } from "../services/leads";

const LOST_SF = ["Duplicate", "Junk Lead"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function managementRoutes(r: Router, db: Db) {
  r.get("/api/dashboard/management", async ({ req, url }) => {
    const user = await currentUser(db, req);
    const p = url.searchParams;
    const from = p.get("from") || "0000-01-01", to = p.get("to") || "9999-12-31";
    if (!DATE.test(from) || !DATE.test(to)) throw new HttpError(422, "from/to must be YYYY-MM-DD");
    const age = Math.max(1, Math.min(365, Number(p.get("age") || 7) || 7));
    const owner = p.get("owner_id") && isAdmin(user) ? intParam(p.get("owner_id"), "owner_id") : null;
    const cfg = await getConfig(db);
    const off = localParts(new Date(), cfg.report_timezone || "Asia/Kolkata").offsetMin;  // created dates in the report's time zone
    const created = `date(l.enquiry_date, '${off >= 0 ? "+" : ""}${off} minutes')`;
    const [w, a] = leadScope(user);
    const W = `${w} AND ${created} BETWEEN ? AND ? AND (? IS NULL OR l.owner_id = ?)`;
    const args = [...a, from, to, owner, owner];
    const sf = "json_extract(l.learner_profile, '$.sf_status')";
    const LOST = `(l.stage = 'NOT_INTERESTED' OR ${sf} IN ('${LOST_SF.join("','")}'))`;
    const CLOSED = "l.stage = 'CONVERTED'";
    const [funnel, byOwner, monthly, ageing, lost, totals] = await db.many([
      [null, `SELECT COALESCE(${sf}, l.stage) AS status, l.stage, count(*) AS n FROM leads l WHERE ${W} GROUP BY 1, 2 ORDER BY n DESC`, ...args],
      [null, `SELECT l.owner_id, COALESCE(u.full_name, '(none)') AS owner, count(*) AS total, sum(${CLOSED}) AS converted, sum(${LOST}) AS lost,
              sum(NOT ${CLOSED} AND NOT ${LOST}) AS open FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE ${W}
              GROUP BY l.owner_id ORDER BY converted DESC, total DESC`, ...args],
      [null, `SELECT substr(${created}, 1, 7) AS month, count(*) AS total, sum(${CLOSED}) AS converted FROM leads l
              WHERE ${W} AND l.enquiry_date IS NOT NULL GROUP BY month ORDER BY month`, ...args],
      [null, `SELECT l.id, l.name, l.stage, COALESCE(${sf}, l.stage) AS status, u.full_name AS owner,
              CAST(julianday('now') - julianday(l.stage_changed_at) AS INTEGER) AS days
              FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE ${W} AND NOT ${CLOSED} AND NOT ${LOST}
              AND julianday('now') - julianday(l.stage_changed_at) >= ? ORDER BY days DESC LIMIT 100`, ...args, age],
      [null, `SELECT l.id, l.name, l.stage, COALESCE(${sf}, l.stage) AS status, u.full_name AS owner, l.course_interest AS course,
              (SELECT s.summary FROM conversation_summaries s JOIN conversations c ON c.id = s.conversation_id
               WHERE c.lead_id = l.id AND s.summary LIKE '%Pain points:%' ORDER BY c.occurred_at DESC, s.id DESC LIMIT 1) AS reason
              FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE ${W} AND ${LOST} ORDER BY l.data_as_of DESC LIMIT 500`, ...args],
      [null, `SELECT count(*) AS leads, sum(${CLOSED}) AS converted, sum(${LOST}) AS lost,
              (SELECT count(*) FROM conversations c WHERE c.lead_id IN (SELECT l.id FROM leads l WHERE ${W})) AS calls,
              (SELECT count(*) FROM conversations c WHERE c.transcript_status IN ('AVAILABLE','PARTIAL')
                 AND c.lead_id IN (SELECT l.id FROM leads l WHERE ${W})) AS transcribed
              FROM leads l WHERE ${W}`, ...args, ...args, ...args]]);
    const reason = (s: string | null) => (s ? s.slice(s.indexOf("Pain points:") + 12).trim() : null);
    return {
      totals: Object.fromEntries(Object.entries(totals[0] as Row).map(([k, v]) => [k, Number(v || 0)])),
      funnel: funnel.map(f => ({ status: f.status, label: f.status === f.stage ? STAGE_LABELS[f.stage] ?? f.stage : f.status, stage: f.stage, n: f.n })),
      by_owner: byOwner, monthly, ageing, lost: lost.map(x => ({ ...x, reason: reason(x.reason) })),
      lost_rule: `Not Interested, plus Salesforce status ${LOST_SF.join(" or ")}`,
    };
  });
}
