import { useState } from "react";
import { api, download, fmt, STAGES } from "../api";
import { Badge, Card, Err, Loading, useAction, useAsync } from "../components/ui";

export default function Ops() {
  return (
    <>
      <h1>Operations</h1>
      <p className="muted">Lead allocation, automations, backups, data retention and sync history. New rules and automations start switched off.</p>
      <Allocation />
      <Automations />
      <Backup />
      <Retention />
      <SyncHistory />
    </>
  );
}

function Allocation() {
  const r = useAsync(() => api<any>("/admin/allocation"), []);
  const blank = { name: "", method: "round_robin", match_country: "", match_course: "", priority: "100", pool: [] as number[], active: false };
  const [f, setF] = useState<any>(null);
  const [plan, setPlan] = useState<any>(null);
  const a = useAction();
  const save = () => a.run(async () => {
    await api("/admin/allocation", { method: "POST", body: { ...f, priority: Number(f.priority), match_country: f.match_country || undefined, match_course: f.match_course || undefined } });
    setF(null); r.reload(); }, "Rule saved");
  return (
    <Card title="Lead allocation rules" actions={<button className="small" onClick={() => setF(blank)}>New rule</button>}>
      <Loading on={r.loading} /><Err e={r.error} />
      {r.data && <>
        <p className="small">{r.data.unassigned} open leads have no owner. The background check assigns up to 15 every 15 minutes using active rules.</p>
        {r.data.rules.length ? <ul className="list">{r.data.rules.map((x: any) => <li key={x.id}>
          <b>{x.name}</b> <Badge tone={x.active ? "ok" : "neutral"}>{x.active ? "on" : "off"}</Badge> · {x.method === "round_robin" ? "Round robin" : "Least open leads"} ·
          {x.match_country ? ` country has "${x.match_country}"` : " any country"}{x.match_course ? ` · course has "${x.match_course}"` : ""} · priority {x.priority} · {x.pool.map((p: any) => p.name).join(", ")}
          {" "}<button className="link small" onClick={() => setF({ ...x, priority: String(x.priority), pool: x.pool.map((p: any) => p.id), match_country: x.match_country || "", match_course: x.match_course || "" })}>Edit</button>
        </li>)}</ul> : <p className="muted">No rules yet.</p>}
        {f && <div className="card" style={{ padding: 12 }}>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <input style={{ maxWidth: 200 }} placeholder="Rule name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            <select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}><option value="round_robin">Round robin</option><option value="least_load">Least open leads</option></select>
            <input style={{ maxWidth: 150 }} placeholder="Country contains" value={f.match_country} onChange={(e) => setF({ ...f, match_country: e.target.value })} />
            <input style={{ maxWidth: 170 }} placeholder="Course contains" value={f.match_course} onChange={(e) => setF({ ...f, match_course: e.target.value })} />
            <label className="small">Priority <input style={{ width: 70 }} value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })} /></label>
            <label className="small"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>
          </div>
          <div className="row small" style={{ gap: 10, flexWrap: "wrap", margin: "8px 0" }}>ISMs in the pool:
            {r.data.isms.map((u: any) => <label key={u.id}><input type="checkbox" checked={f.pool.includes(u.id)} onChange={(e) => setF({ ...f, pool: e.target.checked ? [...f.pool, u.id] : f.pool.filter((x: number) => x !== u.id) })} /> {u.full_name}</label>)}</div>
          <button disabled={!f.name || !f.pool.length || a.busy} onClick={save}>Save rule</button> <button className="secondary" onClick={() => setF(null)}>Cancel</button>
        </div>}
        <div className="row" style={{ gap: 8, marginTop: 8 }}>
          <button className="secondary" disabled={a.busy} onClick={() => a.run(async () => setPlan(await api("/admin/allocation/run", { method: "POST", body: { preview: true } })), "Preview ready. Nothing has changed yet.")}>Preview assignment</button>
          {plan?.assigned?.length > 0 && <button disabled={a.busy} onClick={() => a.run(async () => { const res: any = await api("/admin/allocation/run", { method: "POST", body: { preview: false } }); setPlan(null); r.reload(); return res; }, "Leads assigned and logged")}>Assign these {plan.assigned.length}</button>}
        </div>
        {plan && <ul className="list small">{plan.assigned.length ? plan.assigned.map((x: any) => <li key={x.lead_id}>{x.lead} → {x.to} ({x.rule})</li>) : <li className="muted">No leads would be assigned now.</li>}
          {plan.skipped?.length > 0 && <li className="muted">{plan.skipped.length} skipped: {[...new Set(plan.skipped.map((x: any) => x.reason))].join("; ")}</li>}</ul>}
        {a.view}
      </>}
    </Card>
  );
}

function Automations() {
  const r = useAsync(() => api<any>("/admin/automations"), []);
  const blank = { name: "", rule: "overdue_tasks", action: "notify_owner", hours: "24", stage: "ATC", min_value: "", title: "", active: false };
  const [f, setF] = useState<any>(null);
  const a = useAction();
  return (
    <Card title="Automations" actions={<button className="small" onClick={() => setF(blank)}>New automation</button>}>
      <Loading on={r.loading} /><Err e={r.error} />
      {r.data && <>
        <p className="small muted">Active automations run in the background check every 15 minutes. Each lead is acted on at most once a day per automation.</p>
        {r.data.automations.length ? <ul className="list">{r.data.automations.map((x: any) => <li key={x.id}>
          <b>{x.name}</b> <Badge tone={x.active ? "ok" : "neutral"}>{x.active ? "on" : "off"}</Badge> · {x.rule_label} ({x.params.hours}h{x.params.stage ? `, ${x.params.stage}` : ""}{x.params.min_value ? `, ≥ ${x.params.min_value}` : ""}) → {x.action_label}
          {x.last_run_at && <span className="muted small"> · last run {fmt(x.last_run_at)}</span>}
          {" "}<button className="link small" onClick={() => a.run(async () => { await api(`/admin/automations/${x.id}/run`, { method: "POST" }); r.reload(); }, "Ran once")}>Run now</button>
          {" "}<button className="link small" onClick={() => setF({ ...x, ...x.params, hours: String(x.params.hours ?? 24), min_value: x.params.min_value ?? "", title: x.params.title ?? "", stage: x.params.stage ?? "ATC" })}>Edit</button>
        </li>)}</ul> : <p className="muted">No automations yet.</p>}
        {f && <div className="card" style={{ padding: 12 }}><div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <input style={{ maxWidth: 200 }} placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <select value={f.rule} onChange={(e) => setF({ ...f, rule: e.target.value })}>{Object.entries(r.data.rules).map(([k, l]) => <option key={k} value={k}>{l as string}</option>)}</select>
          <label className="small">Hours <input style={{ width: 70 }} value={f.hours} onChange={(e) => setF({ ...f, hours: e.target.value })} /></label>
          {f.rule === "stale_stage" && <select value={f.stage} onChange={(e) => setF({ ...f, stage: e.target.value })}>{STAGES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select>}
          {f.rule === "high_value_idle" && <input style={{ width: 120 }} placeholder="Min value" value={f.min_value} onChange={(e) => setF({ ...f, min_value: e.target.value })} />}
          <select value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })}>{Object.entries(r.data.actions).map(([k, l]) => <option key={k} value={k}>{l as string}</option>)}</select>
          {f.action === "create_task" && <input style={{ maxWidth: 220 }} placeholder="Task title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />}
          <label className="small"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>
        </div>
          <button disabled={!f.name || a.busy} onClick={() => a.run(async () => {
            await api("/admin/automations", { method: "POST", body: { id: f.id, name: f.name, rule: f.rule, action: f.action, active: f.active,
              params: { hours: Number(f.hours), stage: f.rule === "stale_stage" ? f.stage : undefined, min_value: f.min_value ? Number(f.min_value) : undefined, title: f.title || undefined } } });
            setF(null); r.reload(); }, "Automation saved")}>Save</button> <button className="secondary" onClick={() => setF(null)}>Cancel</button></div>}
        {a.view}
      </>}
    </Card>
  );
}

function Backup() {
  const a = useAction();
  return (
    <Card title="Backup">
      <p className="small">Download every business table as a JSON file. Passwords, sign-in secrets, sessions and keys are left out. Cloudflare D1 also keeps 30 days of point-in-time history for restores.</p>
      <button disabled={a.busy} onClick={() => a.run(() => download("/admin/backup", `leadlens-backup-${new Date().toISOString().slice(0, 10)}.json`), "Backup downloaded")}>Download backup</button>
      {a.view}
    </Card>
  );
}

function Retention() {
  const r = useAsync(() => api<any>("/admin/retention"), []);
  const [v, setV] = useState<any>(null);
  const a = useAction();
  const p = v || r.data?.policy;
  const fields: [string, string][] = [["audit_log_years", "Audit log (years)"], ["login_history_months", "Sign-in history (months)"], ["transcripts_months", "Transcripts (months)"],
    ["notifications_months", "Notifications (months)"], ["deleted_accounts_days", "Deleted accounts (days)"]];
  return (
    <Card title="Data retention policy">
      <Loading on={r.loading} /><Err e={r.error} />
      {p && <>
        <p className="small muted">{r.data.policy.note}</p>
        <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>{fields.map(([k, l]) => <label key={k} className="small">{l} <input style={{ width: 70 }} value={p[k]} onChange={(e) => setV({ ...p, [k]: e.target.value })} /></label>)}</div>
        <button disabled={!v || a.busy} onClick={() => a.run(async () => { await api("/admin/retention", { method: "PUT", body: Object.fromEntries(fields.map(([k]) => [k, Number(p[k])])) }); setV(null); r.reload(); }, "Policy saved")}>Save policy</button>
        <p className="muted small">Rows today: audit {r.data.counts.audit_logs}, sign-ins {r.data.counts.login_history}, transcripts {r.data.counts.transcripts}, notifications {r.data.counts.notifications}.</p>
        {a.view}
      </>}
    </Card>
  );
}

function SyncHistory() {
  const r = useAsync(() => api<any>("/admin/sync-history"), []);
  return (
    <Card title="Sync history">
      <Loading on={r.loading} /><Err e={r.error} />
      {r.data && <>
        <p className="small">Last Salesforce upload: <b>{fmt(r.data.salesforce_reports.last_success)}</b> · last background check: <b>{fmt(r.data.scheduler.last_success)}</b>
          {r.data.scheduler.last_failure && <> · last failed check {fmt(r.data.scheduler.last_failure)}</>}</p>
        <ul className="list small">{r.data.integrations.map((x: any) => <li key={x.name}><b>{x.name}</b> <Badge tone="warn">{x.status}</Badge> {x.note}</li>)}</ul>
        <details><summary className="small">Background checks ({r.data.scheduler.history.length})</summary>
          <ul className="list small">{r.data.scheduler.history.map((j: any) => <li key={j.id}>{fmt(j.started_at)} · {j.trigger} · <Badge tone={j.status === "ok" ? "ok" : "bad"}>{j.status}</Badge> {j.error || ""}</li>)}</ul></details>
        <details><summary className="small">Uploads ({r.data.salesforce_reports.history.length})</summary>
          <ul className="list small">{r.data.salesforce_reports.history.map((i: any) => <li key={i.id}>{fmt(i.uploaded_at)} · {i.filename} · {i.status} · {i.row_count ?? "—"} rows</li>)}</ul></details>
      </>}
    </Card>
  );
}
