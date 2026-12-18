import { FormEvent, useState } from "react";
import { api } from "../api";

/** Change your own password. Shown on its own after sign-in when the Admin issued a temporary password. */
export default function ChangePassword({ forced, onDone }: { forced?: boolean; onDone: () => void }) {
  const [cur, setCur] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(null);
    if (pw !== pw2) { setErr("The two new passwords don't match"); return; }
    if (pw.length < 10) { setErr("Use at least 10 characters"); return; }
    setBusy(true);
    try { await api("/auth/change-password", { body: { current_password: cur, new_password: pw } }); setOk(true); onDone(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  return (
    <div className={forced ? "login card" : "card"} style={forced ? undefined : { maxWidth: 420 }}>
      <h2>{forced ? "Choose your own password" : "Change password"}</h2>
      {forced && <p className="muted">You signed in with a temporary password. Pick a new one (at least 10 characters) to continue.</p>}
      <form onSubmit={submit}>
        <label>{forced ? "Temporary password" : "Current password"}</label><input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" required />
        <label>New password</label><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" required />
        <label>New password again</label><input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" required />
        {err && <div className="alert bad">{err}</div>}
        {ok && !forced && <div className="alert ok">Password changed</div>}
        <p><button disabled={busy}>{busy ? "Saving…" : "Save password"}</button></p>
      </form>
    </div>
  );
}
