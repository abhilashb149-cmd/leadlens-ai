// My Account: profile, security (password, authenticator, recovery codes), sessions & devices, activity, privacy.
import { FormEvent, useState } from "react";
import { api, download, fmt, User } from "../api";
import { Badge, Card, Err, KV, useAction, useAsync } from "../components/ui";
import { useReauth } from "../components/Reauth";
import { MfaEnroll, PasswordFields, RecoveryCodes } from "./Auth";
import PhoneApprovals from "../components/PhoneApprovals";

const STATUS_TONE: Record<string, string> = { active: "ok", pending_verification: "warn", pending_approval: "warn", locked: "bad", blocked: "bad", suspended: "bad", deactivated: "neutral", deletion_requested: "warn", deleted: "bad" };
export const StatusBadge = ({ s }: { s?: string }) => <Badge tone={STATUS_TONE[s || ""] || "neutral"}>{(s || "unknown").replace(/_/g, " ")}</Badge>;

export default function Account({ onUser, forceMfa }: { onUser: (u: User) => void; forceMfa?: boolean }) {
  const me = useAsync<User>(() => api("/account/me"));
  const [tab, setTab] = useState(forceMfa ? "security" : "profile");
  const u = me.data;
  const reauth = useReauth(!!u?.mfa_enabled);
  if (!u) return <Err e={me.error} />;
  const refresh = async () => { const x = await api<User>("/account/me"); onUser(x); me.reload(); };
  const tabs: [string, string][] = [["profile", "Profile"], ["security", "Security"], ["sessions", "Sessions & devices"], ["activity", "Activity"], ["privacy", "Privacy & data"]];
  return <>
    <h1>My Account</h1>
    {reauth.view}
    {forceMfa && <div className="alert warn">Your role needs two-step sign-in. Set up an authenticator app below to continue.</div>}
    <div className="kpis">
      <div className="kpi dark"><span className="k">User ID</span><span className="v" style={{ fontSize: 22, fontFamily: "JetBrains Mono, monospace" }}>{u.user_code}</span></div>
      <div className="kpi"><span className="k">Status</span><span><StatusBadge s={u.status} /> {u.email_verified ? <Badge tone="ok">email verified</Badge> : <Badge tone="warn">email not verified</Badge>}</span></div>
      <div className="kpi"><span className="k">Two-step sign-in</span><span>{u.mfa_enabled ? <Badge tone="ok">on</Badge> : <Badge tone={u.mfa_required ? "bad" : "warn"}>off</Badge>}</span></div>
      <div className="kpi"><span className="k">Profile complete</span><span className="v">{u.profile_completion}%</span></div>
    </div>
    <div className="tabs">{tabs.map(([k, l]) => <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{l}</button>)}</div>
    {tab === "profile" && <Profile u={u} refresh={refresh} />}
    {tab === "security" && <Security u={u} refresh={refresh} guard={reauth.guard} />}
    {tab === "sessions" && <Sessions />}
    {tab === "activity" && <Activity />}
    {tab === "privacy" && <Privacy u={u} refresh={refresh} />}
  </>;
}

function Profile({ u, refresh }: { u: User; refresh: () => Promise<void> }) {
  const a = useAction();
  const [f, setF] = useState({ first_name: u.first_name || "", last_name: u.last_name || "", mobile: u.mobile || "", country: u.country || "" });
  const [email, setEmail] = useState(""); const [pw, setPw] = useState("");
  async function pickAvatar(file?: File) {
    if (!file) return;
    if (file.size > 200 * 1024) { a.run(async () => { throw new Error("Choose an image of 200 KB or less"); }); return; }
    const data_url = await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(file); });
    await a.run(() => api("/account/avatar", { body: { data_url } }), "Picture updated"); refresh();
  }
  return <div className="grid">
    <Card title="Personal details">
      {a.view}
      <div className="row" style={{ marginBottom: 10 }}>
        {u.has_avatar ? <img src={`/api/users/${u.id}/avatar?v=${Date.now() >> 16}`} alt="" width={64} height={64} style={{ borderRadius: "50%", objectFit: "cover" }} /> : <div className="avatar" style={{ width: 64, height: 64 }} />}
        <label className="secondary" style={{ cursor: "pointer" }}>Upload picture<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => pickAvatar(e.target.files?.[0])} /></label>
        {u.has_avatar && <button className="link" onClick={() => a.run(() => api("/account/avatar/remove", { method: "POST" })).then(refresh)}>Remove</button>}
      </div>
      <form className="form" onSubmit={(e) => { e.preventDefault(); a.run(() => api("/account/profile", { method: "PATCH", body: f }), "Profile saved").then(refresh); }}>
        <div><label>First name</label><input value={f.first_name} onChange={(e) => setF({ ...f, first_name: e.target.value })} required /></div>
        <div><label>Last name</label><input value={f.last_name} onChange={(e) => setF({ ...f, last_name: e.target.value })} required /></div>
        <div><label>Mobile <span className="muted small">(optional)</span></label><input type="tel" value={f.mobile} onChange={(e) => setF({ ...f, mobile: e.target.value })} /></div>
        <div><label>Country <span className="muted small">(optional)</span></label><input value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} /></div>
        <div><button disabled={a.busy}>Save</button></div>
      </form>
      <KV items={[["Role", (u.iam_role || "").replace(/_/g, " ")], ["Member since", fmt(u.created_at)], ["Last sign-in", fmt(u.last_login_at)]]} />
      <p className="small muted">Your role, permissions and account status are managed by an administrator.</p>
    </Card>
    <Card title="Email address">
      <p>{u.email} {u.email_verified && <Badge tone="ok">verified</Badge>}</p>
      {u.pending_email && <div className="alert warn small">Waiting for you to confirm {u.pending_email}. Check that inbox.</div>}
      <form onSubmit={(e) => { e.preventDefault(); a.run(() => api("/account/email", { body: { new_email: email, password: pw } }), "Confirmation link sent to the new address").then((ok) => { if (ok) { setEmail(""); setPw(""); refresh(); } }); }}>
        <label>New email</label><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <label>Current password</label><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" required />
        <p><button className="secondary" disabled={a.busy}>Change email</button></p>
      </form>
    </Card>
  </div>;
}

function Security({ u, refresh, guard }: { u: User; refresh: () => Promise<void>; guard: <T>(fn: () => Promise<T>) => Promise<T> }) {
  const mfa = useAsync<any>(() => api("/account/mfa"));
  const a = useAction();
  const [cur, setCur] = useState(""); const [pw, setPw] = useState(""); const [pw2, setPw2] = useState("");
  const [setup, setSetup] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  function changePw(e: FormEvent) {
    e.preventDefault();
    if (pw !== pw2) { a.run(async () => { throw new Error("Passwords don't match"); }); return; }
    a.run(() => api("/account/password", { body: { current_password: cur, new_password: pw } }), "Password changed. Other devices were signed out.").then((ok) => { if (ok) { setCur(""); setPw(""); setPw2(""); } });
  }
  return <div className="grid">
    <Card title="Two-step sign-in (authenticator app)">
      {a.view}
      {codes ? <RecoveryCodes codes={codes} onDone={() => { setCodes(null); setSetup(false); mfa.reload(); refresh(); }} />
        : setup ? <MfaEnroll start={() => guard(() => api("/account/mfa/setup/start", { method: "POST" }))} confirm={(c) => guard(() => api("/account/mfa/setup/confirm", { body: { code: c } }))} onCodes={setCodes} />
        : <>
          <p>{mfa.data?.enabled ? <Badge tone="ok">On</Badge> : <Badge tone="warn">Off</Badge>} {mfa.data?.required && <span className="small muted">Required for your role.</span>}</p>
          {mfa.data?.authenticators?.map((x: any) => <div key={x.id} className="small">{x.label}: added {fmt(x.created_at)}, last used {fmt(x.last_used_at)}</div>)}
          {mfa.data?.enabled && <p className="small">Recovery codes left: <b>{mfa.data.recovery_codes_left}</b></p>}
          <div className="row">
            <button onClick={() => setSetup(true)}>{mfa.data?.enabled ? "Replace authenticator" : "Set up authenticator"}</button>
            {mfa.data?.enabled && <button className="secondary" onClick={() => a.run(async () => setCodes((await guard(() => api<any>("/account/mfa/recovery-codes", { method: "POST" }))).recovery_codes), "New codes created")}>New recovery codes</button>}
            {mfa.data?.enabled && !mfa.data?.required && <button className="danger" onClick={() => a.run(() => guard(() => api("/account/mfa/disable", { method: "POST" })), "Two-step sign-in turned off").then(() => { mfa.reload(); refresh(); })}>Turn off</button>}
          </div>
          <p className="small muted">Works with Google Authenticator, Microsoft Authenticator and other TOTP apps. Passkeys are planned.</p>
        </>}
    </Card>
    <PhoneApprovals />
    <Card title="Change password">
      <form onSubmit={changePw}>
        <label>Current password</label><input type="password" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" required />
        <PasswordFields pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} label="New password" />
        <p><button disabled={a.busy}>Change password</button></p>
      </form>
      {u.must_change_password && <div className="alert warn small">Your administrator asked you to change your password.</div>}
    </Card>
  </div>;
}

function Sessions() {
  const r = useAsync<any>(() => api("/account/sessions"));
  const a = useAction();
  return <>
    {a.view}<Err e={r.error} />
    <Card title="Signed-in sessions" actions={<button className="secondary" onClick={() => a.run(() => api("/account/sessions/revoke-all", { method: "POST" }), "Signed out everywhere else").then(r.reload)}>Sign out all other devices</button>}>
      <div className="tablewrap"><table><thead><tr><th>Device</th><th>Approx. location</th><th>IP</th><th>Signed in</th><th>Last active</th><th></th></tr></thead>
        <tbody>{r.data?.sessions.map((s: any) => <tr key={s.sid}><td>{s.device}{s.current && <> <Badge tone="info">this device</Badge></>}</td><td>{s.location || "—"}</td><td className="small">{s.ip || "—"}</td>
          <td className="small">{fmt(s.created_at)}</td><td className="small">{fmt(s.last_seen_at)}</td>
          <td>{!s.current && <button className="link" onClick={() => a.run(() => api(`/account/sessions/${s.sid}/revoke`, { method: "POST" }), "Session ended").then(r.reload)}>Sign out</button>}</td></tr>)}</tbody></table></div>
    </Card>
    <Card title="Remembered devices">
      {!r.data?.trusted_devices?.length ? <p className="muted">None. Devices you trust skip the code for 30 days.</p> :
        <table><tbody>{r.data.trusted_devices.map((d: any) => <tr key={d.id}><td>{d.device}</td><td>{d.location || "—"}</td><td className="small">until {fmt(d.expires_at)}</td>
          <td><button className="link" onClick={() => a.run(() => api(`/account/devices/${d.id}/revoke`, { method: "POST" }), "Device forgotten").then(r.reload)}>Forget</button></td></tr>)}</tbody></table>}
    </Card>
  </>;
}

function Activity() {
  const h = useAsync<any[]>(() => api("/account/history"));
  const n = useAsync<any[]>(() => api("/notifications"));
  const sev = (s: string) => s === "high" ? "bad" : s === "warn" ? "warn" : s === "notice" ? "info" : "neutral";
  return <div className="grid">
    <Card title="Sign-in & security history"><div className="tablewrap"><table><tbody>{h.data?.map((x, i) => <tr key={i}><td className="small">{fmt(x.at)}</td>
      <td><Badge tone={sev(x.severity)}>{x.event.replace(/_/g, " ")}</Badge>{x.new_device ? <> <Badge tone="warn">new device</Badge></> : null}</td><td className="small">{x.device}<br />{x.location || x.ip}</td></tr>)}</tbody></table></div></Card>
    <Card title="Security notifications"><div className="tablewrap"><table><tbody>{n.data?.filter((x) => /^(security|iam)_/.test(x.kind)).map((x) => <tr key={x.id}><td className="small">{fmt(x.created_at)}</td><td>{x.message}</td></tr>)}</tbody></table></div></Card>
  </div>;
}

function Privacy({ u, refresh }: { u: User; refresh: () => Promise<void> }) {
  const a = useAction();
  const [pw, setPw] = useState(""); const [reason, setReason] = useState(""); const [sure, setSure] = useState(false);
  const prefs = u.prefs || {};
  return <div className="grid">
    <Card title="Notifications">
      <label className="row" style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: "auto" }} checked={prefs.security_emails !== false} disabled /> Security emails (always on: sign-ins, password and MFA changes)</label>
      <label className="row" style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: "auto" }} checked={!!prefs.product_emails}
        onChange={(e) => a.run(() => api("/account/profile", { method: "PATCH", body: { prefs: { ...prefs, product_emails: e.target.checked } } }), "Saved").then(refresh)} /> Product news and tips</label>
      <p className="small muted">We never need your mobile number to notify you.</p>
    </Card>
    <Card title="Download my data">
      <p className="small">A JSON file with your profile, sign-in history, sessions, devices, notifications and account activity.</p>
      <button className="secondary" onClick={() => a.run(() => download("/account/export", `leadlens-my-data-${u.user_code}.json`), "Download started")}>Download my data</button>
    </Card>
    <Card title="Delete my account">
      {a.view}
      {u.role === "admin" ? <p className="muted">The Super Admin account cannot be deleted.</p> : <form onSubmit={(e) => { e.preventDefault(); a.run(() => api("/account/delete-request", { body: { password: pw, reason } }), "Request sent").then((ok) => { if (ok) window.location.assign("/login"); }); }}>
        <p className="small">An administrator reviews the request. You are signed out at once. Lead and call history you worked on is kept for the business, without your personal details, after the retention period.</p>
        <label>Reason <span className="muted small">(optional)</span></label><input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
        <label>Password</label><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} required />
        <label className="row small" style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: "auto" }} checked={sure} onChange={(e) => setSure(e.target.checked)} /> I understand</label>
        <p><button className="danger" disabled={!sure || a.busy}>Request deletion</button></p>
      </form>}
    </Card>
  </div>;
}
