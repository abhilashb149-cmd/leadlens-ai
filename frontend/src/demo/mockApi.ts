// Demo mode: serves a snapshot produced by the REAL backend (demo/build_snapshot.py) with synthetic data.
// Uploads are parsed and validated in the browser; nothing leaves the page and nothing is persisted.
import * as XLSX from "xlsx";
import snapshot from "./snapshot.json";

type Any = any;
const SNAP: Any = snapshot;
export const SNAPSHOT_AT: string = SNAP.generated_at;
let role: "admin" | "asha" | "ben" = "admin";
const state: Record<string, Record<string, Any>> = structuredClone(SNAP.roles);
const uploads: Record<number, { headers: string[]; rows: Record<string, string>[]; batch: Any }> = {};
let nextId = 9000;

export function setDemoRole(r: "admin" | "asha" | "ben") { role = r; }
export class DemoError extends Error { status: number; constructor(s: number, m: string) { super(m); this.status = s; } }

const S = () => state[role];
const now = () => new Date().toISOString();
const me = () => S()["/auth/me"];
const STAGE_LABEL: Record<string, string> = { NEW: "New", ATC: "Attempting Contact", IC: "In Conversation", OH: "On Hold", INACTIVE: "Inactive",
  NOT_INTERESTED: "Not Interested", CONVERTED: "Converted", REACTIVATED: "Reactivated", AI_REACTIVATED: "AI Reactivated" };

function addEvent(lid: number, type: string, summary: string) {
  const tl = S()[`/leads/${lid}/timeline`];
  if (tl) tl.unshift({ id: nextId++, type, at: now(), recorded_at: now(), actor: `${me().full_name} (${me().role})`, source: "manual", summary, data: {} });
}

export async function demoApi(path: string, method: string, body?: Any, form?: FormData): Promise<Any> {
  await new Promise((r) => setTimeout(r, 120));
  const [p, qs] = path.split("?");
  const q = new URLSearchParams(qs || "");
  if (method === "GET") return get(p, q, path);
  return write(p, body, form);
}

function get(p: string, q: URLSearchParams, full: string) {
  const s = S();
  if (p === "/leads") {
    let items = s["/leads"].items as Any[];
    if (q.get("stage")) items = items.filter((l) => l.stage === q.get("stage"));
    if (q.get("q")) { const t = q.get("q")!.toLowerCase(); items = items.filter((l) => [l.name, l.email, l.phone, l.sf_lead_id].some((v) => (v || "").toLowerCase().includes(t))); }
    return { total: items.length, page: 1, items };
  }
  if (p === "/reports") {
    const key = q.get("stage") ? `/reports?stage=${q.get("stage")}` : q.get("owner_id") ? `/reports?owner_id=${q.get("owner_id")}` : "/reports";
    return s[key] || s["/reports"];
  }
  if (p === "/admin/audit") return s["/admin/audit?limit=300"];
  if (full in s) return s[full];
  if (p in s) return s[p];
  const m = p.match(/^\/leads\/(\d+)(.*)$/);
  if (m && Number(m[1]) >= 9000) {
    if (m[2] === "/timeline") return s[`/leads/${m[1]}/timeline`] || [];
    if (["/conversations", "/quotes", "/facts", "/analyses"].includes(m[2])) return [];
    if (m[2] === "/followups") return { promises: [], tasks: [], actions: [], tracker: {} };
    if (m[2] === "/analysis/latest") return null;
    throw new DemoError(501, "Demo: intelligence for newly uploaded leads is computed by the live backend after import.");
  }
  if (m) throw new DemoError(404, "Lead not found");
  throw new DemoError(404, "Not available in demo");
}

function matchRc(rc: string, text: string): Any {
  const miss = S()["/transcripts/missing"]; const i = miss?.items?.findIndex((x: Any) => x.conversation_name.toLowerCase() === rc.toLowerCase()) ?? -1;
  if (i < 0 || !text.trim()) return { id: rc, result: "unmatched", detail: "No call with this ID in your leads (import the report first)" };
  const it = miss.items.splice(i, 1)[0]; miss.total = miss.items.length;
  return { id: rc, result: "added", conversation_id: it.conversation_id, lead_id: it.lead_id };
}
async function demoTranscripts(files: { file: string; f: File }[]) {
  const results = [];
  for (const { file, f } of files) {
    if (!/\.(txt|vtt|srt|csv|json|md)$/i.test(file)) { results.push({ file, result: "rejected", detail: "Use .txt, .vtt, .srt, .csv, .json or .md" }); continue; }
    const text = await f.text();
    if (/\.csv$/i.test(file)) {
      const ws = XLSX.read(text, { type: "string" }); const rows = XLSX.utils.sheet_to_json(ws.Sheets[ws.SheetNames[0]], { defval: "" }) as Any[];
      const key = rows.length ? Object.keys(rows[0]).find((h) => ["conversationname", "callid", "callname"].includes(norm(h))) : undefined;
      const tk = rows.length ? Object.keys(rows[0]).find((h) => ["text", "linetext", "utterance"].includes(norm(h))) : undefined;
      if (key && tk) {
        const sk = Object.keys(rows[0]).find((h) => ["transcriptstatus", "recordingstatus"].includes(norm(h)));
        const ids = [...new Set(rows.map((r) => String(r[key]).trim()).filter((x) => /^rc\d{6,}$/i.test(x)))];
        ids.forEach((rc) => {
          const rs = rows.filter((r) => String(r[key]).trim() === rc); const st = sk ? String(rs.find((r) => r[sk])?.[sk] || "") : "";
          const hasText = rs.some((r) => String(r[tk]).trim());
          const res = matchRc(rc, "x");
          results.push({ file: `${file} · ${rc}`, ...(res.result === "added" && !hasText && /not ?recorded|no ?transcript|too ?short/i.test(st) ? { ...res, result: "no_transcript", detail: st } : res) });
        });
        continue;
      }
    }
    const m = file.match(/\b(rc\d{6,})\b/i) || text.slice(0, 4000).match(/\b(rc\d{6,})\b/i);
    results.push(m ? { file, ...matchRc(m[1], text) } : { file, result: "unmatched", detail: "No rc… call ID in the file name or text" });
  }
  return { results };
}

function write(p: string, body: Any, form?: FormData) {
  const s = S();
  let m;
  if (p === "/imports" && form) return parseUpload(form.get("file") as File);
  if (p === "/transcripts/bulk" && form) return demoTranscripts((form.getAll("files") as File[]).map((f) => ({ file: f.name, f })));
  if (p === "/transcripts/paste") {
    const blocks: { id: string; text: string }[] = []; let cur = "";
    for (const line of String(body.content || "").split(/\r?\n/)) { const mm = line.match(/^\s*(rc\d{6,})\s*:?\s*$/i); if (mm) { cur = mm[1]; blocks.push({ id: cur, text: "" }); } else if (cur) blocks[blocks.length - 1].text += line + "\n"; }
    if (!blocks.length) throw new DemoError(422, "Start each transcript with a line containing only its call ID, e.g. rc524924643");
    return { results: blocks.map((b) => matchRc(b.id, b.text)) };
  }
  if ((m = p.match(/^\/imports\/(\d+)\/(preview|commit)$/))) return runImport(Number(m[1]), body, m[2] === "commit");
  if ((m = p.match(/^\/leads\/(\d+)\/stage$/))) {
    const id = Number(m[1]); const d = s[`/leads/${id}`];
    if (!d) throw new DemoError(404, "Lead not found");
    if (body.to_stage === "OH") {
      const miss = ["hold_reason", "learner_timeline", "expected_followup_date", "agreed_next_action"].filter((k) => !body.details?.[k]);
      if (miss.length) throw new DemoError(422, `On Hold requires: ${miss.join(", ")}`);
    }
    if (d.no_contact && ["REACTIVATED", "AI_REACTIVATED"].includes(body.to_stage)) throw new DemoError(409, "Lead has an explicit no-contact instruction; reactivation is blocked");
    const from = d.stage;
    d.stage_history.push({ from, to: body.to_stage, at: now(), reason: body.reason, source: "manual", details: body.details });
    d.stage_details = { ...d.stage_details, [body.to_stage]: body.details };
    for (const o of [d, ...s["/leads"].items.filter((l: Any) => l.id === id)]) { o.stage = body.to_stage; o.stage_label = STAGE_LABEL[body.to_stage]; o.days_in_stage = 0; }
    const sum = s["/leads/summary"].stages; sum.find((x: Any) => x.code === from).count--; sum.find((x: Any) => x.code === body.to_stage).count++;
    addEvent(id, "stage_changed", `Stage ${from} → ${body.to_stage}${body.reason ? ": " + body.reason : ""}`);
    return d;
  }
  if ((m = p.match(/^\/leads\/(\d+)\/(notes|attempts)$/))) {
    addEvent(Number(m[1]), m[2] === "notes" ? "ism_note" : "contact_attempt", m[2] === "notes" ? body.text : `${body.channel} attempt: ${body.outcome}`);
    return { demo: true, lead: s[`/leads/${m[1]}`] };
  }
  return { demo: true };
}

// ---------------- browser-side import preview (same rules as the backend, simplified) ----------------
const FIELDS: Record<string, string[]> = {
  lead_id: ["leadid", "salesforceleadid", "sfleadid", "recordid", "id", "leadrecordid", "opportunityid"],
  learner_name: ["learnername", "name", "fullname", "leadname", "customername", "studentname"],
  email: ["email", "emailid", "emailaddress"], phone: ["phone", "mobile", "mobilenumber", "phonenumber", "contactnumber", "contact"],
  country: ["country", "countryname"], cluster: ["cluster", "region", "team", "pod"],
  assigned_ism: ["assignedism", "ism", "owner", "leadowner", "ownername", "assignedto", "ownerfullname"],
  stage: ["leadstatus", "stage", "leadstage", "bucket"], activity_status: ["activitystatus", "taskstatus", "status"], assigned_at: ["assignedat", "assignmentdate", "assigneddate", "assignmentdatetime", "assignedon", "leadownerassigneddate", "ownerassigneddate", "leadassigneddate", "assigneddatetimeviaroundrobin"],
  course: ["course", "courseinterest", "program", "product", "coursename", "primarycourseinterested", "courseinterested", "primarycourse"], sku: ["sku", "productcode", "coursesku"],
  enquiry_date: ["enquirydate", "inquirydate", "createddate", "createddatetime", "leadcreateddate", "enquirydatetime"], lead_source: ["leadsource", "source", "channel"],
  last_activity_at: ["lastactivity", "lastactivitydate", "lastactivityat"],
  last_modified_at: ["lastmodifieddatetime", "lastmodifieddate", "lastmodified", "lastmodifiedat"],
  years_of_experience: ["yearsofexperience", "experience", "workexperience", "totalexperience", "experienceyears", "totalyearsofworkexperience"], utm_source: ["utmsource"], course_category: ["primarycategoryofinterest", "categoryofinterest", "coursecategory"],
  next_activity_date: ["nextactivitydate"], lead_record_url: ["recordurl", "leadurl"], chat_transcript: ["conversation", "chattranscript"],
  activity_subject: ["subject", "activitysubject"], activity_modified_at: ["lastmodifieddatetime2", "lastmodifieddate"], recording_url: ["recordingurl", "recordinglink"],
  transcript_text: ["text", "linetext", "utterance"], transcript_speaker: ["speaker", "participant"], transcript_time: ["timestamp", "linetime"],
  conversation_name: ["conversationname", "callname", "callid", "interactionname", "activityid", "taskid"],
  conversation_url: ["conversationurl", "url", "callurl", "conversationlink", "link", "conversationid", "conversationrecordid"],
  conversation_channel: ["conversationchannel", "interactiontype", "activitytype", "medium", "tasktype", "type"],
  call_datetime: ["calldatetime", "calldate", "calltime", "callstarttime", "activitydate", "conversationdate", "duedate"],
  call_duration: ["callduration", "duration", "durationseconds", "talktime", "calldurationinseconds"],
  call_outcome: ["calloutcome", "outcome", "disposition", "callresult", "callstatus"], transcript: ["transcript", "calltranscript", "conversationtranscript"],
  summary: ["summary", "callsummary", "conversationsummary", "notes", "comments", "description"],
  enrolment_status: ["enrolmentstatus", "enrollmentstatus", "enrolled", "paymentstatus"],
  report_generated_at: ["reportgeneratedat", "reportdate", "reportgenerated", "generatedat", "asof", "reporttimestamp"],
};
const RECOMMENDED = ["learner_name", "phone", "country", "assigned_ism", "stage", "course"];
const STAGES: Record<string, string> = { new: "NEW", open: "NEW", attemptingcontact: "ATC", atc: "ATC", attempting: "ATC", contacting: "ATC", inconversation: "IC", ic: "IC",
  working: "IC", duplicate: "INACTIVE", junklead: "INACTIVE", junk: "INACTIVE", onhold: "OH", oh: "OH", hold: "OH", inactive: "INACTIVE", dormant: "INACTIVE", notinterested: "NOT_INTERESTED", ni: "NOT_INTERESTED",
  closedlost: "NOT_INTERESTED", converted: "CONVERTED", enrolled: "CONVERTED", closedwon: "CONVERTED", won: "CONVERTED", reactivated: "REACTIVATED", aireactivated: "AI_REACTIVATED" };
const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?$/;
const FOOTER_RE = /copyright|confidential information|all rights reserved|generated by/i;
const cleanText = (v: string) => { const d = document.createElement("textarea"); d.innerHTML = v.replace(/<[^>]{0,200}>/g, ""); return d.value.replace(/\s+/g, " ").trim(); };
const personName = (v: string) => { const p = v.split(",").map((x) => x.trim()); return p.length === 2 && p[0] && p[1] ? `${p[1]} ${p[0]}` : v; };
const pad = (n: number) => String(n).padStart(2, "0");
const cellStr = (c: Any) => c instanceof Date ? `${c.getFullYear()}-${pad(c.getMonth() + 1)}-${pad(c.getDate())}T${pad(c.getHours())}:${pad(c.getMinutes())}:00`
  : typeof c === "number" && Number.isInteger(c) ? String(c) : String(c ?? "").trim();
const DATE_FIELDS = ["assigned_at", "enquiry_date", "last_activity_at", "last_modified_at", "call_datetime", "report_generated_at"];
function swappedColumns(rows: Record<string, string>[], map: Record<string, string>) {
  return DATE_FIELDS.filter((f) => {
    if (!map[f]) return false;
    const vals = rows.map((r) => r[map[f]] || "");
    const iso = vals.map((v) => v.match(ISO_RE)).filter(Boolean) as RegExpMatchArray[];
    const dmy = vals.some((v) => { const m = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/); return !!m && +m[1] > 12; });
    return iso.length > 0 && dmy && Math.max(...iso.map((m) => +m[3])) <= 12;
  });
}

function suggest(headers: string[]) {
  const map: Record<string, string> = {}; const used = new Set<string>();
  for (const [f, syn] of Object.entries(FIELDS)) for (const s of [f.replace(/_/g, ""), ...syn]) {
    const hit = headers.find((h) => norm(h) === s && !used.has(h));
    if (hit) { map[f] = hit; used.add(hit); break; }
  }
  return map;
}

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
function checksum(id15: string) {
  let out = "";
  for (let i = 0; i < 3; i++) { let b = 0; for (let j = 0; j < 5; j++) { const ch = id15[i * 5 + j]; if (ch >= "A" && ch <= "Z") b |= 1 << j; } out += ALPHA[b]; }
  return out;
}
export function normaliseUrl(v: string, host: string): { id: string; url: string } {
  const raw = v.trim();
  const idOk = (id: string) => /^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$/.test(id) && (id.length === 15 || id.slice(15).toUpperCase() === checksum(id.slice(0, 15)));
  if (/^[A-Za-z0-9]{15,18}$/.test(raw)) { if (!idOk(raw)) throw new Error("Invalid Salesforce record ID"); return { id: raw, url: `https://${host}/lightning/r/${raw}/view` }; }
  let u: URL; try { u = new URL(raw); } catch { throw new Error("Malformed URL"); }
  if (u.protocol !== "https:") throw new Error("Only https Salesforce URLs are accepted");
  if (u.username || u.password || u.port) throw new Error("URLs with credentials or ports are rejected");
  if (u.hostname.toLowerCase() !== host) throw new Error(`Host not allowed; only ${host} is accepted`);
  const m = u.pathname.match(/^\/lightning\/r\/(?:[A-Za-z][A-Za-z0-9_]{0,79}\/)?([A-Za-z0-9]{15}|[A-Za-z0-9]{18})\/view\/?$/);
  if (!m || !idOk(m[1])) throw new Error("Not a valid Lightning record URL");
  return { id: m[1], url: `https://${host}/lightning/r/${m[1]}/view` };
}

async function parseUpload(file: File) {
  const name = file.name.toLowerCase();
  if (!name.endsWith(".csv") && !name.endsWith(".xlsx")) throw new DemoError(422, "Only .csv and .xlsx files are accepted");
  if (file.size > 25 * 1024 * 1024) throw new DemoError(413, "File exceeds 25 MB");
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellFormula: false, cellHTML: false, cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const grid = (XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" }) as Any[][]).map((r) => r.map(cellStr)).filter((r) => r.some((c) => c));
  if (!grid.length) throw new DemoError(422, "File is empty");
  const hi = Math.max(0, grid.slice(0, 50).findIndex((r) => r.filter((c) => c).length >= 3));
  grid.splice(0, hi);
  const seenH: Record<string, number> = {};
  const headers = grid[0].map((h) => { const t = String(h).trim(); if (!t) return t; const k = t.toLowerCase(); seenH[k] = (seenH[k] || 0) + 1; return seenH[k] > 1 ? `${t} (${seenH[k]})` : t; });
  const rows = grid.slice(1, 200001).filter((r) => { const c = r.filter((x) => x); return !(c.length === 1 && FOOTER_RE.test(c[0])) && !(c.length <= 3 && /^(grand ?total|sub ?total|total|count)\b/i.test(c[0])); }).map((r) => Object.fromEntries(headers.map((h, i) => [h, String(r[i] ?? "").trim()])));
  const id = nextId++;
  const batch = { id, batch_code: Math.random().toString(16).slice(2, 14), filename: file.name, sha256: "(computed by server)", size_bytes: file.size,
    uploaded_at: now(), uploaded_by: me().full_name, status: "uploaded", report_generated_at: null, headers, column_mapping: suggest(headers),
    row_count: rows.length, summary: { kind: name.endsWith(".csv") ? "csv" : "xlsx" }, committed_at: null, error: null, sample_rows: rows.slice(0, 10) };
  uploads[id] = { headers, rows, batch };
  return batch;
}

function runImport(id: number, body: Any, commit: boolean) {
  const up = uploads[id];
  if (!up) throw new DemoError(404, "Batch not found");
  if (up.batch.status === "committed") throw new DemoError(409, "Batch already committed");
  const map: Record<string, string> = body.mapping;
  if (!map.lead_id && !map.email && !map.phone) throw new DemoError(422, "Map a Lead ID column, or at least Email or Phone to identify leads");
  const swapped = swappedColumns(up.rows, map); const unmatched: Record<string, number> = {};
  const host = S()["/admin/config"]?.salesforce_host || "simplilearn.lightning.force.com";
  const leads = S()["/leads"].items as Any[];
  const bySf = new Map(leads.map((l) => [l.sf_lead_id, l]));
  const byEmail = new Map(leads.filter((l) => l.email).map((l) => [l.email.toLowerCase(), l]));
  const isms = (S()["/users"] as Any[]).filter((u) => u.role === "ism");
  const seenConv = new Set<string>(); const seenLead = new Set<string>();
  const out: Any[] = []; const outcomes: Record<string, number> = {}; const flagsC: Record<string, number> = {};
  const created: Any[] = [];
  up.rows.forEach((raw, i) => {
    const g = (f: string) => (map[f] ? raw[map[f]] || "" : "").trim();
    const flags: string[] = []; const msgs: string[] = []; let outcome = "";
    const lidRaw = g("lead_id");
    let phone = g("phone").replace(/[^\d+]/g, "");
    if (phone && phone.replace(/\D/g, "").length < 6) { flags.push("invalid_phone"); phone = ""; }
    const emRaw = g("email").toLowerCase(); const emOk = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emRaw);
    if (emRaw && !emOk) flags.push("invalid_email");
    const lid = lidRaw || (emOk ? `email:${emRaw}` : phone ? `phone:${phone}` : "");
    if (!map.lead_id) flags.push("no_lead_id");
    const la = g("last_activity_at"); if (la && new Date(swapped.includes("last_activity_at") && ISO_RE.test(la) ? la.replace(ISO_RE, "$1-$3-$2") : la.replace(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/, "$3-$2-$1")) > new Date()) flags.push("future_last_activity");
    if (map.lead_id && !lidRaw) { outcome = "invalid"; msgs.push("Missing Lead ID"); }
    else if (!lid) { outcome = "invalid"; msgs.push("Row has no Lead ID, valid email or phone to identify the lead"); }
    else if (lidRaw && !/^[A-Za-z0-9_\-]{3,64}$/.test(lidRaw)) { outcome = "invalid"; msgs.push("Lead ID has invalid characters"); }
    let convKey = g("conversation_name") || (g("activity_subject") ? `task|${lidRaw || g("email")}|${g("activity_subject")}|${g("activity_modified_at")}` : "");
    const url = g("conversation_url");
    if (url) { try { convKey = normaliseUrl(url, host).id; } catch (e: Any) { flags.push("invalid_conversation_url"); msgs.push(e.message); } }
    if (!outcome) {
      if (convKey && seenConv.has(convKey)) { outcome = "duplicate"; msgs.push("Duplicate conversation row in the same file"); }
      else if (!convKey && seenLead.has(lid)) { outcome = "duplicate"; msgs.push("Duplicate row for this lead in the same file"); }
    }
    if (!outcome) {
      if (convKey) seenConv.add(convKey); seenLead.add(lid);
      const st = g("stage"); if (st && !STAGES[norm(st)]) flags.push("unknown_stage");
      const own = g("assigned_ism");
      if (own && !isms.some((u) => [u.sf_user_name, u.full_name, u.email].some((v) => (v || "").toLowerCase() === own.toLowerCase()))) { flags.push("unmatched_ism"); unmatched[own] = (unmatched[own] || 0) + 1; msgs.push(`ISM '${own}' not found; ownership unchanged`); }
      if ((convKey || g("call_datetime")) && !g("transcript")) flags.push("missing_transcript");
      if (RECOMMENDED.some((f) => !g(f))) flags.push("incomplete");
      if (!g("report_generated_at") && !g("last_modified_at") && !body.report_generated_at) flags.push("no_report_timestamp");
      const em = emOk ? emRaw : "";
      const twin = em && byEmail.get(em);
      if (bySf.has(lid)) outcome = "updated";
      else if (twin && lidRaw && twin.sf_lead_id !== lidRaw) { outcome = "conflict"; flags.push("possible_duplicate_profile"); msgs.push(`Email already belongs to lead ${twin.sf_lead_id}; not created (Admin review)`); }
      else if (!g("learner_name")) { outcome = "invalid"; msgs.push("New lead requires learner name"); }
      else {
        outcome = "created";
        const ism = isms.find((u) => [u.sf_user_name, u.full_name].some((v) => (v || "").toLowerCase() === own.toLowerCase()));
        const stage = STAGES[norm(st)] || "NEW";
        const yoe = g("years_of_experience"); const ym = yoe.match(ISO_RE);
        created.push({ id: nextId++, lead_uid: "", sf_lead_id: lidRaw || null, name: personName(cleanText(g("learner_name"))), email: em || null, phone: phone || null, country: g("country") || null,
          cluster: g("cluster") || null, owner_id: ism?.id ?? null, owner_name: ism?.full_name ?? null, stage, stage_label: STAGE_LABEL[stage], stage_changed_at: now(),
          assigned_at: null, enquiry_date: null, source: g("lead_source") || null, course_interest: cleanText(g("course")) || null, sku: g("sku") || null, last_activity_at: null,
          enrolment_status: g("enrolment_status") || null, first_attempt_at: null, first_connected_at: null, no_contact: false, no_contact_reason: null, no_contact_until: null,
          phone_invalid: false, preferred_channel: null, preferred_contact_time: null, stage_details: {}, learner_profile: { ...(yoe ? { years_of_experience: ym ? `${+ym[2]}-${+ym[3]}` : yoe } : {}), ...(g("utm_source") ? { utm_source: g("utm_source") } : {}) }, data_as_of: now(), tat: null, days_in_stage: 0 });
        bySf.set(lid, created[created.length - 1]); if (em) byEmail.set(em, created[created.length - 1]);
      }
    }
    outcomes[outcome] = (outcomes[outcome] || 0) + 1;
    flags.forEach((f) => (flagsC[f] = (flagsC[f] || 0) + 1));
    out.push({ row: i + 2, outcome, flags, messages: msgs });
  });
  const summary = { rows: up.rows.length, outcomes, flags: flagsC, leads_created: created.length, unmatched_isms: unmatched, date_columns_corrected: swapped.map((f) => map[f]) };
  if (!commit) return { summary, rows: out.slice(0, 500), note: "Preview only — nothing has been saved." };
  const s = S();
  for (const l of created) {
    s["/leads"].items.unshift(l);
    s[`/leads/${l.id}`] = { ...l, assignments: [], stage_history: [{ from: null, to: l.stage, at: now(), reason: "Initial import", source: "import", details: {} }], field_history: [] };
    s[`/leads/${l.id}/timeline`] = [{ id: nextId++, type: "lead_created", at: now(), recorded_at: now(), actor: "Salesforce import", source: "import", summary: `Lead created from ${up.batch.filename} (demo upload)`, data: {} }];
    s["/leads/summary"].stages.find((x: Any) => x.code === l.stage).count++;
  }
  Object.assign(up.batch, { status: "committed", committed_at: now(), summary: { ...up.batch.summary, ...summary }, column_mapping: map,
    report_generated_at: body.report_generated_at });
  s["/imports"].unshift(up.batch);
  const csv = ["row_number,outcome,flags,messages", ...out.filter((r) => r.outcome !== "created" || r.flags.length)
    .map((r) => [r.row, r.outcome, r.flags.join(";"), r.messages.join(" | ")].map((v) => `"${String(v).replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"`).join(","))].join("\n");
  s[`error:${up.batch.id}`] = csv;
  return { batch: up.batch, summary };
}

export function demoDownloadText(path: string): string {
  const m = path.match(/^\/imports\/(\d+)\/(error-report\.csv|original)$/);
  if (!m) return "Not available in demo.";
  if (m[2] === "original") return "In the live app, the Admin downloads the immutable original file stored for this batch (SHA-256 verified).";
  const s = S();
  return s[`error:${m[1]}`] ?? (s["/imports"]?.[s["/imports"].length - 1]?.id === Number(m[1]) ? s["error_report"] : SNAP.roles.admin.error_report);
}
