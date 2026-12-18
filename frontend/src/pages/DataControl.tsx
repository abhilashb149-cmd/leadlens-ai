import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { DEMO, api, download, fmt } from "../api";
import { runImport, uploadReport } from "../importer";
import { Badge, Card, Err, useAction, useAsync } from "../components/ui";
import { DataHealth } from "../components/datahub";

export default function DataControl() {
  const fields = useAsync(() => api("/imports/fields"));
  const hist = useAsync(() => api("/imports"));
  const [batch, setBatch] = useState<any>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [reportTs, setReportTs] = useState("");
  const [preview, setPreview] = useState<any>(null);
  const [result, setResult] = useState<any>(null);
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState("");
  const a = useAction();
  const loc = useLocation();
  // a lead report dropped on the Leads page arrives here already uploaded
  useEffect(() => { const b = (loc.state as any)?.batch; if (b) { setBatch(b); setMapping(b.column_mapping || {}); hist.reload(); } }, [loc.state]);
  const body = () => ({ mapping: Object.fromEntries(Object.entries(mapping).filter(([, v]) => v)), report_generated_at: reportTs ? new Date(reportTs).toISOString() : null });

  async function upload() {
    if (!file) return;
    const form = new FormData(); form.append("file", file);
    await a.run(async () => {
      const b = DEMO ? await api("/imports", { form }) : await uploadReport(file, setStatus).finally(() => setStatus(""));
      setBatch(b); setMapping(b.column_mapping); setPreview(null); setResult(null); hist.reload();
    }, "File stored (original kept immutable). Review the mapping, then preview.");
  }
  return (
    <>
      <h1>Data Control Centre</h1>
      <p className="muted">Daily Salesforce report uploads (CSV/XLSX). Upload → map columns → preview & validate → import. Re-importing the same data is safe (idempotent); older reports never overwrite newer data.</p>
      {a.view}
      {status && <div className="alert info">{status}</div>}
      {!DEMO && <DataHealth />}
      <Card title="1. Upload report">
        <div className="row"><input type="file" accept=".csv,.xlsx" style={{ maxWidth: 360 }} onChange={(e) => setFile(e.target.files?.[0] || null)} />
          <button disabled={!file || a.busy} onClick={upload}>Upload</button></div>
      </Card>
      {batch && <>
        <Card title={`2. Column mapping — ${batch.filename} (${batch.row_count} rows)`}>
          {batch.summary?.file_previously_imported_batch && <div className="alert warn">This exact file was already imported (batch {batch.summary.file_previously_imported_batch}). Re-importing will only report unchanged rows.</div>}
          <div className="form">
            {fields.data?.fields.map((f: string) => <div key={f}><label>{f.replace(/_/g, " ")}{fields.data.required.includes(f) ? " *" : fields.data.recommended.includes(f) ? " (recommended)" : ""}</label>
              <select value={mapping[f] || ""} onChange={(e) => setMapping({ ...mapping, [f]: e.target.value })}><option value="">— not in file —</option>{batch.headers.map((h: string) => <option key={h}>{h}</option>)}</select></div>)}
            <div><label>Report generated at (if not a column)</label><input type="datetime-local" value={reportTs} onChange={(e) => setReportTs(e.target.value)} /></div>
          </div>
          <details><summary className="small">Sample rows</summary><div className="tablewrap"><table><thead><tr>{batch.headers.map((h: string) => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>{batch.sample_rows?.map((r: any, i: number) => <tr key={i}>{batch.headers.map((h: string) => <td key={h} className="small">{String(r[h] ?? "").slice(0, 60)}</td>)}</tr>)}</tbody></table></div></details>
          <p className="row"><button disabled={a.busy || !(mapping.lead_id || mapping.email || mapping.phone)} onClick={() => a.run(async () => setPreview(await runImport(batch.id, body(), "preview", setStatus).finally(() => setStatus(""))), "Preview ready — nothing saved yet")}>Preview & validate</button></p>
        </Card>
        {preview && <Card title="3. Validation preview"><Summary s={preview.summary} />
          <div className="tablewrap"><table><thead><tr><th>Row</th><th>Outcome</th><th>Flags</th><th>Messages</th></tr></thead>
            <tbody>{preview.rows.filter((r: any) => r.outcome !== "unchanged" || r.flags.length).slice(0, 200).map((r: any) => <tr key={r.row}><td>{r.row}</td><td><Outcome o={r.outcome} /></td><td className="small">{r.flags.join(", ")}</td><td className="small">{r.messages.join(" | ")}</td></tr>)}</tbody></table></div>
          <p><button disabled={a.busy || !!result} onClick={() => a.run(async () => { setResult(await runImport(batch.id, body(), "commit", setStatus).finally(() => setStatus(""))); hist.reload(); }, "Import committed")}>Import now</button></p>
        </Card>}
        {result && <Card title="4. Import result"><Summary s={result.summary} />
          <button className="secondary" onClick={() => download(`/imports/${batch.id}/error-report.csv`, `errors_${batch.batch_code}.csv`)}>Download error report</button></Card>}
      </>}
      <Card title="Import history">
        <Err e={hist.error} />
        <div className="tablewrap"><table><thead><tr><th>Uploaded</th><th>File</th><th>By</th><th>Report time</th><th>Rows</th><th>Status</th><th>Outcomes</th><th></th></tr></thead>
          <tbody>{hist.data?.map((b: any) => <tr key={b.id}><td className="small">{fmt(b.uploaded_at)}</td><td>{b.filename}<div className="small muted">{b.batch_code}</div></td><td>{b.uploaded_by}</td><td className="small">{fmt(b.report_generated_at)}</td><td>{b.row_count}</td>
            <td><Badge tone={b.status === "committed" ? "ok" : b.status === "failed" ? "bad" : "warn"}>{b.status}</Badge>{b.error && <div className="small">{b.error}</div>}</td>
            <td className="small">{b.summary?.outcomes ? Object.entries(b.summary.outcomes).map(([k, v]) => `${k}: ${v}`).join(", ") : "—"}</td>
            <td className="row">{b.status === "committed" && <button className="secondary" onClick={() => download(`/imports/${b.id}/error-report.csv`, `errors_${b.batch_code}.csv`)}>Errors CSV</button>}
              <button className="secondary" onClick={() => download(`/imports/${b.id}/original`, b.filename)}>Original</button></td></tr>)}</tbody></table></div>
      </Card>
    </>
  );
}

function Outcome({ o }: { o: string }) {
  const tone = ({ created: "ok", updated: "info", unchanged: "neutral", stale: "warn", invalid: "bad", duplicate: "warn", conflict: "bad" } as any)[o];
  return <Badge tone={tone}>{o}</Badge>;
}

function Summary({ s }: { s: any }) {
  return <div className="row" style={{ marginBottom: 10 }}>
    <span>{s.rows} rows:</span>{Object.entries(s.outcomes).map(([k, v]) => <span key={k}><Outcome o={k} /> {String(v)}</span>)}
    {Object.keys(s.flags || {}).length > 0 && <span className="small muted">Flags: {Object.entries(s.flags).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(" · ")}</span>}
    {s.date_columns_corrected?.length > 0 && <div className="alert info" style={{ width: "100%" }}>Excel had swapped day and month in: {s.date_columns_corrected.join(", ")}. Corrected to DD/MM automatically.</div>}
    {Object.keys(s.unmatched_isms || {}).length > 0 && <div className="alert warn" style={{ width: "100%" }}>Lead owners with no LeadLens ISM account (ownership not set): {Object.entries(s.unmatched_isms).map(([k, v]) => `${k || "(blank)"} (${v})`).join(", ")}. Create these ISMs in Admin → Users with their Salesforce name, then re-import.</div>}
  </div>;
}
