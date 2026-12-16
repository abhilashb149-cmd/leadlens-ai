import { useState } from "react";
import { api, fmt } from "../api";
import { Badge, Card, Err, InlineAsk, Json, useAction, useAsync } from "../components/ui";

export function Users() {
  const r = useAsync(() => api("/users"));
  const a = useAction();
  const [f, setF] = useState({ email: "", full_name: "", password: "", sf_user_name: "" });
  return (
    <>
      <h1>Users</h1>
      <p className="muted">LeadLens has exactly one Admin. Only ISM accounts can be created here. "Salesforce name" must match the owner name in reports.</p>
      {a.view}
      <Card title="Add ISM"><div className="form">
        {(["full_name", "email", "sf_user_name", "password"] as const).map((k) => <div key={k}><label>{k.replace(/_/g, " ")}</label><input type={k === "password" ? "password" : "text"} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>)}
        <div><button disabled={a.busy} onClick={() => a.run(() => api("/users", { body: { ...f, sf_user_name: f.sf_user_name || null } }), "ISM created").then((ok) => { if (ok) { setF({ email: "", full_name: "", password: "", sf_user_name: "" }); r.reload(); } })}>Create</button></div>
      </div><p className="small muted">Passwords: minimum 10 characters.</p></Card>
      <Err e={r.error} />
      <div className="card tablewrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Salesforce name</th><th>Last login</th><th>Status</th><th></th></tr></thead>
        <tbody>{r.data?.map((u: any) => <tr key={u.id}><td>{u.full_name}</td><td>{u.email}</td><td>{u.role}</td><td>{u.sf_user_name || "—"}</td><td className="small">{fmt(u.last_login_at)}</td>
          <td><Badge tone={u.is_active ? "ok" : "bad"}>{u.is_active ? "active" : "inactive"}</Badge></td>
          <td className="row">{u.role === "ism" && <>
            <button className="secondary" onClick={() => a.run(() => api(`/users/${u.id}`, { method: "PATCH", body: { is_active: !u.is_active } })).then(r.reload)}>{u.is_active ? "Deactivate" : "Activate"}</button>
            <InlineAsk label="SF name" fields={[{ key: "n", label: "Salesforce owner name", value: u.sf_user_name || "" }]} onSubmit={(v) => a.run(() => api(`/users/${u.id}`, { method: "PATCH", body: { sf_user_name: v.n || null } })).then(r.reload)} />
            <InlineAsk label="Reset password" fields={[{ key: "p", label: "New password (10+ chars)", type: "password" }]} onSubmit={(v) => v.p && a.run(() => api(`/users/${u.id}`, { method: "PATCH", body: { password: v.p } }), "Password reset")} /></>}</td></tr>)}</tbody></table></div>
    </>
  );
}

export function Catalog() {
  const r = useAsync(() => api("/catalog"));
  const a = useAction();
  const empty = { sku: "", name: "", eligibility: "", curriculum: "", duration: "", exam_details: "", policies: "", list_price: "", currency: "INR" };
  const [f, setF] = useState<any>(empty);
  return (
    <>
      <h1>Approved Course Catalog</h1>
      <p className="muted">The intelligence engine verifies course, eligibility, curriculum, duration, exam, batch, pricing and policy details against this catalog.</p>
      {a.view}
      <Card title="Add / update course"><div className="form">
        {Object.keys(empty).map((k) => <div key={k}><label>{k.replace(/_/g, " ")}</label><input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>)}
      </div>
        <p className="row"><button onClick={() => a.run(() => api("/catalog", { body: { ...f, list_price: f.list_price || null, mark_verified: true } }), "Saved and marked verified").then((ok) => { if (ok) { setF(empty); r.reload(); } })}>Save & mark verified</button>
          <button className="secondary" onClick={() => a.run(() => api("/catalog", { body: { ...f, list_price: f.list_price || null } })).then(r.reload)}>Save unverified</button></p></Card>
      <div className="card tablewrap"><table><thead><tr><th>SKU</th><th>Name</th><th>Price</th><th>Duration</th><th>Eligibility</th><th>Verified</th><th></th></tr></thead>
        <tbody>{r.data?.map((c: any) => <tr key={c.id}><td>{c.sku}</td><td>{c.name}</td><td>{c.list_price ? `${c.currency} ${Number(c.list_price).toLocaleString()}` : "—"}</td><td>{c.duration || "—"}</td><td className="small">{c.eligibility || "—"}</td>
          <td>{c.verified_at ? fmt(c.verified_at) : <Badge tone="warn">unverified</Badge>}</td><td><button className="secondary" onClick={() => setF({ ...empty, ...Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v ?? ""])) })}>Edit</button></td></tr>)}</tbody></table></div>
    </>
  );
}

export function Settings() {
  const cfg = useAsync(() => api("/admin/config"));
  const integ = useAsync(() => api("/admin/integrations"));
  const a = useAction();
  const [text, setText] = useState("");
  return (
    <>
      <h1>Settings & Integrations</h1>
      {a.view}
      <Card title="Rules configuration" actions={<button className="secondary" onClick={() => a.run(async () => api("/admin/jobs/run", { method: "POST" }), "TAT escalation and promise checks run")}>Run monitors now</button>}>
        <p className="small muted">TAT minutes, ATC thresholds, calling hours per country, hold limits, staleness windows, Salesforce host, report timezone/date order and AI provider (rule_based or local_model only).</p>
        <textarea style={{ minHeight: 380, fontFamily: "monospace", fontSize: 12 }} value={text || (cfg.data ? JSON.stringify(cfg.data, null, 2) : "")} onChange={(e) => setText(e.target.value)} />
        <p><button onClick={() => a.run(async () => { const v = JSON.parse(text || JSON.stringify(cfg.data)); await api("/admin/config", { method: "PUT", body: { values: v } }); setText(""); cfg.reload(); }, "Settings saved")}>Save settings</button></p>
      </Card>
      <Card title="Integrations">
        <table><tbody>{integ.data?.adapters.map((x: any) => <tr key={x.name}><td><b>{x.name.replace(/_/g, " ")}</b></td><td><Badge tone={x.status === "active" ? "ok" : "warn"}>{x.status.replace(/_/g, " ")}</Badge></td><td>{x.detail}</td></tr>)}</tbody></table>
        <p className="small muted">External integrations are not activated without company approval. Credentials, when approved, stay server-side and encrypted.</p>
        {integ.data?.connections?.length > 0 && <Json v={integ.data.connections} />}
      </Card>
    </>
  );
}

export function Audit() {
  const r = useAsync(() => api("/admin/audit?limit=300"));
  return (
    <>
      <h1>Audit Log</h1>
      <Err e={r.error} />
      <div className="card tablewrap"><table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th><th>IP</th></tr></thead>
        <tbody>{r.data?.map((x: any) => <tr key={x.id}><td className="small">{fmt(x.at)}</td><td>{x.actor || "—"}</td><td>{x.action}</td><td>{x.entity} {x.entity_id}</td><td className="small">{JSON.stringify(x.details).slice(0, 160)}</td><td className="small">{x.ip}</td></tr>)}</tbody></table></div>
    </>
  );
}
