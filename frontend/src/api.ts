// Thin API client. The session is an HttpOnly, Secure, SameSite=Strict cookie that scripts cannot read; every request
// carries the X-LeadLens anti-forgery header. No tokens or secrets are kept in the frontend (demo build excepted).
const KEY = "leadlens_token";
export const DEMO = import.meta.env.VITE_DEMO === "1";
// Demo code (snapshot + in-browser import) is loaded only in the demo build.
export const demo = () => import("./demo/mockApi");

export type User = { id: number; email: string; full_name: string; role: "admin" | "ism"; is_active: boolean;
  sf_user_name: string | null; last_login_at: string | null; must_change_password?: boolean; user_code?: string; first_name?: string | null;
  last_name?: string | null; mobile?: string | null; country?: string | null; iam_role?: string; permissions?: string[]; status?: string;
  mfa_enabled?: boolean; mfa_required?: boolean; email_verified?: boolean; pending_email?: string | null; has_avatar?: boolean;
  profile_completion?: number; created_at?: string | null; prefs?: Record<string, boolean> };
export const can = (u: User | null | undefined, p: string) => !!u && (u.role === "admin" || !!u.permissions?.includes(p));
export const PUBLIC_PATHS = ["/login", "/register", "/verify-email", "/forgot-password", "/reset-password"];

export class ApiError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) { super(message); this.status = status; this.details = details; }
}

let memToken: string | null = null;  // demo build only
export const getToken = () => memToken;
export const setToken = (t: string | null) => { memToken = t; try { sessionStorage.removeItem(KEY); } catch { /* old builds kept it here */ } };

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  if (DEMO) {
    const { demoApi, DemoError } = await demo();
    try { return await demoApi(path, opts.method || (opts.body !== undefined || opts.form ? "POST" : "GET"), opts.body, opts.form); }
    catch (e: any) { throw new ApiError(e instanceof DemoError ? e.status : 400, e.message); }
  }
  const headers: Record<string, string> = { "X-LeadLens": "1" };
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts.body); }
  const res = await fetch(`/api${path}`, { method: opts.method || (body ? "POST" : "GET"), headers, body, credentials: "same-origin" });
  if (res.status === 401 && !path.startsWith("/auth/") && !PUBLIC_PATHS.includes(window.location.pathname)) { window.location.assign("/login"); }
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
  if (DEMO) { const text = (await demo()).demoDownloadText(path); window.dispatchEvent(new CustomEvent("demo-text", { detail: { title: filename, text } })); return; }
  const res = await fetch(`/api${path}`, { headers: { "X-LeadLens": "1" }, credentials: "same-origin" });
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
