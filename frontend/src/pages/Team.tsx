import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { Avatar, Card, CountUp, Err, Loading, Ring, Spark, useAsync } from "../components/ui";
import { useUser } from "../App";
import { LostReasonPicker, SinceLastUpload, TargetsCard, lostLabel, money, when } from "../components/insights";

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

/** Lost-reason themes: plain keyword matching on the pain points from the latest call, so every count links back to real quotes. */
const THEMES: [string, RegExp][] = [
  ["Price / EMI", /\b(price|fee|fees|cost|costly|expensive|afford|budget|emi|loan|money|discount)/i],
  ["Timing / exams", /\b(time|timing|later|exam|exams|busy|next (month|year)|after|schedule|semester)/i],
  ["Not reachable", /(not reachable|unreachable|no answer|not answering|did ?n.t pick|switched off|no response|busy line)/i],
  ["Chose another provider", /\b(competitor|another (institute|provider|course)|other institute|already (enrolled|joined)|coursera|upgrad|udemy)/i],
  ["Course fit", /\b(syllabus|curriculum|course (fit|content)|not relevant|level|prerequisite|placement|job guarantee)/i],
];
const themeOf = (t: string | null, picked?: string | null) => lostLabel(picked) || (t ? THEMES.find(([, re]) => re.test(t))?.[0] || "Other reason" : "No reason captured");
const SC: Record<string, string> = { NEW: "#cbd5e1", ATC: "#f2b544", IC: "#3b82f6", OH: "#7c3aed", INACTIVE: "#78716c", NOT_INTERESTED: "#dc2626", CONVERTED: "#15803d", REACTIVATED: "#0ea5e9", AI_REACTIVATED: "#2dd4bf" };
const PERIODS: [string, string][] = [["all", "All time"], ["this", "This month"], ["last", "Last month"], ["jfm", "JFM"], ["jan", "Jan"], ["feb", "Feb"], ["mar", "Mar"], ["custom", "Custom"]];

export default function Team() {
  const admin = useUser().role === "admin";
  const [preset, setPreset] = useState("all");
  const [cf, setCf] = useState(""), [ct, setCt] = useState("");
  const [owner, setOwner] = useState(""), [age, setAge] = useState(7);
  const [theme, setTheme] = useState("");
  const users = useAsync(() => (admin ? api("/users") : Promise.resolve([])), [admin]);
  const [from, to] = range(preset, cf, ct);
  const d = useAsync(() => api(`/dashboard/management?${new URLSearchParams({ from, to, age: String(age), ...(owner ? { owner_id: owner } : {}) })}`), [from, to, owner, age]);
  const today = useAsync(() => Promise.all([api("/leads/summary").catch(() => null), api("/followups/tracker").catch(() => null)]));
  const listQs = (stage: string) => `/leads?${new URLSearchParams({ stage, ...(from && { from }), ...(to && { to }), ...(owner && { owner_id: owner }) })}`;
  const r = d.data, t = r?.totals, total = t?.leads || 0, valid = total - (t?.junk || 0);
  const rate = (o: any) => (o.total - (o.junk || 0) > 0 ? o.converted / (o.total - (o.junk || 0)) : 0);
  const best = Math.max(0.0001, ...(r?.by_owner || []).map(rate));
  const topId = r?.by_owner?.length ? [...r.by_owner].filter((o: any) => o.total >= 5).sort((a: any, b: any) => rate(b) - rate(a))[0]?.owner_id : null;
  const lost = (r?.lost || []).map((x: any) => ({ ...x, theme: themeOf(x.reason, x.picked) }));
  const picked = lost.filter((x: any) => x.picked).length;
  const themes = Object.entries(lost.reduce((m: any, x: any) => ({ ...m, [x.theme]: (m[x.theme] || 0) + 1 }), {})).sort((a: any, b: any) => b[1] - a[1]) as [string, number][];
  const shown = theme ? lost.filter((x: any) => x.theme === theme) : lost;
  const quote = shown.find((x: any) => x.reason || x.picked_note);
  const [sum, fu] = today.data || [];
  const targetMonth = ["jan", "feb", "mar", "this", "last"].includes(preset) ? from.slice(0, 7) : iso(new Date()).slice(0, 7);
  const periodName = preset === "custom" ? `${cf || "start"} to ${ct || "today"}` : PERIODS.find(([k]) => k === preset)?.[1] || "";
  const [copied, setCopied] = useState(false);
  const summary = () => r ? [
    `LeadLens team report · ${periodName}${owner ? ` · ${(users.data || []).find((u: any) => String(u.id) === owner)?.full_name || ""}` : ""}`,
    `Data as of ${when(r.data_as_of)}`,
    `Leads created: ${total} (${t.junk} junk or duplicate left out)`,
    `Converted from these leads: ${t.converted} (${pct(t.converted, valid)})`,
    `Closed in the period (by close date): ${t.closed_in_period}, revenue ${money(t.revenue_in_period)}, collected ${money(t.collected_in_period)}`,
    `Lost: ${t.lost}. Top reasons: ${themes.slice(0, 3).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}`,
    `Going cold (${age}+ days): ${r.ageing_total ?? r.ageing.length}`,
    ``, `By ISM:`, ...r.by_owner.map((o: any) => `- ${o.owner}: ${o.total} leads, ${o.converted} converted (${pct(o.converted, o.total - (o.junk || 0))}), ${o.closed_in_period} closed in period, ${o.lost} lost`),
  ].join("\n") : "";
  const copy = () => navigator.clipboard?.writeText(summary()).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }).catch(() => {});
  const needs = sum && fu ? { tat: sum.tat_alerts.length, broken: fu.broken_promises.length, overdue: fu.overdue_tasks.length } : null;
  const monthly = (r?.monthly || []).map((m: any) => m.total);
  const trend = monthly.length > 1 ? monthly[monthly.length - 1] - monthly[monthly.length - 2] : null;
  return (
    <>
      <div className="pagehead">
        <div><div className="eyebrow">{new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short" })}{admin ? "" : " · your leads"}{r?.data_as_of && ` · data as of ${when(r.data_as_of)}`}</div>
          <h1>Team pulse</h1><div className="printonly small">{periodName} · printed {when(new Date().toISOString())}</div></div>
        <div className="row noprint" style={{ gap: 8 }}>
          {r && total > 0 && <><button className="secondary" onClick={copy}>{copied ? "Copied" : "Copy summary"}</button><button className="secondary" onClick={() => window.print()}>Print / PDF</button></>}
          <div className="pills" role="group" aria-label="Period">{PERIODS.map(([k, l]) => <button key={k} className={preset === k ? "on" : ""} aria-pressed={preset === k} onClick={() => setPreset(k)}>{l}</button>)}</div>
          {admin && <select aria-label="ISM" style={{ width: "auto", borderRadius: 999 }} value={owner} onChange={(e) => setOwner(e.target.value)}><option value="">All ISMs</option>
            {(users.data || []).filter((u: any) => u.role === "ism").map((u: any) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select>}
        </div>
      </div>
      {preset === "custom" && <div className="row" style={{ marginBottom: 12 }}><input type="date" aria-label="From" style={{ width: "auto" }} value={cf} onChange={(e) => setCf(e.target.value)} /><input type="date" aria-label="To" style={{ width: "auto" }} value={ct} onChange={(e) => setCt(e.target.value)} /></div>}
      <Err e={d.error} /><Loading on={d.loading} />
      {r && !total && <Card title="No leads in this period"><span className="muted">Pick a different period, or upload a newer Salesforce report.</span></Card>}
      {r && total > 0 && <>
        <div className="kpis">
          <div className="kpi"><span className="k">Leads in period</span><span className="v num"><CountUp to={total} /></span>
            <Spark values={monthly} />{trend != null && <span className="small" style={{ color: trend >= 0 ? "var(--ok)" : "var(--bad)", fontWeight: 600 }}>{trend >= 0 ? "+" : ""}{trend} vs previous month</span>}</div>
          <div className="kpi" style={{ flexDirection: "row", alignItems: "center", gap: 14 }}><Ring value={valid ? t.converted / valid : 0} label={`Conversion ${pct(t.converted, valid)}`} />
            <div><span className="k">Converted</span><div className="v num"><CountUp to={t.converted} /></div><span className="small muted">{pct(t.converted, valid)} of leads · {t.lost} lost{t.junk ? ` · ${t.junk} junk or duplicate left out` : ""}</span></div></div>
          <div className="kpi"><span className="k">Closed in period (by close date)</span><span className="v num"><CountUp to={t.closed_in_period} /></span>
            <span className="small muted">{money(t.revenue_in_period)} revenue · {money(t.collected_in_period)} collected{t.closed_without_value ? ` · ${t.closed_without_value} without a deal value` : ""}</span></div>
          <div className="kpi"><span className="k">Calls logged</span><span className="v num"><CountUp to={t.calls} /></span>
            <div className="bar"><i style={{ width: pct(t.transcribed, t.calls).replace("—", "0%"), background: "var(--amber)" }} /></div><span className="small muted">{pct(t.transcribed, t.calls)} have a transcript</span></div>
          <div className="kpi dark"><span className="k">Needs attention now</span><span className="v num">{needs ? <CountUp to={needs.tat + needs.broken + needs.overdue} /> : "—"}</span>
            {needs && <span className="small" style={{ color: "#e4e1d8" }}>{needs.tat} TAT alerts · {needs.broken} broken promises · {needs.overdue} overdue tasks</span>}</div>
        </div>
        <Card title="Lead river" actions={<span className="small muted">Where the {total} leads stand now. Click a band to open them.</span>}>
          <div className="river">{r.funnel.filter((f: any) => f.n).map((f: any) => <Link key={f.stage} to={listQs(f.stage)} title={`${f.label}: ${f.n}`} className={`s-${f.stage}`} style={{ flex: f.n }} />)}</div>
          <div className="legend">{r.funnel.map((f: any) => <Link key={f.stage} to={listQs(f.stage)} style={{ borderLeftColor: SC[f.stage] || "var(--line)" }}>
            <span className="small" style={{ color: "var(--muted)" }}>{f.label}</span><b className="num">{f.n}</b><span className="small muted">{pct(f.n, total)}</span></Link>)}</div>
        </Card>
        <TargetsCard month={targetMonth} />
        <SinceLastUpload />
        <div className="grid">
          <Card title="ISM leaderboard">
            <div className="tablewrap"><table><thead><tr><th>ISM</th><th>Leads</th><th style={{ minWidth: 150 }}>Conversion</th><th title="Closed in the period, by close date">Closed</th><th>Open</th><th>Lost</th><th title="Junk or duplicate">Junk</th><th>Stuck</th></tr></thead>
              <tbody>{r.by_owner.map((o: any) => { const c = rate(o); return <tr key={o.owner_id ?? "none"}>
                <td><div className="row" style={{ gap: 8, flexWrap: "nowrap" }}><Avatar name={o.owner || "?"} /><b style={{ whiteSpace: "nowrap" }}>{o.owner}</b>{o.owner_id === topId && c > 0 && <span className="top">★ top</span>}</div></td>
                <td className="num">{o.total}</td>
                <td><div className="row" style={{ gap: 6, flexWrap: "nowrap" }}><div className="bar" style={{ flex: 1 }}><i style={{ width: `${(100 * c) / best}%` }} /></div><span className="num">{pct(o.converted, o.total - (o.junk || 0))}</span></div></td>
                <td className="num">{o.closed_in_period}</td><td className="num">{o.open}</td><td className="num">{o.lost}</td><td className="num muted">{o.junk || 0}</td><td className="num" style={{ color: (o.stuck || 0) >= 5 ? "var(--warn)" : undefined, fontWeight: (o.stuck || 0) >= 5 ? 700 : undefined }}>{o.stuck || 0}</td></tr>; })}</tbody></table></div>
          </Card>
          <Card title="Going cold" actions={<label className="small muted row" style={{ margin: 0, gap: 6 }}>Stuck after <input type="number" min={1} value={age} style={{ width: 64 }} onChange={(e) => setAge(Math.max(1, Number(e.target.value) || 7))} /> days</label>}>
            {r.ageing_total > r.ageing.length && <p className="small muted" style={{ marginTop: 0 }}>{r.ageing_total} stuck; the {r.ageing.length} longest are listed.</p>}
            {r.ageing.length ? <div style={{ maxHeight: 420, overflow: "auto" }}>{[...r.ageing].sort((a: any, b: any) => b.days - a.days).map((x: any) => (
              <Link key={x.id} to={`/leads/${x.id}`} className="cold"><span className={`days num ${x.days >= age * 2 ? "hot" : "warm"}`}>{x.days}d</span>
                <span style={{ flex: 1 }}><b>{x.name}</b><span className="small muted" style={{ display: "block" }}>{x.status} · {x.owner || "Unassigned"}</span></span>
                <span className="small" style={{ color: "var(--brand)", fontWeight: 600 }}>Open</span></Link>))}</div>
              : <span className="muted small">Nothing stuck. Stage age builds up as you upload the report each day.</span>}
          </Card>
        </div>
        <Card title="Why we lose" kind="calculated" actions={<span className="small muted">{t.lost} lost leads{lost.length < t.lost ? ` (latest ${lost.length} shown)` : ""} · Lost = {r.lost_rule}</span>}>
          <p className="small muted" style={{ margin: 0 }}>A reason picked by the ISM comes first ({picked} of {lost.length} picked); otherwise keywords in the pain points from the latest call. Click a theme to see the leads and their words.</p>
          <div className="chips">{themes.map(([k, n]) => <button key={k} className={`chip${theme === k ? " on" : ""}`} aria-pressed={theme === k} onClick={() => setTheme(theme === k ? "" : k)}>{k} <span className="n num">{n}</span></button>)}</div>
          {quote && <blockquote className="evidence">“{(quote.picked_note || quote.reason).slice(0, 260)}{(quote.picked_note || quote.reason).length > 260 ? "…" : ""}”<span className="small" style={{ display: "block", color: "var(--warn)", marginTop: 4 }}>{quote.theme} · <Link to={`/leads/${quote.id}`}>{quote.name}</Link> · latest call pain points</span></blockquote>}
          {shown.length > 0 && <div className="tablewrap" style={{ maxHeight: 420, marginTop: 10 }}><table><thead><tr><th>Lead</th><th>Reason</th><th>Pain points from the latest call</th></tr></thead>
            <tbody>{[...shown].sort((a: any, b: any) => Number(!!b.reason) - Number(!!a.reason)).map((x: any) => <tr key={x.id}>
              <td><Link to={`/leads/${x.id}`}>{x.name}</Link><div className="small muted">{x.owner} · {x.status}</div></td><td className="small">{x.picked ? <b>{x.theme}</b> : <span className="muted">{x.theme}</span>}<div style={{ marginTop: 4 }}><LostReasonPicker compact leadId={x.id} value={x.picked} onSaved={d.reload} /></div>{x.picked_note && <div className="small">“{x.picked_note}”</div>}</td>
              <td className="small" style={{ whiteSpace: "pre-wrap" }}>{x.reason ? x.reason.slice(0, 420) + (x.reason.length > 420 ? "…" : "") : <span className="muted">No pain points recorded</span>}</td></tr>)}</tbody></table></div>}
        </Card>
        <Card title="By month">
          <p className="small muted" style={{ marginTop: 0 }}>Leads and conversion by the month the lead was created; Closed by the month it was marked Converted.</p>
          <table><thead><tr><th>Month</th><th>Leads created</th><th>Converted</th><th>Conversion rate</th><th>Closed that month</th></tr></thead>
            <tbody>{r.monthly.map((m: any) => { const [yy, mo] = m.month.split("-"); return <tr key={m.month}><td>{MON[+mo - 1]} {yy}</td><td className="num">{m.total}</td><td className="num">{m.converted}</td><td className="num">{pct(m.converted, m.total - (m.junk || 0))}</td><td className="num">{m.closed}</td></tr>; })}</tbody></table>
        </Card>
      </>}
    </>
  );
}
