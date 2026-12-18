// Team insights (2026-12-18): what changed since the previous upload, monthly ISM targets with pace,
// a lost-reason picker for Not Interested leads, and deal value / collection on Converted leads.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { Card, Err, Loading, useAction, useAsync } from "./ui";

export const LOST_REASONS: [string, string][] = [
  ["price", "Price / EMI"], ["timing", "Timing / not now"], ["course_rejection", "Course not a fit"], ["enrolled_elsewhere", "Chose another provider"],
  ["goal_abandoned", "Dropped the goal"], ["explicit_no_contact", "Asked not to be contacted"], ["other", "Other"],
];
export const lostLabel = (k?: string | null) => LOST_REASONS.find(([c]) => c === k)?.[1] || null;
export const money = (n?: number | null) => (n == null ? "—" : `₹${Math.round(n).toLocaleString("en-IN")}`);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const monthName = (ym: string) => `${MON[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;
export const when = (d?: string | null) => (d ? new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "—");

/** Since the previous upload: new leads, closures, losses and other stage moves. */
export function SinceLastUpload() {
  const d = useAsync(() => api("/changes"));
  const [kind, setKind] = useState("closed");
  const r = d.data;
  const shown = (r?.items || []).filter((x: any) => x.kind === kind);
  const tabs: [string, string][] = [["closed", "Closed"], ["lost", "Lost"], ["moved", "Moved stage"], ["new", "New leads"]];
  return (
    <Card title="Since the last upload" kind="calculated"
      actions={r && <span className="small muted">{r.first_upload ? `First upload ${when(r.latest_upload)}` : `${when(r.previous_upload)} → ${when(r.latest_upload)}`}</span>}>
      <Err e={d.error} /><Loading on={d.loading} />
      {r && <>
        <div className="chips">{tabs.map(([k, l]) => <button key={k} className={`chip${kind === k ? " on" : ""}`} aria-pressed={kind === k} onClick={() => setKind(k)}>{l} <span className="n num">{r.counts[k]}</span></button>)}</div>
        {r.first_upload && <p className="small muted">This is the first upload, so every lead counts as new. Tomorrow's upload shows the real day-to-day changes.</p>}
        {shown.length ? <div className="tablewrap" style={{ maxHeight: 320 }}><table><thead><tr><th>Lead</th><th>ISM</th><th>Change</th><th>When</th></tr></thead>
          <tbody>{shown.slice(0, 150).map((x: any, i: number) => <tr key={i}><td><Link to={`/leads/${x.lead_id}`}>{x.name}</Link></td><td className="small">{x.owner || "—"}</td>
            <td className="small">{x.from_label ? `${x.from_label} → ${x.to_label}` : x.to_label}</td><td className="small muted">{when(x.changed_at)}</td></tr>)}</tbody></table></div>
          : <p className="small muted">Nothing in this group since the previous upload.</p>}
      </>}
    </Card>
  );
}

const pace = (actual: number, target: number | null, elapsed: number) => {
  if (!target) return null;
  const expected = target * elapsed;
  if (actual >= target) return { tone: "ok", text: "Target met" };
  if (elapsed === 0) return { tone: "neutral", text: "Not started" };
  if (actual >= expected * 0.95) return { tone: "ok", text: "On pace" };
  return { tone: "bad", text: `Behind by ${Math.ceil(expected - actual)}` };
};

/** Monthly targets per ISM with actuals by close date and pace for the days gone. Admin edits the targets. */
export function TargetsCard({ month: initial }: { month: string }) {
  const [month, setMonth] = useState(initial);
  useEffect(() => setMonth(initial), [initial]);
  const d = useAsync(() => api(`/targets?month=${month}`), [month]);
  const [edit, setEdit] = useState(false);
  const [vals, setVals] = useState<Record<number, Record<string, string>>>({});
  const a = useAction();
  const r = d.data;
  useEffect(() => {
    if (r) setVals(Object.fromEntries(r.rows.map((x: any) => [x.user_id, { closures: x.closures_target ?? "", revenue: x.revenue_target ?? "", collection: x.collection_target ?? "" }])));
  }, [r]);
  const months = (() => { const out: string[] = []; const t = new Date(); for (let i = -2; i <= 4; i++) { const x = new Date(t.getFullYear(), t.getMonth() + i, 1); out.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`); } if (!out.includes(month)) out.push(month); return out.sort(); })();
  const num = (s: string) => (s === "" || s == null ? null : Number(s));
  const save = () => a.run(() => api("/targets", { method: "PUT", body: { month, rows: Object.entries(vals).map(([u, v]) => ({ user_id: Number(u), closures: num(v.closures), revenue: num(v.revenue), collection: num(v.collection) })) } }))
    .then((ok) => { if (ok) { setEdit(false); d.reload(); } });
  const tot = (k: string) => (r?.rows || []).reduce((s: number, x: any) => s + (Number(x[k]) || 0), 0);
  const noTargets = r && r.rows.every((x: any) => x.closures_target == null && x.revenue_target == null && x.collection_target == null);
  return (
    <Card title={`Targets and pace · ${monthName(month)}`} kind="calculated"
      actions={<div className="row" style={{ gap: 8 }}>
        <select aria-label="Target month" style={{ width: "auto" }} value={month} onChange={(e) => setMonth(e.target.value)}>{months.map((m) => <option key={m} value={m}>{monthName(m)}</option>)}</select>
        {r?.can_edit && !edit && <button className="secondary noprint" onClick={() => setEdit(true)}>Set targets</button>}</div>}>
      <Err e={d.error} /><Loading on={d.loading} />
      {r && <>
        <p className="small muted" style={{ marginTop: 0 }}>Closures counted by the date the lead was marked Converted. Revenue and collection come from the deal value recorded on each Converted lead.
          {r.elapsed > 0 && r.elapsed < 1 && ` ${Math.round(r.elapsed * 100)}% of the month has gone.`}</p>
        {noTargets && !edit && <div className="alert warn small">No targets set for {monthName(month)} yet.{r.can_edit ? " Use Set targets to add them." : ""}</div>}
        <div className="tablewrap"><table><thead><tr><th>ISM</th><th>Closures</th><th>Revenue</th><th>Collected</th><th>Pace</th></tr></thead>
          <tbody>{r.rows.map((x: any) => { const p = pace(x.closed, x.closures_target, r.elapsed); const v = vals[x.user_id] || {};
            const inp = (k: string) => <input type="number" min={0} aria-label={`${x.owner} ${k} target`} style={{ width: 110 }} value={v[k] ?? ""} onChange={(e) => setVals({ ...vals, [x.user_id]: { ...v, [k]: e.target.value } })} />;
            return <tr key={x.user_id}><td><b>{x.owner}</b>{x.closed_without_value > 0 && <div className="small muted">{x.closed_without_value} closure{x.closed_without_value > 1 ? "s" : ""} without a deal value</div>}</td>
              <td className="num">{x.closed}{edit ? <> / {inp("closures")}</> : x.closures_target != null && <span className="muted"> / {x.closures_target}</span>}</td>
              <td className="num">{money(x.revenue)}{edit ? <> / {inp("revenue")}</> : x.revenue_target != null && <span className="muted"> / {money(x.revenue_target)}</span>}</td>
              <td className="num">{money(x.collected)}{edit ? <> / {inp("collection")}</> : x.collection_target != null && <span className="muted"> / {money(x.collection_target)}</span>}</td>
              <td>{p ? <span className={`badge ${p.tone}`}>{p.text}</span> : <span className="muted small">No target</span>}</td></tr>; })}
            {r.rows.length > 1 && <tr><td><b>Team</b></td><td className="num"><b>{tot("closed")}</b>{tot("closures_target") > 0 && <span className="muted"> / {tot("closures_target")}</span>}</td>
              <td className="num"><b>{money(tot("revenue"))}</b>{tot("revenue_target") > 0 && <span className="muted"> / {money(tot("revenue_target"))}</span>}</td>
              <td className="num"><b>{money(tot("collected"))}</b>{tot("collection_target") > 0 && <span className="muted"> / {money(tot("collection_target"))}</span>}</td>
              <td>{(() => { const p = pace(tot("closed"), tot("closures_target") || null, r.elapsed); return p ? <span className={`badge ${p.tone}`}>{p.text}</span> : null; })()}</td></tr>}</tbody></table></div>
        {edit && <p className="row noprint"><button disabled={a.busy} onClick={save}>Save targets</button><button className="secondary" onClick={() => { setEdit(false); d.reload(); }}>Cancel</button></p>}
        {a.view}
      </>}
    </Card>
  );
}

/** Pick or change why a Not Interested lead was lost. */
export function LostReasonPicker({ leadId, value, onSaved, compact }: { leadId: number; value?: string | null; onSaved?: () => void; compact?: boolean }) {
  const [v, setV] = useState(value || "");
  const [note, setNote] = useState("");
  const a = useAction();
  const save = (reason: string, n = "") => reason && a.run(() => api(`/leads/${leadId}/lost-reason`, { method: "PATCH", body: { reason, ...(n && { note: n }) } })).then((ok) => ok && onSaved?.());
  if (compact) return <span className="noprint"><select aria-label="Why lost" style={{ width: "auto", minWidth: 150 }} disabled={a.busy} value={v}
    onChange={(e) => { setV(e.target.value); save(e.target.value); }}><option value="">Pick a reason…</option>{LOST_REASONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>{a.view}</span>;
  return (
    <div>
      <label>Why was this lead lost?</label>
      <select value={v} onChange={(e) => setV(e.target.value)}><option value="">Pick a reason…</option>{LOST_REASONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
      <label>Learner's words (optional)</label><input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      <p><button disabled={a.busy || !v} onClick={() => save(v, note)}>Save reason</button></p>
      {a.view}
    </div>
  );
}

/** Deal value and amount collected on a Converted lead (feeds revenue and collection against targets). */
export function DealCard({ l, reload }: { l: any; reload: () => void }) {
  const [dv, setDv] = useState(l.deal_value ?? "");
  const [ca, setCa] = useState(l.collected_amount ?? "");
  const a = useAction();
  const n = (s: any) => (s === "" || s == null ? null : Number(s));
  return (
    <Card title="Deal value and collection">
      <div className="form">
        <div><label>Deal value (₹)</label><input type="number" min={0} value={dv} onChange={(e) => setDv(e.target.value)} /></div>
        <div><label>Collected so far (₹)</label><input type="number" min={0} value={ca} onChange={(e) => setCa(e.target.value)} /></div>
      </div>
      {n(dv) != null && <p className="small muted">Still to collect: {money(Math.max(0, (n(dv) || 0) - (n(ca) || 0)))}</p>}
      <p className="small muted">Deal value is an estimate. Once a payment is added below, the collected amount comes from the payment records.</p>
      <p><button disabled={a.busy} onClick={() => a.run(() => api(`/leads/${l.id}/deal`, { method: "PATCH", body: { deal_value: n(dv), ...(n(ca) !== n(l.collected_amount) ? { collected_amount: n(ca) } : {}) } })).then((ok) => ok && reload())}>Save</button></p>
      {a.view}
    </Card>
  );
}
