import { FormEvent, useState } from "react";
import { api, DEMO, demo as demoMod, setToken, User } from "../api";

export default function Login({ onLogin }: { onLogin: (u: User) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr(null);
    try {
      const r = await api<{ access_token: string; user: User }>("/auth/login", { body: { email, password } });
      setToken(r.access_token); onLogin(r.user);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  async function demo(r: "admin" | "asha" | "ben") {
    const m = await demoMod(); m.setDemoRole(r); setToken("demo"); onLogin(await m.demoApi("/auth/me", "GET"));
  }
  if (DEMO) return (
    <div className="login card">
      <div className="brand">LeadLens<span style={{ color: "#3b5bdb" }}>.AI</span></div>
      <p className="muted">See Every Lead. Understand Every Conversation. Improve Every Conversion.</p>
      <div className="alert warn small">Interactive demo with synthetic sample data. Pick a role to explore; each role sees exactly what the real server would return for it.</div>
      <div className="demo-roles">
        <button onClick={() => demo("admin")}><b>Admin</b><div className="small">All leads, Data Control Centre, users, settings, audit</div></button>
        <button className="secondary" onClick={() => demo("asha")}><b>ISM: Asha Rao</b><div className="small muted">Only Asha's assigned leads</div></button>
        <button className="secondary" onClick={() => demo("ben")}><b>ISM: Ben Joy</b><div className="small muted">Only Ben's assigned leads</div></button>
      </div>
    </div>
  );
  return (
    <div className="login card">
      <div className="brand">LeadLens<span style={{ color: "#3b5bdb" }}>.AI</span></div>
      <p className="muted">See Every Lead. Understand Every Conversation. Improve Every Conversion.</p>
      <form onSubmit={submit}>
        <label>Email</label><input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        <label>Password</label><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        {err && <div className="alert bad">{err}</div>}
        <p><button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button></p>
      </form>
    </div>
  );
}
