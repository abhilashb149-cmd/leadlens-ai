// Public identity screens: sign in (password → authenticator code or first-time setup), sign up, email verification,
// forgot / reset password (also used for invitations). Errors from the server are already generic and safe to show.
import { FormEvent, ReactNode, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import QRCode from "qrcode";
import { api, DEMO, demo as demoMod, setToken, User } from "../api";

type AuthCfg = { registration_open: boolean; requires_approval: boolean; captcha_site_key: string | null; min_password_length: number };
function useAuthCfg() {
  const [c, setC] = useState<AuthCfg | null>(null);
  useEffect(() => { if (!DEMO) api<AuthCfg>("/auth/config").then(setC).catch(() => {}); }, []);
  return c;
}

/** Cloudflare Turnstile (free CAPTCHA), rendered only when the server has it configured. */
function Captcha({ siteKey, onToken }: { siteKey: string | null | undefined; onToken: (t: string) => void }) {
  const [id] = useState(() => "ts" + Math.random().toString(36).slice(2));
  useEffect(() => {
    if (!siteKey) return;
    const w = window as any;
    const render = () => w.turnstile?.render("#" + id, { sitekey: siteKey, callback: onToken });
    if (w.turnstile) { render(); return; }
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js"; s.async = true; s.onload = render;
    document.head.appendChild(s);
  }, [siteKey]);  // eslint-disable-line react-hooks/exhaustive-deps
  return siteKey ? <div id={id} style={{ margin: "8px 0" }} /> : null;
}

export function AuthShell({ title, sub, children, wide }: { title: string; sub?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className="login card" style={wide ? { maxWidth: 520 } : undefined}>
      <div className="brand">LeadLens<span style={{ color: "var(--brand)" }}>.AI</span></div>
      <h2 style={{ margin: "10px 0 4px" }}>{title}</h2>
      {sub && <p className="muted small">{sub}</p>}
      {children}
    </div>
  );
}

export function strength(pw: string) {
  let s = 0;
  if (pw.length >= 12) s++; if (pw.length >= 16) s++; if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) s++; if (/\d/.test(pw)) s++; if (/[^\w]|\s/.test(pw)) s++;
  return pw.length < 12 ? { label: `${12 - pw.length} more character${pw.length === 11 ? "" : "s"}`, tone: "bad" } : s >= 4 ? { label: "Strong", tone: "ok" } : { label: "OK", tone: "warn" };
}
export function PasswordFields({ pw, setPw, pw2, setPw2, label = "Password" }: { pw: string; setPw: (s: string) => void; pw2: string; setPw2: (s: string) => void; label?: string }) {
  const [show, setShow] = useState(false);
  const st = strength(pw);
  return <>
    <label>{label} <span className="muted small">(12+ characters; a passphrase works well)</span></label>
    <input type={show ? "text" : "password"} value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" required maxLength={200} />
    {pw && <div className="small"><span className={`badge ${st.tone}`}>{st.label}</span></div>}
    <label>Confirm {label.toLowerCase()}</label>
    <input type={show ? "text" : "password"} value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" required maxLength={200} />
    {pw2 && pw !== pw2 && <div className="small" style={{ color: "var(--bad)" }}>Passwords don't match</div>}
    <label className="row small" style={{ fontWeight: 400 }}><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} style={{ width: "auto" }} /> Show passwords</label>
  </>;
}

export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = `LeadLens recovery codes (each works once)\n\n${codes.join("\n")}\n`;
  const download = () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" })); a.download = "leadlens-recovery-codes.txt"; a.click(); };
  return <div>
    <div className="alert warn small">Save these recovery codes somewhere safe. Each one signs you in once if you lose your phone. They will not be shown again.</div>
    <pre className="json" style={{ columns: 2, fontSize: 15 }}>{codes.join("\n")}</pre>
    <div className="row"><button className="secondary" type="button" onClick={() => navigator.clipboard?.writeText(text)}>Copy</button>
      <button className="secondary" type="button" onClick={download}>Download</button></div>
    <label className="row small" style={{ fontWeight: 400, marginTop: 10 }}><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} style={{ width: "auto" }} /> I have saved my recovery codes</label>
    <p><button disabled={!saved} onClick={onDone}>Continue</button></p>
  </div>;
}

/** Authenticator setup: QR code + manual key, then a 6-digit code to confirm. */
export function MfaEnroll({ start, confirm, onCodes }: { start: () => Promise<{ secret: string; otpauth_uri: string }>; confirm: (code: string) => Promise<{ recovery_codes: string[] }>; onCodes: (c: string[]) => void }) {
  const [s, setS] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [qr, setQr] = useState("");
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { start().then(async (x) => { setS(x); setQr(await QRCode.toDataURL(x.otpauth_uri, { margin: 1, width: 200 })); }).catch((e) => setErr(e.message)); }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErr(null);
    try { onCodes((await confirm(code)).recovery_codes); } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  return <form onSubmit={submit}>
    <ol className="small" style={{ paddingLeft: 18 }}>
      <li>Open Google Authenticator, Microsoft Authenticator or another authenticator app.</li>
      <li>Scan this QR code (or type the key).</li>
      <li>Enter the 6-digit code the app shows.</li>
    </ol>
    {qr ? <img src={qr} alt="QR code for your authenticator app" width={200} height={200} style={{ display: "block", margin: "8px auto", background: "#fff", padding: 6, borderRadius: 8 }} /> : <div className="muted">Preparing…</div>}
    {s && <p className="small muted" style={{ textAlign: "center" }}>Key: <code style={{ userSelect: "all", wordBreak: "break-all" }}>{s.secret.match(/.{1,4}/g)?.join(" ")}</code></p>}
    <label>6-digit code</label>
    <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} required autoFocus />
    {err && <div className="alert bad">{err}</div>}
    <p><button disabled={busy || code.length !== 6}>{busy ? "Checking…" : "Turn on two-step sign-in"}</button></p>
  </form>;
}

type Step = { kind: "password" } | { kind: "mfa"; token: string; canRemember: boolean } | { kind: "enroll"; token: string } | { kind: "codes"; codes: string[]; user: User };

export default function Login({ onLogin }: { onLogin: (u: User) => void }) {
  const cfg = useAuthCfg();
  const [step, setStep] = useState<Step>({ kind: "password" });
  const [identifier, setId] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [remember, setRemember] = useState(false);
  const [captcha, setCaptcha] = useState("");
  const [needCaptcha, setNeedCaptcha] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Two-step sign-in starts with an approval request on the person's other signed-in device; the code is the fallback.
  const [appr, setAppr] = useState<{ state: "sending" | "waiting" | "expired" | "denied" | "none" | "code"; until?: number }>({ state: "sending" });
  const [tick, setTick] = useState(0);
  async function go(fn: () => Promise<void>) {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e: any) { if (/captcha_required/.test(e.message)) setNeedCaptcha(true); setErr(e.message.replace(/\s*\(\w+\)$/, "")); } finally { setBusy(false); }
  }
  async function askApproval(token: string) {
    setErr(null); setAppr({ state: "sending" });
    try {
      const r = await api<any>("/auth/mfa/approval/request", { body: { mfa_token: token } });
      setAppr(r.available ? { state: "waiting", until: Date.now() + r.seconds * 1000 } : { state: "none" });
    } catch (e: any) { setErr(e.message.replace(/\s*\(\w+\)$/, "")); setAppr({ state: "code" }); }
  }
  useEffect(() => { if (step.kind === "mfa") askApproval(step.token); }, [step.kind === "mfa" ? step.token : ""]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (step.kind !== "mfa" || appr.state !== "waiting") return;
    const t = setInterval(async () => {
      setTick((x) => x + 1);
      try {
        const r = await api<any>("/auth/mfa/approval/status", { body: { mfa_token: step.token, remember_device: remember } });
        if (r.user) { clearInterval(t); onLogin(r.user); return; }
        if (r.status === "denied") setAppr({ state: "denied" });
        else if (r.status === "expired" || (appr.until && Date.now() > appr.until + 1500)) setAppr({ state: "expired" });
      } catch (e: any) { clearInterval(t); setErr(e.message.replace(/\s*\(\w+\)$/, "")); setAppr({ state: "code" }); }
    }, 2000);
    return () => clearInterval(t);
  }, [step, appr.state, appr.until, remember]);  // eslint-disable-line react-hooks/exhaustive-deps
  const submitPassword = (e: FormEvent) => { e.preventDefault(); go(async () => {
    const r = await api<any>("/auth/login", { body: { identifier, password, captcha: captcha || undefined } });
    setPassword("");
    if (r.mfa_required) setStep({ kind: "mfa", token: r.mfa_token, canRemember: r.can_remember_device });
    else if (r.mfa_setup_required) setStep({ kind: "enroll", token: r.mfa_token });
    else onLogin(r.user);
  }); };
  const submitCode = (e: FormEvent) => { e.preventDefault(); if (step.kind !== "mfa") return; go(async () => {
    const r = await api<any>("/auth/mfa/verify", { body: { mfa_token: step.token, remember_device: remember, ...(useRecovery ? { recovery_code: code } : { code }) } });
    onLogin(r.user);
  }); };
  async function demo(r: "admin" | "asha" | "ben") { const m = await demoMod(); m.setDemoRole(r); setToken("demo"); onLogin(await m.demoApi("/auth/me", "GET")); }
  if (DEMO) return (
    <AuthShell title="Interactive demo" sub="See Every Lead. Understand Every Conversation. Improve Every Conversion.">
      <div className="alert warn small">Synthetic sample data. Pick a role to explore.</div>
      <div className="demo-roles">
        <button onClick={() => demo("admin")}><b>Admin</b><div className="small">All leads, Data Control Centre, users, settings, audit</div></button>
        <button className="secondary" onClick={() => demo("asha")}><b>ISM: Asha Rao</b><div className="small muted">Only Asha's assigned leads</div></button>
        <button className="secondary" onClick={() => demo("ben")}><b>ISM: Ben Joy</b><div className="small muted">Only Ben's assigned leads</div></button>
      </div>
    </AuthShell>
  );
  if (step.kind === "codes") return <AuthShell title="Your recovery codes" wide><RecoveryCodes codes={step.codes} onDone={() => onLogin(step.user)} /></AuthShell>;
  if (step.kind === "enroll") return (
    <AuthShell title="Set up two-step sign-in" sub="Your account needs an authenticator app. This takes about a minute." wide>
      <MfaEnroll start={() => api("/auth/mfa/enroll/start", { body: { mfa_token: step.token } })}
        confirm={async (c) => { const r = await api<any>("/auth/mfa/enroll/confirm", { body: { mfa_token: step.token, code: c } }); setStep({ kind: "codes", codes: r.recovery_codes, user: r.user }); return r; }}
        onCodes={() => {}} />
      <p className="small"><button className="link" onClick={() => setStep({ kind: "password" })}>Cancel</button></p>
    </AuthShell>
  );
  if (step.kind === "mfa" && appr.state !== "code" && appr.state !== "none" && !useRecovery) {
    const left = appr.until ? Math.max(0, Math.ceil((appr.until - Date.now()) / 1000)) : 0;
    void tick;
    return (
      <AuthShell title="Approve this sign-in" sub="We sent a notification to your phone and to LeadLens on your other signed-in devices.">
        {(appr.state === "sending" || appr.state === "waiting") && <>
          <div className="approval-wait"><span className="pulse" /> <b>Waiting for your approval</b>{appr.state === "waiting" && <span className="muted"> · {left}s</span>}</div>
          <p className="small muted">Tap <b>Approve</b> on the notification. No notification? Use your authenticator code below.</p>
        </>}
        {appr.state === "expired" && <div className="alert warn">The request timed out before it was approved.</div>}
        {appr.state === "denied" && <div className="alert bad">The sign-in was denied on your other device.</div>}
        {step.canRemember && <label className="row small" style={{ fontWeight: 400 }}><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} style={{ width: "auto" }} /> Remember this device for 30 days</label>}
        {err && <div className="alert bad">{err}</div>}
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {(appr.state === "expired" || appr.state === "denied") && <button onClick={() => askApproval(step.token)}>Resend approval request</button>}
          <button className="secondary" onClick={() => { setAppr({ state: "code" }); setErr(null); }}>Enter authenticator code</button>
        </div>
        <p className="small"><button className="link" onClick={() => setStep({ kind: "password" })}>Cancel</button></p>
      </AuthShell>
    );
  }
  if (step.kind === "mfa") return (
    <AuthShell title="Enter your code" sub={useRecovery ? "Type one of your saved recovery codes." : "Open your authenticator app and type the 6-digit code for LeadLens."}>
      <form onSubmit={submitCode}>
        {useRecovery
          ? <><label>Recovery code</label><input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" placeholder="xxxx-xxxx-xxxx" required autoFocus /></>
          : <><label>6-digit code</label><input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} required autoFocus /></>}
        {step.canRemember && <label className="row small" style={{ fontWeight: 400 }}><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} style={{ width: "auto" }} /> Remember this device for 30 days</label>}
        {appr.state === "none" && <div className="alert small">No phone is set up for approvals yet, so enter the code from your authenticator app. After you sign in, turn on approvals in My Account → Security on your phone.</div>}
        {err && <div className="alert bad">{err}</div>}
        {info && <div className="alert ok">{info}</div>}
        <p><button disabled={busy}>{busy ? "Checking…" : "Verify"}</button></p>
      </form>
      {appr.state === "code" && <p className="small"><button className="link" onClick={() => askApproval(step.token)}>Send an approval request instead</button></p>}
      <div className="small row" style={{ justifyContent: "space-between" }}>
        <button className="link" onClick={() => { setUseRecovery(!useRecovery); setCode(""); setErr(null); }}>{useRecovery ? "Use authenticator code" : "Use a recovery code"}</button>
        <button className="link" onClick={() => go(async () => { const r = await api<any>("/auth/mfa/recovery-request", { body: { mfa_token: step.token } }); setInfo(r.message); })}>Lost your phone and codes?</button>
      </div>
    </AuthShell>
  );
  return (
    <AuthShell title="Sign in" sub="See Every Lead. Understand Every Conversation. Improve Every Conversion.">
      <form onSubmit={submitPassword}>
        <label>Email or User ID</label><input value={identifier} onChange={(e) => setId(e.target.value)} autoComplete="username" required maxLength={254} autoFocus />
        <label>Password</label><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required maxLength={200} />
        {needCaptcha && <Captcha siteKey={cfg?.captcha_site_key} onToken={setCaptcha} />}
        {err && <div className="alert bad">{err}</div>}
        <p><button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button></p>
      </form>
      <div className="small row" style={{ justifyContent: "space-between" }}>
        <Link to="/forgot-password">Forgot password?</Link>
        {cfg?.registration_open && <Link to="/register">Create an account</Link>}
      </div>
    </AuthShell>
  );
}

export function Register() {
  const cfg = useAuthCfg();
  const [f, setF] = useState({ name: "", email: "", designation: "", mobile: "" });
  const [pw, setPw] = useState(""); const [pw2, setPw2] = useState("");
  const [terms, setTerms] = useState(false); const [privacy, setPrivacy] = useState(false);
  const [captcha, setCaptcha] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(null);
    if (pw !== pw2) { setErr("Passwords don't match"); return; }
    setBusy(true);
    try {
      const r = await api<any>("/auth/register", { body: { ...f, name: f.name.trim(), mobile: f.mobile.trim() || null, password: pw, confirm_password: pw2,
        accept_terms: terms, accept_privacy: privacy, captcha: captcha || undefined } });
      setDone(r.message);
    } catch (e: any) { setErr(e.message.replace(/\s*\(\w+\)$/, "")); } finally { setBusy(false); }
  }
  if (done) return <AuthShell title="Check your email" sub={done}><p className="small">Didn't get it? Look in spam, or <ResendLink email={f.email} />.</p><Link to="/login">Back to sign in</Link></AuthShell>;
  if (cfg && !cfg.registration_open) return <AuthShell title="Sign-up is closed" sub="Ask your LeadLens administrator for an invitation."><Link to="/login">Back to sign in</Link></AuthShell>;
  const set = (k: keyof typeof f) => (e: any) => setF({ ...f, [k]: e.target.value });
  return (
    <AuthShell title="Create your account" sub={cfg?.requires_approval ? "After you verify your email, an administrator approves your account." : undefined} wide>
      <form onSubmit={submit}>
        <label>Name</label><input value={f.name} onChange={set("name")} autoComplete="name" required maxLength={160} placeholder="First and last name" />
        <div className="form" style={{ gridTemplateColumns: "1fr 1fr" }}>
          <div><label>Phone <span className="muted small">(optional)</span></label><input type="tel" value={f.mobile} onChange={set("mobile")} autoComplete="tel" maxLength={20} /></div>
          <div><label>Designation</label><input value={f.designation} onChange={set("designation")} autoComplete="organization-title" required maxLength={100} placeholder="e.g. Inside Sales Manager" /></div>
        </div>
        <label>Work email</label><input type="email" value={f.email} onChange={set("email")} autoComplete="email" required maxLength={254} placeholder="name@simplilearn.net" />
        <div className="small muted" style={{ marginTop: -6, marginBottom: 8 }}>Only @simplilearn.net and @simplilearn.com emails can sign up.</div>
        <PasswordFields pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        <label className="row small" style={{ fontWeight: 400 }}><input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} style={{ width: "auto" }} required /> I accept the <a href="/terms.html" target="_blank" rel="noopener">Terms and Conditions</a></label>
        <label className="row small" style={{ fontWeight: 400 }}><input type="checkbox" checked={privacy} onChange={(e) => setPrivacy(e.target.checked)} style={{ width: "auto" }} required /> I accept the <a href="/privacy.html" target="_blank" rel="noopener">Privacy Policy</a></label>
        <Captcha siteKey={cfg?.captcha_site_key} onToken={setCaptcha} />
        {err && <div className="alert bad">{err}</div>}
        <p><button disabled={busy || !terms || !privacy}>{busy ? "Creating…" : "Create account"}</button></p>
      </form>
      <p className="small">Already have an account? <Link to="/login">Sign in</Link></p>
    </AuthShell>
  );
}

function ResendLink({ email }: { email: string }) {
  const [msg, setMsg] = useState<string | null>(null);
  return msg ? <span>{msg}</span> : <button className="link" onClick={() => api<any>("/auth/resend-verification", { body: { email } }).then((r) => setMsg(r.message)).catch((e) => setMsg(e.message))}>send it again</button>;
}

export function VerifyEmail() {
  const [q] = useSearchParams();
  const [state, setState] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    api<any>("/auth/verify-email", { body: { token: q.get("token") } }).then((r) => setState({ ok: true, text: r.message })).catch((e) => setState({ ok: false, text: e.message }));
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  return <AuthShell title="Email verification">
    {!state ? <p className="muted">Checking your link…</p> : <div className={`alert ${state.ok ? "ok" : "bad"}`}>{state.text}</div>}
    <Link to="/login">Go to sign in</Link>
  </AuthShell>;
}

export function ForgotPassword() {
  const cfg = useAuthCfg();
  const [email, setEmail] = useState("");
  const [captcha, setCaptcha] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true);
    try { const r = await api<any>("/auth/forgot-password", { body: { email, captcha: captcha || undefined } }); setMsg({ ok: true, text: r.message }); }
    catch (e: any) { setMsg({ ok: false, text: e.message.replace(/\s*\(\w+\)$/, "") }); } finally { setBusy(false); }
  }
  return <AuthShell title="Forgot your password?" sub="We'll email you a link to choose a new one. It expires in 30 minutes.">
    {msg?.ok ? <div className="alert ok">{msg.text}</div> : <form onSubmit={submit}>
      <label>Email</label><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required />
      <Captcha siteKey={cfg?.captcha_site_key} onToken={setCaptcha} />
      {msg && <div className="alert bad">{msg.text}</div>}
      <p><button disabled={busy}>{busy ? "Sending…" : "Send reset link"}</button></p>
    </form>}
    <Link to="/login">Back to sign in</Link>
  </AuthShell>;
}

export function ResetPassword() {
  const [q] = useSearchParams();
  const nav = useNavigate();
  const invite = q.get("invite") === "1";
  const [pw, setPw] = useState(""); const [pw2, setPw2] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(null);
    if (pw !== pw2) { setErr("Passwords don't match"); return; }
    setBusy(true);
    try { const r = await api<any>("/auth/reset-password", { body: { token: q.get("token"), password: pw, confirm_password: pw2 } }); setOk(r.message); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  return <AuthShell title={invite ? "Welcome to LeadLens" : "Choose a new password"} sub={invite ? "Set your password to activate your account." : "You'll be signed out on all devices."}>
    {ok ? <><div className="alert ok">{ok}</div><button onClick={() => nav("/login")}>Sign in</button></> : <form onSubmit={submit}>
      <PasswordFields pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} label="New password" />
      {err && <div className="alert bad">{err}</div>}
      <p><button disabled={busy}>{busy ? "Saving…" : "Save password"}</button></p>
    </form>}
  </AuthShell>;
}
