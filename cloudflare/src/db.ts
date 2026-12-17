// Thin D1 data layer. Mirrors the SQLAlchemy models (generated model.json): converts datetimes, JSON and
// booleans at the boundary, fills column defaults on insert and keeps updated_at current.
import model from "./model.json";

export type Row = Record<string, any>;
type Kind = "datetime" | "json" | "bool" | "number" | "int" | "text";
const COLS = model.columns as Record<string, Record<string, Kind>>;
const DEFAULTS = model.defaults as Record<string, Record<string, unknown>>;
const ONUPDATE = model.onupdate as Record<string, string[]>;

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

function enc(kind: Kind | undefined, v: any): any {
  if (v === undefined) return null;
  if (v === null) return null;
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

export class Db {
  constructor(public d1: D1Database) {}

  decode(table: string, row: Row | null): Row | null {
    if (!row) return null;
    const cols = COLS[table] || {};
    const out: Row = {};
    for (const [k, v] of Object.entries(row)) out[k] = dec(cols[k], v);
    return out;
  }

  /** SELECT returning rows of `table` (decoded). */
  async all(table: string, sql: string, ...args: unknown[]): Promise<Row[]> {
    const { results } = await this.d1.prepare(sql).bind(...args.map(a => a instanceof Date ? a.toISOString() : a)).all();
    return (results as Row[]).map(r => this.decode(table, r)!);
  }

  async first(table: string, sql: string, ...args: unknown[]): Promise<Row | null> {
    return (await this.all(table, sql, ...args))[0] ?? null;
  }

  /** Raw query (no decoding) — counts, aggregates. */
  async raw(sql: string, ...args: unknown[]): Promise<Row[]> {
    const { results } = await this.d1.prepare(sql).bind(...args.map(a => a instanceof Date ? a.toISOString() : typeof a === "boolean" ? (a ? 1 : 0) : a)).all();
    return results as Row[];
  }

  async scalar(sql: string, ...args: unknown[]): Promise<any> {
    const r = (await this.raw(sql, ...args))[0];
    return r ? Object.values(r)[0] : null;
  }

  async get(table: string, id: unknown, key = "id"): Promise<Row | null> {
    if (id === null || id === undefined) return null;
    return this.first(table, `SELECT * FROM ${table} WHERE ${key} = ?`, id);
  }

  async insert(table: string, obj: Row): Promise<Row> {
    const cols = COLS[table];
    const t = now();
    const full: Row = {};
    for (const [k, d] of Object.entries(DEFAULTS[table] || {})) {
      full[k] = d === "$now" ? t : d === "$uid" ? newUid() : (typeof d === "object" && d !== null ? structuredClone(d) : d);
    }
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) full[k] = v;
    const keys = Object.keys(full).filter(k => k in cols);
    const sql = `INSERT INTO ${table} (${keys.map(k => `"${k}"`).join(",")}) VALUES (${keys.map(() => "?").join(",")}) RETURNING *`;
    const r = await this.d1.prepare(sql).bind(...keys.map(k => enc(cols[k], full[k]))).first();
    const row = this.decode(table, r as Row)!;
    Object.assign(obj, row);
    return obj;
  }

  /** Update columns on an existing row object (mutates it, like an ORM). */
  async update(table: string, row: Row, changes: Row, key = "id"): Promise<Row> {
    const cols = COLS[table];
    const ch: Row = { ...changes };
    if (Object.keys(ch).length === 0) return row;
    for (const c of ONUPDATE[table] || []) if (!(c in ch)) ch[c] = now();
    const keys = Object.keys(ch).filter(k => k in cols);
    await this.d1.prepare(`UPDATE ${table} SET ${keys.map(k => `"${k}" = ?`).join(", ")} WHERE ${key} = ?`)
      .bind(...keys.map(k => enc(cols[k], ch[k])), row[key]).run();
    Object.assign(row, ch);
    return row;
  }

  async exec(sql: string, ...args: unknown[]) {
    return this.d1.prepare(sql).bind(...args).run();
  }
}

export async function sha(...parts: unknown[]): Promise<string> {
  const data = new TextEncoder().encode(parts.map(p => String(p)).join("\x1f"));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map(b => b.toString(16).padStart(2, "0")).join("");
}
