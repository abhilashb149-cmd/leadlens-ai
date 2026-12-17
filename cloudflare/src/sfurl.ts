// Salesforce record URL normalisation (mirror of backend/app/services/sf_url.py).
// Standardisation only: never fetches the URL, grants no access, never infers object type.
const ID_RE = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;
const PATH_RE = /^\/lightning\/r\/(?:([A-Za-z][A-Za-z0-9_]{0,79})\/)?([A-Za-z0-9]{15}|[A-Za-z0-9]{18})\/view\/?$/;
const SUFFIX = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(force\.com|salesforce\.com)$/;

export class SalesforceUrlError extends Error {}

function checksum(id15: string) {
  let out = "";
  for (let i = 0; i < 3; i++) {
    const chunk = id15.slice(i * 5, i * 5 + 5);
    let bits = 0;
    for (let j = 0; j < chunk.length; j++) if (chunk[j] >= "A" && chunk[j] <= "Z") bits |= 1 << j;
    out += SUFFIX[bits];
  }
  return out;
}

export function validateRecordId(id: string): string {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new SalesforceUrlError("Salesforce record ID must be 15 or 18 alphanumeric characters");
  if (id.length === 15) return id + checksum(id);
  if (id.slice(15).toUpperCase() !== checksum(id.slice(0, 15))) throw new SalesforceUrlError("Invalid 18-character Salesforce ID (checksum mismatch)");
  return id.slice(0, 15) + id.slice(15).toUpperCase();
}

export function validateHost(host: string): string {
  const h = (host || "").trim().toLowerCase();
  if (!HOST_RE.test(h)) throw new SalesforceUrlError("Configured Salesforce host must be a *.force.com or *.salesforce.com hostname");
  return h;
}

export type NormalisedRecord = { record_id: string; record_key: string; original_url: string | null; normalized_url: string };
export const buildUrl = (host: string, id: string) => `https://${validateHost(host)}/lightning/r/${id}/view`;

export function normalise(value: unknown, allowedHost: string): NormalisedRecord {
  if (value === null || value === undefined) throw new SalesforceUrlError("Empty Salesforce URL");
  const raw = String(value).trim();
  if (!raw) throw new SalesforceUrlError("Empty Salesforce URL");
  if (raw.length > 2048 || [...raw].some(c => c.charCodeAt(0) < 32)) throw new SalesforceUrlError("Unsafe URL");
  const host = validateHost(allowedHost);
  if (ID_RE.test(raw)) return { record_id: raw, record_key: validateRecordId(raw), original_url: null, normalized_url: buildUrl(host, raw) };
  const m0 = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/);
  if (!m0) {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) && !/^https:/i.test(raw)) throw new SalesforceUrlError("Only https Salesforce URLs are accepted");
    throw new SalesforceUrlError("Only https Salesforce URLs are accepted");
  }
  if (m0[1].toLowerCase() !== "https") throw new SalesforceUrlError("Only https Salesforce URLs are accepted");
  const authority = m0[2];
  if (authority.includes("@")) throw new SalesforceUrlError("URLs with credentials or ports are rejected");
  const hp = authority.match(/^(\[[^\]]*\]|[^:]*)(?::(.*))?$/)!;
  if (hp[2] !== undefined) {
    if (!/^\d*$/.test(hp[2])) throw new SalesforceUrlError("Malformed URL");
    if (hp[2] !== "") throw new SalesforceUrlError("URLs with credentials or ports are rejected");
  }
  if (hp[1].toLowerCase() !== host) throw new SalesforceUrlError(`Host not allowed; only ${host} is accepted`);
  const m = m0[3].match(PATH_RE);
  if (!m) throw new SalesforceUrlError("Not a Lightning record URL (/lightning/r/{id}/view)");
  const rid = m[2];
  return { record_id: rid, record_key: validateRecordId(rid), original_url: raw, normalized_url: buildUrl(host, rid) };
}
