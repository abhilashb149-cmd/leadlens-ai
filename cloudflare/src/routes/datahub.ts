// Phase 1 data foundation: data health, scheduler runs, course catalog upload and lead matching, payments, duplicate review.
// Nothing here deletes history: payments are voided (never removed) and a merged lead keeps a full copy in lead_merges,
// so a merge can be undone.
import { audit, currentUser, getLeadForUser, requireAdmin } from "../auth";
import { Db, Row, iso, now } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import * as svc from "../services/leads";

const money = svc.money;
const CUR = /^[A-Z]{3}$/;
/** Every table whose rows belong to one lead (column lead_id). A merge moves all of them to the kept lead. */
export const LEAD_CHILD_TABLES = ["ai_analyses", "commercial_quotes", "conversations", "follow_up_actions", "follow_up_promises",
  "follow_up_tasks", "import_rows", "lead_assignments", "lead_facts", "lead_field_history", "lead_stage_history",
  "lead_timeline_events", "notifications", "recommendations", "source_records", "payments", "lead_aliases"];

const norm = (x: unknown) => String(x ?? "").trim().toLowerCase().replace(/\s+/g, " ");

// ------------------------------------------------------------------ payments
const paymentOut = (p: Row, names: Record<number, string> = {}) => ({
  id: p.id, lead_id: p.lead_id, kind: p.kind, amount: money(p.amount), currency: p.currency, due_date: iso(p.due_date),
  paid_at: iso(p.paid_at), method: p.method, reference: p.reference, instalment_no: p.instalment_no, note: p.note,
  created_by: names[p.created_by_id] ?? null, created_at: iso(p.created_at), voided: !!p.voided_at, voided_at: iso(p.voided_at),
  void_reason: p.void_reason });

/** Committed, received and refunded totals from live (not voided) payment records. Kept apart, never added together. */
export function paymentTotals(ps: Row[]) {
  const live = ps.filter(p => !p.voided_at);
  const sum = (k: string) => live.filter(p => p.kind === k).reduce((a, p) => a + Number(p.amount), 0);
  const committed = sum("committed"), received = sum("received"), refunded = sum("refund");
  return { committed, received, refunded, net_received: received - refunded,
    outstanding: committed ? Math.max(committed - (received - refunded), 0) : null, has_evidence: live.some(p => p.kind === "received") };
}
const totalsOut = (t: ReturnType<typeof paymentTotals>, currency: string) => ({ currency, committed: money(t.committed),
  received: money(t.received), refunded: money(t.refunded), net_received: money(t.net_received),
  outstanding: t.outstanding === null ? null : money(t.outstanding), has_evidence: t.has_evidence });

/** Collected amount on the lead follows the payment records once any money is recorded. */
async function syncCollected(db: Db, lead: Row, ps: Row[], actor: Row) {
  const t = paymentTotals(ps);
  const anyMoney = ps.some(p => !p.voided_at && (p.kind === "received" || p.kind === "refund"));
  const next = anyMoney ? Math.max(t.net_received, 0) : null;
  if (next !== null && Number(lead.collected_amount ?? NaN) !== next) {
    await db.update("leads", lead, { collected_amount: next, value_currency: lead.value_currency || "INR" });
    await svc.addEvent(db, lead, "collected_updated", `Collected amount now ${money(next)} ${lead.value_currency || "INR"} from payment records`,
      { actor });
  }
}

// ------------------------------------------------------------------ duplicates
async function duplicateGroups(db: Db) {
  const [leads, decided, users] = await db.many([
    ["leads", "SELECT id, sf_lead_id, name, email, phone, stage, owner_id, course_interest, enquiry_date, created_at, last_activity_at FROM leads"],
    [null, "SELECT kept_lead_id, merged_lead_id FROM lead_merges WHERE decision = 'kept_both' AND undone_at IS NULL"],
    [null, "SELECT id, full_name FROM users"]]);
  const names = Object.fromEntries(users.map(u => [u.id, u.full_name]));
  const keptBoth = new Set(decided.map(d => `${Math.min(d.kept_lead_id, d.merged_lead_id)}:${Math.max(d.kept_lead_id, d.merged_lead_id)}`));
  // union-find over shared email or phone
  const parent = new Map<number, number>();
  const find = (x: number): number => { while (parent.get(x) !== x) x = parent.get(x)!; return x; };
  const join = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb)); };
  leads.forEach(l => parent.set(l.id, l.id));
  const byKey = new Map<string, number>();
  for (const l of leads) for (const k of [l.email && "e:" + norm(l.email), l.phone && "p:" + String(l.phone).replace(/\D/g, "").slice(-10)]) {
    if (!k || k === "p:") continue;
    const seen = byKey.get(k);
    if (seen === undefined) byKey.set(k, l.id); else join(seen, l.id);
  }
  const groups = new Map<number, Row[]>();
  for (const l of leads) { const r = find(l.id); if (!groups.has(r)) groups.set(r, []); groups.get(r)!.push(l); }
  const out: Row[] = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    g.sort((a, b) => a.id - b.id);
    const open = g.slice(1).some(l => !keptBoth.has(`${g[0].id}:${l.id}`));
    if (!open) continue;
    out.push({ matched_on: [...new Set(g.flatMap(l => g.filter(o => o.id !== l.id).flatMap(o => [
        l.email && norm(l.email) === norm(o.email) ? "email" : null, l.phone && l.phone === o.phone ? "phone" : null])).filter(Boolean))],
      leads: g.map(l => ({ id: l.id, sf_lead_id: l.sf_lead_id, name: l.name, email: l.email, phone: l.phone, stage: l.stage,
        owner: names[l.owner_id] ?? null, course_interest: l.course_interest, enquiry_date: iso(l.enquiry_date) ?? l.enquiry_date,
        last_activity_at: l.last_activity_at })) });
  }
  return out;
}

export function dataRoutes(r: Router, db: Db) {
  // ---------------------------------------------------------------- data health
  r.get("/api/admin/data-health", async ({ req }) => {
    await requireAdmin(db, req);
    const [counts, lastImport, runs] = await db.many([
      [null, `SELECT
        (SELECT COUNT(*) FROM leads) AS leads,
        (SELECT COUNT(*) FROM leads WHERE first_attempt_at IS NULL AND stage <> 'NEW') AS no_first_attempt,
        (SELECT COUNT(*) FROM conversations) AS calls,
        (SELECT COUNT(*) FROM conversations WHERE occurred_at IS NULL) AS calls_no_time,
        (SELECT COUNT(*) FROM leads WHERE sku IS NULL) AS no_course,
        (SELECT COUNT(*) FROM course_catalog) AS courses,
        (SELECT COUNT(*) FROM course_catalog WHERE list_price IS NULL) AS courses_no_price,
        (SELECT COUNT(*) FROM leads WHERE stage = 'CONVERTED') AS converted,
        (SELECT COUNT(*) FROM leads l WHERE l.stage = 'CONVERTED' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.lead_id = l.id
           AND p.kind = 'received' AND p.voided_at IS NULL)) AS converted_no_payment`],
      [null, "SELECT id, filename, uploaded_at, status, row_count FROM import_batches ORDER BY uploaded_at DESC, id DESC LIMIT 1"],
      ["job_runs", "SELECT * FROM job_runs ORDER BY id DESC LIMIT 10"]]);
    const c = counts[0];
    const dups = await duplicateGroups(db);
    return { counts: { ...c, duplicate_groups: dups.length, duplicate_leads: dups.reduce((a, g) => a + g.leads.length, 0) },
      last_import: lastImport[0] ?? null,
      job_runs: runs.map(j => ({ id: j.id, job: j.job, trigger: j.trigger, status: j.status, started_at: iso(j.started_at),
        finished_at: iso(j.finished_at), result: j.result, error: j.error })) };
  });

  // ---------------------------------------------------------------- catalog upload and matching
  async function matchLeads(admin: Row) {
    const [courses, leads] = await db.many([
      ["course_catalog", "SELECT * FROM course_catalog WHERE is_active = 1"],
      ["leads", "SELECT * FROM leads WHERE sku IS NULL AND course_interest IS NOT NULL AND TRIM(course_interest) <> ''"]]);
    const bySkuName = new Map<string, string>();
    const clash = new Set<string>();
    for (const c of courses) for (const n of [c.name, c.sku, ...(Array.isArray(c.aliases) ? c.aliases : [])].map(norm).filter(Boolean)) {
      if (bySkuName.has(n) && bySkuName.get(n) !== c.sku) clash.add(n); else bySkuName.set(n, c.sku);
    }
    let matched = 0;
    const unmatched = new Map<string, number>();
    for (const l of leads) {
      const k = norm(l.course_interest);
      const sku = clash.has(k) ? null : bySkuName.get(k);
      if (!sku) { unmatched.set(l.course_interest, (unmatched.get(l.course_interest) || 0) + 1); continue; }
      await svc.applyFieldChanges(db, l, { sku }, { source: "catalog_match", actor: admin });
      matched++;
    }
    return { matched, unmatched: [...unmatched.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([course_interest, leads]) => ({ course_interest, leads })) };
  }

  r.post("/api/catalog/import", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const body = await readJson(req);
    const rows = (body as Row)?.rows;
    if (!Array.isArray(rows) || !rows.length) throw new HttpError(422, "Add at least one course row");
    if (rows.length > 500) throw new HttpError(422, "Upload at most 500 courses at a time");
    const existing = new Map((await db.all("course_catalog", "SELECT * FROM course_catalog")).map(c => [c.sku, c]));
    const errors: Row[] = [];
    let created = 0, updated = 0;
    const clean: Row[] = [];
    rows.forEach((raw: unknown, i: number) => {
      try {
        const r0 = (raw && typeof raw === "object") ? raw as Row : {};
        const aliases = typeof r0.aliases === "string" ? r0.aliases.split(/[;|]/).map((x: string) => x.trim()).filter(Boolean)
          : Array.isArray(r0.aliases) ? r0.aliases.map(String) : undefined;
        const { set } = new V({ ...r0, aliases: undefined }).str("sku", { req: true, min: 1, max: 128 }).str("name", { req: true, min: 1, max: 255 })
          .str("duration").str("eligibility").num("list_price", { ge: 0, le: 1e9 }).str("currency", { pattern: CUR }).bool("is_active").done();
        clean.push({ ...set, ...(aliases ? { aliases } : {}) });
      } catch (e) {
        errors.push({ row: i + 2, errors: e instanceof HttpError ? e.details : [{ field: "row", message: String(e) }] });
      }
    });
    if (errors.length) throw new HttpError(422, `${errors.length} row(s) need fixing; nothing was saved`, errors.flatMap(e =>
      (e.errors || []).map((x: Row) => ({ field: `row ${e.row}: ${x.field}`, message: x.message }))));
    for (const row of clean) {
      const c = existing.get(row.sku);
      if (c) { await db.update("course_catalog", c, row); updated++; }
      else { existing.set(row.sku, await db.insert("course_catalog", { currency: "INR", ...row })); created++; }
    }
    await db.commit();
    const m = await matchLeads(admin);
    await audit(db, admin.id, "catalog_imported", "course_catalog", null, { created, updated, leads_matched: m.matched });
    return { created, updated, ...m };
  });

  r.post("/api/catalog/match-leads", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const m = await matchLeads(admin);
    await audit(db, admin.id, "catalog_matched", "lead", null, { leads_matched: m.matched });
    return m;
  });

  // ---------------------------------------------------------------- payments
  r.get("/api/leads/{id}/payments", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const [ps, users] = await db.many([["payments", "SELECT * FROM payments WHERE lead_id = ? ORDER BY COALESCE(paid_at, due_date, created_at), id", lead.id],
      [null, "SELECT id, full_name FROM users"]]);
    const names = Object.fromEntries(users.map(u => [u.id, u.full_name]));
    return { payments: ps.map(p => paymentOut(p, names)), totals: totalsOut(paymentTotals(ps), lead.value_currency || "INR"),
      estimated_value: lead.estimated_value === null ? null : money(lead.estimated_value) };
  });

  r.post("/api/leads/{id}/payments", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const lead = await getLeadForUser(db, intParam(params.id, "lead_id"), user);
    const { v } = new V(await readJson(req)).str("kind", { req: true, pattern: /^(committed|received|refund)$/ })
      .num("amount", { req: true, gt: 0, le: 1e10 }).str("currency", { pattern: CUR }).dt("due_date").dt("paid_at")
      .str("method", { max: 40 }).str("reference", { max: 120 }).int("instalment_no", { ge: 1, le: 120 }).str("note", { max: 500 }).done();
    if (v.kind !== "committed" && !v.paid_at) throw new HttpError(422, "Add the date the money was received or refunded",
      [{ field: "paid_at", message: "Field required" }]);
    if (v.paid_at && v.paid_at > new Date(Date.now() + 86400e3)) throw new HttpError(422, "Payment date cannot be in the future",
      [{ field: "paid_at", message: "Date is in the future" }]);
    const currency = v.currency || lead.value_currency || "INR";
    if (lead.value_currency && currency !== lead.value_currency) throw new HttpError(422, `This lead's amounts are in ${lead.value_currency}`);
    const ps = await db.all("payments", "SELECT * FROM payments WHERE lead_id = ?", lead.id);
    const t = paymentTotals(ps);
    if (v.kind === "refund" && v.amount > t.received - t.refunded + 1e-6)
      throw new HttpError(422, "Refund cannot be more than the money received");
    const p = await db.insert("payments", { ...v, lead_id: lead.id, currency, created_by_id: user.id });
    ps.push(p);
    const label = v.kind === "committed" ? "Committed" : v.kind === "received" ? "Payment received" : "Refund";
    await svc.addEvent(db, lead, `payment_${v.kind}`, `${label}: ${money(v.amount)} ${currency}${v.instalment_no ? ` (instalment ${v.instalment_no})` : ""}`,
      { actor: user, refTable: "payments", refId: p.id });
    await syncCollected(db, lead, ps, user);
    await audit(db, user.id, "payment_recorded", "payment", p.id, { lead_id: lead.id, kind: v.kind, amount: v.amount, currency });
    return paymentOut(p, { [user.id]: user.full_name });
  }, 201);

  r.post("/api/payments/{id}/void", async ({ req, params }) => {
    const user = await currentUser(db, req);
    const p = await db.get("payments", intParam(params.id, "payment_id"));
    if (!p) throw new HttpError(404, "Payment not found");
    const lead = await getLeadForUser(db, p.lead_id, user);
    if (user.role !== "admin" && p.created_by_id !== user.id) throw new HttpError(403, "Only the person who added it or an admin can void it");
    if (p.voided_at) throw new HttpError(409, "Already voided");
    const { v } = new V(await readJson(req)).str("reason", { req: true, min: 3, max: 300 }).done();
    await db.update("payments", p, { voided_at: now(), voided_by_id: user.id, void_reason: v.reason });
    const ps = await db.all("payments", "SELECT * FROM payments WHERE lead_id = ?", lead.id);
    const mine = ps.find(x => x.id === p.id);
    if (mine) Object.assign(mine, { voided_at: p.voided_at });
    await svc.addEvent(db, lead, "payment_voided", `Voided ${p.kind} ${money(p.amount)} ${p.currency}: ${v.reason}`,
      { actor: user, refTable: "payments", refId: p.id });
    await syncCollected(db, lead, ps, user);
    await audit(db, user.id, "payment_voided", "payment", p.id, { lead_id: lead.id, reason: v.reason });
    return paymentOut(p);
  });

  // ---------------------------------------------------------------- duplicate review
  r.get("/api/admin/duplicates", async ({ req }) => {
    await requireAdmin(db, req);
    const [groups, history] = await Promise.all([duplicateGroups(db),
      db.all("lead_merges", "SELECT id, kept_lead_id, merged_lead_id, merged_sf_lead_id, decision, actor_id, created_at, note, undone_at FROM lead_merges ORDER BY id DESC LIMIT 50")]);
    return { groups, history: history.map(h => ({ id: h.id, kept_lead_id: h.kept_lead_id, merged_lead_id: h.merged_lead_id,
      merged_sf_lead_id: h.merged_sf_lead_id, decision: h.decision, created_at: iso(h.created_at), note: h.note, undone_at: iso(h.undone_at) })) };
  });

  r.post("/api/admin/duplicates/keep-both", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const body = await readJson(req) as Row;
    const ids = Array.isArray(body?.lead_ids) ? [...new Set(body.lead_ids.map(Number))].filter(Number.isInteger).sort((a, b) => a - b) : [];
    if (ids.length < 2 || ids.length > 20) throw new HttpError(422, "Pick at least two leads");
    const found = await db.raw(`SELECT id FROM leads WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
    if (found.length !== ids.length) throw new HttpError(404, "Lead not found");
    for (const id of ids.slice(1)) await db.insert("lead_merges", { kept_lead_id: ids[0], merged_lead_id: id, decision: "kept_both",
      actor_id: admin.id, note: typeof body.note === "string" ? body.note.slice(0, 300) : null });
    await audit(db, admin.id, "duplicates_kept_both", "lead", ids[0], { lead_ids: ids });
    return { ok: true, lead_ids: ids };
  });

  r.post("/api/admin/duplicates/merge", async ({ req }) => {
    const admin = await requireAdmin(db, req);
    const { v } = new V(await readJson(req)).int("keep_id", { req: true }).int("merge_id", { req: true }).str("note", { max: 300 }).done();
    if (v.keep_id === v.merge_id) throw new HttpError(422, "Pick two different leads");
    const [pair] = await db.many([["leads", "SELECT * FROM leads WHERE id IN (?, ?)", v.keep_id, v.merge_id]]);
    const keep = pair.find(l => l.id === v.keep_id), gone = pair.find(l => l.id === v.merge_id);
    if (!keep || !gone) throw new HttpError(404, "Lead not found");
    const same = (gone.email && keep.email && norm(gone.email) === norm(keep.email)) || (gone.phone && keep.phone && gone.phone === keep.phone);
    if (!same) throw new HttpError(422, "These leads share no email or phone, so they are not merged");
    const res = await db.many([
      [null, "SELECT * FROM leads WHERE id = ?", gone.id],
      ...LEAD_CHILD_TABLES.map(t => [null, `SELECT id FROM ${t} WHERE lead_id = ?`, gone.id] as [null, string, number])]);
    const snapshot = res[0][0];
    const moved: Record<string, number[]> = {};
    LEAD_CHILD_TABLES.forEach((t, i) => { const ids = res[i + 1].map(r => r.id); if (ids.length) moved[t] = ids; });
    for (const t of Object.keys(moved)) db.exec(`UPDATE ${t} SET lead_id = ? WHERE lead_id = ?`, keep.id, gone.id);
    db.exec("DELETE FROM leads WHERE id = ?", gone.id);
    if (gone.sf_lead_id) await db.insert("lead_aliases", { sf_lead_id: gone.sf_lead_id, lead_id: keep.id });
    const m = await db.insert("lead_merges", { kept_lead_id: keep.id, merged_lead_id: gone.id, merged_sf_lead_id: gone.sf_lead_id,
      decision: "merged", snapshot, moved, actor_id: admin.id, note: v.note });
    const n = Object.values(moved).reduce((a, x) => a + x.length, 0);
    await svc.addEvent(db, keep, "lead_merged", `Merged lead ${gone.sf_lead_id || "#" + gone.id} (${gone.name}) into this lead; ${n} records moved`,
      { actor: admin, refTable: "lead_merges", refId: m.id, data: { merged_lead_id: gone.id, moved: Object.fromEntries(Object.entries(moved).map(([k, x]) => [k, x.length])) } });
    await audit(db, admin.id, "leads_merged", "lead", keep.id, { merged_lead_id: gone.id, merged_sf_lead_id: gone.sf_lead_id, merge_id: m.id });
    return { ok: true, merge_id: m.id, kept_lead_id: keep.id, merged_lead_id: gone.id, records_moved: n };
  });

  r.post("/api/admin/duplicates/merges/{id}/undo", async ({ req, params }) => {
    const admin = await requireAdmin(db, req);
    const m = await db.get("lead_merges", intParam(params.id, "merge_id"));
    if (!m || m.decision !== "merged") throw new HttpError(404, "Merge not found");
    if (m.undone_at) throw new HttpError(409, "Already undone");
    const snap = m.snapshot as Row;
    const [taken, keep] = await db.many([[null, "SELECT id FROM leads WHERE id = ? OR (sf_lead_id IS NOT NULL AND sf_lead_id = ?)", snap.id, snap.sf_lead_id],
      ["leads", "SELECT * FROM leads WHERE id = ?", m.kept_lead_id]]);
    if (taken.length) throw new HttpError(409, "The merged lead's ID is in use again, so this merge can't be undone");
    if (!keep[0]) throw new HttpError(409, "The kept lead no longer exists");
    const cols = Object.keys(snap);
    db.exec(`INSERT INTO leads (${cols.map(c => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map(c => snap[c]));
    if (m.merged_sf_lead_id) db.exec("DELETE FROM lead_aliases WHERE sf_lead_id = ? AND lead_id = ?", m.merged_sf_lead_id, m.kept_lead_id);
    for (const [t, ids] of Object.entries(m.moved as Record<string, number[]>)) {
      if (!LEAD_CHILD_TABLES.includes(t)) continue;
      db.exec(`UPDATE ${t} SET lead_id = ? WHERE lead_id = ? AND id IN (SELECT value FROM json_each(?))`, snap.id, m.kept_lead_id, JSON.stringify(ids));
    }
    await db.update("lead_merges", m, { undone_at: now(), undone_by_id: admin.id });
    await svc.addEvent(db, keep[0], "lead_unmerged", `Undid merge of lead ${m.merged_sf_lead_id || "#" + snap.id}`, { actor: admin,
      refTable: "lead_merges", refId: m.id });
    await audit(db, admin.id, "leads_unmerged", "lead", m.kept_lead_id, { merge_id: m.id, restored_lead_id: snap.id });
    return { ok: true, restored_lead_id: snap.id };
  });
}
