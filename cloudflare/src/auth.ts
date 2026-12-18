// Passwords (PBKDF2-SHA256 via WebCrypto, same scheme as the earlier pages.dev build so its hashes migrate),
// revocable D1 sessions (only a SHA-256 of the token is stored), permissions and server-side authorisation.
// Every protected route calls currentUser(): status, expiry, idle timeout, MFA policy and read-only rules are
// enforced here, on the server, for every request.
import { Db, Row, now, sha } from "./db";
import { HttpError } from "./http";
import { hmac } from "./iam/crypto";
import { getConfig } from "./config";

export const MIN_PASSWORD_LEN = 12;
const ITER = 100_000;  // Workers caps PBKDF2 at 100k iterations; Argon2id needs more CPU than the free plan allows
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

// ---------------------------------------------------------------- permissions
export const PERMISSIONS = ["view", "create", "edit", "delete", "approve", "export", "manage_users", "manage_roles", "manage_security", "manage_settings"] as const;
export type Perm = typeof PERMISSIONS[number];
export const ADMIN_PERMS: Perm[] = ["manage_users", "manage_roles", "manage_security", "manage_settings"];

/** Effective permissions: role permissions + individual grants. The exclusive Admin (Super Admin) has all. */
export function permsOf(u: Row): Set<string> {
  if (u.role === "admin") return new Set(PERMISSIONS);
  let rp: string[] = [];
  try { rp = typeof u.r_perms === "string" ? JSON.parse(u.r_perms) : (u.r_perms || []); } catch { rp = []; }
  const extra = Array.isArray(u.extra_permissions) ? u.extra_permissions : [];
  return new Set([...rp, ...extra].filter(p => (PERMISSIONS as readonly string[]).includes(p)));
}
export const hasPerm = (u: Row, p: Perm) => permsOf(u).has(p);
export const isPrivileged = (u: Row) => u.role === "admin" || ADMIN_PERMS.some(p => permsOf(u).has(p));
export const roleRank = (u: Row) => u.role === "admin" ? 100 : Number(u.r_rank ?? 0);

/** MFA is mandatory for administrators; the configurable policy can extend it to everyone. */
export function mfaRequired(u: Row, cfg: Row, env: Env): boolean {
  if (env.LEADLENS_TEST_MODE === "1" && cfg.iam_test_skip_mfa) return false;  // local test runs only
  return isPrivileged(u) || cfg.iam_mfa_policy === "all";
}

// ---------------------------------------------------------------- sessions
export const COOKIE = "__Host-ll_session";
export const SESSION_COLS = `u.*, s.sid AS s_sid, s.kind AS s_kind, s.expires_at AS s_expires, s.last_seen_at AS s_seen,
  s.reauth_at AS s_reauth, s.created_at AS s_created, r.permissions AS r_perms, r.rank AS r_rank`;

export function ttlMinutes(env: Env) { return Number(env.LEADLENS_SESSION_TTL_MINUTES || 480); }

export type ReqMeta = { ip: string | null; ua: string; device: string; location: string | null };

export function deviceLabel(ua: string): string {
  const b = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari" : /python-requests|curl/i.test(ua) ? "API client" : "Browser";
  const o = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux" : "Unknown OS";
  return `${b} on ${o}`;
}

export function reqMeta(req: Request, cf?: any): ReqMeta {
  const ua = (req.headers.get("User-Agent") || "").slice(0, 300);
  const loc = cf ? [cf.city, cf.region, cf.country].filter(Boolean).join(", ") : "";
  return { ip: req.headers.get("CF-Connecting-IP"), ua, device: deviceLabel(ua), location: loc || null };
}

export async function createSession(db: Db, env: Env, userId: number, meta?: Partial<ReqMeta>, kind = "full", minutes?: number,
                                    trustedDeviceId?: number | null): Promise<string> {
  const token = randomToken(32);
  const t = now();
  await db.exec("DELETE FROM sessions WHERE expires_at < ?", t.toISOString());
  await db.exec(`INSERT INTO sessions (token_hash, user_id, expires_at, created_at, sid, kind, ip, user_agent, device, location, last_seen_at,
      reauth_at, trusted_device_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    await sha(token), userId, new Date(t.getTime() + (minutes ?? ttlMinutes(env)) * 60_000).toISOString(), t.toISOString(),
    randomToken(12), kind, meta?.ip ?? null, meta?.ua ?? null, meta?.device ?? null, meta?.location ?? null, t.toISOString(),
    kind === "full" ? t.toISOString() : null, trustedDeviceId ?? null);
  return token;
}

export async function endSession(db: Db, token: string) {
  await db.exec("DELETE FROM sessions WHERE token_hash = ?", await sha(token));
}
export async function revokeAllSessions(db: Db, userId: number, exceptSid?: string | null) {
  if (exceptSid) await db.exec("DELETE FROM sessions WHERE user_id = ? AND sid <> ?", userId, exceptSid);
  else await db.exec("DELETE FROM sessions WHERE user_id = ?", userId);
}

export function sessionCookie(token: string, env: Env, maxAgeMin = ttlMinutes(env)) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeMin * 60}`;
}
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

export function bearer(req: Request): string | null {
  const h = req.headers.get("Authorization") || "";
  const m = h.match(/^Bearer\s+(\S+)$/i);
  if (m) return m[1];
  const c = (req.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE.replace(/[-]/g, "\\-")}=([a-f0-9]{64})`));
  return c ? c[1] : null;
}
const viaCookie = (req: Request) => !/^Bearer\s/i.test(req.headers.get("Authorization") || "");

// Paths a signed-in user may still use while the account needs MFA set up or a password change.
const SETUP_PATHS = /^\/api\/(auth\/|account\/(mfa|reauth|me|password)|notifications)/;
// Paths that are not "business data" writes (so read-only users can still manage their own account).
const SELF_PATHS = /^\/api\/(auth|account|notifications)\//;

export async function currentUser(db: Db, req: Request, opt: { allowSetup?: boolean } = {}): Promise<Row> {
  const token = bearer(req);
  if (!token) throw new HttpError(401, "Not authenticated");
  const u = await db.first("users", `SELECT ${SESSION_COLS} FROM sessions s JOIN users u ON u.id = s.user_id
     LEFT JOIN roles r ON r.key = u.iam_role WHERE s.token_hash = ? AND s.expires_at > ? AND s.kind = 'full'`, await sha(token), now().toISOString());
  if (!u) throw new HttpError(401, "Invalid or expired token");
  const env = db.env!;
  const cfg = await getConfig(db);
  const t = now();
  const idleMin = Number(cfg.iam_idle_timeout_minutes || 0);
  const seen = u.s_seen ? new Date(u.s_seen) : null;
  if (idleMin > 0 && seen && t.getTime() - seen.getTime() > idleMin * 60_000) {
    await db.exec("DELETE FROM sessions WHERE sid = ?", u.s_sid); await db.commit();
    throw new HttpError(401, "Session expired after inactivity");
  }
  // Blocked, suspended, deactivated, deleted or expired accounts can never reuse an old session.
  if (!u.is_active || u.status !== "active" || (u.account_expires_at && u.account_expires_at < t)) {
    await revokeAllSessions(db, u.id); await db.commit();
    throw new HttpError(401, "User inactive or not found");
  }
  // CSRF: cookie-authenticated writes must carry the custom header (a cross-site form or fetch cannot add it
  // without a CORS preflight, which this API never allows). SameSite=Strict is the first line.
  if (req.method !== "GET" && req.method !== "HEAD" && viaCookie(req) && req.headers.get("X-LeadLens") !== "1")
    throw new HttpError(403, "Missing anti-forgery header");
  const path = new URL(req.url).pathname;
  if (!SETUP_PATHS.test(path)) {
    if (mfaRequired(u, cfg, env) && !u.mfa_enabled) throw new HttpError(403, "Set up your authenticator app to continue (mfa_setup_required)");
  }
  if (req.method !== "GET" && !SELF_PATHS.test(path) && !path.startsWith("/api/iam/") && !hasPerm(u, "edit") && !hasPerm(u, "create"))
    throw new HttpError(403, "Your role is read-only");
  if (!seen || t.getTime() - seen.getTime() > 5 * 60_000) {  // throttled to save D1 writes
    await db.exec("UPDATE sessions SET last_seen_at = ? WHERE sid = ?", t.toISOString(), u.s_sid);
    await db.exec("UPDATE users SET last_activity_at = ? WHERE id = ?", t.toISOString(), u.id);
  }
  return u;  // role and permissions are always read from the database
}

export const isAdmin = (u: Row) => u.role === "admin";

export async function requireAdmin(db: Db, req: Request): Promise<Row> {
  const u = await currentUser(db, req);
  if (!isAdmin(u)) throw new HttpError(403, "Admin access required");
  return u;
}

export async function requirePerm(db: Db, req: Request, ...perms: Perm[]): Promise<Row> {
  const u = await currentUser(db, req);
  for (const p of perms) if (!hasPerm(u, p)) throw new HttpError(403, "You do not have permission for this action");
  return u;
}

/** Sensitive actions need a fresh password (+ authenticator) confirmation within the last 10 minutes.
 *  Admins are not asked again (owner request, 2026-12-18); their actions are still written to the audit log. */
export function requireRecentAuth(u: Row, minutes = 10) {
  if (isAdmin(u)) return;
  const r = u.s_reauth ? new Date(u.s_reauth).getTime() : 0;
  if (Date.now() - r > minutes * 60_000) throw new HttpError(403, "Please confirm your password to continue (reauth_required)");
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

// Never logged: passwords, OTPs, recovery codes, tokens, secrets.
const REDACT = new Set(["password", "password_hash", "token", "secret", "credentials", "encrypted_credentials", "current_password",
  "new_password", "code", "recovery_code", "secret_enc", "otp", "mfa_token", "access_token"]);
function clean(d: any): any {
  if (Array.isArray(d)) return d.map(clean);
  if (d && typeof d === "object" && !(d instanceof Date))
    return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, REDACT.has(k.toLowerCase()) ? "[REDACTED]" : clean(v)]));
  return d;
}

export type AuditExtra = { target?: number | null; status?: "success" | "failure"; reason?: string | null };

/** Append-only (DB triggers) and HMAC-signed so edits made outside the API are detectable. */
export async function audit(db: Db, actorId: number | null, action: string, entity: string, entityId?: unknown,
                            details?: Record<string, unknown>, ip?: string | null, x: AuditExtra = {}) {
  const at = now();
  const row: Row = { actor_id: actorId, action, entity, entity_id: entityId == null ? null : String(entityId), details: clean(details || {}),
    ip: ip ?? db.meta?.ip ?? null, at, target_user_id: x.target ?? (entity === "user" && /^\d+$/.test(String(entityId ?? "")) ? Number(entityId) : null),
    status: x.status || "success", reason: x.reason ?? null, user_agent: db.meta?.ua ?? null };
  try { row.sig = db.env ? await hmac(db.env, auditPayload(row)) : null; } catch { row.sig = null; }
  await db.insert("audit_logs", row);
}
export const auditPayload = (a: Row) => [a.at instanceof Date ? a.at.toISOString() : a.at, a.actor_id, a.action, a.entity, a.entity_id,
  a.target_user_id, a.status, a.reason, JSON.stringify(a.details ?? {}), a.ip].join("|");
