// Team insights added on 2026-12-18: monthly ISM targets with pace, deal value and collection on Converted
// leads, a structured lost reason on Not Interested leads, and what changed since the previous upload.
import { audit, currentUser, getLeadForUser, isAdmin, leadScope, requireAdmin } from "../auth";
import { getConfig } from "../config";
import { Db, Row, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { localParts } from "../services/callingHours";
import * as svc from "../services/leads";
import { leadOut } from "./leads";
import { CLOSED, localDay } from "./management";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export const LOST_REASON_LABELS: Record<string, string> = {
  price: "Price / EMI", timing: "Timing / not now", course_rejection: "Course not a fit", enrolled_elsewhere: "Chose another provider",
  goal_abandoned: "Dropped the goal", explicit_no_contact: "Asked not to be contacted", other: "Other",
};

export function insightRoutes(r: Router, db: Db) {
  // ------------------------------------------------------------------ targets
  r.get("/api/targets", async ({ req, url }) => {
    const user = await currentUser(db, req);
    const cfg = await getConfig(db);
    const tz = localParts(new Date(), cfg.report_timezone || "Asia/Kolkata");
    const off = tz.offsetMin;
    const today = new Date(Date.now() + off * 60_000).toISOString().slice(0, 10);
    const month = url.searchParams.get("month") || today.slice(0, 7);
    if (!MONTH.test(month)) throw new HttpError(422, "month must be YYYY-MM");
    const [y, m] = month.split("-").map(Number);
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const cur = today.slice(0, 7);
    const elapsed = month < cur ? 1 : month > cur ? 0 : Number(today.slice(8, 10)) / days;
    const mine = isAdmin(user) ? null : user.id;
    const [isms, targets, actuals] = await db.many([
      [null, "SELECT id, full_name FROM users WHERE role = 'ism' AND is_active = 1 AND (? IS NULL OR id = ?) ORDER BY full_name", mine, mine],
      [null, "SELECT * FROM ism_targets WHERE month = ? AND (? IS NULL OR user_id = ?)", month, mine, mine],
      [null, `SELECT l.owner_id, count(*) AS closed, sum(COALESCE(l.estimated_value, 0)) AS revenue, sum(COALESCE(l.collected_amount, 0)) AS collected,
              sum(l.estimated_value IS NULL) AS no_value
              FROM leads l WHERE ${leadScope(user)[0]} AND ${CLOSED} AND substr(${localDay("l.stage_changed_at", off)}, 1, 7) = ? GROUP BY l.owner_id`,
        ...leadScope(user)[1], month]]);
    const t = new Map(targets.map(x => [x.user_id, x])), a = new Map(actuals.map(x => [x.owner_id, x]));
    return {
      month, days_in_month: days, elapsed: Math.round(elapsed * 1000) / 1000, can_edit: isAdmin(user),
      rows: isms.map(u => ({ user_id: u.id, owner: u.full_name,
        closures_target: t.get(u.id)?.closures ?? null, revenue_target: t.get(u.id)?.revenue ?? null, collection_target: t.get(u.id)?.collection ?? null,
        closed: Number(a.get(u.id)?.closed || 0), revenue: Number(a.get(u.id)?.revenue || 0), collected: Number(a.get(u.id)?.collected || 0),
        closed_without_value: Number(a.get(u.id)?.no_value || 0) })),
    };
  });

  r.put("/api/targets", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const body = await readJson(req);
    const { v } = new V(body).str("month", { req: true, pattern: MONTH }).done();
    if (!Array.isArray(body.rows) || body.rows.length > 100) throw new HttpError(422, "rows must be a list");
    const rows = body.rows.map((x: unknown) => new V(x).int("user_id", { req: true }).int("closures", { ge: 0, le: 100000 })
      .num("revenue", { ge: 0, le: 1e12 }).num("collection", { ge: 0, le: 1e12 }).done().v);
    const [isms, existing] = await db.many([
      [null, "SELECT id FROM users WHERE role = 'ism'"],
      ["ism_targets", "SELECT * FROM ism_targets WHERE month = ?", v.month]]);
    const ok = new Set(isms.map(u => u.id)), have = new Map(existing.map(x => [x.user_id, x]));
    for (const x of rows) {
      if (!ok.has(x.user_id)) throw new HttpError(422, `User ${x.user_id} is not an ISM`);
      const vals = { closures: x.closures ?? null, revenue: x.revenue ?? null, collection: x.collection ?? null, updated_by_id: admin.id, updated_at: now() };
      const row = have.get(x.user_id);
      if (row) await db.update("ism_targets", row, vals);
      else await db.insert("ism_targets", { user_id: x.user_id, month: v.month, ...vals });
    }
    await audit(db, admin.id, "targets_set", "ism_targets", v.month, { rows: rows.length });
    return { ok: true, month: v.month, saved: rows.length };
  });

  // ------------------------------------------------------- deal value on Converted
  r.patch("/api/leads/{id}/deal", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    if (lead.stage !== "CONVERTED") throw new HttpError(409, "Deal value can only be recorded on a Converted lead");
    const { set } = new V(await readJson(req)).num("deal_value", { ge: 0, le: 1e10 }).num("collected_amount", { ge: 0, le: 1e10 })
      .str("currency", { max: 3, pattern: /^[A-Z]{3}$/ }).done();
    const upd: Row = {};
    if ("deal_value" in set) upd.estimated_value = set.deal_value;
    if ("collected_amount" in set) upd.collected_amount = set.collected_amount;
    if ("currency" in set || !lead.value_currency) upd.value_currency = set.currency || "INR";
    const dv = upd.estimated_value ?? lead.estimated_value, ca = upd.collected_amount ?? lead.collected_amount;
    if (dv != null && ca != null && ca > dv) throw new HttpError(422, "Collected amount cannot be more than the deal value");
    await db.update("leads", lead, upd);
    await svc.addEvent(db, lead, "deal_updated", `Deal value ${dv ?? "—"}, collected ${ca ?? "—"} ${lead.value_currency || "INR"}`, { actor: user, data: set });
    await audit(db, user.id, "deal_updated", "lead", lead.id, set);
    return leadOut(lead, await getConfig(db));
  });

  // ------------------------------------------------------ lost reason on Not Interested
  r.patch("/api/leads/{id}/lost-reason", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    if (lead.stage !== "NOT_INTERESTED") throw new HttpError(409, "Lead is not Not Interested");
    const { v } = new V(await readJson(req)).str("reason", { req: true }).str("note", { max: 500 }).done();
    if (!svc.NI_REASONS.includes(v.reason)) throw new HttpError(422, `reason must be one of ${svc.NI_REASONS.join(", ")}`);
    const sd: Row = { ...(lead.stage_details || {}) };
    sd.NOT_INTERESTED = { ...(sd.NOT_INTERESTED || {}), reason: v.reason, note: v.note || null, reason_by: user.id, reason_at: now().toISOString() };
    const upd: Row = { stage_details: sd };
    if (v.reason === "explicit_no_contact") { upd.no_contact = true; upd.no_contact_reason = v.note || "Learner explicitly requested no contact"; }
    await db.update("leads", lead, upd);
    await svc.addEvent(db, lead, "lost_reason", `Lost reason: ${LOST_REASON_LABELS[v.reason]}${v.note ? ` (${v.note})` : ""}`, { actor: user });
    return leadOut(lead, await getConfig(db));
  });

  // ------------------------------------------------------ what changed since the previous upload
  r.get("/api/changes", async ({ req }) => {
    const user = await currentUser(db, req);
    const [w, a] = leadScope(user);
    const [up] = await db.many([[null, `SELECT max(uploaded_at) AS latest,
        (SELECT max(b.uploaded_at) FROM import_batches b WHERE b.status = 'committed'
           AND b.uploaded_at < datetime((SELECT max(uploaded_at) FROM import_batches WHERE status = 'committed'), '-6 hours')) AS previous
        FROM import_batches WHERE status = 'committed'`]]);
    const latest = up[0]?.latest ?? null, previous = up[0]?.previous ?? null;
    const since = previous || "0000-01-01";
    const rows = await db.raw(`SELECT h.lead_id, l.name, u.full_name AS owner, h.from_stage, h.to_stage, h.source, h.changed_at,
        json_extract(l.learner_profile, '$.sf_status') AS sf_status
      FROM lead_stage_history h JOIN leads l ON l.id = h.lead_id LEFT JOIN users u ON u.id = l.owner_id
      WHERE ${w} AND ((h.batch_id IS NOT NULL AND h.batch_id IN (SELECT id FROM import_batches WHERE uploaded_at > ?))
                  OR (h.batch_id IS NULL AND h.changed_at > ?))
      ORDER BY h.changed_at DESC, h.id DESC LIMIT 400`, ...a, since, since);
    const label = (s: string | null) => (s ? svc.STAGE_LABELS[s as keyof typeof svc.STAGE_LABELS] ?? s : null);
    const items = rows.map(x => ({ ...x, from_label: label(x.from_stage), to_label: label(x.to_stage),
      kind: !x.from_stage ? "new" : x.to_stage === "CONVERTED" ? "closed" : x.to_stage === "NOT_INTERESTED" ? "lost" : "moved" }));
    const count = (k: string) => items.filter(i => i.kind === k).length;
    return { latest_upload: latest, previous_upload: previous, first_upload: !previous,
      counts: { new: count("new"), closed: count("closed"), lost: count("lost"), moved: count("moved") }, items };
  });
}
