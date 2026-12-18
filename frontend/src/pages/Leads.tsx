import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, fmt, STAGES } from "../api";
import { useUser } from "../App";
import { Badge, Err, Loading, useAsync } from "../components/ui";
import { BulkBar, SavedViews } from "../components/leadtools";

export default function Leads() {
  const [sp, setSp] = useSearchParams();
  const stage = sp.get("stage") || "";
  const [q, setQ] = useState(sp.get("q") || "");
  const page = Number(sp.get("page") || 1);
  // Period and ISM filters arrive from Team pulse links, so the list matches the count that was clicked.
  const extra = Object.fromEntries(["from", "to", "owner_id"].filter((k) => sp.get(k)).map((k) => [k, sp.get(k)!]));
  const r = useAsync(() => api(`/leads?${new URLSearchParams({ ...(stage && { stage }), ...(sp.get("q") && { q: sp.get("q")! }), ...extra, page: String(page) })}`), [stage, sp.get("q"), page, JSON.stringify(extra)]);
  const clearExtra = () => { const n = new URLSearchParams(sp); ["from", "to", "owner_id", "page"].forEach((k) => n.delete(k)); setSp(n); };
  const admin = useUser().role === "admin";
  const [sel, setSel] = useState<number[]>([]);
  const toggle = (id: number) => setSel(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); v ? n.set(k, v) : n.delete(k); if (k !== "page") n.delete("page"); setSp(n); };
  return (
    <>
      <h1>Leads</h1>
      <div className="tabs">
        <button className={!stage ? "on" : ""} onClick={() => set("stage", "")}>All</button>
        {STAGES.map(([c, l]) => <button key={c} className={stage === c ? "on" : ""} onClick={() => set("stage", c)}>{l}</button>)}
      </div>
      <form className="row" onSubmit={(e) => { e.preventDefault(); set("q", q); }}>
        <input style={{ maxWidth: 320 }} placeholder="Search name, email, phone, Lead ID" value={q} onChange={(e) => setQ(e.target.value)} />
        <button>Search</button>
      </form>
      <SavedViews sp={sp} setSp={setSp} />
      {admin && sel.length > 0 && <BulkBar ids={sel} onDone={() => { setSel([]); r.reload(); }} />}
      {Object.keys(extra).length > 0 && <div className="alert small">Filtered from Team pulse:{extra.from || extra.to ? ` created ${extra.from || "start"} to ${extra.to || "today"}` : ""}{extra.owner_id ? ` · ${r.data?.items?.[0]?.owner_name || "one ISM"}` : ""}. <button className="link small" onClick={clearExtra}>Show all leads</button></div>}
      <Err e={r.error} /><Loading on={r.loading} />
      {r.data && <div className="card tablewrap">
        <table>
          <thead><tr>{admin && <th><input type="checkbox" aria-label="Select all on this page" checked={!!r.data.items.length && r.data.items.every((l: any) => sel.includes(l.id))}
            onChange={(e) => setSel(e.target.checked ? [...new Set([...sel, ...r.data.items.map((l: any) => l.id)])] : sel.filter((x) => !r.data.items.some((l: any) => l.id === x)))} /></th>}<th>Learner</th><th>Lead ID</th><th>Stage</th><th>Days in stage</th><th>Owner</th><th>Country</th><th>Course</th><th>Last activity</th><th>Flags</th></tr></thead>
          <tbody>{r.data.items.map((l: any) => (
            <tr key={l.id}>
              {admin && <td><input type="checkbox" aria-label={`Select ${l.name}`} checked={sel.includes(l.id)} onChange={() => toggle(l.id)} /></td>}
              <td><Link to={`/leads/${l.id}`}>{l.name}</Link></td><td className="small">{l.sf_lead_id || "—"}</td>
              <td>{l.stage_label}</td><td>{l.days_in_stage}</td><td>{l.owner_name || <Badge tone="warn">Unassigned</Badge>}</td>
              <td>{l.country || "—"}</td><td>{l.course_interest || "—"}</td><td className="small">{fmt(l.last_activity_at)}</td>
              <td>{l.no_contact && <Badge tone="bad">No contact</Badge>} {l.tat?.state === "breached" && <Badge tone="bad">TAT breached</Badge>} {l.phone_invalid && <Badge tone="warn">Invalid number</Badge>}</td>
            </tr>))}
          </tbody>
        </table>
        {!r.data.items.length && <p className="muted">No leads found.</p>}
        <div className="row" style={{ marginTop: 10 }}>
          <span className="muted">{r.data.total} leads</span>
          <button className="secondary" disabled={page <= 1} onClick={() => set("page", String(page - 1))}>Prev</button>
          <button className="secondary" disabled={page * 50 >= r.data.total} onClick={() => set("page", String(page + 1))}>Next</button>
        </div>
      </div>}
    </>
  );
}
