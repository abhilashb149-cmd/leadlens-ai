// Super Admin record editor: add, edit and remove any business record, bulk-add from a file, and restore from the recycle bin.
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import * as XLSX from "xlsx";
import { api, fmt } from "../api";
import { Badge, Card, Err, useAction, useAsync } from "../components/ui";

export default function Records() {
  const [sp, setSp] = useSearchParams();
  const table = sp.get("t") || "leads";
  const [q, setQ] = useState(sp.get("q") || "");
  const page = Number(sp.get("page") || 1);
  const tables = useAsync(() => api("/admin/records"), []);
  const list = useAsync(() => table === "_bin" ? api("/admin/recycle-bin") : api(`/admin/records/${table}?${new URLSearchParams({ q: sp.get("q") || "", page: String(page) })}`), [table, sp.get("q"), page]);
  const [edit, setEdit] = useState<{ id: number | null; row: any } | null>(null);
  const a = useAction();
  const set = (k: string, v: string) => { const n = new URLSearchParams(sp); v ? n.set(k, v) : n.delete(k); if (k !== "page") n.delete("page"); if (k === "t") n.delete("q"); setSp(n); };
  const d = list.data;
  const cols: any[] = d?.columns || [];
  const shown = cols.filter((c) => !["password_hash"].includes(c.name)).slice(0, 9);
  const reload = () => { list.reload(); tables.reload(); };
  async function openRow(id: number) { setEdit({ id, row: await api(`/admin/records/${table}/${id}`) }); }
  async function remove(id: number, label: string) {
    const reason = prompt(`Remove "${label}"? Everything linked to it goes to the recycle bin with it and can be restored. Why are you removing it?`);
    if (!reason) return;
    await a.run(async () => { const r = await api(`/admin/records/${table}/${id}/delete`, { body: { reason } }); setEdit(null); reload();
      return r; }, "Removed. You can restore it from the recycle bin.");
  }
  return (
    <>
      <h1>Edit any record</h1>
      <p className="muted">Add, edit or remove any record, or add many at once from a file. Removed records go to the recycle bin with everything linked to them, so nothing is lost. Every change is in the audit log.</p>
      {a.view}
      <div className="chips">{(tables.data?.tables || []).map((t: any) => <button key={t.table} className={`chip${table === t.table ? " on" : ""}`} onClick={() => set("t", t.table)}>{t.label} <b>{t.count}</b></button>)}
        <button className={`chip${table === "_bin" ? " on" : ""}`} onClick={() => set("t", "_bin")}>Recycle bin <b>{tables.data?.recycle_bin ?? 0}</b></button></div>
      <Err e={list.error} />
      {table === "_bin" ? <Bin items={d?.items || []} onDone={reload} /> : d && <Card title={d.label} actions={<div className="row">
        <button onClick={() => setEdit({ id: null, row: {} })}>Add new</button>
        <BulkAdd table={table} columns={cols} onDone={reload} /></div>}>
        <form className="row" onSubmit={(e) => { e.preventDefault(); set("q", q); }}>
          <input style={{ maxWidth: 320 }} placeholder="Search, or type an ID" value={q} onChange={(e) => setQ(e.target.value)} /><button>Search</button></form>
        <div className="tablewrap"><table>
          <thead><tr>{shown.map((c) => <th key={c.name}>{c.name.replace(/_/g, " ")}</th>)}<th></th></tr></thead>
          <tbody>{d.items.map((r: any) => <tr key={r.id}>
            {shown.map((c) => <td key={c.name} className="small clip">{r[c.name] === null ? <span className="muted">—</span> : String(r[c.name])}</td>)}
            <td className="row" style={{ flexWrap: "nowrap" }}><button className="secondary small" onClick={() => openRow(r.id)}>Edit</button>
              <button className="secondary small danger" onClick={() => remove(r.id, String(r.name || r.title || r.label || r.id))}>Remove</button></td></tr>)}</tbody>
        </table></div>
        {!d.items.length && <p className="muted">Nothing found.</p>}
        <div className="row" style={{ marginTop: 10 }}><span className="muted">{d.total} records</span>
          <button className="secondary" disabled={page <= 1} onClick={() => set("page", String(page - 1))}>Prev</button>
          <button className="secondary" disabled={page * d.page_size >= d.total} onClick={() => set("page", String(page + 1))}>Next</button></div>
      </Card>}
      {edit && d?.columns && <Editor table={table} cols={cols} id={edit.id} row={edit.row} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload(); }}
        onRemove={edit.id ? () => remove(edit.id!, String(edit.row.name || edit.row.title || edit.id)) : undefined} />}
    </>
  );
}

const asInput = (kind: string, v: any) => v === null || v === undefined ? "" : kind === "json" && typeof v !== "string" ? JSON.stringify(v) : String(v);

function Editor({ table, cols, id, row, onClose, onSaved, onRemove }: { table: string; cols: any[]; id: number | null; row: any; onClose: () => void; onSaved: () => void; onRemove?: () => void }) {
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(cols.map((c) => [c.name, asInput(c.kind, row[c.name])])));
  const [reason, setReason] = useState("");
  const a = useAction();
  async function save() {
    const changed = Object.fromEntries(cols.filter((c) => c.editable && v[c.name] !== asInput(c.kind, row[c.name])).map((c) => [c.name, v[c.name]]));
    await a.run(async () => {
      if (id) await api(`/admin/records/${table}/${id}`, { method: "PATCH", body: { ...changed, reason: reason || undefined } });
      else await api(`/admin/records/${table}`, { body: changed });
      onSaved();
    }, "Saved");
  }
  return <div className="modalbg" onClick={onClose}><div className="card modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 760 }}>
    <header><h3>{id ? `Edit ${table.replace(/_/g, " ")} #${id}` : `Add to ${table.replace(/_/g, " ")}`}</h3><button className="secondary" onClick={onClose}>Close</button></header>
    {a.view}
    <div className="form-grid" style={{ maxHeight: "60vh", overflow: "auto" }}>
      {cols.map((c) => <label key={c.name} className="small">{c.name.replace(/_/g, " ")} <span className="muted">({c.kind})</span>
        {!c.editable ? <div className="muted">{v[c.name] || "—"}</div>
          : c.kind === "bool" ? <select value={/^(1|true)$/i.test(v[c.name]) ? "true" : v[c.name] === "" ? "" : "false"} onChange={(e) => setV({ ...v, [c.name]: e.target.value })}><option value="">—</option><option value="true">Yes</option><option value="false">No</option></select>
          : (v[c.name]?.length || 0) > 80 || c.kind === "json" ? <textarea rows={4} value={v[c.name]} onChange={(e) => setV({ ...v, [c.name]: e.target.value })} />
          : <input value={v[c.name]} placeholder={c.kind === "datetime" ? "YYYY-MM-DD or YYYY-MM-DDTHH:MM" : ""} onChange={(e) => setV({ ...v, [c.name]: e.target.value })} />}
      </label>)}
    </div>
    {id && <input placeholder="Reason for the change (optional, kept in the audit log)" value={reason} onChange={(e) => setReason(e.target.value)} />}
    <div className="row" style={{ marginTop: 10 }}><button disabled={a.busy} onClick={save}>{id ? "Save changes" : "Add"}</button>
      {onRemove && <button className="secondary danger" onClick={onRemove}>Remove</button>}</div>
  </div></div>;
}

function BulkAdd({ table, columns, onDone }: { table: string; columns: any[]; onDone: () => void }) {
  const [msg, setMsg] = useState("");
  async function go(f: File | undefined) {
    if (!f) return;
    try {
      let rows: any[];
      if (/\.json$/i.test(f.name)) { const j = JSON.parse(await f.text()); rows = Array.isArray(j) ? j : j.items || j.rows || []; }
      else { const wb = XLSX.read(await f.arrayBuffer(), { type: "array" }); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "", raw: false }); }
      const names = new Set(columns.filter((c) => c.editable).map((c) => c.name));
      let ok = 0, upd = 0; const errs: string[] = [];
      for (let i = 0; i < rows.length; i++) {
        setMsg(`Saving row ${i + 1} of ${rows.length}…`);
        const r = rows[i], body = Object.fromEntries(Object.entries(r).map(([k, v]) => [k.trim().toLowerCase().replace(/\s+/g, "_"), v]).filter(([k]) => names.has(k as string)));
        const id = Number(r.id || r.ID || 0);
        try {
          if (id) { await api(`/admin/records/${table}/${id}`, { method: "PATCH", body: { ...body, reason: `Bulk update from ${f.name}` } }); upd++; }
          else { await api(`/admin/records/${table}`, { body }); ok++; }
        } catch (e: any) { errs.push(`Row ${i + 2}: ${e.message}`); }
      }
      setMsg(`${ok} added, ${upd} updated${errs.length ? `, ${errs.length} failed: ${errs.slice(0, 5).join("; ")}` : ""}.`);
      onDone();
    } catch (e: any) { setMsg(`Could not read ${f.name}: ${e.message}`); }
  }
  return <span className="row"><label className="button secondary" title="CSV, Excel or JSON. Column names must match the field names. Rows with an id update that record; rows without one are added.">Bulk add or update
    <input type="file" hidden accept=".csv,.tsv,.xlsx,.xls,.ods,.json,.txt" onChange={(e) => { go(e.target.files?.[0]); e.target.value = ""; }} /></label>
    {msg && <span className="small">{msg}</span>}</span>;
}

function Bin({ items, onDone }: { items: any[]; onDone: () => void }) {
  const a = useAction();
  return <Card title="Recycle bin">
    {a.view}
    {!items.length ? <p className="muted">Nothing has been removed.</p> : <div className="tablewrap"><table>
      <thead><tr><th>What</th><th>Name</th><th>Why</th><th>Removed by</th><th>When</th><th></th></tr></thead>
      <tbody>{items.map((b) => <tr key={b.id}><td>{b.table_label} #{b.row_id}</td><td>{b.label}</td><td className="small">{b.reason}</td><td>{b.deleted_by || "—"}</td><td className="small">{fmt(b.deleted_at)}</td>
        <td>{b.restored_at ? <Badge tone="ok">Restored</Badge> : <button className="secondary small" disabled={a.busy} onClick={() => a.run(async () => { await api(`/admin/recycle-bin/${b.id}/restore`, { body: {} }); onDone(); }, "Restored")}>Restore</button>}</td></tr>)}</tbody>
    </table></div>}
  </Card>;
}
