import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { Card, Err, Loading, useAsync } from "../components/ui";
import { useUser } from "../App";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pct = (a: number, b: number) => (b ? `${Math.round((100 * (a || 0)) / b)}%` : "—");
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Period presets of the first LeadLens build: JFM is the coming (or current) January to March. */
function range(p: string, from: string, to: string): [string, string] {
  const d = new Date(), y = d.getFullYear(), m = d.getMonth(), jfmY = m >= 3 ? y + 1 : y;
  const mm = (yy: number, a: number, b: number): [string, string] => [iso(new Date(yy, a, 1)), iso(new Date(yy, b + 1, 0))];
  const r: Record<string, [string, string]> = { all: ["", ""], this: mm(y, m, m), last: mm(m ? y : y - 1, m ? m - 1 : 11, m ? m - 1 : 11),
    jfm: mm(jfmY, 0, 2), jan: mm(jfmY, 0, 0), feb: mm(jfmY, 1, 1), mar: mm(jfmY, 2, 2), custom: [from, to] };
  return r[p];
}

export default function Team() {
  const admin = useUser().role === "admin";
  const [preset, setPreset] = useState("all");
  const [cf, setCf] = useState(""), [ct, setCt] = useState("");
  const [owner, setOwner] = useState(""), [age, setAge] = useState(7);
  const users = useAsync(() => (admin ? api("/users") : Promise.resolve([])), [admin]);
  const [from, to] = range(preset, cf, ct);
  const d = useAsync(() => api(`/dashboard/management?${new URLSearchParams({ from, to, age: String(age), ...(owner ? { owner_id: owner } : {}) })}`), [from, to, owner, age]);
  const r = d.data, t = r?.totals, total = t?.leads || 0;
  const best = Math.max(0.0001, ...(r?.by_owner || []).map((o: any) => (o.total ? o.converted / o.total : 0)));
  return (
    <>
      <h1>Team dashboard</h1>
      <p className="muted">Pipeline and team performance for leads created in the chosen period{admin ? "" : " (your leads)"}.</p>
      <div className="row" style={{ marginBottom: 12, flexWrap: "wrap", gap: 10 }}>
        <label>Period <select value={preset} onChange={(e) => setPreset(e.target.value)}>
          <option value="all">All time</option><option value="this">This month</option><option value="last">Last month</option>
          <option value="jfm">JFM (Jan–Mar)</option><option value="jan">January</option><option value="feb">February</option>
          <option value="mar">March</option><option value="custom">Custom dates</option></select></label>
        {preset === "custom" && <><input type="date" value={cf} onChange={(e) => setCf(e.target.value)} /><input type="date" value={ct} onChange={(e) => setCt(e.target.value)} /></>}
        {admin && <label>ISM <select value={owner} onChange={(e) => setOwner(e.target.value)}><option value="">All ISMs</option>
          {(users.data || []).filter((u: any) => u.role === "ism").map((u: any) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select></label>}
        <label>Stuck after (days) <input type="number" min={1} value={age} style={{ width: 80 }} onChange={(e) => setAge(Math.max(1, Number(e.target.value) || 7))} /></label>
      </div>
      <Err e={d.error} /><Loading on={d.loading} />
      {r && !total && <Card title="No leads in this period"><span className="muted">Pick a different period, or upload a newer Salesforce report.</span></Card>}
      {r && total > 0 && <>
        <div className="stages">
          {[["Leads", total], ["Converted", t.converted], ["Conversion rate", pct(t.converted, total)], ["Lost", t.lost], ["Calls", t.calls], ["Calls with transcript", t.transcribed]]
            .map(([k, v]) => <div key={k as string} className="stage"><span className="muted small">{k}</span><b>{v}</b></div>)}
        </div>
        <Card title="Pipeline">
          <p className="small muted">Where the {total} leads stand now (Salesforce status).</p>
          <div className="row" style={{ height: 14, borderRadius: 7, overflow: "hidden", gap: 0 }}>
            {r.funnel.map((f: any, i: number) => <div key={i} title={`${f.label}: ${f.n}`} className={`stagebar s-${f.stage}`} style={{ width: `${(100 * f.n) / total}%`, height: "100%" }} />)}
          </div>
          <div className="row small" style={{ flexWrap: "wrap", marginTop: 8 }}>{r.funnel.map((f: any, i: number) => <span key={i}><span className={`dot s-${f.stage}`} /> {f.label} <b>{f.n}</b> <span className="muted">{pct(f.n, total)}</span></span>)}</div>
        </Card>
        <Card title="ISM performance">
          <div className="tablewrap"><table><thead><tr><th>ISM</th><th>Leads</th><th>Converted</th><th style={{ minWidth: 160 }}>Conversion rate</th><th>Open</th><th>Lost</th></tr></thead>
            <tbody>{r.by_owner.map((o: any) => { const c = o.total ? o.converted / o.total : 0; return <tr key={o.owner_id ?? "none"}>
              <td><b>{o.owner}</b></td><td>{o.total}</td><td>{o.converted}</td>
              <td><div className="row" style={{ gap: 6 }}><div style={{ flex: 1, background: "#e9edf5", borderRadius: 4, height: 8 }}><div style={{ width: `${(100 * c) / best}%`, background: "#3b5bdb", height: 8, borderRadius: 4 }} /></div>{pct(o.converted, o.total)}</div></td>
              <td>{o.open}</td><td>{o.lost}</td></tr>; })}</tbody></table></div>
        </Card>
        <div className="grid">
          <Card title={`Stuck leads (${age}+ days in the same stage)`}>
            {r.ageing.length ? <div className="tablewrap"><table><thead><tr><th>Lead</th><th>Stage</th><th>ISM</th><th>Days</th></tr></thead>
              <tbody>{r.ageing.map((x: any) => <tr key={x.id}><td><Link to={`/leads/${x.id}`}>{x.name}</Link></td><td>{x.status}</td><td>{x.owner}</td><td><b>{x.days}</b></td></tr>)}</tbody></table></div>
              : <span className="muted small">Nothing stuck. Stage age builds up as you upload the report each day.</span>}
          </Card>
          <Card title="Why leads were lost">
            <p className="small muted">{r.lost.length} lost leads, {r.lost.filter((x: any) => x.reason).length} with pain points from Revenue.io. Lost = {r.lost_rule}.</p>
            {r.lost.length > 0 && <div className="tablewrap" style={{ maxHeight: 420 }}><table><thead><tr><th>Lead</th><th>Reason from the latest call</th></tr></thead>
              <tbody>{[...r.lost].sort((a: any, b: any) => Number(!!b.reason) - Number(!!a.reason)).map((x: any) => <tr key={x.id}>
                <td><Link to={`/leads/${x.id}`}>{x.name}</Link><div className="small muted">{x.owner} · {x.status}</div></td>
                <td className="small" style={{ whiteSpace: "pre-wrap" }}>{x.reason ? x.reason.slice(0, 420) + (x.reason.length > 420 ? "…" : "") : <span className="muted">No pain points recorded</span>}</td></tr>)}</tbody></table></div>}
          </Card>
        </div>
        <Card title="By month created">
          <table><thead><tr><th>Month</th><th>Leads</th><th>Converted</th><th>Conversion rate</th></tr></thead>
            <tbody>{r.monthly.map((m: any) => { const [yy, mo] = m.month.split("-"); return <tr key={m.month}><td>{MON[+mo - 1]} {yy}</td><td>{m.total}</td><td>{m.converted}</td><td>{pct(m.converted, m.total)}</td></tr>; })}</tbody></table>
        </Card>
      </>}
    </>
  );
}
