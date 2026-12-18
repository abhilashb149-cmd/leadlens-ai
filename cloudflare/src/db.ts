// D1 data layer with a unit of work, shaped by the Cloudflare free-plan limits:
//  - at most 50 D1 queries per request, but a db.batch() counts as ONE query;
//  - so every write in a request is queued and committed in one atomic batch at the end (like a
//    SQLAlchemy commit; an error before commit discards them, like a rollback);
//  - new row ids are allocated up front (one batched MAX(id) read), so code can use them immediately.
// Converts datetimes, JSON and booleans at the boundary and fills column defaults (generated model.json).
import model from "./model.json";
import { IAM_COLUMNS, IAM_DEFAULTS } from "./iam/model";

export type Row = Record<string, any>;
type Kind = "datetime" | "json" | "bool" | "number" | "int" | "text";
const COLS = model.columns as Record<string, Record<string, Kind>>;
const DEFAULTS = model.defaults as Record<string, Record<string, unknown>>;
for (const [tb, c] of Object.entries(IAM_COLUMNS)) COLS[tb] = { ...(COLS[tb] || {}), ...c };
for (const [tb, d] of Object.entries(IAM_DEFAULTS)) DEFAULTS[tb] = { ...(DEFAULTS[tb] || {}), ...d };
const ONUPDATE = model.onupdate as Record<string, string[]>;
export const QUERY_LIMIT = 50;

export const now = () => new Date();
export const newUid = () => crypto.randomUUID().replace(/-/g, "");
export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** Parse an ISO date/datetime. Naive values are UTC (same rule as the Python UTCDateTime type). */
export function parseDt(v: unknown): Date | null {
  if (v === null || v === undefined || v === "") return null;
  if (v instanceof Date) return v;
  let s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += "T00:00:00";
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s = s.replace(" ", "T") + "Z";
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

const bindable = (a: unknown) => a instanceof Date ? a.toISOString() : typeof a === "boolean" ? (a ? 1 : 0) : a === undefined ? null : a;

function enc(kind: Kind | undefined, v: any): any {
  if (v === undefined || v === null) return null;
  switch (kind) {
    case "datetime": return v instanceof Date ? v.toISOString() : parseDt(v)?.toISOString() ?? null;
    case "json": return JSON.stringify(v);
    case "bool": return v ? 1 : 0;
    default: return v;
  }
}

function dec(kind: Kind | undefined, v: any): any {
  if (v === null || v === undefined) return null;
  switch (kind) {
    case "datetime": return new Date(v);
    case "json": try { return JSON.parse(v); } catch { return v; }
    case "bool": return !!v;
    case "number": return Number(v);
    default: return v;
  }
}

const CONV = new Map<string, [string, Kind][]>();

export class QueryLimitError extends Error {}

export class Db {
  queries = 0;
  /** Milliseconds spent waiting for D1 (test mode reports handler time minus this as X-CPU-Approx). */
  ioMs = 0;
  private writes: D1PreparedStatement[] = [];
  private nextIds: Record<string, number> | null = null;
  /** Rows inserted in this request but not yet committed (for in-request duplicate checks). */
  pending: Record<string, Row[]> = {};
  /** Per-request lookup cache filled in bulk by batch jobs (imports) so services skip per-row queries. */
  memo = new Map<string, any>();

  /** Request context for audit rows and keys (set by app.ts). */
  env?: Env;
  meta?: { ip: string | null; ua: string; device: string; location: string | null };

  constructor(public d1: D1Database) {}

  async timed<T>(p: Promise<T>): Promise<T> {
    const t = Date.now();
    try { return await p; } finally { this.ioMs += Date.now() - t; }
  }

  private count(n = 1) {
    this.queries += n;
    if (this.queries > QUERY_LIMIT) throw new QueryLimitError(`More than ${QUERY_LIMIT} D1 queries in one request`);
  }

  /** Convert stored values in place (only datetime/json/bool/number columns need work). */
  decode(table: string, row: Row | null): Row | null {
    if (!row) return null;
    let conv = CONV.get(table);
    if (!conv) {
      conv = Object.entries(COLS[table] || {}).filter(([, k]) => k === "datetime" || k === "json" || k === "bool" || k === "number");
      CONV.set(table, conv);
    }
    for (const [k, kind] of conv) { const v = row[k]; if (v !== null && v !== undefined) row[k] = dec(kind, v); }
    return row;
  }

  /** SELECT returning rows of `table` (decoded). */
  async all(table: string, sql: string, ...args: unknown[]): Promise<Row[]> {
    this.count();
    const { results } = await this.timed(this.d1.prepare(sql).bind(...args.map(bindable)).all());
    return (results as Row[]).map(r => this.decode(table, r)!);
  }

  /** Several SELECTs in one round trip (counts as one query). Each item: [table|null, sql, ...args]. */
  async many(items: [string | null, string, ...unknown[]][]): Promise<Row[][]> {
    if (!items.length) return [];
    this.count();
    const res = await this.timed(this.d1.batch(items.map(([, sql, ...args]) => this.d1.prepare(sql).bind(...args.map(bindable)))));
    return res.map((r, i) => {
      const t = items[i][0];
      const rows = (r.results || []) as Row[];
      return t ? rows.map(x => this.decode(t, x)!) : rows;
    });
  }

  async first(table: string, sql: string, ...args: unknown[]): Promise<Row | null> {
    return (await this.all(table, sql, ...args))[0] ?? null;
  }

  /** Raw query (no decoding) — counts, aggregates. */
  async raw(sql: string, ...args: unknown[]): Promise<Row[]> {
    this.count();
    const { results } = await this.timed(this.d1.prepare(sql).bind(...args.map(bindable)).all());
    return results as Row[];
  }

  async scalar(sql: string, ...args: unknown[]): Promise<any> {
    const r = (await this.raw(sql, ...args))[0];
    return r ? Object.values(r)[0] : null;
  }

  async get(table: string, id: unknown, key = "id"): Promise<Row | null> {
    if (id === null || id === undefined) return null;
    const p = (this.pending[table] || []).find(r => r[key] === id);
    if (p) return p;
    return this.first(table, `SELECT * FROM ${table} WHERE ${key} = ?`, id);
  }

  private async allocId(table: string): Promise<number> {
    if (!this.nextIds) {
      const tables = Object.keys(COLS).filter(t => COLS[t].id === "int");
      const res = await this.many(tables.map(t => [null, `SELECT COALESCE(MAX(id), 0) AS m FROM ${t}`] as [null, string]));
      this.nextIds = Object.fromEntries(tables.map((t, i) => [t, Number(res[i][0].m) + 1]));
    }
    return this.nextIds[table]++;
  }

  async insert(table: string, obj: Row): Promise<Row> {
    const cols = COLS[table];
    const t = now();
    const full: Row = {};
    for (const [k, d] of Object.entries(DEFAULTS[table] || {})) {
      full[k] = d === "$now" ? t : d === "$uid" ? newUid() : (typeof d === "object" && d !== null ? structuredClone(d) : d);
    }
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) full[k] = v;
    if (cols.id === "int" && (full.id === undefined || full.id === null)) full.id = await this.allocId(table);
    for (const k of Object.keys(cols)) if (!(k in full)) full[k] = null;
    const keys = Object.keys(full).filter(k => k in cols);
    this.writes.push(this.d1.prepare(`INSERT INTO ${table} (${keys.map(k => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
      .bind(...keys.map(k => enc(cols[k], full[k]))));
    Object.assign(obj, full);
    (this.pending[table] ||= []).push(obj);
    return obj;
  }

  /** Update columns on an existing row object (mutates it, like an ORM). Queued until commit. */
  async update(table: string, row: Row, changes: Row, key = "id"): Promise<Row> {
    const cols = COLS[table];
    const ch: Row = { ...changes };
    if (Object.keys(ch).length === 0) return row;
    for (const c of ONUPDATE[table] || []) if (!(c in ch)) ch[c] = now();
    const keys = Object.keys(ch).filter(k => k in cols);
    this.writes.push(this.d1.prepare(`UPDATE ${table} SET ${keys.map(k => `"${k}" = ?`).join(", ")} WHERE ${key} = ?`)
      .bind(...keys.map(k => enc(cols[k], ch[k])), row[key]));
    Object.assign(row, ch);
    return row;
  }

  /** Queue a raw write statement (DELETE/INSERT on helper tables). */
  exec(sql: string, ...args: unknown[]) {
    this.writes.push(this.d1.prepare(sql).bind(...args.map(bindable)));
  }

  /** Drop queued writes (a dry run, or a failed unit of work). */
  discard() { this.writes = []; this.pending = {}; this.memo.clear(); }

  /** Commit queued writes atomically (one D1 batch = one query). */
  async commit() {
    if (!this.writes.length) return;
    const w = this.writes;
    this.writes = [];
    this.count();
    await this.d1.batch(w);
    this.pending = {};
  }
}

export async function sha(...parts: unknown[]): Promise<string> {
  const data = new TextEncoder().encode(parts.map(p => String(p)).join("\x1f"));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** Column kinds of a table (for the admin record editor). */
export const columnsOf = (table: string): Record<string, Kind> | null => COLS[table] || null;
