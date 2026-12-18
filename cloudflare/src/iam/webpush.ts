// Standard Web Push (RFC 8030/8291/8292) with WebCrypto only: VAPID-signed, aes128gcm-encrypted messages to the
// push services that phones and browsers use (Google FCM, Apple, Mozilla, Microsoft). No third-party service or key.
import { Db, now } from "../db";
import { decrypt, encrypt } from "./crypto";

const te = new TextEncoder();
export const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hmac(key: Uint8Array, data: Uint8Array) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

/** Push services this app may call; anything else is refused so a stored endpoint cannot be used to reach other hosts. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
export function endpointAllowed(endpoint: string, env: Env): boolean {
  try {
    const u = new URL(endpoint);
    if (env.LEADLENS_TEST_MODE === "1" && u.protocol === "http:" && u.hostname === "127.0.0.1") return true;  // local test receiver
    return u.protocol === "https:" && PUSH_HOSTS.some(r => r.test(u.hostname));
  } catch { return false; }
}

type Vapid = { publicKey: string; privateJwk: JsonWebKey };
/** The server's VAPID key pair: made once, private half stored encrypted with the app secret. */
export async function vapidKeys(db: Db, env: Env): Promise<Vapid> {
  const row = await db.raw("SELECT value FROM server_keys WHERE name = 'vapid'");
  if (row[0]) return JSON.parse(new TextDecoder().decode(await decrypt(env, row[0].value)));
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const v: Vapid = { publicKey: b64u(new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey) as ArrayBuffer)),
    privateJwk: await crypto.subtle.exportKey("jwk", kp.privateKey) as JsonWebKey };
  await db.exec("INSERT OR IGNORE INTO server_keys (name, value, created_at) VALUES ('vapid', ?, ?)", await encrypt(env, te.encode(JSON.stringify(v))), now().toISOString());
  await db.commit();
  const again = await db.raw("SELECT value FROM server_keys WHERE name = 'vapid'");  // another request may have won the race
  return JSON.parse(new TextDecoder().decode(await decrypt(env, again[0].value)));
}

async function vapidHeader(v: Vapid, endpoint: string, subject: string) {
  const enc = (o: unknown) => b64u(te.encode(JSON.stringify(o)));
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const key = await crypto.subtle.importKey("jwk", v.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(unsigned)));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${v.publicKey}`;
}

/** RFC 8291 aes128gcm body for one subscription. */
export async function encryptPayload(p256dh: string, auth: string, payload: Uint8Array): Promise<Uint8Array> {
  const uaPublic = unb64u(p256dh), authSecret = unb64u(auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as any, eph.privateKey, 256));
  const prkKey = await hmac(authSecret, shared);
  const ikm = await hmac(prkKey, cat(te.encode("WebPush: info\0"), uaPublic, asPublic, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(te.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(te.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(payload, new Uint8Array([2]))));
  const header = new Uint8Array(21); header.set(salt); new DataView(header.buffer).setUint32(16, 4096); header[20] = 65;
  return cat(header, asPublic, ct);
}

/** Sends one message to each of the user's registered devices. Drops devices the push service says are gone. */
export async function pushToUser(db: Db, env: Env, userId: number, message: Record<string, unknown>, subject: string): Promise<number> {
  const devices = await db.raw("SELECT * FROM push_devices WHERE user_id = ?", userId);
  if (!devices.length) return 0;
  const v = await vapidKeys(db, env);
  let sent = 0;
  for (const d of devices) {
    if (!endpointAllowed(d.endpoint, env)) continue;
    try {
      const body = await encryptPayload(d.p256dh, d.auth, te.encode(JSON.stringify(message)));
      const r = await fetch(d.endpoint, { method: "POST", body, headers: { Authorization: await vapidHeader(v, d.endpoint, subject),
        "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "120", Urgency: "high" } });
      if (r.status === 404 || r.status === 410) await db.exec("DELETE FROM push_devices WHERE id = ?", d.id);
      else if (r.ok) { sent++; await db.exec("UPDATE push_devices SET last_used_at = ?, failures = 0 WHERE id = ?", now().toISOString(), d.id); }
      else await db.exec("UPDATE push_devices SET failures = failures + 1 WHERE id = ?", d.id);
    } catch { await db.exec("UPDATE push_devices SET failures = failures + 1 WHERE id = ?", d.id); }
  }
  return sent;
}
