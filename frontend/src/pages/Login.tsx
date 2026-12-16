import { FormEvent, useState } from "react";
import { api, setToken, User } from "../api";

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
