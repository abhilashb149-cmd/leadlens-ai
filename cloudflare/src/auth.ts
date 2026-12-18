// Passwords (PBKDF2-SHA256 via WebCrypto, same scheme as the earlier pages.dev build so its hashes migrate),
// revocable D1 sessions (only a SHA-256 of the token is stored) and server-side authorisation.
import { Db, Row, now, sha } from "./db";
import { HttpError } from "./http";

export const MIN_PASSWORD_LEN = 10;
const ITER = 100_000;
const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");

export function randomToken(bytes = 32) { const a = new Uint8Array(bytes); crypto.getRandomValues(a); return hex(a); }

async function pbkdf2(pw: string, salt: string, iter: number) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: iter }, key, 256));
}

export async function hashPassword(pw: string, minLen = MIN_PASSWORD_LEN): Promise<string> {
  if (pw.length < minLen) throw new HttpError(422, `Password must be at least ${minLen} characters`);
  const salt = randomToken(16);
  return `pbkdf2_sha256$${ITER}$${salt}$${await pbkdf2(pw, salt, ITER)}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const p = (stored || "").split("$");
  if (p.length !== 4 || p[0] !== "pbkdf2_sha256") return false;
  const h = await pbkdf2(pw, p[2], Number(p[1]));
  if (h.length !== p[3].length) return false;
  let d = 0;
  for (let i = 0; i < h.length; i++) d |= h.charCodeAt(i) ^ p[3].charCodeAt(i);
  return d === 0;
}

export function ttlMinutes(env: Env) { return Number(env.LEADLENS_SESSION_TTL_MINUTES || 480); }

export async function createSession(db: Db, env: Env, userId: number): Promise<string> {
  const token = randomToken(32);
  const t = now();
  await db.exec("DELETE FROM sessions WHERE expires_at < ?", t.toISOString());
  await db.exec("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    await sha(token), userId, new Date(t.getTime() + ttlMinutes(env) * 60_000).toISOString(), t.toISOString());
  return token;
}

export async function endSession(db: Db, token: string) {
  await db.exec("DELETE FROM sessions WHERE token_hash = ?", await sha(token));
}

export function bearer(req: Request): string | null {
  const h = req.headers.get("Authorization") || "";
  const m = h.match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

export async function currentUser(db: Db, req: Request): Promise<Row> {
  const token = bearer(req);
  if (!token) throw new HttpError(401, "Not authenticated");
  const u = await db.first("users", `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`, await sha(token), now().toISOString());
  if (!u) throw new HttpError(401, "Invalid or expired token");
  if (!u.is_active) throw new HttpError(401, "User inactive or not found");
  return u;  // role is always read from the database
}

export const isAdmin = (u: Row) => u.role === "admin";

export async function requireAdmin(db: Db, req: Request): Promise<Row> {
  const u = await currentUser(db, req);
  if (!isAdmin(u)) throw new HttpError(403, "Admin access required");
  return u;
}

/** SQL fragment restricting leads (alias `l`) to what the user may see. */
export function leadScope(u: Row, alias = "l"): [string, unknown[]] {
  return isAdmin(u) ? ["1=1", []] : [`${alias}.owner_id = ?`, [u.id]];
}

export async function getLeadForUser(db: Db, leadId: number, u: Row): Promise<Row> {
  const [w, a] = leadScope(u);
  const lead = await db.first("leads", `SELECT * FROM leads l WHERE l.id = ? AND ${w}`, leadId, ...a);
  // 404 (not 403) so ISMs cannot probe for other ISMs' lead IDs
  if (!lead) throw new HttpError(404, "Lead not found");
  return lead;
}

const REDACT = new Set(["password", "password_hash", "token", "secret", "credentials", "encrypted_credentials"]);
function clean(d: any): any {
  if (Array.isArray(d)) return d.map(clean);
  if (d && typeof d === "object" && !(d instanceof Date))
    return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, REDACT.has(k.toLowerCase()) ? "[REDACTED]" : clean(v)]));
  return d;
}

export async function audit(db: Db, actorId: number | null, action: string, entity: string, entityId?: unknown,
                            details?: Record<string, unknown>, ip?: string | null) {
  await db.insert("audit_logs", { actor_id: actorId, action, entity, entity_id: entityId == null ? null : String(entityId),
    details: clean(details || {}), ip: ip ?? null });
}
