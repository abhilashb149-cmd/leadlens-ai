// Salesforce report ingestion: staging, mapping, preview (dry run) and idempotent commit.
// Mirror of backend/app/services/ingestion.py, reshaped for the Cloudflare free plan:
//  - uploaded rows are staged in import_staged_rows (no file storage);
//  - preview/commit run in chunks (one lead's rows are never split), with the in-file duplicate state carried
//    between chunks by the caller; each chunk reads everything it needs in two batched round trips
//    (db.memo) and commits atomically. A whole small file still runs in one call, exactly like the backend.
import { Row, Db, iso, now, sha } from "../db";
import { bad } from "../http";
import { csvLine } from "../ingest/table";
import {
  AS_OF_RE, CHAT_LINE_RE, ColStat, FIELDS, IDENTITY_FIELDS, LEAD_LEVEL, Raw, classifyOutcome, columnStats, dateOrders,
  groupKey, groupTranscriptLines, normaliseRow, parseDt, pyIso, suggestMapping, swappedColumns,
} from "../ingest/normalise";
import { addSummary, addTranscript, markRetrieval, upgradeStatus } from "./conversations";
import * as leadSvc from "./leads";

const EXTRA = 60;  // extra rows read past a chunk so a lead's rows stay together
const shaStr = (s: string) => sha(s);
const inList = "(SELECT value FROM json_each(?))";

export type Upload = { filename: string; kind: string; sha256: string; size: number; headers: string[]; rows: Raw[]; preamble: string[] };

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function storeUpload(db: Db, u: Upload, user: Row): Promise<Row> {
  const asOf = u.preamble.map(l => AS_OF_RE.exec(l)?.[1]).find(Boolean) ?? null;
  const previous = await db.first("import_batches", "SELECT batch_code FROM import_batches WHERE file_sha256 = ? AND status = 'committed' LIMIT 1", u.sha256);
  const safe = (u.filename.split(/[\\/]/).pop() || "upload").replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
  const b = await db.insert("import_batches", { filename: safe, file_sha256: u.sha256, stored_path: `d1:import_staged_rows`,
    size_bytes: u.size, uploaded_by_id: user.id, headers: u.headers, row_count: u.rows.length, column_mapping: suggestMapping(u.headers),
    summary: { file_previously_imported_batch: previous ? previous.batch_code : null, kind: u.kind, report_as_of: asOf,
      col_stats: columnStats(u.rows, u.headers) } });
  stageRows(db, b, u.rows, 0);
  return b;
}

function stageRows(db: Db, b: Row, rows: Raw[], offset: number) {
  rows.forEach((r, i) => db.exec("INSERT INTO import_staged_rows (batch_id, row_number, raw) VALUES (?, ?, ?)", b.id, offset + i + 2, JSON.stringify(r)));
}

/** Add rows to a batch uploaded in parts (the browser parses big files and sends them in pieces). */
export async function appendRows(db: Db, b: Row, rows: Raw[]) {
  if (b.status !== "uploading") bad("Batch is not accepting rows", 409);
  const stats = columnStats(rows, b.headers, { ...(b.summary.col_stats || {}) });
  stageRows(db, b, rows, b.row_count);
  await db.update("import_batches", b, { row_count: b.row_count + rows.length, summary: { ...b.summary, col_stats: stats } });
}

export async function loadAllRows(db: Db, bid: number): Promise<[number, Raw][]> {
  return (await db.raw("SELECT row_number, raw FROM import_staged_rows WHERE batch_id = ? ORDER BY row_number", bid))
    .map(r => [r.row_number, JSON.parse(r.raw)]);
}

export async function originalCsv(db: Db, b: Row): Promise<string> {
  const headers: string[] = b.headers;
  let out = csvLine(headers);
  for (const [, r] of await loadAllRows(db, b.id)) out += csvLine(headers.map(h => (h ? r[h] ?? "" : "")));
  return out;
}

type State = { seen_conv: Record<string, number>; seen_lead_vals: Record<string, Row>; outcomes: Record<string, number>;
  flags: Record<string, number>; unmatched: Record<string, number>; conversations_added: number; rows: number };
const newState = (): State => ({ seen_conv: {}, seen_lead_vals: {}, outcomes: {}, flags: {}, unmatched: {}, conversations_added: 0, rows: 0 });

const jsonable = (v: unknown) => (v instanceof Date ? pyIso(v) : v);
const same = (a: unknown, b: unknown) => (a instanceof Date || b instanceof Date)
  ? (a instanceof Date ? a.getTime() : a) === (b instanceof Date ? b.getTime() : b) : a === b;

type Ctx = {
  db: Db; batch: Row; cfg: Row; actor: Row; transcriptFile: boolean; st: State;
  leads: Row[]; bySf: Map<string, Row>; isms: Row[]; convs: Row[];
};

export async function processBatch(db: Db, batch: Row, mapping: Row, cfg: Row, actor: Row, o: {
  reportGeneratedAt: Date | null; dryRun: boolean; start?: number | null; size?: number | null; state?: State | null }) {
  const unknown = Object.keys(mapping).filter(f => !(f in FIELDS));
  if (unknown.length) bad(`Unknown target fields: [${unknown.map(x => `'${x}'`).join(", ")}]`);
  const badCols = Object.values(mapping).filter(c => c && !batch.headers.includes(c));
  if (badCols.length) bad(`Mapped columns not in file: [${badCols.map(x => `'${x}'`).join(", ")}]`);
  if (!IDENTITY_FIELDS.some(f => mapping[f])) bad("Map a Lead ID column, or at least Email or Phone to identify leads");
  let reportTs = o.reportGeneratedAt;
  if (!reportTs && batch.summary?.report_as_of) reportTs = parseDt(batch.summary.report_as_of, cfg);
  const transcriptFile = !!mapping.transcript_text;
  const start = Math.max(2, o.start ?? 2);
  const size = o.size ? Math.min(Math.max(1, o.size), 500) : null;

  // --- this chunk's rows: `size` rows, extended so one lead (or call) is never split between chunks
  const loaded = (await db.raw(`SELECT row_number, raw FROM import_staged_rows WHERE batch_id = ? AND row_number >= ? ORDER BY row_number`
    + (size ? " LIMIT ?" : ""), ...(size ? [batch.id, start, size + EXTRA] : [batch.id, start])))
    .map(r => ({ n: r.row_number as number, raw: JSON.parse(r.raw) as Raw }));
  let cut = loaded.length;
  if (size && loaded.length > size) {
    cut = size;
    const k = groupKey(loaded[size - 1].raw, mapping, transcriptFile);
    while (k && cut < loaded.length && groupKey(loaded[cut].raw, mapping, transcriptFile) === k) cut++;
  }
  const chunk = loaded.slice(0, cut);
  const done = !size || cut >= loaded.length && loaded.length < size + EXTRA;
  const nextStart = done ? null : (cut < loaded.length ? loaded[cut].n : chunk[chunk.length - 1].n + 1);

  let rows: Raw[] = chunk.map(c => c.raw), nums = chunk.map(c => c.n), m = mapping;
  if (transcriptFile) {
    try { [rows, m] = groupTranscriptLines(rows, mapping); } catch (e) { bad((e as Error).message); }
    const firsts = new Map<string, number>();  // row number of each call's first line
    chunk.forEach(c => { const k = groupKey(c.raw, mapping, true); if (!firsts.has(k)) firsts.set(k, c.n); });
    nums = rows.map((r, i) => firsts.get(groupKey(r, mapping, true)) ?? chunk[i]?.n ?? start);
  }
  const stats = batch.summary?.col_stats as Record<string, ColStat> || {};
  const swapped = swappedColumns(stats, m, cfg);
  const orders = dateOrders(stats, m, cfg, transcriptFile);
  const norm = await Promise.all(rows.map(r => normaliseRow(r, m, cfg, reportTs, swapped, orders, shaStr)));

  // --- everything the chunk needs, in two round trips
  const vs = norm.map(n => n.values);
  const lids = [...new Set(vs.map(v => v.lead_id).filter(Boolean))];
  const emails = [...new Set(vs.map(v => v.email).filter(Boolean))];
  const phones = [...new Set(vs.map(v => v.phone).filter(Boolean))];
  const keys = [...new Set(vs.map(v => v.sf_record?.record_key).filter(Boolean))];
  const chatNames = await Promise.all(vs.filter(v => v.chat_transcript).map(async v => "Chat " + (await sha(v.chat_transcript)).slice(0, 12)));
  const names = [...new Set([...vs.map(v => v.conversation_name).filter(Boolean), ...chatNames])];
  const [l1, l2, isms, c1, c2, al] = await db.many([
    ["leads", `SELECT * FROM leads WHERE sf_lead_id IN ${inList}`, JSON.stringify(lids)],
    ["leads", `SELECT * FROM leads WHERE email IN ${inList} OR phone IN ${inList} ORDER BY id`, JSON.stringify(emails), JSON.stringify(phones)],
    ["users", "SELECT * FROM users WHERE role = 'ism'"],
    ["conversations", `SELECT * FROM conversations WHERE sf_record_key IN ${inList}`, JSON.stringify(keys)],
    ["conversations", `SELECT * FROM conversations WHERE conversation_name IN ${inList}`, JSON.stringify(names)],
    // Salesforce IDs of leads that an admin merged into another lead: their rows now update the kept lead.
    ["leads", `SELECT leads.*, a.sf_lead_id AS alias_sf FROM lead_aliases a JOIN leads ON leads.id = a.lead_id WHERE a.sf_lead_id IN ${inList}`,
      JSON.stringify(lids)]]);
  const leadMap = new Map<number, Row>();
  const aliasOf: [string, number][] = [];
  for (const l of al) { aliasOf.push([l.alias_sf, l.id]); delete l.alias_sf; }
  for (const l of [...l1, ...l2, ...al]) if (!leadMap.has(l.id)) leadMap.set(l.id, l);
  const convMap = new Map<number, Row>();
  for (const c of [...c1, ...c2]) if (!convMap.has(c.id)) convMap.set(c.id, c);
  const leadIds = [...leadMap.keys()], convIds = [...convMap.keys()];
  if (leadIds.length || convIds.length) {
    const [srcs, facts, txs, sms] = await db.many([
      [null, `SELECT lead_id, record_hash FROM source_records WHERE lead_id IN ${inList}`, JSON.stringify(leadIds)],
      [null, `SELECT lead_id, content_sha256 AS h FROM lead_facts WHERE lead_id IN ${inList} AND content_sha256 IS NOT NULL`, JSON.stringify(leadIds)],
      [null, `SELECT conversation_id, content_sha256 AS h FROM transcripts WHERE conversation_id IN ${inList}`, JSON.stringify(convIds)],
      [null, `SELECT conversation_id, content_sha256 AS h FROM conversation_summaries WHERE conversation_id IN ${inList}`, JSON.stringify(convIds)]]);
    for (const id of leadIds) { db.memo.set("src:" + id, new Set()); db.memo.set("facts:" + id, new Set()); }
    for (const id of convIds) { db.memo.set("tx:" + id, new Set()); db.memo.set("sm:" + id, new Set()); }
    srcs.forEach(r => db.memo.get("src:" + r.lead_id)?.add(r.record_hash));
    facts.forEach(r => db.memo.get("facts:" + r.lead_id)?.add(r.h));
    txs.forEach(r => db.memo.get("tx:" + r.conversation_id).add(r.h));
    sms.forEach(r => db.memo.get("sm:" + r.conversation_id).add(r.h));
    await leadSvc.preloadHandovers(db, leadIds.filter(id => leadMap.get(id)!.owner_id));
  }
  db.memo.set("notify:fresh-assign", true);

  const st = o.state ? { ...newState(), ...o.state } : newState();
  const ctx: Ctx = { db, batch, cfg, actor, transcriptFile, st, leads: [...leadMap.values()],
    bySf: new Map([...leadMap.values()].filter(l => l.sf_lead_id).map(l => [l.sf_lead_id, l])), isms, convs: [...convMap.values()] };
  for (const [sf, id] of aliasOf) ctx.bySf.set(sf, leadMap.get(id)!);
  const results: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const res = await processRow(ctx, nums[i], rows[i], norm[i]);
    st.outcomes[res.outcome] = (st.outcomes[res.outcome] || 0) + 1;
    for (const f of res.flags) st.flags[f] = (st.flags[f] || 0) + 1;
    if (res.flags.includes("unmatched_ism")) {
      const nm = res.normalized.assigned_ism || "";
      st.unmatched[nm] = (st.unmatched[nm] || 0) + 1;
    }
    if (res.conversation_created) st.conversations_added++;
    results.push(res);
  }
  st.rows += rows.length;
  const summary = {
    rows: st.rows, outcomes: st.outcomes, flags: st.flags,
    unmapped_columns: batch.headers.filter((h: string) => h && !Object.values(mapping).includes(h)),
    unmatched_isms: Object.fromEntries(Object.entries(st.unmatched).sort((a, b) => b[1] - a[1])),
    date_columns_corrected: swapped.map(f => m[f]),
    leads_created: st.outcomes.created || 0, conversations_added: st.conversations_added,
  };
  if (o.dryRun) db.discard();
  else {
    for (const r of results) await db.insert("import_rows", { batch_id: batch.id, row_number: r.row, raw: r.raw, normalized: r.normalized,
      outcome: r.outcome, flags: r.flags, messages: r.messages, lead_id: r.lead_id ?? null, conversation_id: r.conversation_id ?? null });
    if (done) await db.update("import_batches", batch, { status: "committed", committed_at: now(), column_mapping: mapping,
      report_generated_at: reportTs, summary: { ...(batch.summary || {}), ...summary } });
    else if (batch.status !== "committing") await db.update("import_batches", batch, { status: "committing" });
  }
  return { summary, rows: results, done, next_start: nextStart, state: done ? null : st };
}

function findIsm(c: Ctx, name: string | null): Row | null {
  if (!name) return null;
  const k = name.trim().toLowerCase();
  return c.isms.find(u => [u.sf_user_name, u.full_name, u.email].some(x => x && String(x).toLowerCase() === k)) ?? null;
}

async function processRow(c: Ctx, idx: number, raw: Raw, n: { values: Row; errors: string[]; flags: string[] }): Promise<Row> {
  const { db, batch, cfg, st } = c;
  if (c.transcriptFile) n.flags = n.flags.filter(f => f !== "incomplete" && f !== "no_report_timestamp");
  const v = n.values, flags = [...n.flags], msgs = [...n.errors];
  const normalized: Row = {};
  for (const [k, x] of Object.entries(v)) normalized[k] = jsonable(x);
  const out: Row = { row: idx, raw, normalized, flags, messages: msgs };
  if (n.errors.some(e => e.startsWith("Lead ID") || e.startsWith("Missing Lead ID"))) return { ...out, outcome: "invalid" };
  if (!(v.lead_id || v.email || v.phone)) {
    msgs.push("Row has no Lead ID, valid email or phone to identify the lead");
    return { ...out, outcome: "invalid" };
  }
  if (flags.includes("invalid_report_generated_at")) return { ...out, outcome: "invalid" };
  const lid: string | null = v.lead_id || null;
  const ident = lid || (v.email ? `email:${v.email}` : `phone:${v.phone}`);
  const reportTs: Date = v.report_ts || batch.uploaded_at;

  // --- duplicate / conflict detection within this file
  const convKey: string | null = v.sf_record?.record_key || v.conversation_name || null;
  let leadSig: Row = {};
  for (const f of LEAD_LEVEL) if (v[f] !== null && v[f] !== undefined) leadSig[f] = jsonable(v[f]);
  if (ident in st.seen_lead_vals) {
    const prev = st.seen_lead_vals[ident];
    const diffs = Object.keys(leadSig).filter(f => f in prev && prev[f] !== leadSig[f]);
    if (!convKey && !diffs.length) {
      msgs.push("Duplicate row for this lead in the same file");
      return { ...out, outcome: "duplicate" };
    }
    if (diffs.length) {
      flags.push("conflict_in_file");
      msgs.push(`Conflicting values within file for: ${diffs.join(", ")}; first row kept`);
      leadSig = {};
    }
  } else st.seen_lead_vals[ident] = leadSig;
  if (convKey && convKey in st.seen_conv) {
    msgs.push("Duplicate conversation row in the same file");
    return { ...out, outcome: "duplicate" };
  }

  // --- lead matching by stable ID, then duplicate-profile protection
  let lead: Row | null = lid ? c.bySf.get(lid) ?? null : null;
  let created = false;
  if (!lead) {
    const twin = (v.email || v.phone)
      ? c.leads.filter(l => (v.email && l.email === v.email) || (v.phone && l.phone === v.phone)).sort((a, b) => a.id - b.id)[0] ?? null : null;
    if (twin && lid && twin.sf_lead_id && twin.sf_lead_id !== lid) {
      flags.push("possible_duplicate_profile");
      msgs.push(`Email/phone already belongs to lead ${twin.sf_lead_id}; not created (Admin review)`);
      return { ...out, outcome: "conflict", lead_id: twin.id };
    }
    if (twin && !lid && v.email && twin.email && twin.email !== v.email) {
      flags.push("possible_duplicate_profile");
      msgs.push("Phone already belongs to another lead with a different email; not merged (Admin review)");
      return { ...out, outcome: "conflict", lead_id: twin.id };
    }
    if (twin) {
      lead = twin;
      if (lid) {
        await db.update("leads", lead, { sf_lead_id: lid });
        c.bySf.set(lid, lead);
        msgs.push("Linked to existing profile by email/phone");
      } else flags.push("matched_by_contact");
    } else {
      if (!v.learner_name) {
        msgs.push("New lead requires learner name");
        return { ...out, outcome: "invalid" };
      }
      // The report has no "status changed" date, and Last Modified moves with every call or edit. So a lead seen for
      // the first time starts its stage at its last activity (else its created date), never later than the report.
      const act = v.last_activity_at && v.last_activity_at < reportTs ? v.last_activity_at : null;
      const stageStart: Date = act || (v.enquiry_date && v.enquiry_date < reportTs ? v.enquiry_date : reportTs);
      lead = await db.insert("leads", { sf_lead_id: lid, name: v.learner_name, stage: v.stage || "NEW", stage_details: {},
        learner_profile: {}, stage_changed_at: stageStart });
      created = true;
      c.leads.push(lead);
      if (lid) c.bySf.set(lid, lead);
      for (const p of ["src:", "facts:"]) db.memo.set(p + lead.id, new Set());
      await leadSvc.addEvent(db, lead, "lead_created", `Lead created from Salesforce report ${batch.filename}`, {
        actorLabel: "Salesforce import", source: "import", occurredAt: v.enquiry_date || reportTs, data: { batch: batch.batch_code } });
      await db.insert("lead_stage_history", { lead_id: lead.id, from_stage: null, to_stage: lead.stage, source: "import",
        batch_id: batch.id, changed_at: stageStart, reason: "Initial import" });
    }
  }
  out.lead_id = lead.id;
  const stale = !!lead.data_as_of && reportTs < lead.data_as_of && !created;
  let changed: string[] = [];
  if (stale) {
    flags.push("older_report");
    msgs.push("Report is older than data already applied; lead fields not overwritten");
  } else {
    const pairs: [string, string][] = [["name", "learner_name"], ["email", "email"], ["phone", "phone"], ["country", "country"],
      ["cluster", "cluster"], ["course_interest", "course"], ["sku", "sku"], ["enquiry_date", "enquiry_date"],
      ["source", "lead_source"], ["enrolment_status", "enrolment_status"]];
    const changes: Row = {};
    for (const [col, f] of pairs) if (f in leadSig && v[f] !== null && v[f] !== undefined) changes[col] = v[f];
    if (v.last_activity_at && (!lead.last_activity_at || v.last_activity_at > lead.last_activity_at)) changes.last_activity_at = v.last_activity_at;
    if (created) {
      await db.update("leads", lead, changes);
      changed = Object.keys(changes);
    } else changed = await leadSvc.applyFieldChanges(db, lead, changes, { source: "import", batchId: batch.id, occurredAt: reportTs });
    const profNew: Row = {};
    for (const k of ["years_of_experience", "utm_source", "course_category", "sf_status"]) if (v[k]) profNew[k] = v[k];
    if (v.next_activity_date) profNew.next_activity_date = (v.next_activity_date as Date).toISOString().slice(0, 10);
    const prof: Row = { ...(lead.learner_profile || {}) };
    const profChanged = Object.keys(profNew).filter(k => prof[k] !== profNew[k]);
    if (profChanged.length) {
      for (const k of profChanged) {
        if (!created) await db.insert("lead_field_history", { lead_id: lead.id, field: `profile.${k}`, old_value: leadSvc.s(prof[k]),
          new_value: leadSvc.s(profNew[k]), source: "import", batch_id: batch.id });
        prof[k] = profNew[k];
      }
      await db.update("leads", lead, { learner_profile: prof });
      if (!created) changed.push(...profChanged.map(k => `profile.${k}`));
    }
    if ("assigned_ism" in leadSig) {
      const ism = findIsm(c, v.assigned_ism);
      if (!ism) {
        flags.push("unmatched_ism");
        msgs.push(`ISM '${v.assigned_ism}' not found; ownership unchanged`);
      } else if (lead.owner_id !== ism.id) {
        await leadSvc.assignLead(db, lead, ism, { actor: null, reason: "Salesforce report", source: "import", batchId: batch.id,
          occurredAt: v.assigned_at || reportTs });
        changed.push("owner");
      }
    }
    if (v.assigned_at && !same(lead.assigned_at, v.assigned_at) && "assigned_at" in leadSig
        && (!lead.assigned_at || changed.includes("owner"))) await db.update("leads", lead, { assigned_at: v.assigned_at });
    if (v.stage && "stage" in leadSig && v.stage !== lead.stage && !created) {
      if ((v.stage === "REACTIVATED" || v.stage === "AI_REACTIVATED") && lead.no_contact) {
        flags.push("blocked_reactivation_no_contact");
        msgs.push("Report shows reactivation but lead has a no-contact instruction; stage not changed");
      } else {
        await leadSvc.changeStage(db, lead, v.stage, { actor: null, reason: "Salesforce report", source: "import", batchId: batch.id,
          occurredAt: reportTs, details: { salesforce_value: v.stage_raw } });
        changed.push("stage");
      }
    }
    const upd: Row = { last_import_batch_id: batch.id };
    if (!lead.data_as_of || reportTs > lead.data_as_of) upd.data_as_of = reportTs;
    await db.update("leads", lead, upd);
  }

  // --- conversation
  let convCreated = false;
  if (v.has_conversation) {
    const [conv, cc, cmsgs] = await upsertConversation(c, lead, v, stale);
    convCreated = cc;
    msgs.push(...cmsgs);
    if (cmsgs.includes("Transcript stored")) out.conversation_updated = true;
    if (conv && v.no_transcript_reason && conv.transcript_status !== "AVAILABLE") {
      if (conv.transcript_status !== "NOT_FOUND") out.conversation_updated = true;
      await markRetrieval(db, conv, "NOT_FOUND", "dialer_export", `Dialer: ${v.no_transcript_reason}`);
      flags.push("no_transcript_in_dialer");
    }
    if (!conv) flags.push("conversation_conflict");
    else {
      out.conversation_id = conv.id;
      if (convKey) st.seen_conv[convKey] = conv.id;
    }
  }
  // --- lead-level chat transcript (website live chat), stored once per distinct text
  if (v.chat_transcript) {
    const txt: string = v.chat_transcript;
    const isChat = CHAT_LINE_RE.test(txt);
    const key = "Chat " + (await sha(txt)).slice(0, 12);
    if (!(key in st.seen_conv)) {
      const cv = { ...v, sf_record: null, conversation_name: key, call_datetime: null, call_duration: null, call_outcome: null,
        conversation_channel: "chat", transcript: isChat ? txt : null, summary: isChat ? null : txt };
      const [chat, chatCreated] = await upsertConversation(c, lead, cv, stale);
      if (chat) {
        st.seen_conv[key] = chat.id;
        convCreated = convCreated || chatCreated;
        if (chatCreated) msgs.push(isChat ? "Chat transcript stored" : "Lead conversation note stored");
      }
    }
  }
  out.conversation_created = convCreated;

  // --- provenance snapshot (idempotent)
  const rh = await sha(JSON.stringify(Object.entries(raw).map(([k, x]) => [k, String(x)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))));
  const seenSrc: Set<string> = db.memo.get("src:" + lead.id) || new Set();
  db.memo.set("src:" + lead.id, seenSrc);
  if (!seenSrc.has(rh)) {
    seenSrc.add(rh);
    await db.insert("source_records", { lead_id: lead.id, batch_id: batch.id, external_id: (lid || ident).slice(0, 64), record_hash: rh,
      report_generated_at: reportTs, data: raw });
  }
  if (created) out.outcome = "created";
  else if (flags.includes("possible_duplicate_profile") || flags.includes("conversation_conflict")) out.outcome = "conflict";
  else if (stale && !convCreated) out.outcome = "stale";
  else if (changed.length || convCreated || out.conversation_updated) out.outcome = "updated";
  else out.outcome = "unchanged";
  return out;
}

const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

async function upsertConversation(c: Ctx, lead: Row, v: Row, stale: boolean): Promise<[Row | null, boolean, string[]]> {
  const { db, batch, cfg } = c;
  const msgs: string[] = [];
  const rec = v.sf_record;
  let conv: Row | null = null;
  if (rec) conv = c.convs.find(x => x.sf_record_key === rec.record_key) ?? null;
  if (!conv && v.conversation_name) conv = c.convs.find(x => x.conversation_name === v.conversation_name && x.lead_id === lead.id) ?? null;
  if (conv && conv.lead_id !== lead.id) {
    msgs.push("Conversation record already linked to a different lead; not reassigned");
    return [null, false, msgs];
  }
  const [outcome, connected] = classifyOutcome(v.call_outcome, v.call_duration, cfg);
  const ch = String(v.conversation_channel || "call").toLowerCase();
  const channel = ["whatsapp", "email", "sms", "chat", "call"].find(x => ch.includes(x)) || "other";
  let created = false;
  if (!conv) {
    conv = await db.insert("conversations", { lead_id: lead.id, channel, conversation_name: v.conversation_name,
      sf_record_id: rec ? rec.record_id : null, sf_record_key: rec ? rec.record_key : null,
      original_url: rec ? rec.original_url : null, normalized_url: rec ? rec.normalized_url : null,
      occurred_at: v.call_datetime, duration_seconds: v.call_duration, outcome, is_attempt: ["call", "whatsapp", "email", "sms"].includes(channel),
      is_connected: connected, ism_id: lead.owner_id ?? null, transcript_status: "RECORD_ONLY" });
    created = true;
    c.convs.push(conv);
    db.memo.set("tx:" + conv.id, new Set());
    db.memo.set("sm:" + conv.id, new Set());
    await db.insert("conversation_sources", { conversation_id: conv.id, source_type: "import", batch_id: batch.id,
      retrieval_status: "RECORD_ONLY", detail: "Conversation record from Salesforce report" });
    if (v.call_datetime) await leadSvc.updateContactMarkers(db, lead, v.call_datetime, connected, outcome);
    const label = conv.conversation_name || (rec ? rec.record_id : `#${conv.id}`);
    await leadSvc.addEvent(db, lead, "conversation", `${titleCase(channel)} ${label}: ${outcome || "no outcome recorded"}` + (connected ? " (connected)" : ""), {
      actorLabel: "Salesforce import", source: "import", occurredAt: v.call_datetime || v.report_ts, refTable: "conversations", refId: conv.id,
      data: { duration_seconds: v.call_duration, url: conv.normalized_url } });
  } else if (!stale) {
    const upd: Row = {};
    if (rec && !conv.sf_record_key) Object.assign(upd, { sf_record_id: rec.record_id, sf_record_key: rec.record_key,
      original_url: rec.original_url, normalized_url: rec.normalized_url });
    for (const [f, x] of [["duration_seconds", v.call_duration], ["outcome", outcome], ["occurred_at", v.call_datetime]] as [string, unknown][])
      if (x !== null && x !== undefined && !same(conv[f], x)) upd[f] = x;
    if (outcome || v.call_duration) upd.is_connected = connected;
    await db.update("conversations", conv, upd);
  }
  if (v.transcript && await addTranscript(db, conv, lead, v.transcript, { sourceType: "import", batchId: batch.id,
    partial: v.transcript.toLowerCase().includes("[partial]") })) msgs.push("Transcript stored");
  if (v.summary) await addSummary(db, conv, lead, v.summary, { sourceType: "import", batchId: batch.id });
  if (!v.transcript && !v.summary) await upgradeStatus(db, conv, "RECORD_ONLY");
  return [conv, created, msgs];
}

export function batchOut(b: Row, names: Map<number, string> | null = null): Row {
  const { col_stats, ...summary } = b.summary || {};
  return { id: b.id, batch_code: b.batch_code, filename: b.filename, sha256: b.file_sha256, size_bytes: b.size_bytes,
    uploaded_at: iso(b.uploaded_at), uploaded_by: names?.get(b.uploaded_by_id) ?? b.uploaded_by_id, status: b.status,
    report_generated_at: iso(b.report_generated_at), headers: b.headers, column_mapping: b.column_mapping, row_count: b.row_count,
    summary, committed_at: iso(b.committed_at), error: b.error };
}

