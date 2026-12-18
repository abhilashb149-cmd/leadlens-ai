// Phase 1 data foundation (2026-12-18): data health, course catalog upload, payments on a lead.
import { useState } from "react";
import { Link } from "react-router-dom";
import { DEMO, api, fmt, fmtDate } from "../api";
import { Badge, Card, Err, useAction, useAsync } from "./ui";

const inr = (s?: string | null) => (s == null ? "—" : `₹${Math.round(Number(s)).toLocaleString("en-IN")}`);

/** What is missing in the data, when the last report came in and when the automatic checks last ran. */
export function DataHealth() {
  const r = useAsync(() => api("/admin/data-health"));
  const a = useAction();
  const c = r.data?.counts;
  const run = r.data?.job_runs?.[0];
  const pct = (n: number, d: number) => (d ? ` (${Math.round((n / d) * 100)}%)` : "");
  const gaps: [string, number, string, string | null][] = c ? [
    ["Calls with no date and time", c.calls_no_time, `of ${c.calls} calls${pct(c.calls_no_time, c.calls)}. Add the Call Date/Time column to the Salesforce report so first-call times can be worked out.`, null],
    ["Leads with no first call time", c.no_first_attempt, `of ${c.leads} leads. This fills in as calls with a time come in.`, null],
    ["Leads not matched to a course", c.no_course, `of ${c.leads} leads. Upload the course list with prices to match them.`, "/admin/catalog"],
    ["Courses with no price", c.courses_no_price, `of ${c.courses} courses.`, "/admin/catalog"],
    ["Converted leads with no payment recorded", c.converted_no_payment, `of ${c.converted} converted. These count as converted, not as money received.`, null],
    ["Possible duplicate leads", c.duplicate_leads, `in ${c.duplicate_groups} groups that share an email or phone.`, "/admin/duplicates"],
  ] : [];
  return (
    <Card title="Data health" actions={<button className="secondary" disabled={a.busy} onClick={() => a.run(() => api("/admin/jobs/run", { method: "POST" }), "Checks ran").then(r.reload)}>Run checks now</button>}>
      <Err e={r.error} />
      {r.data && <>
        <p className="small">
          Last report: {r.data.last_import ? <b>{fmt(r.data.last_import.uploaded_at)}</b> : "none yet"}{r.data.last_import ? ` · ${r.data.last_import.filename}` : ""}
          {" · "}Automatic checks: {run ? <>last ran <b>{fmt(run.finished_at || run.started_at)}</b> ({run.trigger === "schedule" ? "every 15 minutes" : "run by hand"}) {run.status === "ok" ? <Badge tone="ok">ok</Badge> : <Badge tone="bad">failed</Badge>}</> : "not run yet"}
        </p>
        {run?.status === "failed" && <div className="alert bad small">The last check failed: {run.error}</div>}
        <div className="tablewrap"><table><tbody>{gaps.map(([k, n, note, to]) => <tr key={k}>
          <td>{k}</td><td><b>{n}</b></td><td className="small muted">{note}</td>
          <td>{to && n > 0 ? <Link to={to}>Fix</Link> : n === 0 ? <Badge tone="ok">all good</Badge> : null}</td></tr>)}</tbody></table></div>
      </>}
      {a.view}
    </Card>
  );
}

/** Minimal CSV reader (quoted fields, commas and new lines inside quotes). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let cur: string[] = [], f = "", q = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { cur.push(f); f = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && s[i + 1] === "\n") i++; cur.push(f); rows.push(cur); cur = []; f = ""; }
    else f += ch;
  }
  if (f || cur.length) { cur.push(f); rows.push(cur); }
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  if (!head) return [];
  const keys = head.map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""));
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

const COL: Record<string, string> = { sku: "sku", course_code: "sku", code: "sku", name: "name", course: "name", course_name: "name",
  price: "list_price", list_price: "list_price", fee: "list_price", currency: "currency", duration: "duration", eligibility: "eligibility",
  aliases: "aliases", other_names: "aliases", also_called: "aliases", active: "is_active", is_active: "is_active" };

/** Upload the course list (with prices) from a sheet saved as CSV, then match leads to courses by name. */
export function CatalogUpload({ onDone }: { onDone: () => void }) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [res, setRes] = useState<any>(null);
  const a = useAction();
  async function pick(file?: File | null) {
    setRes(null); setRows(null);
    if (!file) return;
    const parsed = parseCsv(await file.text()).map((r) => {
      const o: Record<string, any> = {};
      for (const [k, v] of Object.entries(r)) if (COL[k] && v !== "") o[COL[k]] = v;
      if (o.list_price) o.list_price = o.list_price.replace(/[^\d.]/g, "");
      if (o.is_active !== undefined) o.is_active = !/^(no|false|0|inactive)$/i.test(o.is_active);
      return o;
    });
    setRows(parsed);
  }
  return (
    <Card title="Upload course list">
      <p className="small muted">Save the sheet as CSV with columns <b>SKU</b>, <b>Name</b>, <b>Price</b>, and optionally Currency, Duration, Eligibility and <b>Also called</b> (other names for the course, separated by ;). Courses are matched by SKU; leads are then matched to a course when their course name matches the name or an "also called" name. A lead that already has a course is never changed.</p>
      <div className="row"><input type="file" accept=".csv" style={{ maxWidth: 360 }} onChange={(e) => pick(e.target.files?.[0])} />
        {rows && <button disabled={a.busy || !rows.length} onClick={() => a.run(async () => { setRes(await api("/catalog/import", { body: { rows } })); onDone(); }, "Course list saved")}>Save {rows.length} courses</button>}
        <button className="secondary" disabled={a.busy} onClick={() => a.run(async () => setRes(await api("/catalog/match-leads", { method: "POST" })), "Matching done")}>Match leads again</button></div>
      {rows && !res && <p className="small">{rows.length} rows read. First: {rows[0] ? `${rows[0].sku ?? "?"} · ${rows[0].name ?? "?"} · ${rows[0].list_price ?? "no price"}` : "—"}</p>}
      {a.view}
      {res && <div className="small">
        {res.created !== undefined && <p>{res.created} added, {res.updated} updated.</p>}
        <p><b>{res.matched}</b> leads matched to a course.</p>
        {res.unmatched?.length > 0 && <details><summary>Course names on leads with no match ({res.unmatched.length})</summary>
          <ul>{res.unmatched.map((u: any) => <li key={u.course_interest}>{u.course_interest} <span className="muted">· {u.leads} leads</span></li>)}</ul>
          <p className="muted">Add these as "also called" names on the right course, then upload again.</p></details>}
      </div>}
    </Card>
  );
}

/** Committed amounts, money received (with instalments) and refunds on one lead. Records are voided, never deleted. */
export function PaymentsCard({ leadId, reload }: { leadId: number; reload: () => void }) {
  return DEMO ? null : <Payments leadId={leadId} reload={reload} />;
}
function Payments({ leadId, reload }: { leadId: number; reload: () => void }) {
  const r = useAsync(() => api(`/leads/${leadId}/payments`), [leadId]);
  const a = useAction();
  const blank = { kind: "received", amount: "", paid_at: new Date().toISOString().slice(0, 10), due_date: "", method: "", reference: "", instalment_no: "", note: "" };
  const [f, setF] = useState<any>(blank);
  const [open, setOpen] = useState(false);
  const t = r.data?.totals;
  const add = () => a.run(() => api(`/leads/${leadId}/payments`, { body: {
    kind: f.kind, amount: Number(f.amount), paid_at: f.kind === "committed" ? null : f.paid_at || null, due_date: f.due_date || null,
    method: f.method || null, reference: f.reference || null, instalment_no: f.instalment_no ? Number(f.instalment_no) : null, note: f.note || null } }),
    "Payment recorded").then((ok) => { if (ok) { setF(blank); setOpen(false); r.reload(); reload(); } });
  const voidIt = (p: any) => {
    const reason = window.prompt(`Why void this ${p.kind} of ${inr(p.amount)}? The record stays, marked as voided.`);
    if (reason) a.run(() => api(`/payments/${p.id}/void`, { body: { reason } }), "Voided").then(() => { r.reload(); reload(); });
  };
  return (
    <Card title="Payments" actions={<button className="secondary" onClick={() => setOpen(!open)}>{open ? "Close" : "Add payment"}</button>}>
      <Err e={r.error} />
      {t && <p className="small">Committed <b>{inr(t.committed)}</b> · Received <b>{inr(t.received)}</b>{Number(t.refunded) ? <> · Refunded <b>{inr(t.refunded)}</b></> : null}
        {t.outstanding != null && <> · Still due <b>{inr(t.outstanding)}</b></>}
        {!t.has_evidence && <> · <Badge tone="warn">no money received yet</Badge></>}</p>}
      {open && <div className="form">
        <div><label>Type</label><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
          <option value="received">Money received</option><option value="committed">Committed (agreed, not paid)</option><option value="refund">Refund</option></select></div>
        <div><label>Amount (₹)</label><input type="number" min={1} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></div>
        {f.kind !== "committed" ? <div><label>Date paid</label><input type="date" value={f.paid_at} onChange={(e) => setF({ ...f, paid_at: e.target.value })} /></div>
          : <div><label>Due by</label><input type="date" value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} /></div>}
        <div><label>Instalment no.</label><input type="number" min={1} value={f.instalment_no} onChange={(e) => setF({ ...f, instalment_no: e.target.value })} /></div>
        <div><label>Method</label><input placeholder="UPI, card, EMI…" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} /></div>
        <div><label>Reference</label><input placeholder="Transaction or receipt no." value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} /></div>
        <div><label>Note</label><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></div>
        <div><label>&nbsp;</label><button disabled={a.busy || !(Number(f.amount) > 0)} onClick={add}>Save</button></div>
      </div>}
      {r.data?.payments?.length > 0 && <div className="tablewrap"><table><thead><tr><th>Type</th><th>Amount</th><th>Date</th><th>Instalment</th><th>Method / ref</th><th>By</th><th></th></tr></thead>
        <tbody>{r.data.payments.map((p: any) => <tr key={p.id} style={p.voided ? { opacity: 0.5, textDecoration: "line-through" } : undefined}>
          <td>{p.kind === "received" ? "Received" : p.kind === "committed" ? "Committed" : "Refund"}</td><td>{inr(p.amount)}</td>
          <td className="small">{fmtDate(p.paid_at || p.due_date)}</td><td>{p.instalment_no ?? "—"}</td>
          <td className="small">{[p.method, p.reference].filter(Boolean).join(" · ") || "—"}</td><td className="small">{p.created_by ?? "—"}</td>
          <td>{p.voided ? <span className="small" title={p.void_reason}>voided</span> : <button className="link small" onClick={() => voidIt(p)}>Void</button>}</td></tr>)}</tbody></table></div>}
      {a.view}
    </Card>
  );
}
