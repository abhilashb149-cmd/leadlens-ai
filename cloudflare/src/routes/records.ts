// Admin record editor: list, add, edit and remove rows in the business tables, plus a recycle bin.
// "Remove" never loses history: the row (and every row that hangs off it) is copied to recycle_bin
// first and can be restored. Edits are audited with the old values. Lead stage and owner changes go
// through the normal services so stage history, TAT and handovers stay right.
import { audit, requireAdmin, requirePerm } from "../auth";
import { Db, Row, columnsOf, iso, now } from "../db";
import { HttpError, Router, intParam, readJson } from "../http";
import * as svc from "../services/leads";

type Spec = { label: string; search: string[]; order: string; locked?: string[]; kids?: [string, string][]; nulls?: [string, string][];
  name?: string };

// kids: rows removed (and restored) together with the parent. nulls: references from rows that stay, cleared on remove.
export const RECORD_TABLES: Record<string, Spec> = {
  leads: { label: "Leads", search: ["name", "email", "phone", "sf_lead_id", "course_interest", "country"], order: "id DESC", name: "name",
    locked: ["lead_uid", "stage_changed_at", "assigned_at"],
    kids: [["conversations", "lead_id"], ["lead_facts", "lead_id"], ["follow_up_actions", "lead_id"], ["follow_up_tasks", "lead_id"],
      ["follow_up_promises", "lead_id"], ["payments", "lead_id"], ["commercial_quotes", "lead_id"], ["recommendations", "lead_id"],
      ["ai_analyses", "lead_id"], ["notifications", "lead_id"], ["lead_aliases", "lead_id"], ["lead_assignments", "lead_id"],
      ["lead_stage_history", "lead_id"], ["lead_field_history", "lead_id"], ["lead_timeline_events", "lead_id"],
      ["source_records", "lead_id"], ["call_reviews", "lead_id"]],
    nulls: [["import_rows", "lead_id"]] },
  conversations: { label: "Calls", search: ["conversation_name", "outcome", "notes", "channel"], order: "occurred_at DESC", name: "conversation_name",
    kids: [["transcripts", "conversation_id"], ["conversation_summaries", "conversation_id"], ["conversation_sources", "conversation_id"],
      ["call_reviews", "conversation_id"]],
    nulls: [["lead_facts", "conversation_id"], ["follow_up_promises", "evidence_conversation_id"],
      ["follow_up_actions", "evidence_conversation_id"], ["commercial_quotes", "evidence_conversation_id"], ["import_rows", "conversation_id"]] },
  transcripts: { label: "Transcripts", search: ["content", "source_type"], order: "id DESC", locked: ["content_sha256"] },
  conversation_summaries: { label: "Call summaries", search: ["summary"], order: "id DESC", locked: ["content_sha256"] },
  lead_facts: { label: "Learner facts and objections", search: ["fact_type", "value", "evidence_quote"], order: "id DESC", locked: ["content_sha256"] },
  follow_up_tasks: { label: "Follow-up tasks", search: ["title", "status"], order: "due_at DESC", name: "title",
    nulls: [["follow_up_actions", "task_id"]] },
  follow_up_promises: { label: "Promises", search: ["promise_text", "status"], order: "promised_for DESC", name: "promise_text",
    nulls: [["follow_up_tasks", "promise_id"], ["follow_up_actions", "promise_id"]] },
  follow_up_actions: { label: "Follow-up actions", search: ["action_type", "outcome"], order: "id DESC" },
  payments: { label: "Payments", search: ["reference", "method", "note", "kind"], order: "id DESC", name: "reference" },
  commercial_quotes: { label: "Quotes", search: ["sku", "status", "notes"], order: "id DESC", name: "sku" },
  course_catalog: { label: "Course catalog", search: ["sku", "name", "aliases"], order: "name", name: "name" },
  ism_targets: { label: "ISM targets", search: ["month"], order: "month DESC" },
  saved_views: { label: "Saved views", search: ["name", "page"], order: "id DESC", name: "name" },
  allocation_rules: { label: "Allocation rules", search: ["name", "method"], order: "priority", name: "name" },
  automations: { label: "Automations", search: ["name", "rule", "action"], order: "id DESC", name: "name" },
  coaching_notes: { label: "Coaching notes", search: ["focus", "note"], order: "id DESC" },
  call_reviews: { label: "Call reviews", search: ["notes"], order: "id DESC" },
  notifications: { label: "Notifications", search: ["kind", "message"], order: "id DESC", name: "message" },
};

const SYSTEM = new Set(["id", "created_at", "updated_at"]);
const PAGE = 50;
const MAX_BIN_BYTES = 1_800_000;

function spec(table: string): Spec {
  const s = RECORD_TABLES[table];
  if (!s || !columnsOf(table)) throw new HttpError(404, "Unknown table");
  return s;
}

function editable(table: string): string[] {
  const s = spec(table), cols = columnsOf(table)!;
  return Object.keys(cols).filter(c => !SYSTEM.has(c) && !(s.locked || []).includes(c));
}

/** Turn form values (strings from inputs) into the column's type; "" clears a value. */
function coerce(table: string, body: Row): Row {
  const cols = columnsOf(table)!, out: Row = {}, bad: { field: string; message: string }[] = [];
  for (const k of editable(table)) {
    if (!(k in body)) continue;
    let v = body[k];
    if (v === "" || v === undefined) v = null;
    const kind = cols[k];
    try {
      if (v !== null) {
        if (kind === "int") { v = Number(v); if (!Number.isInteger(v)) throw 0; }
        else if (kind === "number") { v = Number(v); if (!Number.isFinite(v)) throw 0; }
        else if (kind === "bool") v = v === true || v === 1 || /^(1|true|yes|y)$/i.test(String(v));
        else if (kind === "datetime") { const d = new Date(String(v).length === 10 ? `${v}T00:00:00Z` : String(v)); if (isNaN(d.getTime())) throw 0; v = d; }
        else if (kind === "json" && typeof v === "string") v = JSON.parse(v);
        else if (kind === "text" || !kind) v = String(v);
      }
    } catch { bad.push({ field: k, message: `Not a valid ${kind}` }); continue; }
    out[k] = v;
  }
  if (bad.length) throw new HttpError(422, "Validation failed", bad);
  return out;
}

async function commitOr(db: Db, what: string) {
  try { await db.commit(); }
  catch (e: any) {
    db.discard();
    const m = String(e?.message || e);
    const why = /FOREIGN KEY/i.test(m) ? "another record still points to it, or it points to a record that does not exist"
      : /UNIQUE/i.test(m) ? "a record with the same unique value already exists"
      : /NOT NULL/i.test(m) ? `a required field is empty (${(m.match(/NOT NULL constraint failed: \w+\.(\w+)/) || [])[1] || "unknown"})`
      : /CHECK/i.test(m) ? "a value is not one of the allowed options" : m.slice(0, 200);
    throw new HttpError(409, `Could not ${what}: ${why}`);
  }
}

/** Collect a row and everything that hangs off it, level by level (one batched read per level). */
async function collect(db: Db, table: string, id: number) {
  const rows: { t: string; r: Row }[] = [];
  const root = (await db.raw(`SELECT * FROM ${table} WHERE id = ?`, id))[0];
  if (!root) throw new HttpError(404, "Record not found");
  rows.push({ t: table, r: root });
  let level: [string, number[]][] = [[table, [id]]];
  const seen = new Set<string>([`${table}:${id}`]);
  const nulls: { t: string; c: string; ids: number[]; to: number }[] = [];
  for (let depth = 0; depth < 4 && level.length; depth++) {
    const q: [null, string, ...unknown[]][] = [], meta: [string, "kid" | "null", string, number][] = [];
    for (const [t, ids] of level) {
      const s = RECORD_TABLES[t];
      for (const id1 of ids) {
        for (const [kt, col] of s?.kids || []) { q.push([null, `SELECT * FROM ${kt} WHERE ${col} = ?`, id1]); meta.push([kt, "kid", col, id1]); }
        for (const [nt, col] of s?.nulls || []) { q.push([null, `SELECT id FROM ${nt} WHERE ${col} = ?`, id1]); meta.push([nt, "null", col, id1]); }
      }
    }
    if (!q.length) break;
    if (q.length > 400) throw new HttpError(409, "This record has too many linked records to remove in one go");
    const res: Row[][] = [];
    for (let i = 0; i < q.length; i += 100) res.push(...await db.many(q.slice(i, i + 100)));
    const next = new Map<string, number[]>();
    res.forEach((found, i) => {
      const [t, kind, col, parent] = meta[i];
      if (kind === "null") { if (found.length) nulls.push({ t, c: col, ids: found.map(x => x.id), to: parent }); return; }
      for (const r of found) {
        const key = `${t}:${r.id}`;
        if (seen.has(key)) continue;
        seen.add(key); rows.push({ t, r });
        if (RECORD_TABLES[t]?.kids || RECORD_TABLES[t]?.nulls) next.set(t, [...(next.get(t) || []), r.id]);
      }
    });
    level = [...next];
  }
  // a cleared reference on a row that is itself being removed is restored with that row
  return { rows, nulls: nulls.map(n => ({ ...n, ids: n.ids.filter(i => !seen.has(`${n.t}:${i}`)) })).filter(n => n.ids.length) };
}

export function recordRoutes(r: Router, db: Db) {
  r.get("/api/admin/records", async ({ req }) => {
    await requireAdmin(db, req);
    const names = Object.keys(RECORD_TABLES).filter(t => columnsOf(t));
    const counts = await db.many(names.map(t => [null, `SELECT COUNT(*) AS n FROM ${t}`] as [null, string]));
    const bin = await db.scalar("SELECT COUNT(*) FROM recycle_bin WHERE restored_at IS NULL");
    return { tables: names.map((t, i) => ({ table: t, label: RECORD_TABLES[t].label, count: Number(counts[i][0].n) })), recycle_bin: Number(bin) };
  });

  r.get("/api/admin/records/{table}", async ({ req, params, url }) => {
    await requireAdmin(db, req);
    const t = params.table, s = spec(t), cols = columnsOf(t)!;
    const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
    const page = Math.max(Number(url.searchParams.get("page")) || 1, 1);
    const w: string[] = [], a: unknown[] = [];
    if (q) {
      if (/^\d+$/.test(q)) { w.push(`(id = ? OR ${s.search.map(c => `${c} LIKE ?`).join(" OR ")})`); a.push(Number(q), ...s.search.map(() => `%${q}%`)); }
      else { w.push(`(${s.search.map(c => `${c} LIKE ?`).join(" OR ")})`); a.push(...s.search.map(() => `%${q}%`)); }
    }
    for (const [k, v] of url.searchParams) if (k.startsWith("f_") && cols[k.slice(2)]) { w.push(`${k.slice(2)} = ?`); a.push(v); }
    const where = w.length ? `WHERE ${w.join(" AND ")}` : "";
    const [rows, total] = await db.many([
      [null, `SELECT * FROM ${t} ${where} ORDER BY ${s.order} LIMIT ${PAGE} OFFSET ${(page - 1) * PAGE}`, ...a],
      [null, `SELECT COUNT(*) AS n FROM ${t} ${where}`, ...a]]);
    // long text is cut in the list; the editor loads the full row
    const short = rows.map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, typeof v === "string" && v.length > 300 ? v.slice(0, 300) + "…" : v])));
    return { table: t, label: s.label, columns: Object.entries(cols).map(([k, kind]) => ({ name: k, kind, editable: editable(t).includes(k) })),
      items: short, total: Number(total[0].n), page, page_size: PAGE };
  });

  r.get("/api/admin/records/{table}/{id}", async ({ req, params }) => {
    await requireAdmin(db, req);
    spec(params.table);
    const row = (await db.raw(`SELECT * FROM ${params.table} WHERE id = ?`, intParam(params.id, "id")))[0];
    if (!row) throw new HttpError(404, "Record not found");
    return row;
  });

  r.post("/api/admin/records/{table}", async ({ req, params, ip }) => {
    const admin = await requirePerm(db, req, "create");
    if (admin.role !== "admin") throw new HttpError(403, "Admin access required");
    const t = params.table; spec(t);
    const data = coerce(t, (await readJson(req)) || {});
    if (t === "leads") {
      if (!data.name) throw new HttpError(422, "Validation failed", [{ field: "name", message: "Field required" }]);
      data.stage ||= "NEW"; data.stage_changed_at ||= now();
    }
    const row = await db.insert(t, data);
    await commitOr(db, "add the record");
    await audit(db, admin.id, "record_created", t, row.id, { fields: Object.keys(data) }, ip);
    return { id: row.id };
  }, 201);

  r.patch("/api/admin/records/{table}/{id}", async ({ req, params, ip }) => {
    const admin = await requirePerm(db, req, "edit");
    if (admin.role !== "admin") throw new HttpError(403, "Admin access required");
    const t = params.table; spec(t);
    const id = intParam(params.id, "id");
    const row = await db.get(t, id);
    if (!row) throw new HttpError(404, "Record not found");
    const body = (await readJson(req)) || {};
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 1000) : null;
    const ch = coerce(t, body);
    const enc = (v: any) => v instanceof Date ? v.toISOString() : typeof v === "object" && v !== null ? JSON.stringify(v) : v;
    const changed: Row = {}, old: Row = {};
    for (const [k, v] of Object.entries(ch)) if (enc(v) !== enc(row[k])) { changed[k] = v; old[k] = enc(row[k]); }
    if (!Object.keys(changed).length) return { id, changed: [] };
    if (t === "leads") {
      if ("stage" in changed) { await svc.changeStage(db, row, changed.stage, { actor: admin, reason: reason || "Admin edit", details: {} }); delete changed.stage; }
      if ("owner_id" in changed) {
        const to = changed.owner_id === null ? null : await db.get("users", changed.owner_id);
        if (changed.owner_id !== null && !to) throw new HttpError(422, "Validation failed", [{ field: "owner_id", message: "No such user" }]);
        await svc.assignLead(db, row, to, { actor: admin, reason: reason || "Admin edit" });
        delete changed.owner_id;
      }
      for (const [k, v] of Object.entries(changed))
        await db.insert("lead_field_history", { lead_id: id, field: k, old_value: old[k] == null ? null : String(old[k]), new_value: v == null ? null : String(enc(v)),
          source: "admin_edit", changed_by_id: admin.id, changed_at: now() });
    }
    if (Object.keys(changed).length) await db.update(t, row, changed);
    await commitOr(db, "save the change");
    await audit(db, admin.id, "record_edited", t, id, { old, new: Object.fromEntries(Object.keys(old).map(k => [k, enc(ch[k])])), reason }, ip);
    return { id, changed: Object.keys(old) };
  });

  r.post("/api/admin/records/{table}/{id}/delete", async ({ req, params, ip }) => {
    const admin = await requirePerm(db, req, "delete");
    if (admin.role !== "admin") throw new HttpError(403, "Admin access required");
    const t = params.table, s = spec(t);
    const id = intParam(params.id, "id");
    const body = (await readJson(req)) || {};
    const reason = String(body.reason || "").trim().slice(0, 1000);
    if (!reason) throw new HttpError(422, "Validation failed", [{ field: "reason", message: "Say why you are removing it" }]);
    if (t === "leads" && Number(await db.scalar("SELECT COUNT(*) FROM lead_merges WHERE kept_lead_id = ? OR merged_lead_id = ?", id, id)))
      throw new HttpError(409, "This lead is part of a duplicate merge. Undo the merge on the Duplicates page first.");
    const { rows, nulls } = await collect(db, t, id);
    const label = String(rows[0].r[s.name || "id"] ?? id).slice(0, 200);
    const data = { rows: rows.map(x => ({ t: x.t, r: x.r })), nulls };
    if (JSON.stringify(data).length > MAX_BIN_BYTES) throw new HttpError(409, "This record is too large to keep in the recycle bin, so it was not removed");
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (const n of nulls) db.exec(`UPDATE ${n.t} SET ${n.c} = NULL WHERE id IN (${n.ids.join(",")})`);
    for (const x of [...rows].reverse()) db.exec(`DELETE FROM ${x.t} WHERE id = ?`, x.r.id);
    const bin = await db.insert("recycle_bin", { table_name: t, row_id: id, label, data, reason, deleted_by_id: admin.id });
    await commitOr(db, "remove the record");
    const linked: Row = {};
    for (const x of rows.slice(1)) linked[x.t] = (linked[x.t] || 0) + 1;
    await audit(db, admin.id, "record_removed", t, id, { reason, recycle_bin_id: bin.id, linked }, ip);
    return { recycle_bin_id: bin.id, removed: rows.length, linked };
  });

  r.get("/api/admin/recycle-bin", async ({ req }) => {
    await requireAdmin(db, req);
    const items = await db.raw(`SELECT b.id, b.table_name, b.row_id, b.label, b.reason, b.deleted_at, b.restored_at, u.full_name AS deleted_by,
      length(b.data) AS size FROM recycle_bin b LEFT JOIN users u ON u.id = b.deleted_by_id ORDER BY b.id DESC LIMIT 200`);
    return { items: items.map(i => ({ ...i, table_label: RECORD_TABLES[i.table_name]?.label || i.table_name })) };
  });

  r.post("/api/admin/recycle-bin/{id}/restore", async ({ req, params, ip }) => {
    const admin = await requirePerm(db, req, "create");
    if (admin.role !== "admin") throw new HttpError(403, "Admin access required");
    const b = await db.get("recycle_bin", intParam(params.id, "id"));
    if (!b) throw new HttpError(404, "Not found");
    if (b.restored_at) throw new HttpError(409, "Already restored");
    const data = typeof b.data === "string" ? JSON.parse(b.data) : b.data;
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (const { t, r: row } of data.rows) {
      const keys = Object.keys(row);
      db.exec(`INSERT INTO ${t} (${keys.map(k => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`, ...keys.map(k => row[k]));
    }
    for (const n of data.nulls || []) db.exec(`UPDATE ${n.t} SET ${n.c} = ? WHERE id IN (${n.ids.map(Number).join(",")}) AND ${n.c} IS NULL`, n.to);
    await db.update("recycle_bin", b, { restored_at: now(), restored_by_id: admin.id });
    await commitOr(db, "restore it");
    await audit(db, admin.id, "record_restored", b.table_name, b.row_id, { recycle_bin_id: b.id }, ip);
    return { restored: data.rows.length, table: b.table_name, id: b.row_id, at: iso(now()) };
  });
}
