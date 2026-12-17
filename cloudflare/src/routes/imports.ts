// Data Control Centre (Admin only): report uploads, preview, commit, row review, error report, original file.
// Mirror of the import routes in backend/app/routers/intel.py, plus a JSON upload path for files the
// browser parsed itself (large files are sent in parts and imported in chunks).
import { audit, requireAdmin } from "../auth";
import { getConfig } from "../config";
import { Db, Row } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { FileRejected, csvLine, csvSafe, parseTableMeta, sniffKind } from "../ingest/table";
import { FIELDS, RECOMMENDED, REQUIRED, Raw } from "../ingest/normalise";
import * as ing from "../services/ingestion";

const MAX_UPLOAD_MB = 25;
const MAX_JSON_ROWS = 2000;

function checkRows(rows: unknown, headers: string[]): Raw[] {
  if (!Array.isArray(rows) || rows.length > MAX_JSON_ROWS) throw new HttpError(422, `Send at most ${MAX_JSON_ROWS} rows per request`);
  return rows.map(r => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new HttpError(422, "Each row must be an object of column: value");
    const o: Raw = {};
    for (const h of headers) if (h) o[h] = String((r as Row)[h] ?? "").slice(0, 200_000);
    return o;
  });
}

export function importRoutes(r: Router, db: Db) {
  r.get("/api/imports/fields", async ({ req }) => {
    await requireAdmin(db, req);
    return { fields: Object.keys(FIELDS), required: REQUIRED, recommended: RECOMMENDED };
  });

  r.post("/api/imports", async ({ req, ip }) => {
    const admin = await requireAdmin(db, req);
    let b: Row, sample: Raw[];
    if ((req.headers.get("Content-Type") || "").startsWith("multipart/form-data")) {
      const form = await req.formData().catch(() => { throw new HttpError(422, "Validation failed", [{ field: "file", message: "Field required" }]); });
      const file = form.get("file") as unknown as File | string | null;
      if (!file || typeof file === "string") throw new HttpError(422, "Validation failed", [{ field: "file", message: "Field required" }]);
      const data = new Uint8Array(await file.arrayBuffer());
      if (data.length > MAX_UPLOAD_MB * 1024 * 1024) throw new HttpError(413, `File exceeds ${MAX_UPLOAD_MB} MB`);
      try {
        const kind = sniffKind(file.name || "upload", data.subarray(0, 8192));
        const t = await parseTableMeta(data, kind);
        b = await ing.storeUpload(db, { filename: file.name || "upload", kind, sha256: await ing.sha256Hex(data), size: data.length, ...t }, admin);
        sample = t.rows.slice(0, 10);
      } catch (e) {
        if (e instanceof FileRejected) throw new HttpError(422, e.message);
        throw e;
      }
    } else {
      // {filename, kind, sha256, size_bytes, headers, preamble, rows, complete}: parsed in the browser
      const v = new V(await readJson(req)).str("filename", { req: true, min: 1, max: 255 }).str("kind", { req: true, pattern: /^(csv|xlsx)$/ })
        .str("sha256", { req: true, pattern: /^[0-9a-f]{64}$/ }).int("size_bytes", { req: true, ge: 0, le: MAX_UPLOAD_MB * 1024 * 1024 })
        .bool("complete", { def: true });
      const body = v.done().v;
      const headers = v.b.headers, preamble = v.b.preamble ?? [];
      if (!Array.isArray(headers) || !headers.length || headers.length > 200 || headers.some(h => typeof h !== "string"))
        throw new HttpError(422, "headers must be a list of column names");
      if (!Array.isArray(preamble) || preamble.some(p => typeof p !== "string")) throw new HttpError(422, "preamble must be a list of lines");
      const named = headers.filter(Boolean);
      if (new Set(named.map((h: string) => h.toLowerCase())).size !== named.length) throw new HttpError(422, "Duplicate column headers found");
      const rows = checkRows(v.b.rows ?? [], headers);
      if (body.complete && !rows.length) throw new HttpError(422, "File is empty");
      b = await ing.storeUpload(db, { filename: body.filename, kind: body.kind, sha256: body.sha256, size: body.size_bytes, headers,
        preamble: preamble.slice(0, 50).map((p: string) => p.slice(0, 500)), rows }, admin);
      if (!body.complete) await db.update("import_batches", b, { status: "uploading" });
      sample = rows.slice(0, 10);
    }
    await audit(db, admin.id, "import_uploaded", "import_batch", b.id, { file: b.filename, sha256: b.file_sha256 }, ip);
    return new Response(JSON.stringify({ ...ing.batchOut(b), sample_rows: sample }), { status: 201, headers: { "Content-Type": "application/json" } });
  });

  r.post("/api/imports/{bid}/rows", async ({ req, params }) => {
    await requireAdmin(db, req);
    const b = await batch(params.bid);
    const body = await readJson(req);
    await ing.appendRows(db, b, checkRows(body?.rows, b.headers));
    if (body?.complete) await db.update("import_batches", b, { status: "uploaded" });
    return ing.batchOut(b);
  });

  r.get("/api/imports", async ({ req }) => {
    await requireAdmin(db, req);
    const [users, batches] = await db.many([["users", "SELECT id, full_name FROM users"],
      ["import_batches", "SELECT * FROM import_batches ORDER BY uploaded_at DESC LIMIT 200"]]);
    const names = new Map(users.map(u => [u.id as number, u.full_name as string]));
    return batches.map(b => ing.batchOut(b, names));
  });

  async function batch(bid: string): Promise<Row> {
    const b = await db.get("import_batches", intParam(bid, "bid"));
    if (!b) throw new HttpError(404, "Batch not found");
    return b;
  }

  r.get("/api/imports/{bid}", async ({ req, params }) => {
    await requireAdmin(db, req);
    return ing.batchOut(await batch(params.bid));
  });

  async function run(req: Request, bid: string, dryRun: boolean, ip: string | null) {
    const admin = await requireAdmin(db, req);
    const b = await batch(bid);
    const v = new V(await readJson(req)).obj("mapping", { req: true }).dt("report_generated_at").int("start", { ge: 2 })
      .int("size", { ge: 1, le: 500 }).obj("state");
    const body = v.done().v;
    for (const [k, x] of Object.entries(body.mapping)) if (typeof x !== "string")
      throw new HttpError(422, "Validation failed", [{ field: `mapping.${k}`, message: "Input should be a valid string" }]);
    if (b.status === "committed") throw new HttpError(409, "Batch already committed. Upload the file again to re-run (imports are idempotent).");
    if (b.status === "uploading") throw new HttpError(409, "Batch upload is not complete yet");
    if (!dryRun && (body.start ?? 2) > 2 && b.status !== "committing") throw new HttpError(409, "Start the commit from the first row");
    try {
      return [admin, b, await ing.processBatch(db, b, body.mapping, await getConfig(db), admin, { reportGeneratedAt: body.report_generated_at,
        dryRun, start: body.start, size: body.size, state: body.state })] as const;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e instanceof RangeError) throw new HttpError(422, e.message);
      db.discard();
      const msg = `${(e as Error)?.name || "Error"}: ${String((e as Error)?.message ?? e).slice(0, 500)}`;
      const fresh = await db.get("import_batches", b.id);
      if (fresh) await db.update("import_batches", fresh, { status: "failed", error: msg });
      await audit(db, admin.id, "import_failed", "import_batch", b.id, { error: msg }, ip);
      await db.commit();
      console.error("import failed", e);
      throw new HttpError(500, "Import failed; no data was changed. See batch error.");
    }
  }
  const pick = (res: Row) => ({ done: res.done, next_start: res.next_start, state: res.state });

  r.post("/api/imports/{bid}/preview", async ({ req, params, ip }) => {
    const [, , res] = await run(req, params.bid, true, ip);
    return { summary: res.summary, rows: res.rows.slice(0, 500).map((x: Row) => ({ row: x.row, outcome: x.outcome, flags: x.flags, messages: x.messages })),
      note: "Preview only — nothing has been saved.", ...pick(res) };
  });

  r.post("/api/imports/{bid}/commit", async ({ req, params, ip }) => {
    const [admin, b, res] = await run(req, params.bid, false, ip);
    if (res.done) await audit(db, admin.id, "import_committed", "import_batch", b.id, res.summary, ip);
    return { batch: ing.batchOut(b), summary: res.summary, ...pick(res) };
  });

  r.get("/api/imports/{bid}/rows", async ({ req, params, url }) => {
    await requireAdmin(db, req);
    const bid = intParam(params.bid, "bid");
    const outcome = url.searchParams.get("outcome"), flag = url.searchParams.get("flag");
    const lim = url.searchParams.has("limit") ? intParam(url.searchParams.get("limit"), "limit") : 500;
    if (lim > 5000) throw new HttpError(422, "Validation failed", [{ field: "limit", message: "Input should be less than or equal to 5000" }]);
    let rows = await db.all("import_rows", "SELECT * FROM import_rows WHERE batch_id = ?" + (outcome ? " AND outcome = ?" : "") + " ORDER BY row_number",
      ...(outcome ? [bid, outcome] : [bid]));
    if (flag) rows = rows.filter(x => (x.flags || []).includes(flag));
    return rows.slice(0, lim).map(x => ({ row: x.row_number, outcome: x.outcome, flags: x.flags, messages: x.messages, lead_id: x.lead_id,
      conversation_id: x.conversation_id, raw: x.raw }));
  });

  r.get("/api/imports/{bid}/error-report.csv", async ({ req, params }) => {
    await requireAdmin(db, req);
    const b = await batch(params.bid);
    const rows = await db.all("import_rows", "SELECT * FROM import_rows WHERE batch_id = ? ORDER BY row_number", b.id);
    let out = csvLine(["row_number", "outcome", "flags", "messages", "lead_id_in_file"]);
    const lidCol = (b.column_mapping || {}).lead_id;
    for (const x of rows) {
      if (["created", "updated", "unchanged"].includes(x.outcome) && !(x.flags || []).length) continue;
      out += csvLine([x.row_number, x.outcome, csvSafe((x.flags || []).join(";")), csvSafe((x.messages || []).join(" | ")),
        csvSafe((x.raw || {})[lidCol] ?? "")]);
    }
    return new Response(out, { headers: { "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="errors_${b.batch_code}.csv"` } });
  });

  r.get("/api/imports/{bid}/original", async ({ req, params }) => {
    await requireAdmin(db, req);
    const b = await batch(params.bid);
    // Rebuilt from the stored rows (exact cell values, as parsed); delivered as CSV.
    const name = b.filename.replace(/\.(xlsx|csv)$/i, "") + ".csv";
    return new Response(await ing.originalCsv(db, b), { headers: { "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name}"` } });
  });
}
