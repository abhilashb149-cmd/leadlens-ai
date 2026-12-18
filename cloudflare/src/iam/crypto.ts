// IAM cryptography on WebCrypto only (no libraries): TOTP (RFC 6238, SHA-1, 6 digits, 30 s), AES-256-GCM for
// TOTP secrets at rest, HMAC-SHA256 signatures for audit rows, random tokens and recovery codes.
// Key material comes from the LEADLENS_SECRET_KEY Pages secret (never in code or in the frontend).
import { HttpError } from "../http";

const enc = new TextEncoder();
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const toHex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export function randomBytes(n: number) { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; }

export function base32(bytes: Uint8Array): string {
  let bits = 0, val = 0, out = "";
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
export function unbase32(s: string): Uint8Array {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, val = 0; const out: number[] = [];
  for (const c of clean) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}

export async function hotp(secret: Uint8Array, counter: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new ArrayBuffer(8); const v = new DataView(msg);
  v.setUint32(0, Math.floor(counter / 2 ** 32)); v.setUint32(4, counter >>> 0);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const o = h[19] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}

export const totpStep = (t = Date.now()) => Math.floor(t / 1000 / 30);

/** Returns the matching time step (±1 step for clock drift) or null. Callers reject steps <= last used (replay). */
export async function verifyTotp(secret: Uint8Array, code: string, lastStep = 0, t = Date.now()): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const s = totpStep(t);
  for (const st of [s, s - 1, s + 1]) if (st > lastStep && timingSafeEq(await hotp(secret, st), code)) return st;
  return null;
}

export function timingSafeEq(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function secretKey(env: Env): string {
  const k = env.LEADLENS_SECRET_KEY || (env.LEADLENS_TEST_MODE === "1" ? "test-only-key-not-for-production-use-0000" : "");
  if (k.length < 32) throw new HttpError(503, "Security key is not configured on the server");
  return k;
}
const keyCache = new Map<string, CryptoKey>();
async function derived(env: Env, purpose: "aes" | "hmac"): Promise<CryptoKey> {
  const raw = secretKey(env); const ck = purpose + raw;
  if (keyCache.has(ck)) return keyCache.get(ck)!;
  const base = await crypto.subtle.importKey("raw", enc.encode(raw), "HKDF", false, ["deriveKey"]);
  const k = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode("leadlens-" + purpose) }, base,
    purpose === "aes" ? { name: "AES-GCM", length: 256 } : { name: "HMAC", hash: "SHA-256", length: 256 }, false,
    purpose === "aes" ? ["encrypt", "decrypt"] : ["sign"]);
  keyCache.set(ck, k);
  return k;
}

export async function encrypt(env: Env, data: Uint8Array): Promise<string> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await derived(env, "aes"), data));
  return `v1.${b64(iv)}.${b64(ct)}`;
}
export async function decrypt(env: Env, s: string): Promise<Uint8Array> {
  const [v, iv, ct] = s.split(".");
  if (v !== "v1") throw new Error("unknown ciphertext version");
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await derived(env, "aes"), unb64(ct)));
}
export async function hmac(env: Env, msg: string): Promise<string> {
  return toHex(await crypto.subtle.sign("HMAC", await derived(env, "hmac"), enc.encode(msg)));
}

/** 10 recovery codes like "k7qm-3xpt-9wce" (60 bits each, unambiguous alphabet). */
export function newRecoveryCodes(n = 10): string[] {
  const al = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: n }, () => { const b = randomBytes(12); const s = [...b].map(x => al[x % al.length]).join(""); return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`; });
}
export const normRecovery = (c: string) => c.toLowerCase().replace(/[^a-z0-9]/g, "");

export async function sha1Hex(s: string) { return toHex(await crypto.subtle.digest("SHA-1", enc.encode(s))).toUpperCase(); }
