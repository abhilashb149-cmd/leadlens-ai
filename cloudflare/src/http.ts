// HTTP helpers: structured errors (same shape as the FastAPI app), a tiny router and body validation.
export class HttpError extends Error {
  constructor(public status: number, message: string, public details?: { field: string; message: string }[]) { super(message); }
}
export const bad = (msg: string, code = 422): never => { throw new HttpError(code, msg); };

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store", "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "Cross-Origin-Resource-Policy": "same-origin",
};

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json", ...SECURITY_HEADERS, ...extra },
  });
}
export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) {
    const body: any = { error: { code: e.status, message: e.message } };
    if (e.details) body.error.details = e.details;
    return json(body, e.status);
  }
  console.error("Unhandled error", e);  // details stay in logs only
  return json({ error: { code: 500, message: "Internal server error" } }, 500);
}
export function withSecurityHeaders(r: Response): Response {
  const h = new Headers(r.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!h.has(k)) h.set(k, v);
  return new Response(r.body, { status: r.status, headers: h });
}

export type Ctx = { req: Request; url: URL; params: Record<string, string>; env: Env; ip: string | null };
export type Handler = (c: Ctx) => Promise<Response | unknown>;
export class Router {
  routes: [string, RegExp, string[], Handler, number][] = [];
  add(method: string, path: string, h: Handler, status = 200) {
    const names: string[] = [];
    const rx = new RegExp("^" + path.replace(/\{(\w+)\}/g, (_, n) => { names.push(n); return "([^/]+)"; }) + "/?$");
    this.routes.push([method, rx, names, h, status]);
  }
  get(p: string, h: Handler) { this.add("GET", p, h); }
  post(p: string, h: Handler, s = 200) { this.add("POST", p, h, s); }
  patch(p: string, h: Handler) { this.add("PATCH", p, h); }
  put(p: string, h: Handler) { this.add("PUT", p, h); }
  async handle(c: Omit<Ctx, "params">): Promise<Response> {
    let pathMatched = false;
    for (const [m, rx, names, h, status] of this.routes) {
      const mm = c.url.pathname.match(rx);
      if (!mm) continue;
      pathMatched = true;
      if (m !== c.req.method) continue;
      const params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(mm[i + 1])]));
      const out = await h({ ...c, params });
      return out instanceof Response ? out : json(out, status);
    }
    throw new HttpError(pathMatched ? 405 : 404, pathMatched ? "Method Not Allowed" : "Not Found");
  }
}

export async function readJson(req: Request): Promise<any> {
  try { return await req.json(); } catch { throw new HttpError(422, "Validation failed", [{ field: "body", message: "Invalid JSON body" }]); }
}

export function intParam(v: string | undefined | null, field = "id"): number {
  if (!v || !/^-?\d+$/.test(v)) throw new HttpError(422, "Validation failed", [{ field, message: "Input should be a valid integer" }]);
  return Number(v);
}

type StrOpt = { req?: boolean; min?: number; max?: number; pattern?: RegExp; def?: string | null };
type NumOpt = { req?: boolean; ge?: number; le?: number; gt?: number; def?: number | null };

/** Pydantic-like validator. `set` lists keys present in the body (for exclude_unset semantics). */
export class V {
  errs: { field: string; message: string }[] = [];
  b: Record<string, any>;
  out: Record<string, any> = {};
  constructor(body: unknown) {
    if (!body || typeof body !== "object" || Array.isArray(body)) { this.b = {}; this.errs.push({ field: "body", message: "Input should be an object" }); }
    else this.b = body as Record<string, any>;
  }
  has(f: string) { return Object.prototype.hasOwnProperty.call(this.b, f); }
  private missing(f: string, req?: boolean, def?: unknown) {
    if (!this.has(f) || this.b[f] === undefined) {
      if (req) this.errs.push({ field: f, message: "Field required" });
      else this.out[f] = def ?? null;
      return true;
    }
    return false;
  }
  str(f: string, o: StrOpt = {}) {
    if (this.missing(f, o.req, o.def)) return this;
    const v = this.b[f];
    if (v === null && !o.req) { this.out[f] = null; return this; }
    if (typeof v !== "string") { this.errs.push({ field: f, message: "Input should be a valid string" }); return this; }
    if (o.min !== undefined && v.length < o.min) this.errs.push({ field: f, message: `String should have at least ${o.min} character${o.min === 1 ? "" : "s"}` });
    else if (o.max !== undefined && v.length > o.max) this.errs.push({ field: f, message: `String should have at most ${o.max} characters` });
    else if (o.pattern && !o.pattern.test(v)) this.errs.push({ field: f, message: `String should match pattern '${o.pattern.source}'` });
    else this.out[f] = v;
    return this;
  }
  int(f: string, o: NumOpt = {}) { return this.num(f, o, true); }
  num(f: string, o: NumOpt = {}, integer = false) {
    if (this.missing(f, o.req, o.def)) return this;
    let v = this.b[f];
    if (v === null && !o.req) { this.out[f] = null; return this; }
    if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v))) v = Number(v);
    if (typeof v !== "number" || !isFinite(v) || (integer && !Number.isInteger(v))) {
      this.errs.push({ field: f, message: integer ? "Input should be a valid integer" : "Input should be a valid number" }); return this;
    }
    if (o.ge !== undefined && v < o.ge) this.errs.push({ field: f, message: `Input should be greater than or equal to ${o.ge}` });
    else if (o.gt !== undefined && v <= o.gt) this.errs.push({ field: f, message: `Input should be greater than ${o.gt}` });
    else if (o.le !== undefined && v > o.le) this.errs.push({ field: f, message: `Input should be less than or equal to ${o.le}` });
    else this.out[f] = v;
    return this;
  }
  bool(f: string, o: { req?: boolean; def?: boolean | null } = {}) {
    if (this.missing(f, o.req, o.def)) return this;
    const v = this.b[f];
    if (v === null && !o.req) { this.out[f] = null; return this; }
    if (typeof v !== "boolean") this.errs.push({ field: f, message: "Input should be a valid boolean" });
    else this.out[f] = v;
    return this;
  }
  dt(f: string, o: { req?: boolean } = {}) {
    if (this.missing(f, o.req, null)) return this;
    const v = this.b[f];
    if (v === null && !o.req) { this.out[f] = null; return this; }
    const s = typeof v === "string" ? v.trim() : "";
    const d = /^\d{4}-\d{2}-\d{2}/.test(s) ? parseIso(s) : null;
    if (!d) this.errs.push({ field: f, message: "Input should be a valid datetime" });
    else this.out[f] = d;
    return this;
  }
  obj(f: string, o: { req?: boolean; def?: unknown } = {}) {
    if (this.missing(f, o.req, o.def)) return this;
    const v = this.b[f];
    if (v === null && !o.req) { this.out[f] = null; return this; }
    if (!v || typeof v !== "object" || Array.isArray(v)) this.errs.push({ field: f, message: "Input should be a valid dictionary" });
    else this.out[f] = v;
    return this;
  }
  /** Returns validated values; `set` holds only the keys the client sent. */
  done(): { v: Record<string, any>; set: Record<string, any> } {
    if (this.errs.length) throw new HttpError(422, "Validation failed", this.errs);
    const set: Record<string, any> = {};
    for (const k of Object.keys(this.out)) if (this.has(k)) set[k] = this.out[k];
    return { v: this.out, set };
  }
}

function parseIso(s: string): Date | null {
  let t = s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += "T00:00:00";
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(t)) t += "Z";
  const d = new Date(t.replace(" ", "T"));
  return isNaN(d.getTime()) ? null : d;
}
