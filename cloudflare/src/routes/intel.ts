// Intelligence, revenue at risk and reporting (mirror of the matching part of backend/app/routers/intel.py).
import { currentUser, getLeadForUser, leadScope } from "../auth";
import { getConfig } from "../config";
import { Db, iso, now } from "../db";
import { analyse } from "../engine";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { addEvent } from "../services/leads";
import { build as buildReport } from "../services/reports";
import { revenueAtRisk } from "../services/risk";

export function intelRoutes(r: Router, db: Db) {
  r.post("/api/leads/{id}/analyse", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    return analyse(db, lead, await getConfig(db), { user });
  });

  r.get("/api/leads/{id}/analysis/latest", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const a = await db.first("ai_analyses", "SELECT * FROM ai_analyses WHERE lead_id = ? ORDER BY id DESC LIMIT 1", lead.id);
    if (!a) return null;
    const rec = await db.first("recommendations", "SELECT id, status FROM recommendations WHERE analysis_id = ?", a.id);
    return { ...a.output, analysis_id: a.id, recommendation_id: rec ? rec.id : null, recommendation_status: rec ? rec.status : null };
  });

  r.get("/api/leads/{id}/analyses", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const [rows, recs] = await db.many([
      ["ai_analyses", "SELECT id, analysed_at, stage, decision_status, confidence FROM ai_analyses WHERE lead_id = ? ORDER BY id DESC LIMIT 50", lead.id],
      ["recommendations", "SELECT analysis_id, title, status, outcome FROM recommendations WHERE lead_id = ?", lead.id]]);
    const by = new Map(recs.map(x => [x.analysis_id, x]));
    return rows.map(a => ({ id: a.id, analysed_at: iso(a.analysed_at), stage: a.stage, decision_status: a.decision_status, confidence: Number(a.confidence),
      action: by.get(a.id)?.title ?? null, recommendation_status: by.get(a.id)?.status ?? null, outcome: by.get(a.id)?.outcome ?? null }));
  });

  r.get("/api/leads/{id}/call-prep", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const res = await analyse(db, lead, await getConfig(db), { persist: false, user });
    return { lead_id: lead.id, generated_at: res.analysed_at, decision_status: res.decision_status, confidence: res.confidence, limitations: res.limitations,
      freshness: res.freshness, next_best_action: res.next_best_action, brief: res.call_prep };
  });

  r.post("/api/recommendations/{rid}/outcome", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const rec = await db.get("recommendations", intParam(params.rid, "rid"));
    const { v } = new V(await readJson(req)).str("status", { req: true }).str("outcome", { max: 2000 }).done();
    if (!rec) throw new HttpError(404, "Not found");
    const lead = await getLeadForUser(db, rec.lead_id, user);
    if (!["accepted", "dismissed", "done"].includes(v.status)) throw new HttpError(422, "status must be accepted, dismissed or done");
    await db.update("recommendations", rec, { status: v.status, outcome: v.outcome, outcome_by_id: user.id, outcome_at: now() });
    await addEvent(db, lead, "recommendation_outcome", `Recommendation '${rec.title.slice(0, 80)}' ${v.status}` + (v.outcome ? `: ${v.outcome}` : ""), {
      actor: user, refTable: "recommendations", refId: rec.id });
    return { ok: true };
  });

  r.get("/api/revenue-at-risk", async ({ req }) => {
    const user = await currentUser(db, req);
    const [w, a] = leadScope(user);
    return revenueAtRisk(db, await db.all("leads", `SELECT * FROM leads l WHERE ${w} ORDER BY id`, ...a), await getConfig(db));
  });

  r.get("/api/reports", async ({ req, url }) => {
    const user = await currentUser(db, req);
    const p = url.searchParams;
    const f: Record<string, unknown> = {};
    for (const k of ["date_from", "date_to"]) if (p.get(k)) {
      const d = new V({ [k]: p.get(k) }).dt(k).done().v[k];
      f[k] = d;
    }
    for (const k of ["stage", "country", "cluster"]) if (p.get(k)) f[k] = p.get(k);
    if (p.get("owner_id")) f.owner_id = intParam(p.get("owner_id"), "owner_id");
    const out = await buildReport(db, user, f, await getConfig(db));
    out.filters = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]));
    return out;
  });
}
