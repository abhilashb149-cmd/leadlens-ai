import { ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import { api, fmt, fmtDate } from "../api";
import { useUser } from "../App";
import { Badge, Card, Err, KV, Loading, useAction, useAsync } from "../components/ui";

const PERIODS: [string, string][] = [["today", "Today"], ["week", "This week"], ["month", "This month"]];
const num = (n: number | null | undefined, unit = "") => (n === null || n === undefined ? "—" : `${Number(n).toLocaleString()}${unit}`);
const money = (n: number | null | undefined, cur = "INR") => (n === null || n === undefined ? "—" : `${cur} ${Math.round(Number(n)).toLocaleString()}`);

function PeriodTabs({ v, set }: { v: string; set: (s: string) => void }) {
  return <div className="tabs">{PERIODS.map(([k, l]) => <button key={k} className={v === k ? "on" : ""} onClick={() => set(k)}>{l}</button>)}</div>;
}

function Delta({ cur, prev, good = "up" }: { cur: number | null; prev: number | null; good?: "up" | "down" }) {
  if (cur === null || prev === null || cur === undefined || prev === undefined) return null;
  const d = Math.round((cur - prev) * 10) / 10;
  if (!d) return <span className="muted small">same as before</span>;
  const better = good === "up" ? d > 0 : d < 0;
  return <span className={`small ${better ? "ok-text" : "bad-text"}`} style={{ color: better ? "var(--ok, #1a7f37)" : "var(--bad, #c62828)" }}>{d > 0 ? "▲" : "▼"} {Math.abs(d).toLocaleString()} vs previous</span>;
}

// ------------------------------------------------------------ Command Centre (Phase 7)
export function CommandCentre() {
  const [p, setP] = useState("month");
  const r = useAsync(() => api<any>(`/command-centre?period=${p}`), [p]);
  const d = r.data;
  const tiles: [string, string, string, "up" | "down"][] = [["new_leads", "New leads", "", "up"], ["tat_met_pct", "First call within TAT", "%", "up"],
    ["attempts", "Call attempts", "", "up"], ["connect_rate_pct", "Connect rate", "%", "up"], ["conversions", "Conversions", "", "up"],
    ["net_collected", "Net collected (INR)", "", "up"], ["broken_promises", "Broken promises", "", "down"]];
  return (
    <>
      <h1>Command Centre</h1>
      <PeriodTabs v={p} set={setP} />
      <Loading on={r.loading} /><Err e={r.error} />
      {d && <>
        <p className="muted small">{d.scope} · {d.period.label}, compared with the same length of time before it.</p>
        {d.freshness.stale && <div className="alert warn">The last Salesforce upload was {d.freshness.last_import ? fmt(d.freshness.last_import) : "never"}. Numbers may be out of date.</div>}
        <div className="kpis">{tiles.map(([k, l, u, g]) => <div key={k} className="kpi"><div className="k">{l}</div>
          <div className="v">{num(d.current[k], u)}</div><Delta cur={d.current[k]} prev={d.previous[k]} good={g} /></div>)}</div>
        <Card title="Needs attention now">
          <KV items={[["Overdue follow-ups", <Link to="/followups">{num(d.now.overdue_tasks)}</Link>],
            ["New leads past TAT, not called", <Link to="/leads?stage=NEW">{num(d.now.tat_breaches_open)}</Link>],
            ["Open leads with no owner", num(d.now.unassigned)],
            ["Converted with no payment recorded", <Link to="/revenue">{num(d.now.converted_without_payment)}</Link>]]} />
        </Card>
        <p className="muted small">Last upload {fmt(d.freshness.last_import)} · last background check {fmt(d.freshness.last_check)}</p>
      </>}
    </>
  );
}

// ------------------------------------------------------------ Ask LeadLens (Phase 8)
export function Ask() {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<any>(null);
  const a = useAction();
  const samples = ["How many conversions this month?", "Collections this week", "Overdue follow-ups", "Leads not called within TAT", "Top ISM this month"];
  const ask = (text: string) => a.run(async () => setRes(await api("/ask", { method: "POST", body: { question: text } })), "Answered");
  return (
    <>
      <h1>Ask LeadLens</h1>
      <p className="muted">Ask about leads, conversions, collections, follow-ups, first calls or top ISMs. Answers come from LeadLens records only.</p>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (q.trim().length >= 2) ask(q.trim()); }}>
        <input style={{ maxWidth: 480 }} placeholder="Type a question" value={q} onChange={(e) => setQ(e.target.value)} />
        <button disabled={a.busy || q.trim().length < 2}>Ask</button>
      </form>
      <div className="row" style={{ gap: 6, flexWrap: "wrap", margin: "8px 0" }}>{samples.map((s) => <button key={s} className="secondary small" onClick={() => { setQ(s); ask(s); }}>{s}</button>)}</div>
      {res && <Card title="Answer">
        <p style={{ fontSize: 16 }}>{res.answer}</p>
        {res.records?.length > 0 && <ul className="list">{res.records.map((x: any) => <li key={x.id}><Link to={`/leads/${x.id}`}>{x.name}</Link> <Badge>{x.stage}</Badge></li>)}</ul>}
        <p className="muted small">Based on: {res.used} · {res.period?.label} · {res.data}. {res.method}</p>
      </Card>}
      {!res && a.view}
    </>
  );
}

// ------------------------------------------------------------ Scorecards and coaching (Phase 4)
export function Scorecards() {
  const admin = useUser().role === "admin";
  const [p, setP] = useState("month");
  const [open, setOpen] = useState<number | null>(null);
  const r = useAsync(() => api<any>(`/scorecards?period=${p}`), [p]);
  const d = r.data;
  return (
    <>
      <h1>ISM Scorecards</h1>
      <PeriodTabs v={p} set={setP} />
      <Loading on={r.loading} /><Err e={r.error} />
      {d && <>
        <div className="table-wrap"><table>
          <thead><tr><th>ISM</th><th>Score</th><th>TAT met</th><th>Connect</th><th>Calls/day</th><th>Tasks on time</th><th>Promises kept</th><th>Conversion</th><th>Net collected</th><th>Coaching</th></tr></thead>
          <tbody>{d.isms.map((x: any) => <tr key={x.user_id}>
            <td>{x.name}{!x.active && <> <Badge tone="warn">inactive</Badge></>}</td>
            <td><b>{x.score ?? "—"}</b> <span className="muted small">({x.measures_used}/5 measures)</span></td>
            <td>{num(x.tat_met_pct, "%")} <span className="muted small">of {x.tat_cases}</span></td>
            <td>{num(x.connect_rate_pct, "%")} <span className="muted small">of {x.attempts}</span></td>
            <td>{num(x.attempts_per_day)}</td>
            <td>{num(x.task_on_time_pct, "%")} <span className="muted small">of {x.tasks_due}</span></td>
            <td>{num(x.promise_kept_pct, "%")} <span className="muted small">of {x.promises_due}</span></td>
            <td>{x.conversions} <span className="muted small">({num(x.conversion_rate_pct, "%")})</span></td>
            <td>{money(x.net_collected)}</td>
            <td><button className="link small" onClick={() => setOpen(open === x.user_id ? null : x.user_id)}>{x.coaching_notes} note{x.coaching_notes === 1 ? "" : "s"}</button></td>
          </tr>)}</tbody></table></div>
        <p className="muted small">Team conversion rate {num(d.team_conversion_rate_pct, "%")} · {d.period.working_days} working days (Mon–Sat).</p>
        {open && <Coaching uid={open} name={d.isms.find((x: any) => x.user_id === open)?.name} admin={admin} onAdded={r.reload} />}
        <Card title="How the score is worked out">
          <ul className="list">{d.formula.measures.map((m: any) => <li key={m.key}><b>{m.label} ({m.weight}%)</b>: {m.how}</li>)}</ul>
          <ul className="list muted small">{d.formula.rules.map((x: string) => <li key={x}>{x}</li>)}</ul>
        </Card>
      </>}
    </>
  );
}

function Coaching({ uid, name, admin, onAdded }: { uid: number; name?: string; admin: boolean; onAdded: () => void }) {
  const r = useAsync(() => api<any[]>(`/coaching/${uid}`), [uid]);
  const [f, setF] = useState({ focus: "", note: "", follow_up_on: "" });
  const a = useAction();
  return (
    <Card title={`Coaching notes: ${name || ""}`}>
      <Err e={r.error} />
      {admin && <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <input style={{ maxWidth: 160 }} placeholder="Focus (e.g. TAT)" value={f.focus} onChange={(e) => setF({ ...f, focus: e.target.value })} />
        <input style={{ maxWidth: 380 }} placeholder="What was agreed" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
        <label className="small">Follow up on <input type="date" value={f.follow_up_on} onChange={(e) => setF({ ...f, follow_up_on: e.target.value })} /></label>
        <button disabled={f.note.trim().length < 3 || a.busy} onClick={() => a.run(async () => {
          await api(`/coaching/${uid}`, { method: "POST", body: { focus: f.focus || undefined, note: f.note, follow_up_on: f.follow_up_on ? new Date(f.follow_up_on + "T10:00:00+05:30").toISOString() : undefined } });
          setF({ focus: "", note: "", follow_up_on: "" }); r.reload(); onAdded(); }, "Note added")}>Add note</button>
      </div>}
      {a.view}
      <ul className="list">{r.data?.length ? r.data.map((n) => <li key={n.id}><b>{n.focus || "General"}</b>: {n.note} <span className="muted small">· {n.author} · {fmtDate(n.created_at)}{n.follow_up_on ? ` · follow up ${fmtDate(n.follow_up_on)}` : ""}</span></li>) : <li className="muted">No notes yet</li>}</ul>
    </Card>
  );
}

// ------------------------------------------------------------ Call reviews (Phase 5)
const CRIT_LABEL: Record<string, string> = { opening: "Opening", needs_discovery: "Needs discovery", product_fit: "Product fit", objection_handling: "Objection handling", next_step: "Next step agreed", compliance: "Compliance" };
export function CallReviews() {
  const admin = useUser().role === "admin";
  const r = useAsync(() => api<any>("/call-reviews"), []);
  const [cid, setCid] = useState<number | null>(null);
  return (
    <>
      <h1>Call Reviews</h1>
      <Loading on={r.loading} /><Err e={r.error} />
      {r.data && <>
        <p className="muted small">{r.data.note}</p>
        {cid && <ReviewForm cid={cid} criteria={r.data.criteria} admin={admin} onDone={() => { setCid(null); r.reload(); }} />}
        {admin && <Card title={`Calls waiting for review (${r.data.queue.length})`}>
          <div className="table-wrap"><table><thead><tr><th>When</th><th>Lead</th><th>ISM</th><th>Length</th><th>Transcript</th><th></th></tr></thead>
            <tbody>{r.data.queue.map((c: any) => <tr key={c.id}><td>{fmt(c.occurred_at)}</td><td><Link to={`/leads/${c.lead_id}`}>{c.lead_name}</Link></td><td>{c.ism || "—"}</td>
              <td>{c.duration_seconds ? `${Math.round(c.duration_seconds / 60)} min` : "—"}</td><td>{c.has_transcript ? "Yes" : "No"}</td>
              <td><button className="small" onClick={() => setCid(c.id)}>Review</button></td></tr>)}</tbody></table></div>
        </Card>}
        <Card title="Reviews">
          {r.data.reviews.length ? <div className="table-wrap"><table><thead><tr><th>Call</th><th>Lead</th><th>ISM</th><th>Overall</th><th>Reviewer</th><th></th></tr></thead>
            <tbody>{r.data.reviews.map((x: any) => <tr key={x.id}><td>{fmt(x.occurred_at)}</td><td><Link to={`/leads/${x.lead_id}`}>{x.lead_name}</Link></td><td>{x.ism}</td>
              <td><b>{x.overall}</b>/5</td><td>{x.reviewer}</td><td><button className="link small" onClick={() => setCid(x.conversation_id)}>{admin ? "Open or re-review" : "Open"}</button></td></tr>)}</tbody></table></div>
            : <span className="muted">No reviews yet</span>}
        </Card>
      </>}
    </>
  );
}

function ReviewForm({ cid, criteria, admin, onDone }: { cid: number; criteria: string[]; admin: boolean; onDone: () => void }) {
  const r = useAsync(() => api<any>(`/conversations/${cid}/review-context`), [cid]);
  const [scores, setScores] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState("");
  const [evidence, setEvidence] = useState("");
  const a = useAction();
  const latest = r.data?.history?.find((h: any) => !h.superseded_at);
  return (
    <Card title="Review this call" actions={<button className="secondary small" onClick={onDone}>Close</button>}>
      <Loading on={r.loading} /><Err e={r.error} />
      {r.data && <>
        <p className="small">{fmt(r.data.call.occurred_at)} · {r.data.call.duration_seconds ? `${Math.round(r.data.call.duration_seconds / 60)} min` : "length unknown"}</p>
        {r.data.transcript ? <pre className="json" style={{ maxHeight: 240, whiteSpace: "pre-wrap" }}>{r.data.transcript.text || r.data.transcript.content || ""}</pre>
          : <p className="muted small">No transcript for this call. Score from the recording.</p>}
        {latest && <p className="small">Current review: <b>{latest.overall}</b>/5 by {latest.reviewer || "an admin"}. {latest.notes}</p>}
        {admin && <>
          <div className="grid3">{criteria.map((k) => <label key={k} className="small">{CRIT_LABEL[k] || k}
            <select value={scores[k] || ""} onChange={(e) => setScores({ ...scores, [k]: Number(e.target.value) })}>
              <option value="">Score</option>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>)}</div>
          <textarea placeholder="Notes for the ISM" value={notes} onChange={(e) => setNotes(e.target.value)} />
          <input placeholder="Evidence (time in the call or a quote)" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
          <button disabled={a.busy || criteria.some((k) => !scores[k])} onClick={() => a.run(async () => {
            await api(`/conversations/${cid}/reviews`, { method: "POST", body: { scores, notes: notes || undefined, evidence: evidence || undefined } }); onDone(); },
            latest ? "Review saved. The earlier one is kept in history." : "Review saved")}>{latest ? "Save new review" : "Save review"}</button>
          {a.view}
        </>}
        {r.data.history?.length > 1 && <details><summary className="small">Earlier reviews ({r.data.history.length - 1})</summary>
          <ul className="list small">{r.data.history.filter((h: any) => h.superseded_at).map((h: any) => <li key={h.id}>{h.overall}/5 · {fmt(h.created_at)} · replaced {fmt(h.superseded_at)}</li>)}</ul></details>}
      </>}
    </Card>
  );
}

// ------------------------------------------------------------ Revenue intelligence (Phase 6)
export function Revenue() {
  const admin = useUser().role === "admin";
  const [p, setP] = useState("month");
  const r = useAsync(() => api<any>(`/revenue?period=${p}`), [p]);
  const d = r.data;
  return (
    <>
      <h1>Revenue</h1>
      <PeriodTabs v={p} set={setP} />
      <Loading on={r.loading} /><Err e={r.error} />
      {d && <>
        {d.totals.length ? d.totals.map((t: any) => <div key={t.currency} className="kpis">
          {([["Received (net)", t.net_received], ["Committed", t.committed], ["Weighted pipeline", t.weighted_pipeline], ["Forecast", t.forecast]] as [string, number][]).map(([l, v]) =>
            <div key={l} className="kpi"><div className="k">{l} · {t.currency}</div><div className="v">{money(v, t.currency)}</div></div>)}
        </div>) : <div className="alert">No pipeline values or payments recorded in this period.</div>}
        {d.target && <p className="small">Target for {d.period.month}: revenue {money(d.target.revenue)}, collection {money(d.target.collection)}, closures {num(d.target.closures)}.</p>}
        {d.reported_not_evidenced?.length > 0 && <div className="alert warn">Collected amounts from the upload without a payment record: {d.reported_not_evidenced.map((x: any) => `${money(x.amount, x.currency)} on ${x.leads} leads`).join(", ")}. These are not counted as received.</div>}
        <Card title="Open pipeline by stage">
          <div className="table-wrap"><table><thead><tr><th>Stage</th><th>Leads</th><th>Value</th><th>Weight</th><th>Weighted</th><th>No value</th></tr></thead>
            <tbody>{d.stages.map((s: any) => <tr key={s.stage + s.currency}><td>{s.label}</td><td>{s.leads}</td><td>{money(s.value, s.currency)}</td><td>{Math.round(s.weight * 100)}%</td><td>{money(s.weighted, s.currency)}</td><td>{s.leads_without_value}</td></tr>)}</tbody></table></div>
          {admin && <Weights w={d.weights} onSaved={r.reload} />}
        </Card>
        <Card title="Revenue leakage">
          <Leak title="Converted, no payment recorded" rows={d.leakage.converted_without_payment} cell={(x) => <><Link to={`/leads/${x.id}`}>{x.name}</Link> · {x.owner || "no owner"} · converted {fmtDate(x.stage_changed_at)}</>} />
          <Leak title="Committed payments overdue" rows={d.leakage.committed_overdue} cell={(x) => <><Link to={`/leads/${x.lead_id}`}>{x.name}</Link> · outstanding {money(x.outstanding, x.currency)} · due {fmtDate(x.first_due)}</>} />
          <Leak title="High-value leads with no activity for 7 days" rows={d.leakage.high_value_idle} cell={(x) => <><Link to={`/leads/${x.id}`}>{x.name}</Link> · {money(x.value, x.currency)} · last touch {fmtDate(x.last_touch)} · {x.owner || "no owner"}</>} />
          <Leak title="Discounts waiting for approval" rows={d.leakage.discounts_waiting} cell={(x) => <><Link to={`/leads/${x.lead_id}`}>{x.name}</Link> · {money(x.amount, x.currency)} · {x.discount_pct}% off</>} />
        </Card>
        <ul className="list muted small">{d.notes.map((n: string) => <li key={n}>{n}</li>)}</ul>
      </>}
    </>
  );
}

function Leak({ title, rows, cell }: { title: string; rows: any[]; cell: (x: any) => ReactNode }) {
  return <details open={rows.length > 0 && rows.length <= 5}><summary><b>{title}</b> <Badge tone={rows.length ? "warn" : "ok"}>{rows.length}</Badge></summary>
    {rows.length ? <ul className="list small">{rows.map((x, i) => <li key={i}>{cell(x)}</li>)}</ul> : <p className="muted small">None</p>}</details>;
}

function Weights({ w, onSaved }: { w: Record<string, number>; onSaved: () => void }) {
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(Object.entries(w).map(([k, x]) => [k, String(x)])));
  const a = useAction();
  return <details><summary className="small">Edit stage weights</summary>
    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>{Object.keys(v).map((k) => <label key={k} className="small">{k} <input style={{ width: 70 }} value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></label>)}
      <button className="small" disabled={a.busy} onClick={() => a.run(async () => { await api("/revenue/weights", { method: "PUT", body: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Number(x)])) }); onSaved(); }, "Weights saved")}>Save</button></div>
    <p className="muted small">Each weight is the chance a lead in that stage converts, from 0 to 1.</p>{a.view}</details>;
}
