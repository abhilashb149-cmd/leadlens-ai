import { useState } from "react";
import { api, STAGES } from "../api";
import { useUser } from "../App";
import { useAction, useAsync } from "./ui";

/** Saved filter sets for a list page. A view keeps the page's URL filters. */
export function SavedViews({ sp, setSp, page = "leads" }: { sp: URLSearchParams; setSp: (p: URLSearchParams) => void; page?: string }) {
  const admin = useUser().role === "admin";
  const r = useAsync(() => api<any[]>(`/views?page=${page}`), []);
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const a = useAction();
  const filters = Object.fromEntries([...sp.entries()].filter(([k]) => k !== "page"));
  const apply = (f: Record<string, string>) => setSp(new URLSearchParams(f));
  return (
    <div className="row" style={{ gap: 8, flexWrap: "wrap", margin: "6px 0" }}>
      <select aria-label="Saved views" value="" onChange={(e) => { const v = r.data?.find((x) => String(x.id) === e.target.value); if (v) apply(v.filters || {}); }} style={{ maxWidth: 240 }}>
        <option value="">Saved views{r.data?.length ? ` (${r.data.length})` : ""}</option>
        {r.data?.map((v) => <option key={v.id} value={v.id}>{v.name}{v.shared ? " · shared" : ""}{!v.mine ? ` · ${v.owner}` : ""}</option>)}
      </select>
      <input style={{ maxWidth: 180 }} placeholder="Name this view" value={name} onChange={(e) => setName(e.target.value)} />
      {admin && <label className="small"><input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} /> Share with team</label>}
      <button className="secondary" disabled={!name.trim() || a.busy} onClick={() => a.run(async () => {
        await api("/views", { method: "POST", body: { name: name.trim(), page, filters, shared } }); setName(""); r.reload(); }, "View saved")}>Save view</button>
      {r.data?.some((v) => v.mine) && <select aria-label="Remove a view" value="" onChange={(e) => e.target.value && a.run(async () => {
        await api(`/views/${e.target.value}/archive`, { method: "POST" }); r.reload(); }, "View removed")}>
        <option value="">Remove a view…</option>
        {r.data.filter((v) => v.mine).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select>}
      {a.view}
    </div>
  );
}

/** Admin bulk change for selected leads: preview first, then apply in chunks of 10, with a reason. */
export function BulkBar({ ids, onDone }: { ids: number[]; onDone: () => void }) {
  const users = useAsync(() => api<any[]>("/users"), []);
  const [action, setAction] = useState<"assign" | "stage">("assign");
  const [to, setTo] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<any[] | null>(null);
  const a = useAction();
  const body = (chunk: number[], pv: boolean) => ({ lead_ids: chunk, action, reason, preview: pv,
    ...(action === "assign" ? { to_user_id: Number(to) } : { to_stage: to }) });
  const chunks = () => Array.from({ length: Math.ceil(ids.length / 10) }, (_, i) => ids.slice(i * 10, i * 10 + 10));
  const run = async (pv: boolean) => {
    const out: any[] = [];
    for (const c of chunks()) out.push(...(await api<any>("/leads/bulk", { method: "POST", body: body(c, pv) })).results);
    return out;
  };
  const ready = !!to && reason.trim().length >= 3;
  return (
    <div className="card" style={{ padding: 12, margin: "8px 0" }}>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <b>{ids.length} selected</b>
        <select value={action} onChange={(e) => { setAction(e.target.value as any); setTo(""); setPreview(null); }}>
          <option value="assign">Assign to ISM</option><option value="stage">Change stage</option></select>
        {action === "assign"
          ? <select value={to} onChange={(e) => { setTo(e.target.value); setPreview(null); }}><option value="">Choose ISM</option>
            {users.data?.filter((u) => u.is_active && u.role === "ism").map((u) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select>
          : <select value={to} onChange={(e) => { setTo(e.target.value); setPreview(null); }}><option value="">Choose stage</option>
            {STAGES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select>}
        <input style={{ maxWidth: 260 }} placeholder="Reason (required)" value={reason} onChange={(e) => { setReason(e.target.value); setPreview(null); }} />
        <button className="secondary" disabled={!ready || a.busy} onClick={() => a.run(async () => setPreview(await run(true)), "Preview ready. Nothing has changed yet.")}>Preview</button>
        <button disabled={!ready || !preview || a.busy} onClick={() => a.run(async () => { const r = await run(false); setPreview(null); onDone(); if (r.some((x) => !x.ok)) throw new Error(`${r.filter((x) => !x.ok).length} of ${r.length} could not be changed: ${r.filter((x) => !x.ok).map((x) => `${x.name || x.lead_id}: ${x.error}`).join("; ")}`); }, "Changes applied and logged")}>Apply</button>
      </div>
      {preview && <ul className="list small" style={{ marginTop: 8 }}>{preview.map((x) => <li key={x.lead_id}>{x.name || `Lead ${x.lead_id}`}: {x.ok ? (x.changed ? "will change" : "already set, no change") : `cannot change (${x.error})`}</li>)}</ul>}
      {a.view}
    </div>
  );
}
