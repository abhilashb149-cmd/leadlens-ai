// One window for every lead: what matters about each lead in one row, the transcript and actions in a side panel.
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, fmt, fmtDate, STAGES } from "../api";
import { useUser } from "../App";
import { Badge, Err, useAction, useAsync } from "../components/ui";
import { looksLikeLeadReport, toText, TextFile } from "../fileText";
import { sendTranscriptFiles, uploadReport } from "../importer";

const ago = (s?: string | null) => {
  if (!s) return "—";
  const d = Math.floor((Date.now() - new Date(s).getTime()) / 86400000);
  return d <= 0 ? "Today" : d === 1 ? "Yesterday" : `${d} days ago`;
};

function Chips({ title, data, value, onPick, label }: { title: string; data: Record<string, number>; value: string; onPick: (v: string) => void; label?: (k: string) => string }) {
  const keys = Object.entries(data).sort((a, b) => b[1] - a[1]);
  if (keys.length < 2) return null;
  return <div className="chips"><span className="muted small">{title}</span>
    {keys.slice(0, 9).map(([k, n]) => <button key={k} className={`chip${value === k ? " on" : ""}`} onClick={() => onPick(value === k ? "" : k)}>{label ? label(k) : k} <b>{n}</b></button>)}
  </div>;
}

function Objections({ items }: { items: { type: string; text: string }[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return <span className="muted">—</span>;
  const show = open ? items : items.slice(0, 1);
  return <div className="small">{show.map((o, i) => <div key={i}>“{o.text}”</div>)}
    {items.length > 1 && <button className="link small" onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{open ? "Show less" : `Show ${items.length - 1} more`}</button>}</div>;
}

export default function Board() {
  const [sp, setSp] = useSearchParams();
  const user = useUser();
  const admin = user.role === "admin";
  const [q, setQ] = useState(sp.get("q") || "");
  const open = Number(sp.get("lead") || 0);
  const keys = ["q", "stage", "blocker", "owner_id", "channel", "course", "due", "tx", "from", "to", "sort", "dir", "page"];
  const params = Object.fromEntries(keys.filter((k) => sp.get(k)).map((k) => [k, sp.get(k)!]));
  const r = useAsync(() => api(`/leads/board?${new URLSearchParams(params)}`), [JSON.stringify(params)]);
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); v ? n.set(k, v) : n.delete(k); if (k !== "page" && k !== "lead") n.delete("page"); setSp(n); };
  const sortBy = (k: string) => { const n = new URLSearchParams(sp); n.set("dir", sp.get("sort") === k && sp.get("dir") !== "asc" ? "asc" : "desc"); n.set("sort", k); setSp(n); };
  const owners = useAsync(() => admin ? api("/users") : Promise.resolve([]), [admin]);
  const d = r.data, t = d?.totals, page = Number(sp.get("page") || 1);
  const Th = ({ k, children }: { k?: string; children: any }) => <th className={k ? "sortable" : ""} onClick={k ? () => sortBy(k) : undefined}>{children}{k && sp.get("sort") === k ? (sp.get("dir") === "asc" ? " ▲" : " ▼") : ""}</th>;
  return (
    <div className={open ? "board with-panel" : "board"}>
      <div className="board-main">
        <div className="row between"><h1 style={{ margin: 0 }}>Leads</h1><UploadAny admin={admin} onDone={r.reload} /></div>
        {t && <div className="kpis compact">
          <div className="kpi"><div className="k">Leads</div><div className="v">{t.leads}</div></div>
          <div className="kpi"><div className="k">With a call</div><div className="v">{t.with_calls}</div></div>
          <div className="kpi"><div className="k">With a transcript</div><div className="v">{t.with_transcript}</div></div>
          <button className="kpi link-kpi" onClick={() => set("tx", sp.get("tx") === "missing" ? "" : "missing")} title="Connected calls that have no transcript yet">
            <div className="k">Connected calls missing a transcript</div><div className="v" style={{ color: t.connected_missing ? "var(--bad)" : undefined }}>{t.connected_missing} <span className="small muted">of {t.connected_calls}</span></div></button>
          <button className="kpi link-kpi" onClick={() => set("due", sp.get("due") === "overdue" ? "" : "overdue")}><div className="k">Overdue follow-ups</div><div className="v">{t.overdue}</div></button>
        </div>}
        <form className="row" onSubmit={(e) => { e.preventDefault(); set("q", q); }}>
          <input style={{ maxWidth: 340 }} placeholder="Search name, email, phone, Lead ID, course, ISM" value={q} onChange={(e) => setQ(e.target.value)} />
          <button>Search</button>
          <select value={sp.get("stage") || ""} onChange={(e) => set("stage", e.target.value)}><option value="">All stages</option>{STAGES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select>
          {admin && <select value={sp.get("owner_id") || ""} onChange={(e) => set("owner_id", e.target.value)}><option value="">All ISMs</option>{(owners.data || []).map((u: any) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select>}
          <select value={sp.get("due") || ""} onChange={(e) => set("due", e.target.value)}><option value="">Any due date</option><option value="overdue">Overdue</option><option value="today">Due today</option><option value="none">No next step</option></select>
          <select value={sp.get("tx") || ""} onChange={(e) => set("tx", e.target.value)}><option value="">Any transcript</option><option value="yes">Has a transcript</option><option value="missing">Connected call missing a transcript</option><option value="none">Calls but no transcript</option></select>
          <label className="small muted">Enquiry from <input type="date" value={sp.get("from") || ""} onChange={(e) => set("from", e.target.value)} style={{ width: 140 }} /></label>
          <label className="small muted">to <input type="date" value={sp.get("to") || ""} onChange={(e) => set("to", e.target.value)} style={{ width: 140 }} /></label>
          {Object.keys(params).some((k) => !["sort", "dir", "page"].includes(k)) && <button type="button" className="link" onClick={() => { setQ(""); setSp(new URLSearchParams()); }}>Clear filters</button>}
        </form>
        {d && <>
          <Chips title="Main blocker" data={d.facets.blocker} value={sp.get("blocker") || ""} onPick={(v) => set("blocker", v)} label={(k) => k === "—" ? "None found" : k} />
          <Chips title="Stage" data={d.facets.stage} value={sp.get("stage") || ""} onPick={(v) => set("stage", v)} label={(k) => STAGES.find((s) => s[0] === k)?.[1] || k} />
        </>}
        <Err e={r.error} />
        {r.loading && !d && <p className="muted">Loading leads…</p>}
        {d && <div className="card tablewrap board-table">
          <table>
            <thead><tr>
              <Th k="name">Learner</Th><Th k="stage">Stage</Th><Th k="owner_name">ISM</Th><Th k="course">Course</Th><Th k="region">Region</Th><Th k="channel">Channel</Th>
              <Th k="blocker">Main blocker</Th><Th k="next_activity">Next activity</Th><Th k="due">Due</Th><Th>Agreed next step</Th>
              <Th k="last_call_at">Last call</Th><Th k="transcripts">Transcript</Th><Th>Learner's objections (from the calls)</Th>
            </tr></thead>
            <tbody>{d.items.map((l: any) => (
              <tr key={l.id} className={open === l.id ? "sel" : ""} onClick={() => set("lead", String(l.id))} style={{ cursor: "pointer" }}>
                <td><b>{l.name}</b><div className="small muted">{l.sf_lead_id || `#${l.id}`}</div></td>
                <td><Badge tone={l.stage === "CONVERTED" ? "ok" : l.stage === "NOT_INTERESTED" || l.stage === "INACTIVE" ? "bad" : "neutral"}>{l.stage_label}</Badge></td>
                <td className="small">{l.owner_name || <Badge tone="warn">Unassigned</Badge>}</td>
                <td className="small">{l.course || "—"}</td><td className="small">{l.region || "—"}</td><td className="small">{l.channel || "—"}</td>
                <td className="small" title={l.blocker_detail || ""}>{l.blocker || <span className="muted">—</span>}</td>
                <td className="small clip">{l.next_activity || <span className="muted">—</span>}</td>
                <td className="small" style={{ color: l.overdue ? "var(--bad)" : undefined }}>{l.due ? fmtDate(l.due) : "—"}{l.overdue && <div>Overdue</div>}</td>
                <td className="small clip">{l.agreed_next_step || <span className="muted">—</span>}</td>
                <td className="small">{ago(l.last_call_at)}<div className="muted">{l.connected}/{l.calls} connected</div></td>
                <td>{l.transcripts ? <button className="secondary small" onClick={(e) => { e.stopPropagation(); set("lead", String(l.id)); }}>View {l.transcripts}</button>
                  : l.calls ? <span className="small muted">None yet</span> : <span className="small muted">No calls</span>}
                  {l.transcripts_missing > 0 && <div className="small" style={{ color: "var(--bad)" }}>{l.transcripts_missing} missing</div>}</td>
                <td style={{ minWidth: 220 }}><Objections items={l.objections} /></td>
              </tr>))}
            </tbody>
          </table>
          {!d.items.length && <p className="muted">No leads match these filters.</p>}
          <div className="row" style={{ marginTop: 10 }}>
            <span className="muted">{d.total} leads</span>
            <button className="secondary" disabled={page <= 1} onClick={() => set("page", String(page - 1))}>Prev</button>
            <button className="secondary" disabled={page * d.page_size >= d.total} onClick={() => set("page", String(page + 1))}>Next</button>
          </div>
        </div>}
      </div>
      {open > 0 && <LeadPanel id={open} admin={admin} owners={owners.data || []} onClose={() => set("lead", "")} onChanged={r.reload} />}
    </div>
  );
}

function LeadPanel({ id, admin, owners, onClose, onChanged }: { id: number; admin: boolean; owners: any[]; onClose: () => void; onChanged: () => void }) {
  const lead = useAsync(() => api(`/leads/${id}`), [id]);
  const calls = useAsync(() => api(`/leads/${id}/conversations`), [id]);
  const facts = useAsync(() => api(`/leads/${id}/facts`), [id]);
  const a = useAction();
  const [note, setNote] = useState("");
  const [task, setTask] = useState({ title: "", due: "" });
  const [showAll, setShowAll] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollTo(0, 0); setShowAll(false); }, [id]);
  const l = lead.data;
  const done = () => { lead.reload(); onChanged(); };
  const withTx = (calls.data || []).filter((c: any) => c.transcripts?.length || c.summaries?.length);
  const list = showAll ? calls.data || [] : withTx;
  const factList = Array.isArray(facts.data) ? facts.data : facts.data?.items || [];
  return (
    <aside className="lead-panel card" ref={ref}>
      <header className="row between">
        <div><h3 style={{ margin: 0 }}>{l?.name || "Lead"}</h3><div className="small muted">{l && [l.sf_lead_id, l.email, l.phone, l.country].filter(Boolean).join(" · ")}</div></div>
        <div className="row"><Link className="small" to={`/leads/${id}`}>Full page</Link><button className="secondary" onClick={onClose}>Close</button></div>
      </header>
      {a.view}
      <Err e={lead.error} />
      {l && <div className="panel-actions">
        <label className="small">Stage <select value={l.stage} disabled={a.busy} onChange={(e) => {
          const to = e.target.value; const reason = to === "NOT_INTERESTED" || to === "INACTIVE" ? prompt("Reason for this stage?") || "" : "";
          a.run(async () => { await api(`/leads/${id}/stage`, { body: { to_stage: to, reason: reason || undefined } }); done(); }, "Stage updated");
        }}>{STAGES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></label>
        {admin && <label className="small">ISM <select value={l.owner_id || ""} disabled={a.busy} onChange={(e) => e.target.value &&
          a.run(async () => { await api(`/leads/${id}/assign`, { body: { to_user_id: Number(e.target.value), reason: "Reassigned from Leads" } }); done(); }, "Reassigned")}>
          <option value="">Unassigned</option>{owners.filter((u: any) => u.is_active !== false).map((u: any) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select></label>}
      </div>}
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (note.trim()) a.run(async () => { await api(`/leads/${id}/notes`, { body: { text: note } }); setNote(""); done(); facts.reload(); }, "Note added"); }}>
        <input placeholder="Add a note from the call" value={note} onChange={(e) => setNote(e.target.value)} /><button disabled={a.busy || !note.trim()}>Add</button>
      </form>
      <form className="row" onSubmit={(e) => { e.preventDefault(); a.run(async () => { await api(`/leads/${id}/tasks`, { body: { title: task.title, due_at: new Date(task.due).toISOString() } }); setTask({ title: "", due: "" }); onChanged(); }, "Follow-up added"); }}>
        <input placeholder="Next activity, e.g. Call back about fees" value={task.title} onChange={(e) => setTask({ ...task, title: e.target.value })} />
        <input type="datetime-local" value={task.due} onChange={(e) => setTask({ ...task, due: e.target.value })} style={{ width: 190 }} />
        <button disabled={a.busy || !task.title.trim() || !task.due}>Add</button>
      </form>
      {factList.filter((f: any) => ["objection", "competitor", "price_discussed", "decision_timeline", "promise_by_ism", "payment_plan", "eligibility"].includes(f.type)).length > 0 &&
        <details open><summary><b>What the learner said</b></summary>
          <ul className="small">{factList.filter((f: any) => ["objection", "competitor", "price_discussed", "decision_timeline", "promise_by_ism", "payment_plan", "eligibility"].includes(f.type))
            .slice(0, 12).map((f: any) => <li key={f.id}><span className="muted">{String(f.type).replace(/_/g, " ")}:</span> {f.value}</li>)}</ul></details>}
      <div className="row between" style={{ marginTop: 8 }}><b>Calls and transcripts</b>
        {(calls.data || []).length > withTx.length && <button className="link small" onClick={() => setShowAll(!showAll)}>{showAll ? "Only calls with a transcript" : `Show all ${calls.data.length} calls`}</button>}</div>
      <Err e={calls.error} />
      {calls.data && !list.length && <p className="muted small">No transcript for this lead yet. Drop the transcript file on “Upload files” and it is matched to the call by its rc… ID.</p>}
      {list.map((c: any, i: number) => (
        <details key={c.id} className="txcall" open={i === 0}>
          <summary><b>{fmt(c.occurred_at)}</b> · {c.duration_seconds ? `${Math.round(c.duration_seconds / 60)} min` : "—"} · {c.is_connected ? "Connected" : c.outcome || "Not connected"}
            {c.dialer_url && <> · <a href={c.dialer_url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>Open in Revenue.io</a></>}
            {!c.transcripts?.length && c.is_connected && <> · <span style={{ color: "var(--bad)" }}>transcript missing</span></>}</summary>
          {c.summaries?.[0] && <p className="small"><b>Summary:</b> {c.summaries[0].summary}</p>}
          {c.transcripts?.map((t: any) => <pre key={t.id} className="txbody">{t.content}</pre>)}
        </details>))}
    </aside>
  );
}

function UploadAny({ admin, onDone }: { admin: boolean; onDone: () => void }) {
  const [res, setRes] = useState<any[] | null>(null);
  const [busy, setBusy] = useState("");
  const nav = useNavigate();
  async function go(list: FileList | null) {
    if (!list?.length) return;
    const out: any[] = [], tx: TextFile[] = [];
    setRes(null);
    for (const f of Array.from(list)) {
      setBusy(`Reading ${f.name}…`);
      const { files, error } = await toText(f.name, await f.arrayBuffer());
      if (error) { out.push({ file: f.name, result: "rejected", detail: error }); continue; }
      const isSheet = /\.(csv|xlsx|xlsm|xls|ods)$/i.test(f.name);
      if (isSheet && files[0] && looksLikeLeadReport(files[0])) {
        if (!admin) { out.push({ file: f.name, result: "rejected", detail: "Lead reports are uploaded by an admin" }); continue; }
        setBusy(`Uploading ${f.name} as a lead report…`);
        try { const b = await uploadReport(f, setBusy); nav("/admin/data", { state: { batch: b } }); return; }
        catch (e: any) { out.push({ file: f.name, result: "rejected", detail: e.message }); continue; }
      }
      tx.push(...files);
    }
    if (tx.length) {
      setBusy(`Matching ${tx.length} transcript files to calls…`);
      try { out.push(...await sendTranscriptFiles(tx.map((x) => new File([x.text], x.name, { type: "text/plain" })), setBusy)); }
      catch (e: any) { out.push({ file: `${tx.length} files`, result: "rejected", detail: e.message }); }
    }
    setBusy(""); setRes(out); onDone();
  }
  const count = (k: string) => (res || []).filter((x) => x.result === k).length;
  return <div className="upload-any">
    <label className="button">Upload files<input type="file" multiple hidden onChange={(e) => { go(e.target.files); e.target.value = ""; }} /></label>
    <span className="small muted"> Transcripts in any format (txt, docx, csv, json, vtt, srt, xlsx, zip) or a lead report</span>
    {busy && <div className="alert info small">{busy}</div>}
    {res && <div className="alert small">
      {count("added")} transcripts added, {count("already_stored")} already stored, {count("unmatched")} not matched to a call, {count("rejected")} not read.
      {res.some((x) => x.result !== "added" && x.result !== "already_stored") && <details><summary>Details</summary><ul>{res.filter((x) => x.result !== "added" && x.result !== "already_stored").slice(0, 50)
        .map((x, i) => <li key={i}>{x.file || x.id}: {x.detail || x.result}</li>)}</ul></details>}
      <button className="link small" onClick={() => setRes(null)}>Close</button></div>}
  </div>;
}
