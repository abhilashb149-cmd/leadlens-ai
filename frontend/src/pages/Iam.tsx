// Super Admin console: users & access, user detail with all controls, roles & permissions, audit log, security centre.
// The server enforces every rule; these screens only show what the signed-in admin may do.
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, can, download, fmt, User } from "../api";
import { useUser } from "../App";
import { Badge, Card, Err, KV, useAction, useAsync } from "../components/ui";
import { useConfirm, useReauth } from "../components/Reauth";
import { StatusBadge } from "./Account";

const STATUSES = ["active", "pending_verification", "pending_approval", "locked", "blocked", "suspended", "deactivated", "deletion_requested", "deleted"];
const label = (s?: string | null) => (s || "").replace(/_/g, " ");
const sevTone = (s: string) => s === "high" ? "bad" : s === "warn" ? "warn" : s === "notice" ? "info" : "neutral";

function Kpi({ k, v, tone, to }: { k: string; v: number | string; tone?: string; to?: string }) {
  const body = <div className={`kpi${tone === "dark" ? " dark" : ""}`}><span className="k">{k}</span><span className="v" style={tone && tone !== "dark" ? { color: `var(--${tone})` } : undefined}>{v}</span></div>;
  return to ? <Link to={to} style={{ textDecoration: "none", color: "inherit" }}>{body}</Link> : body;
}

export function IamUsers() {
  const me = useUser();
  const stats = useAsync<any>(() => api("/iam/stats"));
  const [q, setQ] = useState({ q: "", status: "", role: "", mfa: "", sort: "name", dir: "asc", page: 1 });
  const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== "").map(([k, v]) => [k, String(v)])).toString();
  const list = useAsync<any>(() => api(`/iam/users?${qs}&page_size=25`), [qs]);
  const roles = useAsync<any>(() => api("/iam/roles"));
  const a = useAction();
  const [nf, setNf] = useState({ first_name: "", last_name: "", email: "", mobile: "", country: "", iam_role: "standard", sf_user_name: "" });
  const [adding, setAdding] = useState(false);
  const s = stats.data;
  const sortBy = (k: string) => setQ({ ...q, sort: k, dir: q.sort === k && q.dir === "asc" ? "desc" : "asc" });
  const th = (k: string, l: string) => <th style={{ cursor: "pointer" }} onClick={() => sortBy(k)}>{l}{q.sort === k ? (q.dir === "asc" ? " ↑" : " ↓") : ""}</th>;
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / list.data.page_size)) : 1;
  return <>
    <h1>Users &amp; Access</h1>
    {s && <div className="kpis">
      <Kpi k="Total users" v={s.total_users} tone="dark" />
      <Kpi k="Active" v={s.active} tone="ok" />
      <Kpi k="Inactive / blocked / suspended" v={`${s.inactive} / ${s.blocked} / ${s.suspended}`} />
      <Kpi k="Pending verification / approval" v={`${s.pending_verification} / ${s.pending_approval}`} tone={s.pending_approval ? "warn" : undefined} />
      <Kpi k="MFA on / off" v={`${s.mfa_enabled} / ${s.mfa_disabled}`} />
      <Kpi k="Active sessions" v={s.active_sessions} />
      <Kpi k="Failed sign-ins (24 h)" v={s.failed_logins_24h} tone={s.failed_logins_24h ? "warn" : undefined} to="/admin/security" />
      <Kpi k="Suspicious (24 h)" v={s.suspicious_24h} tone={s.suspicious_24h ? "bad" : undefined} to="/admin/security" />
    </div>}
    {a.view}
    <Card title="People" actions={<div className="row">
      {can(me, "export") && <button className="secondary" onClick={() => a.run(() => download(`/iam/users/export.csv?${qs}`, "leadlens-users.csv"), "Export downloaded (recorded in the audit log)")}>Export CSV</button>}
      <button onClick={() => setAdding(!adding)}>{adding ? "Close" : "Invite user"}</button></div>}>
      {adding && <form className="form card" onSubmit={(e) => { e.preventDefault(); a.run(() => api("/iam/users", { body: { ...nf, mobile: nf.mobile || null, country: nf.country || null, sf_user_name: nf.sf_user_name || null } }), "Invitation sent. The person sets their own password from the email.").then((ok) => { if (ok) { setAdding(false); setNf({ ...nf, first_name: "", last_name: "", email: "", mobile: "", country: "", sf_user_name: "" }); list.reload(); stats.reload(); } }); }}>
        <div><label>First name</label><input value={nf.first_name} onChange={(e) => setNf({ ...nf, first_name: e.target.value })} required /></div>
        <div><label>Last name</label><input value={nf.last_name} onChange={(e) => setNf({ ...nf, last_name: e.target.value })} required /></div>
        <div><label>Email</label><input type="email" value={nf.email} onChange={(e) => setNf({ ...nf, email: e.target.value })} required /></div>
        <div><label>Mobile (optional)</label><input value={nf.mobile} onChange={(e) => setNf({ ...nf, mobile: e.target.value })} /></div>
        <div><label>Country (optional)</label><input value={nf.country} onChange={(e) => setNf({ ...nf, country: e.target.value })} /></div>
        <div><label>Salesforce owner name</label><input value={nf.sf_user_name} onChange={(e) => setNf({ ...nf, sf_user_name: e.target.value })} /></div>
        <div><label>Role</label><select value={nf.iam_role} onChange={(e) => setNf({ ...nf, iam_role: e.target.value })}>{roles.data?.roles.filter((r: any) => r.key !== "super_admin").map((r: any) => <option key={r.key} value={r.key}>{r.name}</option>)}</select></div>
        <div><button disabled={a.busy}>Send invitation</button></div>
      </form>}
      <div className="row" style={{ marginBottom: 10 }}>
        <input placeholder="Search name, email, User ID, mobile" value={q.q} onChange={(e) => setQ({ ...q, q: e.target.value, page: 1 })} style={{ maxWidth: 280 }} />
        <select value={q.status} onChange={(e) => setQ({ ...q, status: e.target.value, page: 1 })} style={{ maxWidth: 190 }}><option value="">All statuses</option>{STATUSES.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select>
        <select value={q.role} onChange={(e) => setQ({ ...q, role: e.target.value, page: 1 })} style={{ maxWidth: 170 }}><option value="">All roles</option>{roles.data?.roles.map((r: any) => <option key={r.key} value={r.key}>{r.name}</option>)}</select>
        <select value={q.mfa} onChange={(e) => setQ({ ...q, mfa: e.target.value, page: 1 })} style={{ maxWidth: 130 }}><option value="">MFA: any</option><option value="on">MFA on</option><option value="off">MFA off</option></select>
      </div>
      <Err e={list.error} />
      <div className="tablewrap"><table><thead><tr><th>User ID</th>{th("name", "Name")}{th("email", "Email")}<th>Mobile</th><th>Country</th>{th("role", "Role")}{th("status", "Status")}<th>MFA</th>{th("created", "Registered")}{th("last_login", "Last sign-in")}<th>Last active</th><th>Fails</th><th>Sessions</th></tr></thead>
        <tbody>{list.data?.items.map((u: any) => <tr key={u.id}>
          <td className="small" style={{ fontFamily: "JetBrains Mono, monospace" }}>{u.user_code}</td><td><Link to={`/admin/users/${u.id}`}>{u.full_name}</Link></td><td className="small">{u.email}</td>
          <td className="small">{u.mobile || "—"}</td><td className="small">{u.country || "—"}</td><td>{label(u.iam_role)}</td><td><StatusBadge s={u.status} /></td>
          <td>{u.mfa_enabled ? <Badge tone="ok">on</Badge> : <Badge tone="warn">off</Badge>}</td><td className="small">{fmt(u.created_at)}</td><td className="small">{fmt(u.last_login_at)}</td>
          <td className="small">{fmt(u.last_activity_at)}</td><td>{u.failed_logins || ""}</td><td>{u.active_sessions || ""}</td></tr>)}</tbody></table></div>
      <div className="row" style={{ justifyContent: "space-between", marginTop: 8 }}><span className="small muted">{list.data?.total ?? 0} users</span>
        <span className="row"><button className="secondary" disabled={q.page <= 1} onClick={() => setQ({ ...q, page: q.page - 1 })}>Previous</button><span className="small">Page {q.page} of {pages}</span>
          <button className="secondary" disabled={q.page >= pages} onClick={() => setQ({ ...q, page: q.page + 1 })}>Next</button></span></div>
    </Card>
  </>;
}

export function IamUser() {
  const me = useUser();
  const { id } = useParams();
  const r = useAsync<any>(() => api(`/iam/users/${id}`), [id]);
  const roles = useAsync<any>(() => api("/iam/roles"));
  const a = useAction();
  const confirm = useConfirm();
  const reauth = useReauth(!!me.mfa_enabled);
  const [edit, setEdit] = useState<any>(null);
  const [note, setNote] = useState("");
  const [role, setRole] = useState<{ iam_role: string; extra: string[] } | null>(null);
  if (!r.data) return <><Err e={r.error} /><Link to="/admin/users">← Users</Link></>;
  const { user: u, can_manage } = r.data;
  const act = async (title: string, path: string, body: Record<string, unknown> = {}, o: { danger?: boolean; extra?: any[]; ok?: string } = {}) => {
    const v = await confirm.ask(title, o);
    if (!v) return;
    await a.run(() => reauth.guard(() => api(`/iam/users/${u.id}${path}`, { body: { ...body, ...v } })), o.ok || "Done");
    r.reload();
  };
  const st = u.status;
  return <>
    {confirm.view}{reauth.view}
    <p><Link to="/admin/users">← Users &amp; Access</Link></p>
    <h1>{u.full_name} <StatusBadge s={st} /></h1>
    {a.view}
    {!can_manage && <div className="alert warn small">{u.id === me.id ? "This is your own account; manage it in My Account." : "This account has an equal or higher role than yours. You can view it but not change it."}</div>}
    <div className="grid">
      <Card title="Profile" actions={can_manage && <button className="secondary" onClick={() => setEdit(edit ? null : { first_name: u.first_name || "", last_name: u.last_name || "", email: u.email, mobile: u.mobile || "", country: u.country || "", sf_user_name: u.sf_user_name || "", account_expires_at: u.account_expires_at?.slice(0, 10) || "" })}>{edit ? "Cancel" : "Edit"}</button>}>
        {edit ? <form className="form" onSubmit={async (e) => { e.preventDefault(); const v = await confirm.ask("Save profile changes"); if (!v) return;
          const ok = await a.run(() => api(`/iam/users/${u.id}`, { method: "PATCH", body: { ...edit, mobile: edit.mobile || null, country: edit.country || null, sf_user_name: edit.sf_user_name || null, account_expires_at: edit.account_expires_at || null, email: edit.email !== u.email ? edit.email : undefined, ...v } }), "Saved");
          if (ok) { setEdit(null); r.reload(); } }}>
          {(["first_name", "last_name", "email", "mobile", "country", "sf_user_name"] as const).map((k) => <div key={k}><label>{label(k)}{["mobile", "country"].includes(k) ? " (optional)" : ""}</label><input value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></div>)}
          <div><label>Account expires</label><input type="date" value={edit.account_expires_at} onChange={(e) => setEdit({ ...edit, account_expires_at: e.target.value })} /></div>
          <div><button>Save</button></div>
          <p className="small muted" style={{ gridColumn: "1/-1" }}>A new email must be confirmed by the person before it applies.</p>
        </form> : <KV items={[["User ID", <code>{u.user_code}</code>], ["Email", <>{u.email} {u.email_verified ? <Badge tone="ok">verified</Badge> : <Badge tone="warn">unverified</Badge>}{u.pending_email && <div className="small">pending: {u.pending_email}</div>}</>],
          ["Mobile", u.mobile], ["Country", u.country], ["Salesforce name", u.sf_user_name], ["Role", label(u.iam_role)], ["Extra permissions", (u.extra_permissions || []).join(", ") || "—"],
          ["Two-step sign-in", u.mfa_enabled ? "on" : "off"], ["Registered", `${fmt(u.created_at)}${u.registered_ip ? ` from ${u.registered_ip}` : ""}`], ["Last sign-in", fmt(u.last_login_at)],
          ["Last active", fmt(u.last_activity_at)], ["Failed sign-ins", u.failed_logins], ["Account expires", fmt(u.account_expires_at)], ...(u.purge_after ? [["Permanent deletion", fmt(u.purge_after)] as [string, string]] : [])]} />}
      </Card>
      {can_manage && <Card title="Account controls">
        <div className="row">
          {st === "pending_approval" && <><button onClick={() => act("Approve this account", "/status", { action: "approve" }, { ok: "Approved" })}>Approve</button>
            <button className="secondary" onClick={() => act("Reject this sign-up", "/status", { action: "reject" }, { danger: true })}>Reject</button></>}
          {st === "locked" && <button onClick={() => act("Unlock account", "/status", { action: "unlock" })}>Unlock</button>}
          {st === "blocked" && <button onClick={() => act("Unblock account", "/status", { action: "unblock" })}>Unblock</button>}
          {st === "suspended" && <button onClick={() => act("Reinstate account", "/status", { action: "reinstate" })}>Reinstate</button>}
          {st === "deactivated" && <button onClick={() => act("Activate account", "/status", { action: "activate" })}>Activate</button>}
          {st === "active" && <><button className="secondary" onClick={() => act("Deactivate account", "/status", { action: "deactivate" }, { danger: true })}>Deactivate</button>
            <button className="secondary" onClick={() => act("Suspend account", "/status", { action: "suspend" }, { danger: true })}>Suspend</button>
            <button className="danger" onClick={() => act("Block account", "/status", { action: "block" }, { danger: true })}>Block</button></>}
        </div>
        <h4>Password &amp; sign-in</h4>
        <div className="row">
          <button className="secondary" onClick={() => act("Send a password reset link", "/password-reset", {}, { extra: [{ key: "force_change", label: "Also require a password change at next sign-in", type: "checkbox" }, { key: "revoke_sessions", label: "Sign them out everywhere now", type: "checkbox" }], ok: "Reset link sent" })}>Reset password</button>
          <button className="secondary" onClick={() => act("Require a password change at next sign-in", "/password-reset", { force_change: true, send_link: false })}>Force password change</button>
          {u.mfa_enabled && <button className="secondary" onClick={() => act("Reset two-step sign-in", "/mfa-reset", {}, { danger: true, extra: [{ key: "identity_verified", label: "I verified this person's identity (e.g. video call or in person)", type: "checkbox" }], ok: "MFA reset. They set up a new authenticator at next sign-in." })}>Reset MFA</button>}
          <button className="secondary" onClick={() => act("Sign out of all sessions", "/sessions/revoke", {}, { extra: [{ key: "devices", label: "Also forget remembered devices", type: "checkbox" }] })}>Sign out everywhere</button>
        </div>
        <h4>Role &amp; permissions</h4>
        {role ? <div>
          <select value={role.iam_role} onChange={(e) => setRole({ ...role, iam_role: e.target.value })}>{roles.data?.roles.filter((x: any) => x.key !== "super_admin").map((x: any) => <option key={x.key} value={x.key}>{x.name} ({x.permissions.join(", ")})</option>)}</select>
          <div className="small" style={{ marginTop: 6 }}>Extra permissions:</div>
          <div className="row">{roles.data?.permissions.map((p: string) => <label key={p} className="row small" style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: "auto" }} checked={role.extra.includes(p)} onChange={(e) => setRole({ ...role, extra: e.target.checked ? [...role.extra, p] : role.extra.filter((x) => x !== p) })} />{label(p)}</label>)}</div>
          <div className="row" style={{ marginTop: 8 }}><button onClick={async () => { await act("Change role and permissions", "/role", { iam_role: role.iam_role, extra_permissions: role.extra }, { ok: "Role updated. They sign in again to use it." }); setRole(null); }}>Save role</button><button className="secondary" onClick={() => setRole(null)}>Cancel</button></div>
          <p className="small muted">Only the Super Admin can grant user, role, security or settings management. Changing a role signs the person out.</p>
        </div> : <button className="secondary" onClick={() => setRole({ iam_role: u.iam_role, extra: u.extra_permissions || [] })}>Change role</button>}
        <h4>Deletion</h4>
        <div className="row">
          {!["deleted"].includes(st) && can(me, "delete") && <button className="danger" onClick={() => act("Delete account (restorable until the retention period ends)", "/delete", {}, { danger: true, ok: "Account deleted. It can be restored until permanent deletion." })}>Delete account</button>}
          {(st === "deleted" && u.purge_after) || st === "deletion_requested" ? <button onClick={() => act("Restore account", "/restore", {}, { ok: "Restored" })}>{st === "deletion_requested" ? "Reject deletion request" : "Restore"}</button> : null}
        </div>
      </Card>}
    </div>
    <div className="grid">
      <Card title="Active sessions">{!r.data.sessions.length ? <p className="muted">None</p> : <table><tbody>{r.data.sessions.map((s: any) => <tr key={s.sid}><td>{s.device}</td><td className="small">{s.location || s.ip}</td><td className="small">{fmt(s.last_seen_at)}</td>
        <td>{can_manage && <button className="link" onClick={() => act("End this session", "/sessions/revoke", { sid: s.sid })}>End</button>}</td></tr>)}</tbody></table>}
        {r.data.trusted_devices.length > 0 && <p className="small">{r.data.trusted_devices.length} remembered device(s).</p>}</Card>
      <Card title="Internal notes">
        {r.data.notes.map((n: any) => <div key={n.id} className="small" style={{ marginBottom: 6 }}><b>{n.author}</b> · {fmt(n.at)}<div>{n.note}</div></div>)}
        <div className="row"><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note (visible to user managers only)" maxLength={2000} />
          <button className="secondary" disabled={!note.trim()} onClick={() => a.run(() => api(`/iam/users/${u.id}/notes`, { body: { note } }), "Note added").then(() => { setNote(""); r.reload(); })}>Add</button></div>
      </Card>
    </div>
    <Card title="Sign-in & security history"><div className="tablewrap"><table><tbody>{r.data.login_history.map((x: any, i: number) => <tr key={i}><td className="small">{fmt(x.at)}</td><td><Badge tone={sevTone(x.severity)}>{label(x.event)}</Badge>{x.new_device ? <> <Badge tone="warn">new device</Badge></> : null}</td><td className="small">{x.device}</td><td className="small">{x.location || "—"} · {x.ip}</td></tr>)}</tbody></table></div></Card>
    <div className="grid">
      <Card title="Status history"><table><tbody>{r.data.status_history.map((x: any, i: number) => <tr key={i}><td className="small">{fmt(x.at)}</td><td>{label(x.old_status) || "—"} → <b>{label(x.new_status)}</b></td><td className="small">{x.reason}{x.actor ? ` (${x.actor})` : ""}</td></tr>)}</tbody></table></Card>
      <Card title="Admin actions on this account"><table><tbody>{r.data.audit.map((x: any, i: number) => <tr key={i}><td className="small">{fmt(x.at)}</td><td>{label(x.action)}</td><td className="small">{x.actor}{x.reason ? `: ${x.reason}` : ""}</td></tr>)}</tbody></table></Card>
    </div>
  </>;
}

export function Roles() {
  const me = useUser();
  const r = useAsync<any>(() => api("/iam/roles"));
  const a = useAction();
  const reauth = useReauth(!!me.mfa_enabled);
  const [f, setF] = useState<{ key: string; name: string; description: string; rank: number; permissions: string[] } | null>(null);
  const mine = new Set(me.role === "admin" ? r.data?.permissions || [] : me.permissions || []);
  return <>
    <h1>Roles &amp; Permissions</h1>
    {reauth.view}{a.view}<Err e={r.error} />
    <p className="muted small">Built-in roles are fixed. Custom roles must rank below yours and can only include permissions you hold. Lead data access is unchanged: the Super Admin sees all leads, everyone else sees only leads assigned to them.</p>
    <div className="card tablewrap"><table><thead><tr><th>Role</th><th>Rank</th><th>Users</th>{r.data?.permissions.map((p: string) => <th key={p} className="small">{label(p)}</th>)}<th></th></tr></thead>
      <tbody>{r.data?.roles.map((x: any) => <tr key={x.key}><td><b>{x.name}</b><div className="small muted">{x.description}</div></td><td>{x.rank}</td><td>{x.users}</td>
        {r.data.permissions.map((p: string) => <td key={p} style={{ textAlign: "center" }}>{x.permissions.includes(p) ? "✓" : ""}</td>)}
        <td>{!x.is_system && can(me, "manage_roles") && <><button className="link" onClick={() => setF({ key: x.key, name: x.name, description: x.description || "", rank: x.rank, permissions: x.permissions })}>Edit</button>
          <button className="link" onClick={() => a.run(() => reauth.guard(() => api(`/iam/roles/${x.key}/delete`, { method: "POST" })), "Role deleted").then(r.reload)}>Delete</button></>}</td></tr>)}</tbody></table></div>
    {can(me, "manage_roles") && <Card title={f?.key && r.data?.roles.some((x: any) => x.key === f.key) ? "Edit custom role" : "New custom role"} actions={!f && <button onClick={() => setF({ key: "", name: "", description: "", rank: 30, permissions: ["view"] })}>New role</button>}>
      {f && <form onSubmit={(e) => { e.preventDefault(); a.run(() => reauth.guard(() => api("/iam/roles", { body: f })), "Role saved").then((ok) => { if (ok) { setF(null); r.reload(); } }); }}>
        <div className="form">
          <div><label>Key (a-z, _)</label><input value={f.key} onChange={(e) => setF({ ...f, key: e.target.value.toLowerCase() })} pattern="[a-z][a-z0-9_]{2,31}" required /></div>
          <div><label>Name</label><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></div>
          <div><label>Rank (1–99)</label><input type="number" min={1} max={99} value={f.rank} onChange={(e) => setF({ ...f, rank: Number(e.target.value) })} /></div>
          <div><label>Description</label><input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
        </div>
        <div className="row" style={{ margin: "8px 0" }}>{r.data?.permissions.map((p: string) => <label key={p} className="row small" style={{ fontWeight: 400, opacity: mine.has(p) ? 1 : .4 }}><input type="checkbox" style={{ width: "auto" }} disabled={!mine.has(p)} checked={f.permissions.includes(p)} onChange={(e) => setF({ ...f, permissions: e.target.checked ? [...f.permissions, p] : f.permissions.filter((x) => x !== p) })} />{label(p)}</label>)}</div>
        <div className="row"><button>Save role</button><button type="button" className="secondary" onClick={() => setF(null)}>Cancel</button></div>
      </form>}
    </Card>}
  </>;
}

export function IamAudit() {
  const [f, setF] = useState({ from: "", to: "", action: "", status: "", page: 1 });
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v !== "").map(([k, v]) => [k, String(v)])).toString();
  const r = useAsync<any>(() => api(`/iam/audit?${qs}`), [qs]);
  const bad = r.data?.items.filter((x: any) => x.integrity === "tampered").length || 0;
  return <>
    <h1>Audit Log</h1>
    <p className="muted small">Append-only: the database refuses edits and deletions, and every new entry carries a signature. Passwords, codes and tokens are never recorded.</p>
    {bad > 0 && <div className="alert bad">{bad} entr{bad === 1 ? "y" : "ies"} on this page failed the signature check. Investigate.</div>}
    <div className="row" style={{ marginBottom: 10 }}>
      <label className="small">From <input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value, page: 1 })} /></label>
      <label className="small">To <input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value, page: 1 })} /></label>
      <input placeholder="Action contains…" value={f.action} onChange={(e) => setF({ ...f, action: e.target.value, page: 1 })} style={{ maxWidth: 200 }} />
      <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value, page: 1 })} style={{ maxWidth: 150 }}><option value="">Any outcome</option><option value="success">Success</option><option value="failure">Failure</option></select>
    </div>
    <Err e={r.error} />
    <div className="card tablewrap"><table><thead><tr><th>When</th><th>Admin / actor</th><th>Action</th><th>Affected user</th><th>Outcome</th><th>Reason</th><th>Details</th><th>IP / device</th><th>Integrity</th></tr></thead>
      <tbody>{r.data?.items.map((x: any) => <tr key={x.id}><td className="small">{fmt(x.at)}</td><td>{x.actor || "—"}</td><td>{label(x.action)}</td><td>{x.target || (x.entity !== "user" ? `${x.entity} ${x.entity_id ?? ""}` : x.entity_id) || "—"}</td>
        <td><Badge tone={x.status === "failure" ? "bad" : "ok"}>{x.status}</Badge></td><td className="small">{x.reason || ""}</td><td className="small" style={{ maxWidth: 280, wordBreak: "break-word" }}>{JSON.stringify(x.details).slice(0, 200)}</td>
        <td className="small">{x.ip}<div className="muted">{(x.user_agent || "").slice(0, 40)}</div></td><td><Badge tone={x.integrity === "verified" ? "ok" : x.integrity === "tampered" ? "bad" : "neutral"}>{x.integrity}</Badge></td></tr>)}</tbody></table></div>
    <div className="row"><button className="secondary" disabled={f.page <= 1} onClick={() => setF({ ...f, page: f.page - 1 })}>Previous</button><span className="small">Page {f.page}</span>
      <button className="secondary" disabled={(r.data?.items.length || 0) < (r.data?.page_size || 100)} onClick={() => setF({ ...f, page: f.page + 1 })}>Next</button></div>
  </>;
}

export function SecurityCentre() {
  const me = useUser();
  const [f, setF] = useState({ from: "", to: "", severity: "", event: "" });
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v !== "")).toString();
  const r = useAsync<any>(() => api(`/iam/security?${qs}`), [qs]);
  const outbox = useAsync<any[]>(() => me.role === "admin" ? api("/iam/outbox") : Promise.resolve([]));
  const a = useAction();
  const d = r.data;
  const max = Math.max(1, ...(d?.trend || []).map((t: any) => Number(t.success) + Number(t.failed)));
  return <>
    <h1>Security Command Centre</h1>
    <div className="row" style={{ marginBottom: 10 }}>
      <label className="small">From <input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></label>
      <label className="small">To <input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></label>
      <select value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })} style={{ maxWidth: 150 }}><option value="">Any severity</option>{["info", "notice", "warn", "high"].map((x) => <option key={x}>{x}</option>)}</select>
      <select value={f.event} onChange={(e) => setF({ ...f, event: e.target.value })} style={{ maxWidth: 200 }}><option value="">Any event</option>{["login_success", "login_failed", "mfa_failed", "login_blocked", "account_locked", "mfa_recovery_requested", "logout"].map((x) => <option key={x} value={x}>{label(x)}</option>)}</select>
    </div>
    <Err e={r.error} />
    {d && <>
      <div className="kpis">
        <Kpi k="Active sessions" v={d.active_sessions.length} tone="dark" />
        <Kpi k="Locked accounts" v={d.locked.length} tone={d.locked.length ? "bad" : undefined} />
        <Kpi k="MFA coverage" v={`${d.mfa.enabled}/${d.mfa.total}`} />
        <Kpi k="Admins without MFA" v={d.mfa.admins_without} tone={d.mfa.admins_without ? "bad" : "ok"} />
        <Kpi k="Pending approvals" v={d.pending_approvals.length} tone={d.pending_approvals.length ? "warn" : undefined} />
        <Kpi k="Deletion requests" v={d.deletion_requests.length} tone={d.deletion_requests.length ? "warn" : undefined} />
      </div>
      <div className="grid">
        <Card title="Sign-in activity">
          {!d.trend.length ? <p className="muted">No activity in this range.</p> : <div style={{ display: "flex", alignItems: "flex-end", gap: 4, height: 140 }}>
            {d.trend.map((t: any) => <div key={t.day} title={`${t.day}: ${t.success} ok, ${t.failed} failed, ${t.mfa_failed} wrong codes`} style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "flex-end", height: "100%" }}>
              <div style={{ background: "var(--bad)", height: `${Number(t.failed) / max * 100}%`, borderRadius: "4px 4px 0 0" }} />
              <div style={{ background: "var(--brand)", height: `${Number(t.success) / max * 100}%` }} />
              <div className="small muted" style={{ textAlign: "center", fontSize: 10 }}>{t.day.slice(5)}</div></div>)}
          </div>}
          <p className="small"><Badge tone="info">successful</Badge> <Badge tone="bad">failed</Badge></p>
        </Card>
        <Card title="Security alerts">{!d.alerts.length ? <p className="muted">No alerts.</p> : d.alerts.map((x: any, i: number) => <div key={i} className="small" style={{ marginBottom: 4 }}><Badge tone={sevTone(x.severity)}>{x.severity}</Badge> {fmt(x.at)} · {x.message}</div>)}</Card>
      </div>
      <div className="grid">
        <Card title="Pending approvals">{!d.pending_approvals.length ? <p className="muted">None</p> : d.pending_approvals.map((u: any) => <div key={u.id}><Link to={`/admin/users/${u.id}`}>{u.full_name}</Link> <span className="small muted">{u.email} · {fmt(u.created_at)}</span></div>)}</Card>
        <Card title="Deletion requests">{!d.deletion_requests.length ? <p className="muted">None</p> : d.deletion_requests.map((x: any) => <div key={x.id}><Link to={`/admin/users/${x.user_id}`}>{x.full_name}</Link> <span className="small muted">{fmt(x.created_at)} {x.reason}</span></div>)}</Card>
        <Card title="Locked accounts">{!d.locked.length ? <p className="muted">None</p> : d.locked.map((u: any) => <div key={u.id}><Link to={`/admin/users/${u.id}`}>{u.full_name}</Link> <span className="small muted">until {fmt(u.locked_until)}</span></div>)}</Card>
      </div>
      <div className="grid">
        <Card title="New devices">{!d.new_devices.length ? <p className="muted">None</p> : <table><tbody>{d.new_devices.map((x: any, i: number) => <tr key={i}><td className="small">{fmt(x.at)}</td><td>{x.full_name}</td><td className="small">{x.device} · {x.location || x.ip}</td></tr>)}</tbody></table>}</Card>
        <Card title="Recent administrative actions">{!d.admin_actions.length ? <p className="muted">None</p> : <table><tbody>{d.admin_actions.map((x: any, i: number) => <tr key={i}><td className="small">{fmt(x.at)}</td><td>{x.actor}</td><td>{label(x.action)}</td><td className="small">{x.target || ""}{x.reason ? `: ${x.reason}` : ""}</td></tr>)}</tbody></table>}</Card>
      </div>
      <Card title="Authentication events"><div className="tablewrap"><table><thead><tr><th>When</th><th>Event</th><th>User</th><th>Device</th><th>Location / IP</th></tr></thead>
        <tbody>{d.events.map((x: any) => <tr key={x.id}><td className="small">{fmt(x.at)}</td><td><Badge tone={sevTone(x.severity)}>{label(x.event)}</Badge></td><td>{x.full_name ? <Link to={`/admin/users/${x.user_id}`}>{x.full_name}</Link> : <span className="muted small">{x.identifier || "unknown"}</span>}</td>
          <td className="small">{x.device}</td><td className="small">{x.location || "—"} · {x.ip}</td></tr>)}</tbody></table></div></Card>
      <Card title="Active sessions"><div className="tablewrap"><table><tbody>{d.active_sessions.map((s: any) => <tr key={s.sid}><td>{s.full_name}</td><td className="small">{s.device}</td><td className="small">{s.location || s.ip}</td><td className="small">{fmt(s.last_seen_at)}</td></tr>)}</tbody></table></div></Card>
    </>}
    {me.role === "admin" && <Card title="Email outbox">
      {a.view}
      <p className="small muted">No email service is connected yet, so verification, invitation and reset emails wait here. Forward each one to the person, then mark it sent. Links are single-use and expire.</p>
      {!outbox.data?.length ? <p className="muted">Empty</p> : <div className="tablewrap"><table><tbody>{outbox.data.filter((m) => !m.sent_at && m.provider_status === "outbox").map((m) => <tr key={m.id}>
        <td className="small">{fmt(m.created_at)}</td><td>{m.to_email}</td><td><b>{m.subject}</b><pre className="json" style={{ whiteSpace: "pre-wrap", maxHeight: 120 }}>{m.body}</pre></td>
        <td><a className="link" href={`mailto:${encodeURIComponent(m.to_email)}?subject=${encodeURIComponent(m.subject)}&body=${encodeURIComponent(m.body)}`}>Open in mail app</a><br />
          <button className="link" onClick={() => a.run(() => api(`/iam/outbox/${m.id}/sent`, { method: "POST" }), "Marked sent").then(outbox.reload)}>Mark sent</button></td></tr>)}</tbody></table></div>}
    </Card>}
  </>;
}

export type { User };
