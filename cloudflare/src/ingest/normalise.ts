// Salesforce report row normalisation (mirror of the pure parts of backend/app/services/ingestion.py):
// header mapping, value parsing, Excel date repairs, transcript-line grouping. No database access, so the
// browser can use it too.
import { zonedInstant } from "../services/callingHours";
import { NormalisedRecord, SalesforceUrlError, normalise } from "../sfurl";
import { strip } from "./table";

type Row = Record<string, any>;
export type Raw = Record<string, string>;

// canonical field -> header synonyms (normalised: lowercase alphanumerics)
export const FIELDS: Record<string, string[]> = {
  lead_id: ["leadid", "salesforceleadid", "sfleadid", "recordid", "id", "leadrecordid", "opportunityid"],
  learner_name: ["learnername", "name", "fullname", "leadname", "customername", "studentname"],
  email: ["email", "emailid", "emailaddress"],
  phone: ["phone", "mobile", "mobilenumber", "phonenumber", "contactnumber", "contact"],
  country: ["country", "countryname"],
  cluster: ["cluster", "region", "team", "pod"],
  assigned_ism: ["assignedism", "ism", "owner", "leadowner", "ownername", "assignedto", "ownerfullname"],
  stage: ["leadstatus", "stage", "leadstage", "bucket"],  // bare "Status" = activity status
  assigned_at: ["assignedat", "assignmentdate", "assigneddate", "assignmentdatetime", "assignedon",
    "leadownerassigneddate", "ownerassigneddate", "leadassigneddate", "assigneddatetimeviaroundrobin", "roundrobinassigneddate"],
  course: ["course", "courseinterest", "program", "product", "coursename", "primarycourseinterested", "courseinterested", "primarycourse"],
  sku: ["sku", "productcode", "coursesku"],
  enquiry_date: ["enquirydate", "inquirydate", "createddate", "createddatetime", "leadcreateddate", "enquirydatetime"],
  lead_source: ["leadsource", "source", "channel"],
  last_activity_at: ["lastactivity", "lastactivitydate", "lastactivityat"],
  last_modified_at: ["lastmodifieddatetime", "lastmodifieddate", "lastmodified", "lastmodifiedat"],
  years_of_experience: ["yearsofexperience", "experience", "workexperience", "totalexperience", "experienceyears", "totalyearsofworkexperience"],
  course_category: ["primarycategoryofinterest", "categoryofinterest", "coursecategory", "category"],
  next_activity_date: ["nextactivitydate", "nextactivity"],
  lead_record_url: ["recordurl", "leadurl", "leadrecordurl", "salesforceurl"],
  chat_transcript: ["conversation", "chattranscript", "livechattranscript", "chat"],
  activity_subject: ["subject", "activitysubject", "tasksubject"],
  activity_modified_at: ["lastmodifieddatetime2", "activitylastmodifieddate", "tasklastmodifieddate", "lastmodifieddate"],
  recording_url: ["recordingurl", "recordinglink"],
  utm_source: ["utmsource"],
  conversation_name: ["conversationname", "callname", "callid", "interactionname", "activityid", "taskid"],
  conversation_url: ["conversationurl", "url", "callurl", "conversationlink", "link", "conversationid", "conversationrecordid"],
  conversation_channel: ["conversationchannel", "interactiontype", "activitytype", "medium", "tasktype", "type"],
  call_datetime: ["calldatetime", "calldate", "calltime", "callstarttime", "activitydate", "conversationdate", "duedate"],
  activity_status: ["activitystatus", "taskstatus", "status"],
  call_duration: ["callduration", "duration", "durationseconds", "talktime", "calldurationinseconds"],
  call_outcome: ["calloutcome", "outcome", "disposition", "callresult", "callstatus"],
  transcript: ["transcript", "calltranscript", "conversationtranscript"],
  summary: ["summary", "callsummary", "conversationsummary", "notes", "description"],
  pain_points: ["comments", "painpoints", "objections", "painpointsobjections"],  // Revenue.io call comments
  enrolment_status: ["enrolmentstatus", "enrollmentstatus", "enrolled", "paymentstatus"],
  transcript_text: ["text", "linetext", "utterance", "transcripttext", "sentence"],
  transcript_speaker: ["speaker", "speakername", "participant", "role"],
  transcript_time: ["timestamp", "linetime", "offset", "starttime", "time"],
  transcript_status_raw: ["transcriptstatus", "recordingstatus"],
  report_generated_at: ["reportgeneratedat", "reportdate", "reportgenerated", "generatedat", "asof", "reporttimestamp"],
};
export const REQUIRED = ["lead_id"];
export const IDENTITY_FIELDS = ["lead_id", "email", "phone"];
export const RECOMMENDED = ["learner_name", "phone", "country", "assigned_ism", "stage", "course"];
export const LEAD_LEVEL = ["learner_name", "email", "phone", "country", "cluster", "assigned_ism", "stage", "course", "sku",
  "enquiry_date", "lead_source", "enrolment_status", "assigned_at"];
const STAGE_SYNONYMS: Record<string, string> = {
  new: "NEW", open: "NEW", attemptingcontact: "ATC", atc: "ATC", attempting: "ATC", contacting: "ATC",
  inconversation: "IC", ic: "IC", working: "IC", onhold: "OH", oh: "OH", hold: "OH", inactive: "INACTIVE", dormant: "INACTIVE",
  notinterested: "NOT_INTERESTED", ni: "NOT_INTERESTED", closedlost: "NOT_INTERESTED", converted: "CONVERTED",
  enrolled: "CONVERTED", closedwon: "CONVERTED", won: "CONVERTED", duplicate: "INACTIVE", junklead: "INACTIVE", junk: "INACTIVE",
  reactivated: "REACTIVATED", aireactivated: "AI_REACTIVATED",
};
const STAGE_VALUES = new Set(Object.values(STAGE_SYNONYMS).concat(["NEW"]));
const CONNECTED_WORDS = /connect|answered|spoke|interested|call ?back|follow ?up|discussed|completed/i;
const NOT_CONNECTED_WORDS = /no ?answer|not ?answered|unanswered|busy|voicemail|switched ?off|unreachable|invalid|wrong|not ?reachable|rnr|ringing|missed|failed|dnc|\bnc\b|\bnr\b|dnp|\bvm\b|sw\.? ?off|no ?response/i;
const LEAD_ID_RE = /^[A-Za-z0-9_\-]{3,64}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const TAG_RE = /<[^>]{0,200}>/g;
const ISO_DT_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?$/;
const TEXT_DATE_RE = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/;
export const DATE_FIELDS = ["assigned_at", "enquiry_date", "last_activity_at", "last_modified_at", "call_datetime",
  "report_generated_at", "activity_modified_at", "next_activity_date"];
export const NO_TRANSCRIPT_RE = /not ?recorded|no ?transcript|too ?short|unavailable|none/i;
export const CHAT_LINE_RE = /^\(\d{1,2}:\d{2}(:\d{2})? ?[AP]M\)/im;
export const AS_OF_RE = /\bAs of (\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)/;
const MIN_PHONE_DIGITS = 6;
const OPEN_ACTIVITY = /^(open|not ?started|planned|scheduled|in ?progress|deferred|waiting.*)$/i;

export const normHeader = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Salesforce exports names as "Last, First"; show them as "First Last". */
export function personName(v: string): string {
  const parts = v.split(",").map(strip);
  return parts.length === 2 && parts.every(Boolean) ? `${parts[1]} ${parts[0]}` : v;
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", reg: "®", trade: "™", copy: "©" };
const unescapeHtml = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m);

/** Strip HTML tags/entities that Salesforce reports keep in picklist labels (e.g. PMP<sup>&reg;</sup>). */
export const cleanText = (v: string) => strip(unescapeHtml((v || "").replace(TAG_RE, "")).replace(/\s+/g, " "));

export function suggestMapping(headers: string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  const used = new Set<string>();
  const nh = headers.map(h => [h, normHeader(h)] as const);
  for (const [field, syns] of Object.entries(FIELDS)) {
    for (const syn of [field.replace(/_/g, ""), ...syns]) {
      const hit = nh.find(([h, n]) => n === syn && !used.has(h));
      if (hit) { mapping[field] = hit[0]; used.add(hit[0]); break; }
    }
  }
  return mapping;
}

// ---------------------------------------------------------------- date columns (stats are mapping-independent)
/** Per-column counters, gathered once over all rows so date repairs can be decided chunk by chunk. */
export type ColStat = { iso: number; isoMaxDay: number; textDmy: number; first: boolean; second: boolean };
export function columnStats(rows: Raw[], headers: string[], into: Record<string, ColStat> = {}): Record<string, ColStat> {
  for (const h of headers) {
    if (!h) continue;
    const s = (into[h] ||= { iso: 0, isoMaxDay: 0, textDmy: 0, first: false, second: false });
    for (const r of rows) {
      const val = strip(r[h] || "");
      if (!val) continue;
      const m = ISO_DT_RE.exec(val);
      if (m) { s.iso++; s.isoMaxDay = Math.max(s.isoMaxDay, Number(m[3])); continue; }
      const t = TEXT_DATE_RE.exec(val);
      if (t) {
        if (Number(t[1]) > 12) { s.textDmy++; s.first = true; }
        if (Number(t[2]) > 12) s.second = true;
      }
    }
  }
  return into;
}

/** Excel turns DMY text such as 05/12/2026 into the date 12 May when the workbook locale is MDY, while values it
 * cannot convert (16/12/2026) stay text. A column mixing real dates (all day <= 12) and DMY text with day > 12
 * has month and day swapped in the real dates. */
export function swappedColumns(stats: Record<string, ColStat>, mapping: Row, cfg: Row): string[] {
  if ((cfg.date_order || "DMY") !== "DMY") return [];
  return DATE_FIELDS.filter(f => { const s = mapping[f] && stats[mapping[f]]; return s && s.iso && s.textDmy && s.isoMaxDay <= 12; });
}

/** Per date column: DMY if some value has day > 12 first, MDY if second; ambiguous dialer files use MDY. */
export function dateOrders(stats: Record<string, ColStat>, mapping: Row, cfg: Row, transcriptFile: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of DATE_FIELDS) {
    const s = mapping[f] && stats[mapping[f]];
    if (!s) continue;
    if (s.first && !s.second) out[f] = "DMY";
    else if (s.second && !s.first) out[f] = "MDY";
    else if (transcriptFile) out[f] = cfg.transcript_date_order || "MDY";
  }
  return out;
}

function unswapIso(v: string): string {
  const m = ISO_DT_RE.exec(strip(v));
  return m ? `${m[1]}-${m[3]}-${m[2]}` + (m[4] ? `T${m[4]}` : "") : v;
}

/** Excel turns ranges like 5-8 or 12-15 into dates (2026-05-08); turn them back into the range. */
function repairExperience(v: string): string {
  const m = ISO_DT_RE.exec(strip(v));
  return m && ["00:00", "00:00:00"].includes(m[4] || "00:00") ? `${Number(m[2])}-${Number(m[3])}` : v;
}

/** Transcript file with one spoken line per row -> one row per call (identified by conversation name/URL). */
export function groupTranscriptLines(rows: Raw[], mapping: Row): [Raw[], Row] {
  const keyCols = ["lead_id", "email", "phone", "conversation_name", "conversation_url"].map(f => mapping[f]).filter(Boolean);
  const tcol = mapping.transcript_text, scol = mapping.transcript_speaker, ccol = mapping.transcript_time, stcol = mapping.transcript_status_raw;
  if (!(mapping.conversation_name || mapping.conversation_url))
    throw new RangeError("A transcript-lines file needs the call ID column mapped (Conversation name or URL)");
  const groups = new Map<string, { row: Raw; lines: string[] }>();
  for (const r of rows) {
    const k = JSON.stringify(keyCols.map(c => strip(r[c] || "")));
    const text = strip(r[tcol] || "");
    let g = groups.get(k);
    if (!g) { g = { row: { ...r }, lines: [] }; groups.set(k, g); }
    if (stcol && strip(r[stcol] || "") && !strip(g.row[stcol] || "")) g.row[stcol] = r[stcol];
    if (text) {
      const who = scol ? strip(r[scol] || "") : "", at = ccol ? strip(r[ccol] || "") : "";
      g.lines.push(`${at ? "[" + at + "] " : ""}${who ? who + ": " : ""}${text}`);
    }
  }
  const out = [...groups.values()].map(g => ({ ...g.row, __transcript__: g.lines.join("\n") }));
  // a transcript file only adds calls to known leads: never let it rename or re-own a lead
  const keep = new Set(["lead_id", "email", "phone", "conversation_name", "conversation_url", "conversation_channel",
    "call_datetime", "call_duration", "call_outcome", "summary", "report_generated_at", "transcript_status_raw"]);
  const m: Row = Object.fromEntries(Object.entries(mapping).filter(([k]) => keep.has(k)));
  m.transcript = "__transcript__";
  return [out, m];
}

/** Key that keeps the rows of one lead (or one call, in a transcript file) in the same import chunk. */
export function groupKey(r: Raw, mapping: Row, transcriptFile: boolean): string {
  const cols = transcriptFile ? ["conversation_name", "conversation_url"] : ["lead_id", "email", "phone"];
  for (const f of cols) { const c = mapping[f]; const v = c ? strip(r[c] || "").toLowerCase() : ""; if (v) return f + ":" + v; }
  return "";
}

// ---------------------------------------------------------------- value parsing
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const FULL_MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
const TIME_RE = /^(?: (\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?: ?(AM|PM))?)?$/;

function validDate(y: number, mo: number, d: number) {
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

export function parseDt(value: string, cfg: Row): Date | null {
  const v = strip(value || "");
  if (!v) return null;
  const tz = cfg.report_timezone || "UTC";
  const iso = ISO_RE.exec(v);
  if (iso && validDate(+iso[1], +iso[2], +iso[3])) {
    const [y, mo, d, h, mi, s] = [1, 2, 3, 4, 5, 6].map(i => Number(iso[i] || 0));
    const ms = iso[7] ? Math.floor(Number(iso[7].padEnd(6, "0")) / 1000) : 0;
    if (h < 24 && mi < 60 && s < 60) {
      if (iso[8]) {
        const off = iso[8].toUpperCase() === "Z" ? 0 : (iso[8][0] === "-" ? -1 : 1) * (Number(iso[8].slice(1, 3)) * 60 + Number(iso[8].slice(-2)));
        return new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms) - off * 60000);
      }
      return new Date(zonedInstant(y, mo, d, h, mi, tz, s).getTime() + ms);
    }
  }
  const v2 = strip(v.replace(/,/g, " ").replace(/\s+/g, " ")).toUpperCase();
  const dmy = (cfg.date_order || "DMY") === "DMY";
  // date part patterns (strptime %d/%m/%Y ... as in the Python backend), each returning [y, mo, d, rest]
  const tries: [RegExp, (m: RegExpExecArray) => [number, number, number]][] = [
    ...(dmy ? [/^(\d{1,2})\/(\d{1,2})\/(\d{4})/, /^(\d{1,2})-(\d{1,2})-(\d{4})/, /^(\d{1,2})\.(\d{1,2})\.(\d{4})/]
      .map(re => [re, (m: RegExpExecArray) => [+m[3], +m[2], +m[1]]] as [RegExp, (m: RegExpExecArray) => [number, number, number]])
      : [/^(\d{1,2})\/(\d{1,2})\/(\d{4})/, /^(\d{1,2})-(\d{1,2})-(\d{4})/]
      .map(re => [re, (m: RegExpExecArray) => [+m[3], +m[1], +m[2]]] as [RegExp, (m: RegExpExecArray) => [number, number, number]])),
    [/^(\d{4})\/(\d{1,2})\/(\d{1,2})/, m => [+m[1], +m[2], +m[3]]],
    [/^(\d{1,2}) ([A-Z]{3}) (\d{4})/, m => [+m[3], MONTHS.indexOf(m[2]) + 1, +m[1]]],
    [/^(\d{1,2}) ([A-Z]{3,9}) (\d{4})/, m => [+m[3], FULL_MONTHS.indexOf(m[2]) + 1, +m[1]]],
    [/^([A-Z]{3}) (\d{1,2}) (\d{4})/, m => [+m[3], MONTHS.indexOf(m[1]) + 1, +m[2]]],
  ];
  for (const [re, pick] of tries) {
    const m = re.exec(v2);
    if (!m) continue;
    const [y, mo, d] = pick(m);
    if (!validDate(y, mo, d)) continue;
    const t = TIME_RE.exec(v2.slice(m[0].length));
    if (!t) continue;
    let h = Number(t[1] || 0);
    const mi = Number(t[2] || 0), s = Number(t[3] || 0);
    if (t[4]) {  // %I ... %p
      if (h < 1 || h > 12) continue;
      h = (h % 12) + (t[4] === "PM" ? 12 : 0);
    }
    if (h > 23 || mi > 59 || s > 59) continue;
    return zonedInstant(y, mo, d, h, mi, tz, s);
  }
  throw new RangeError(`Unrecognised date/time '${value}'`);
}

export function parseDuration(value: string): number | null {
  const v = strip(value || "");
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.trunc(Number(v));
  const hm = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s(?:ec)?)?$/.exec(v.toLowerCase());
  if (hm && (hm[1] || hm[2] || hm[3])) return Number(hm[1] || 0) * 3600 + Number(hm[2] || 0) * 60 + Number(hm[3] || 0);
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(v);
  if (m) return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  throw new RangeError(`Unrecognised duration '${value}'`);
}

export function mapStage(value: string, cfg: Row): string | null {
  const v = normHeader(value || "");
  if (!v) return null;
  const extra: Row = {};
  for (const [k, x] of Object.entries(cfg.stage_value_map || {})) extra[normHeader(k)] = x;
  if (v in extra) {
    if (!STAGE_VALUES.has(extra[v])) throw new RangeError(`'${extra[v]}' is not a valid Stage`);
    return extra[v];
  }
  return STAGE_SYNONYMS[v] ?? null;
}

export function classifyOutcome(outcome: string | null, duration: number | null, cfg: Row): [string | null, boolean] {
  const o = strip(outcome || "");
  const byDuration = !!(duration && duration >= Number(cfg.connected_min_seconds));
  if (o) {
    if (NOT_CONNECTED_WORDS.test(o)) return [o, false];
    if (CONNECTED_WORDS.test(o)) return [o, true];
    return [o, byDuration];
  }
  return [null, byDuration];
}

/** Python datetime.isoformat() of a UTC instant. */
export const pyIso = (d: Date | null) => {
  if (!d) return null;
  const s = d.toISOString();
  const ms = d.getUTCMilliseconds();
  return (ms ? s.slice(0, 19) + "." + String(ms * 1000).padStart(6, "0") : s.slice(0, 19)) + "+00:00";
};

export type Normalised = { values: Row; errors: string[]; flags: string[] };

export async function normaliseRow(raw: Raw, mapping: Row, cfg: Row, batchReportTs: Date | null, swapped: string[] = [],
                                   orders: Record<string, string> | null = null, shaFn: (s: string) => Promise<string>): Promise<Normalised> {
  const get = (f: string) => strip(mapping[f] ? raw[mapping[f]] ?? "" : "");
  const vals: Row = {};
  const errors: string[] = [], flags: string[] = [];
  const lid = get("lead_id");
  if (!lid) { if (mapping.lead_id) errors.push("Missing Lead ID"); else flags.push("no_lead_id"); }
  else if (!LEAD_ID_RE.test(lid)) errors.push("Lead ID has invalid characters");
  vals.lead_id = lid;
  for (const f of ["learner_name", "phone", "country", "cluster", "assigned_ism", "course", "sku", "lead_source",
    "enrolment_status", "conversation_name", "call_outcome", "conversation_channel"]) vals[f] = get(f).slice(0, 255) || null;
  for (const f of ["learner_name", "course"]) if (vals[f]) vals[f] = cleanText(vals[f]).slice(0, 255) || null;
  if (vals.learner_name) vals.learner_name = personName(vals.learner_name);
  vals.utm_source = get("utm_source").slice(0, 500) || null;
  vals.course_category = cleanText(get("course_category")).slice(0, 255) || null;
  vals.chat_transcript = get("chat_transcript") || null;
  const recUrl = get("lead_record_url");
  if (recUrl && lid && !recUrl.includes(lid.slice(0, 15))) flags.push("record_url_mismatch");
  const yoe = get("years_of_experience");
  vals.years_of_experience = yoe ? repairExperience(yoe).slice(0, 60) : null;
  let em = get("email");
  if (em && !EMAIL_RE.test(em)) { flags.push("invalid_email"); em = ""; }
  vals.email = em.toLowerCase() || null;
  if (vals.phone) {
    vals.phone = vals.phone.replace(/[^\d+]/g, "") || null;
    if (vals.phone && vals.phone.replace(/\D/g, "").length < MIN_PHONE_DIGITS) { flags.push("invalid_phone"); vals.phone = null; }
  }
  for (const f of DATE_FIELDS) {
    try {
      const rawV = get(f);
      const fcfg = orders && f in orders ? { ...cfg, date_order: orders[f] } : cfg;
      vals[f] = parseDt(swapped.includes(f) ? unswapIso(rawV) : rawV, fcfg);
    } catch (e) {
      vals[f] = null;
      flags.push(`invalid_${f}`);
      if (f === "report_generated_at") errors.push((e as Error).message);
    }
  }
  try { vals.call_duration = parseDuration(get("call_duration")); }
  catch { vals.call_duration = null; flags.push("invalid_call_duration"); }
  const st = get("stage");
  vals.stage = st ? mapStage(st, cfg) : null;
  if (st && vals.stage === null) flags.push("unknown_stage");
  vals.stage_raw = st || null;
  vals.sf_status = cleanText(st).slice(0, 60) || null;  // exact Salesforce value (Duplicate, Junk Lead, ...)
  const url = get("conversation_url");
  vals.conversation_url_raw = url.slice(0, 2048) || null;
  vals.sf_record = null as NormalisedRecord | null;
  if (url) {
    try { vals.sf_record = normalise(url, cfg.salesforce_host); }
    catch (e) {
      if (!(e instanceof SalesforceUrlError)) throw e;
      flags.push("invalid_conversation_url");
      vals.url_error = e.message;
    }
  }
  vals.transcript = get("transcript") || null;
  vals.no_transcript_reason = null;
  const ts = get("transcript_status_raw");
  if (ts && !vals.transcript && NO_TRANSCRIPT_RE.test(ts)) vals.no_transcript_reason = ts.slice(0, 120);
  const pain = get("pain_points");
  vals.summary = [get("summary"), pain ? `Pain points: ${pain}` : ""].filter(Boolean).join("\n\n") || null;
  const subj = cleanText(get("activity_subject")).slice(0, 255);
  if (subj && !(vals.conversation_name || vals.sf_record)) {
    // A Task row without a Task ID: key it on lead + subject + the activity's own modified time
    vals.conversation_name = "Task " + (await shaFn(`${lid}|${get("email")}|${subj}|${get("activity_modified_at")}`)).slice(0, 12);
    vals.call_outcome = vals.call_outcome || subj;
    vals.call_datetime = vals.call_datetime || vals.activity_modified_at;
    if (!vals.conversation_channel) vals.conversation_channel = /call|rnr|\bnr\b|dnp|\bvm\b|\bnc\b/i.test(subj) ? "call" : "other";
  }
  vals.activity_subject = subj || null;
  if (vals.conversation_name && !vals.call_datetime && vals.activity_modified_at) {
    vals.call_datetime = vals.activity_modified_at;
    flags.push("call_time_from_modified_date");
  }
  let hasConv = !!(vals.conversation_name || vals.sf_record || vals.call_datetime);
  if (hasConv && OPEN_ACTIVITY.test(get("activity_status"))) { flags.push("scheduled_activity"); hasConv = false; }
  vals.has_conversation = hasConv;
  if (hasConv && !vals.transcript) flags.push("missing_transcript");
  const missing = RECOMMENDED.filter(f => !vals[f]);
  if (missing.length) { flags.push("incomplete"); vals.missing_fields = missing; }
  if (vals.last_activity_at && vals.last_activity_at > new Date()) { flags.push("future_last_activity"); vals.last_activity_at = null; }
  vals.report_ts = vals.report_generated_at || vals.last_modified_at || batchReportTs;
  if (vals.report_ts === null || vals.report_ts === undefined) { vals.report_ts = null; flags.push("no_report_timestamp"); }
  return { values: vals, errors, flags };
}
