// Thin API client. The token lives in sessionStorage (cleared when the tab closes). No secrets in the frontend.
const KEY = "leadlens_token";

export type User = { id: number; email: string; full_name: string; role: "admin" | "ism"; is_active: boolean;
  sf_user_name: string | null; last_login_at: string | null };

export class ApiError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) { super(message); this.status = status; this.details = details; }
}

export const getToken = () => sessionStorage.getItem(KEY);
export const setToken = (t: string | null) => (t ? sessionStorage.setItem(KEY, t) : sessionStorage.removeItem(KEY));

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const t = getToken();
  if (t) headers.Authorization = `Bearer ${t}`;
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts.body); }
  const res = await fetch(`/api${path}`, { method: opts.method || (body ? "POST" : "GET"), headers, body });
  if (res.status === 401 && path !== "/auth/login") { setToken(null); window.location.assign("/login"); }
  const ct = res.headers.get("content-type") || "";
  const data = ct.includes("json") ? await res.json() : await res.text();
  if (!res.ok) {
    const err = (data as any)?.error;
    const detail = err?.details ? ": " + err.details.map((d: any) => `${d.field} ${d.message}`).join("; ") : "";
    throw new ApiError(res.status, (err?.message || res.statusText) + detail, err?.details);
  }
  return data as T;
}

export async function download(path: string, filename: string) {
  const res = await fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!res.ok) throw new ApiError(res.status, "Download failed");
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

export const fmt = (d?: string | null) => (d ? new Date(d).toLocaleString() : "—");
export const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleDateString() : "—");
export const STAGES: [string, string][] = [["NEW", "New"], ["ATC", "Attempting Contact"], ["IC", "In Conversation"],
  ["OH", "On Hold"], ["INACTIVE", "Inactive"], ["NOT_INTERESTED", "Not Interested"], ["CONVERTED", "Converted"],
  ["REACTIVATED", "Reactivated"], ["AI_REACTIVATED", "AI Reactivated"]];
export const stageLabel = (c: string) => STAGES.find((s) => s[0] === c)?.[1] || c;
