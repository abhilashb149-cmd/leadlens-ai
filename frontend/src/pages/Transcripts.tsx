import { toText } from "../fileText";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, fmt } from "../api";
import { sendTranscriptFiles } from "../importer";
import { Badge, Card, Err, useAction, useAsync } from "../components/ui";

function Results({ rows }: { rows: any[] }) {
  if (!rows.length) return null;
  const tone = (r: string) => (r === "added" ? "ok" : r === "already_stored" || r === "no_transcript" ? "neutral" : "bad") as any;
  return <table><thead><tr><th>File / call</th><th>Result</th><th>Detail</th></tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i}><td>{r.file || r.id}</td><td><Badge tone={tone(r.result)}>{r.result.replace("_", " ")}</Badge></td>
      <td className="small">{r.detail || (r.lead_id ? <Link to={`/leads/${r.lead_id}`}>Open lead</Link> : "")}</td></tr>)}</tbody></table>;
}

export default function Transcripts() {
  const [connected, setConnected] = useState(true);
  const q = useAsync(() => api(`/transcripts/missing${connected ? "?connected=1" : ""}`), [connected]);
  const a = useAction();
  const [paste, setPaste] = useState("");
  const [results, setResults] = useState<any[]>([]);
  const [drag, setDrag] = useState(false);
  const [status, setStatus] = useState("");
  const items: any[] = q.data?.items || [];

  const sendFiles = (list: FileList | null) => {
    if (!list?.length) return;
    const raw = Array.from(list);
    a.run(async () => {
      const files: File[] = [];
      for (const f of raw) {
        if (/\.(txt|vtt|srt|csv|json|md)$/i.test(f.name)) { files.push(f); continue; }
        const t = await toText(f.name, await f.arrayBuffer());
        if (t.error) throw new Error(`${f.name}: ${t.error}`);
        files.push(...t.files.map((x) => new File([x.text], x.name, { type: "text/plain" })));
      } setResults(await sendTranscriptFiles(files, setStatus).finally(() => setStatus(""))); q.reload(); }, "Transcript files processed");
  };
  const copyLinks = () => navigator.clipboard?.writeText(items.map((i) => i.dialer_url).join("\n"));
  const openNext = (n: number) => items.slice(0, n).forEach((i) => window.open(i.dialer_url, "_blank", "noopener"));

  return (
    <>
      <h1>Call transcripts</h1>
      <p className="muted">LeadLens never logs in to Revenue.io or Salesforce for you. Open each call in your own browser, use <b>Actions → Download</b> or <b>Copy Transcript</b>, then drop the files or paste the text here. Each file or pasted block is matched to its call by the rc… ID.</p>
      <Err e={q.error} />{a.view}
      {status && <div className="alert info">{status}</div>}
      <Card title="Fetch many transcripts at once">
        <p className="small">The <a href="/tools/transcript-fetcher.html" target="_blank" rel="noopener">Transcript Fetcher</a> is a bookmark you run in your own Chrome on Revenue.io. It reads the calls of your Salesforce report and saves <code>Transcripts_…_part</code> CSV files. Drop those files below; big files are sent in small parts automatically.</p>
      </Card>
      <Card title="1. Drop downloaded transcript files">
        <div className={`dropzone${drag ? " active" : ""}`} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); sendFiles(e.dataTransfer.files); }}
          style={{ border: "2px dashed #9aa", borderRadius: 8, padding: 24, textAlign: "center", background: drag ? "#eef6ff" : undefined }}>
          Drop up to 300 files (.txt, .docx, .csv, .xlsx, .json, .vtt, .srt or a .zip of them) or <label style={{ textDecoration: "underline", cursor: "pointer" }}>choose files<input type="file" multiple hidden accept=".txt,.vtt,.srt,.csv,.json,.md,.docx,.zip,.xlsx,.xls,.tsv" onChange={(e) => sendFiles(e.target.files)} /></label>
          <div className="small muted">Keep the rc… ID in each file name (Revenue.io downloads usually do), or in the first lines of the text.</div>
        </div>
      </Card>
      <Card title="2. Or paste copied transcripts">
        <p className="small muted">Put the call ID on its own line before each transcript. You can paste many at once.</p>
        <textarea rows={8} style={{ width: "100%" }} placeholder={"rc524924643\nAgent: Hi, this is Asha…\nLearner: …\n\nrc524924650\n…"} value={paste} onChange={(e) => setPaste(e.target.value)} />
        <p><button disabled={a.busy || !paste.trim()} onClick={() => a.run(async () => { const r = await api("/transcripts/paste", { body: { content: paste } }); setResults(r.results); setPaste(""); q.reload(); }, "Pasted transcripts processed")}>Save pasted transcripts</button></p>
      </Card>
      {results.length > 0 && <Card title="Last upload"><Results rows={results} /></Card>}
      <Card title={`Calls still missing a transcript (${items.length})`}>
        <p className="row"><button className="secondary" disabled={!items.length} onClick={copyLinks}>Copy all links</button>
          <button className="secondary" disabled={!items.length} onClick={() => openNext(10)}>Open next 10 in new tabs</button>
          <label className="small"><input type="checkbox" checked={connected} onChange={(e) => setConnected(e.target.checked)} /> Connected calls only (includes ones marked not found)</label></p>
        {items.length === 0 ? <span className="muted">Every call with an rc… ID has a transcript.</span> :
          <table><thead><tr><th>Lead</th><th>Call</th><th>When</th><th>Outcome</th><th>Status</th><th></th></tr></thead>
            <tbody>{items.map((i) => <tr key={i.conversation_id}><td><Link to={`/leads/${i.lead_id}`}>{i.lead_name}</Link></td><td>{i.conversation_name}</td>
              <td>{fmt(i.occurred_at)}</td><td>{i.outcome || "—"}</td><td><Badge>{i.transcript_status}</Badge></td>
              <td><a href={i.dialer_url} target="_blank" rel="noopener noreferrer">Open in Revenue.io ↗</a></td></tr>)}</tbody></table>}
      </Card>
    </>
  );
}
