// Transcript collection: the queue of calls still missing a transcript, bulk file upload and paste.
// Mirror of the transcript routes in backend/app/routers/leads.py. All calls named in one request are
// loaded in one round trip and their stored hashes preloaded (db.memo), so hundreds of files fit the limits.
import { audit, currentUser, leadScope } from "../auth";
import { getConfig } from "../config";
import { Db, Row, iso } from "../db";
import { HttpError, Router, V, intParam, readJson } from "../http";
import { FIELDS, NO_TRANSCRIPT_RE, classifyOutcome, normHeader, parseDt, parseDuration } from "../ingest/normalise";
import { updateContactMarkers } from "../services/leads";
import { decodeCsv, parseCsvRows } from "../ingest/table";
import { addTranscript, markRetrieval } from "../services/conversations";
import { DIALER_ID_RE, dialerLink } from "./leads";

const TRANSCRIPT_EXT = [".txt", ".vtt", ".srt", ".csv", ".json", ".md"];
const MAX_FILES = 300, MAX_BYTES = 2 * 1024 * 1024;
const RC_FULL = /^rc\d{6,}$/i;
const NO_TX = "\x00NO_TRANSCRIPT:";

/** A line-per-row transcript CSV (Conversation Name, Timestamp, Speaker, Text…) -> {rc id: transcript}. */
export type CallMeta = { call_datetime: string; duration: string };
export function csvTranscripts(text: string, meta?: Map<string, CallMeta>): Map<string, string> {
  const all = parseCsvRows(text).filter(r => r.length);
  const res = new Map<string, string>();
  if (all.length < 2) return res;
  const head = all[0];
  const hdr = new Map<string, number>();
  head.forEach((h, i) => { if (h && !hdr.has(normHeader(h))) hdr.set(normHeader(h), i); });
  const pick = (f: string) => { for (const x of [f.replace(/_/g, ""), ...FIELDS[f]]) if (hdr.has(x)) return hdr.get(x)!; return -1; };
  const cc = pick("conversation_name"), tc = pick("transcript_text"), sc = pick("transcript_speaker"), tm = pick("transcript_time"),
    stc = pick("transcript_status_raw"), dc = pick("call_datetime"), du = pick("call_duration");
  if (cc < 0 || tc < 0) return res;
  const lines = new Map<string, string[]>(), status = new Map<string, string>();
  const cell = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim() : "");
  for (const r of all.slice(1)) {
    const rc = cell(r, cc), line = cell(r, tc), st = cell(r, stc);
    if (!RC_FULL.test(rc)) continue;
    if (meta && !meta.has(rc)) meta.set(rc, { call_datetime: cell(r, dc), duration: cell(r, du) });
    if (st && !line && NO_TRANSCRIPT_RE.test(st) && !status.has(rc)) status.set(rc, st);
    if (line) {
      const who = cell(r, sc), at = cell(r, tm);
      if (!lines.has(rc)) lines.set(rc, []);
      lines.get(rc)!.push(`${at ? "[" + at + "] " : ""}${who ? who + ": " : ""}${line}`);
    }
  }
  for (const [k, v] of lines) res.set(k, v.join("\n"));
  for (const [k, st] of status) if (!res.has(k)) res.set(k, NO_TX + st);
  return res;
}

/** Load the caller's calls for these dialer ids (and what is already stored for them) in one round trip. */
async function loadCalls(db: Db, user: Row, ids: string[]): Promise<Map<string, [Row, Row]>> {
  const out = new Map<string, [Row, Row]>();
  const want = [...new Set(ids.map(x => x.toLowerCase()))];
  if (!want.length) return out;
  const [w, a] = leadScope(user);
  const scoped = `SELECT c.id FROM conversations c JOIN leads l ON l.id = c.lead_id WHERE lower(c.conversation_name) IN (SELECT value FROM json_each(?)) AND ${w}`;
  const args = [JSON.stringify(want), ...a];
  const [convs, leads, txs, facts] = await db.many([
    ["conversations", `SELECT * FROM conversations WHERE id IN (${scoped}) ORDER BY id`, ...args],
    ["leads", `SELECT * FROM leads WHERE id IN (SELECT lead_id FROM conversations WHERE id IN (${scoped}))`, ...args],
    [null, `SELECT conversation_id, content_sha256 AS h FROM transcripts WHERE conversation_id IN (${scoped})`, ...args],
    [null, `SELECT lead_id, content_sha256 AS h FROM lead_facts WHERE content_sha256 IS NOT NULL AND lead_id IN (SELECT lead_id FROM conversations WHERE id IN (${scoped}))`, ...args]]);
  const lm = new Map(leads.map(l => [l.id, l]));
  for (const l of leads) db.memo.set("facts:" + l.id, new Set());
  for (const f of facts) db.memo.get("facts:" + f.lead_id)?.add(f.h);
  for (const c of convs) {
    db.memo.set("tx:" + c.id, new Set());
    const k = String(c.conversation_name).toLowerCase();
    if (!out.has(k)) out.set(k, [c, lm.get(c.lead_id)!]);
  }
  for (const t of txs) db.memo.get("tx:" + t.conversation_id)?.add(t.h);
  return out;
}

/** Transcript Fetcher files carry the call's date/time and duration, which the Salesforce report lacks. */
async function applyMeta(db: Db, calls: Map<string, [Row, Row]>, meta: Map<string, CallMeta>) {
  const cfg = await getConfig(db);
  const tcfg = { ...cfg, date_order: cfg.transcript_date_order || "MDY" };  // dialer exports are US-formatted
  for (const [rc, m] of meta) {
    const hit = calls.get(rc.toLowerCase());
    if (!hit) continue;
    const [c, lead] = hit;
    let when: Date | null = null, dur: number | null = null;
    try { when = parseDt(m.call_datetime, tcfg); } catch { /* keep what we have */ }
    try { dur = parseDuration(m.duration); } catch { /* keep what we have */ }
    const upd: Row = {};
    if (when && !c.occurred_at) upd.occurred_at = when;
    if (dur !== null && c.duration_seconds == null) {
      upd.duration_seconds = dur;
      if (!c.outcome) upd.is_connected = classifyOutcome(null, dur, cfg)[1];
    }
    if (Object.keys(upd).length) await db.update("conversations", c, upd);
    if (upd.occurred_at) await updateContactMarkers(db, lead, upd.occurred_at, !!c.is_connected, c.outcome);
  }
}

const UNMATCHED = "No call with this ID in your leads (import the report first)";

async function attach(db: Db, user: Row, calls: Map<string, [Row, Row]>, rc: string, text: string, source: string): Promise<Row> {
  const hit = calls.get(rc.toLowerCase());
  if (!hit) return { id: rc, result: "unmatched", detail: UNMATCHED };
  const [c, lead] = hit;
  const added = await addTranscript(db, c, lead, text, { sourceType: source, actor: user });
  return { id: rc, result: added ? "added" : "already_stored", conversation_id: c.id, lead_id: lead.id };
}

async function markNone(db: Db, calls: Map<string, [Row, Row]>, rc: string, reason: string): Promise<Row> {
  const hit = calls.get(rc.toLowerCase());
  if (!hit) return { id: rc, result: "unmatched", detail: UNMATCHED };
  const [c] = hit;
  if (c.transcript_status !== "AVAILABLE") await markRetrieval(db, c, "NOT_FOUND", "dialer_export", `Dialer: ${reason.slice(0, 120)}`);
  return { id: rc, result: "no_transcript", detail: reason.slice(0, 120), conversation_id: c.id, lead_id: c.lead_id };
}

export function transcriptRoutes(r: Router, db: Db) {
  r.get("/api/transcripts/missing", async ({ req, url }) => {
    const user = await currentUser(db, req);
    const lim = url.searchParams.has("limit") ? intParam(url.searchParams.get("limit"), "limit") : 500;
    if (lim > 5000) throw new HttpError(422, "Validation failed", [{ field: "limit", message: "Input should be less than or equal to 5000" }]);
    const cfg = await getConfig(db);
    const [w, a] = leadScope(user);
    const rows = await db.raw(`SELECT c.id, c.conversation_name, c.lead_id, l.name AS lead_name, c.occurred_at, c.outcome, c.duration_seconds,
      c.transcript_status FROM conversations c JOIN leads l ON l.id = c.lead_id
      WHERE ${url.searchParams.get("connected") === "1" ? "c.is_connected = 1 AND c.transcript_status <> 'AVAILABLE'" : "c.transcript_status NOT IN ('AVAILABLE','NOT_FOUND')"}
        AND c.conversation_name IS NOT NULL AND ${w}
      ORDER BY c.occurred_at IS NULL, c.occurred_at DESC`, ...a);
    const items: Row[] = [];
    for (const c of rows) {
      const link = dialerLink(c.conversation_name, cfg);
      if (link) items.push({ conversation_id: c.id, conversation_name: c.conversation_name, lead_id: c.lead_id, lead_name: c.lead_name,
        occurred_at: c.occurred_at ? iso(new Date(c.occurred_at)) : null, outcome: c.outcome, duration_seconds: c.duration_seconds,
        transcript_status: c.transcript_status, dialer_url: link });
      if (items.length >= lim) break;
    }
    return { total: items.length, items };
  });

  r.post("/api/transcripts/bulk", async ({ req, ip }) => {
    const user = await currentUser(db, req);
    // multipart "files" (like the backend), or JSON {files: [{name, text}]} from the browser
    const files: { name: string; text: string | null; size: number }[] = [];
    if ((req.headers.get("Content-Type") || "").startsWith("multipart/form-data")) {
      const form = await req.formData().catch(() => null);
      for (const f of (form ? form.getAll("files") : []) as unknown as (File | string)[]) {
        if (typeof f === "string") continue;
        const data = new Uint8Array(await f.arrayBuffer());
        files.push({ name: (f.name || "").slice(0, 200), size: data.length, text: data.length > MAX_BYTES ? null : decodeCsv(data) });
      }
    } else {
      const body = await readJson(req);
      if (!Array.isArray(body?.files)) throw new HttpError(422, "Validation failed", [{ field: "files", message: "Field required" }]);
      for (const f of body.files) {
        const text = typeof f?.text === "string" ? f.text : "";
        files.push({ name: String(f?.name ?? "").slice(0, 200), size: new TextEncoder().encode(text).length, text });
      }
    }
    if (files.length > MAX_FILES) throw new HttpError(413, `At most ${MAX_FILES} files per upload`);
    // parse everything first, then load all named calls at once
    type Item = { file: string; rc?: string; text?: string; none?: string; res?: Row };
    const meta = new Map<string, CallMeta>();
    const items: Item[] = [];
    for (const f of files) {
      if (!TRANSCRIPT_EXT.some(e => f.name.toLowerCase().endsWith(e))) { items.push({ file: f.name, res: { result: "rejected", detail: "Use .txt, .vtt, .srt, .csv, .json or .md" } }); continue; }
      if (f.size > MAX_BYTES || f.text === null) { items.push({ file: f.name, res: { result: "rejected", detail: "File larger than 2 MB" } }); continue; }
      const text = f.text;
      if (f.name.toLowerCase().endsWith(".csv")) {
        const grouped = csvTranscripts(text, meta);
        if (grouped.size) {
          for (const [rc, body] of grouped) items.push(body.startsWith(NO_TX) ? { file: `${f.name} · ${rc}`, rc, none: body.slice(NO_TX.length) }
            : { file: `${f.name} · ${rc}`, rc, text: body });
          continue;
        }
      }
      const m = DIALER_ID_RE.exec(f.name) || DIALER_ID_RE.exec(text.slice(0, 4000));
      if (!m || !text.trim()) { items.push({ file: f.name, res: { result: "unmatched", detail: "No rc… call ID in the file name or text" } }); continue; }
      items.push({ file: f.name, rc: m[1], text });
    }
    const calls = await loadCalls(db, user, items.filter(i => i.rc).map(i => i.rc!));
    if (meta.size) await applyMeta(db, calls, meta);
    const results: Row[] = [];
    for (const it of items) {
      const res = it.res ?? (it.none !== undefined ? await markNone(db, calls, it.rc!, it.none) : await attach(db, user, calls, it.rc!, it.text!, "file_upload"));
      results.push({ file: it.file, ...res });
    }
    await audit(db, user.id, "transcripts_bulk_upload", "conversation", null,
      { files: files.length, added: results.filter(x => x.result === "added").length }, ip);
    return { results };
  });

  r.post("/api/transcripts/paste", async ({ req }) => {
    const user = await currentUser(db, req);
    const body = new V(await readJson(req)).str("content", { req: true }).done().v;
    const blocks: [string, string][] = [];
    let cur: string | null = null, buf: string[] = [];
    for (const line of String(body.content || "").split(/\r\n|\r|\n/)) {
      const m = /^\s*(rc\d{6,})\s*:?\s*$/i.exec(line);
      if (m) {
        if (cur && buf.join("").trim()) blocks.push([cur, buf.join("\n").trim()]);
        cur = m[1]; buf = [];
      } else if (cur) buf.push(line);
    }
    if (cur && buf.join("").trim()) blocks.push([cur, buf.join("\n").trim()]);
    if (!blocks.length) throw new HttpError(422, "Start each transcript with a line containing only its call ID, e.g. rc524924643");
    const calls = await loadCalls(db, user, blocks.map(b => b[0]));
    const results: Row[] = [];
    for (const [rc, text] of blocks) results.push(await attach(db, user, calls, rc, text, "manual_paste"));
    return { results };
  });
}
