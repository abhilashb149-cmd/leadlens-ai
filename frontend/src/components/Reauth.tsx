import { FormEvent, useRef, useState } from "react";
import { api } from "../api";

/** Wraps sensitive actions: if the server answers "reauth_required", asks for the password (+ code) and retries once. */
export function useReauth(mfa: boolean) {
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState(""); const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const pending = useRef<{ fn: () => Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void } | null>(null);
  async function guard<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); }
    catch (e: any) {
      if (!/reauth_required/.test(e?.message || "")) throw e;
      return new Promise<T>((resolve, reject) => { pending.current = { fn, resolve: resolve as any, reject }; setErr(null); setPw(""); setCode(""); setOpen(true); });
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(null);
    try {
      await api("/account/reauth", { body: { password: pw, code: mfa ? code : undefined } });
      setOpen(false);
      const p = pending.current!; pending.current = null;
      p.fn().then(p.resolve, p.reject);
    } catch (e: any) { setErr(e.message); }
  }
  const cancel = () => { setOpen(false); pending.current?.reject(new Error("Cancelled")); pending.current = null; };
  const view = open ? <div className="modalbg" onClick={cancel}><form className="card modal" style={{ maxWidth: 380 }} onClick={(e) => e.stopPropagation()} onSubmit={submit}>
    <h3>Confirm it's you</h3>
    <p className="small muted">This is a sensitive action. Enter your password{mfa ? " and a code from your authenticator app" : ""}.</p>
    <label>Password</label><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" required autoFocus />
    {mfa && <><label>6-digit code</label><input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoComplete="one-time-code" required /></>}
    {err && <div className="alert bad">{err}</div>}
    <div className="row" style={{ marginTop: 10 }}><button>Confirm</button><button type="button" className="secondary" onClick={cancel}>Cancel</button></div>
  </form></div> : null;
  return { guard, view };
}

/** Small modal asking for a reason (and optional extra fields) before an admin action. */
export function useConfirm() {
  const [st, setSt] = useState<{ title: string; danger?: boolean; extra?: { key: string; label: string; type?: string }[]; resolve: (v: Record<string, any> | null) => void } | null>(null);
  const [vals, setVals] = useState<Record<string, any>>({});
  const ask = (title: string, o: { danger?: boolean; extra?: { key: string; label: string; type?: string }[] } = {}) =>
    new Promise<Record<string, any> | null>((resolve) => { setVals({ reason: "" }); setSt({ title, ...o, resolve }); });
  const close = (v: Record<string, any> | null) => { st?.resolve(v); setSt(null); };
  const view = st ? <div className="modalbg" onClick={() => close(null)}><form className="card modal" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}
    onSubmit={(e) => { e.preventDefault(); close(vals); }}>
    <h3>{st.title}</h3>
    {st.extra?.map((f) => f.type === "checkbox"
      ? <label key={f.key} className="row small" style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: "auto" }} checked={!!vals[f.key]} onChange={(e) => setVals({ ...vals, [f.key]: e.target.checked })} /> {f.label}</label>
      : <div key={f.key}><label>{f.label}</label><input type={f.type || "text"} value={vals[f.key] || ""} onChange={(e) => setVals({ ...vals, [f.key]: e.target.value })} /></div>)}
    <label>Reason (recorded in the audit log)</label>
    <textarea value={vals.reason} onChange={(e) => setVals({ ...vals, reason: e.target.value })} required minLength={3} maxLength={500} autoFocus style={{ minHeight: 70 }} />
    <div className="row" style={{ marginTop: 10 }}><button className={st.danger ? "danger" : undefined} disabled={(vals.reason || "").trim().length < 3}>Confirm</button>
      <button type="button" className="secondary" onClick={() => close(null)}>Cancel</button></div>
  </form></div> : null;
  return { ask, view };
}
