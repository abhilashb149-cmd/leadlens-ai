// Large-file helpers for the Cloudflare API (free plan: small requests). Reports are parsed in the browser with
// the same parser the server uses and sent in parts; imports run in chunks; transcript files go in small batches.
// Every helper falls back to the plain single-request calls, so the FastAPI backend keeps working too.
import { ApiError, api } from "./api";
import { FileRejected, csvLine, decodeCsv, parseCsvRows, parseTableMeta, sniffKind } from "../../cloudflare/src/ingest/table";
import { FIELDS, normHeader } from "../../cloudflare/src/ingest/normalise";

const PART_ROWS = 500, CHUNK_ROWS = 40, TRANSCRIPT_BATCH = 25;

async function sha256(data: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function uploadReport(file: File, progress?: (msg: string) => void): Promise<any> {
  const data = new Uint8Array(await file.arrayBuffer());
  let kind: "csv" | "xlsx", t;
  try {
    kind = sniffKind(file.name, data.subarray(0, 8192));
    t = await parseTableMeta(data, kind);
  } catch (e) {
    if (e instanceof FileRejected) throw new ApiError(422, e.message);
    throw e;
  }
  const first = t.rows.slice(0, PART_ROWS);
  let b: any;
  try {
    b = await api("/imports", { body: { filename: file.name, kind, sha256: await sha256(data), size_bytes: data.length,
      headers: t.headers, preamble: t.preamble, rows: first, complete: t.rows.length <= PART_ROWS } });
  } catch (e: any) {
    if (e instanceof ApiError && e.status === 422 && /\bfile\b/.test(e.message)) {  // backend without JSON uploads
      const form = new FormData(); form.append("file", file);
      return api("/imports", { form });
    }
    throw e;
  }
  for (let i = PART_ROWS; i < t.rows.length; i += PART_ROWS) {
    progress?.(`Uploading rows ${i + 1}–${Math.min(i + PART_ROWS, t.rows.length)} of ${t.rows.length}…`);
    b = { ...b, ...(await api(`/imports/${b.id}/rows`, { body: { rows: t.rows.slice(i, i + PART_ROWS), complete: i + PART_ROWS >= t.rows.length } })) };
  }
  return b;
}

/** Preview or commit in chunks; returns the combined result (rows capped at 500, like the backend). */
export async function runImport(bid: number, body: any, mode: "preview" | "commit", progress?: (msg: string) => void): Promise<any> {
  let start = 2, state: any = null;
  const rows: any[] = [];
  for (;;) {
    const r = await api(`/imports/${bid}/${mode}`, { body: { ...body, start, size: CHUNK_ROWS, state } });
    if (rows.length < 500) rows.push(...(r.rows || []).slice(0, 500 - rows.length));
    if (r.done !== false) return { ...r, rows };
    progress?.(`${mode === "preview" ? "Checking" : "Importing"}… ${r.summary.rows} rows done`);
    start = r.next_start; state = r.state;
  }
}

/** Split transcript files into small requests; a big line-per-row CSV is cut into pieces of whole calls. */
async function pieces(files: File[]): Promise<File[]> {
  const out: File[] = [];
  for (const f of files) {
    if (!f.name.toLowerCase().endsWith(".csv") || f.size < 200_000) { out.push(f); continue; }
    const rows = parseCsvRows(decodeCsv(new Uint8Array(await f.arrayBuffer()))).filter((r) => r.length);
    const hdr = rows[0] || [];
    const syn = ["conversationname", ...FIELDS.conversation_name];
    const ci = hdr.findIndex((h) => syn.includes(normHeader(h)));
    if (ci < 0) { out.push(f); continue; }
    const calls = new Map<string, string[][]>();
    for (const r of rows.slice(1)) {
      const k = (r[ci] || "").trim();
      if (!calls.has(k)) calls.set(k, []);
      calls.get(k)!.push(r);
    }
    const keys = [...calls.keys()];
    for (let i = 0; i < keys.length; i += TRANSCRIPT_BATCH) {
      let text = csvLine(hdr);
      for (const k of keys.slice(i, i + TRANSCRIPT_BATCH)) for (const r of calls.get(k)!) text += csvLine(r);
      out.push(new File([text], f.name, { type: "text/csv" }));
    }
  }
  return out;
}

export async function sendTranscriptFiles(list: File[], progress?: (msg: string) => void): Promise<any[]> {
  const parts = await pieces(list);
  const results: any[] = [];
  const batches: File[][] = [];
  for (const p of parts) {
    const last = batches[batches.length - 1];
    if (!last || last.length >= TRANSCRIPT_BATCH || p.size >= 200_000) batches.push([p]); else last.push(p);
  }
  for (let i = 0; i < batches.length; i++) {
    if (batches.length > 1) progress?.(`Sending part ${i + 1} of ${batches.length}…`);
    const form = new FormData();
    batches[i].forEach((f) => form.append("files", f));
    results.push(...(await api("/transcripts/bulk", { form })).results);
  }
  return results;
}
