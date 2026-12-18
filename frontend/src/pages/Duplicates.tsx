// Duplicate review (admin): leads that share an email or phone. For each group the admin either keeps them apart or
// merges one into another. A merge moves every call, note and history row to the kept lead, keeps a full copy of the
// merged lead, and can be undone from the history below.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, fmt, fmtDate } from "../api";
import { Badge, Card, Err, useAction, useAsync } from "../components/ui";

export default function Duplicates() {
  const r = useAsync(() => api("/admin/duplicates"));
  const a = useAction();
  const [keep, setKeep] = useState<Record<number, number>>({});
  const merge = (g: any, gi: number) => {
    const k = keep[gi] ?? g.leads[0].id;
    const others = g.leads.filter((l: any) => l.id !== k);
    if (!window.confirm(`Merge ${others.map((l: any) => l.sf_lead_id || "#" + l.id).join(", ")} into ${g.leads.find((l: any) => l.id === k).sf_lead_id}? Calls, notes and history move to the kept lead. You can undo this below.`)) return;
    a.run(async () => { for (const o of others) await api("/admin/duplicates/merge", { body: { keep_id: k, merge_id: o.id } }); }, "Merged").then(r.reload);
  };
  return (
    <>
      <h1>Duplicate leads</h1>
      <p className="muted">These leads share an email or phone number. They often are the same learner enquiring again under a new Salesforce lead. Decide each group: keep them apart, or merge them into one lead. A merge keeps a full copy of the merged lead and can be undone. Later reports for the merged Salesforce lead ID update the kept lead.</p>
      {a.view}
      <Err e={r.error} />
      {r.data?.groups.length === 0 && <Card><p>No open duplicate groups.</p></Card>}
      {r.data?.groups.map((g: any, gi: number) => (
        <Card key={g.leads.map((l: any) => l.id).join("-")} title={<>{g.leads[0].name} <span className="small muted">· same {g.matched_on.join(" and ")}</span></>}>
          <div className="tablewrap"><table><thead><tr><th>Keep</th><th>Salesforce lead</th><th>Name</th><th>Email</th><th>Phone</th><th>Stage</th><th>Owner</th><th>Course</th><th>Enquired</th></tr></thead>
            <tbody>{g.leads.map((l: any) => <tr key={l.id}>
              <td><input type="radio" name={`keep-${gi}`} checked={(keep[gi] ?? g.leads[0].id) === l.id} onChange={() => setKeep({ ...keep, [gi]: l.id })} /></td>
              <td><Link to={`/leads/${l.id}`}>{l.sf_lead_id || "#" + l.id}</Link></td><td>{l.name}</td><td className="small">{l.email || "—"}</td>
              <td className="small">{l.phone || "—"}</td><td><Badge>{l.stage}</Badge></td><td className="small">{l.owner || "—"}</td>
              <td className="small">{l.course_interest || "—"}</td><td className="small">{fmtDate(l.enquiry_date)}</td></tr>)}</tbody></table></div>
          <p className="row">
            <button disabled={a.busy} onClick={() => merge(g, gi)}>Merge into the selected lead</button>
            <button className="secondary" disabled={a.busy} onClick={() => a.run(() => api("/admin/duplicates/keep-both", { body: { lead_ids: g.leads.map((l: any) => l.id) } }), "Kept as separate leads").then(r.reload)}>Keep them separate</button>
          </p>
        </Card>
      ))}
      {r.data?.history.length > 0 && <Card title="Decisions">
        <div className="tablewrap"><table><thead><tr><th>When</th><th>Decision</th><th>Leads</th><th></th></tr></thead>
          <tbody>{r.data.history.map((h: any) => <tr key={h.id}>
            <td className="small">{fmt(h.created_at)}</td>
            <td>{h.decision === "merged" ? (h.undone_at ? <Badge>merge undone</Badge> : <Badge tone="ok">merged</Badge>) : <Badge>kept separate</Badge>}</td>
            <td className="small">{h.decision === "merged" ? <>{h.merged_sf_lead_id || "#" + h.merged_lead_id} into <Link to={`/leads/${h.kept_lead_id}`}>#{h.kept_lead_id}</Link></> : <>#{h.kept_lead_id} and #{h.merged_lead_id}</>}</td>
            <td>{h.decision === "merged" && !h.undone_at && <button className="link small" disabled={a.busy} onClick={() => window.confirm("Undo this merge and bring the lead back?") && a.run(() => api(`/admin/duplicates/merges/${h.id}/undo`, { method: "POST" }), "Merge undone").then(r.reload)}>Undo</button>}</td>
          </tr>)}</tbody></table></div>
      </Card>}
    </>
  );
}
