import { Link } from "react-router-dom";
import { api } from "../api";
import { Badge, Card, Err, Loading, useAsync } from "../components/ui";

export default function Risk() {
  const r = useAsync(() => api("/revenue-at-risk"));
  const d = r.data;
  return (
    <>
      <h1>Revenue at Risk</h1>
      <Err e={r.error} /><Loading on={r.loading} />
      {d && <>
        <Card kind="ai" title="Summary">
          <p><b>{d.leads_at_risk}</b> leads at risk. Known value: {Object.entries(d.value_at_risk_by_currency).map(([c, v]) => `${c} ${Number(v).toLocaleString()}`).join(", ") || "none"}.
            {d.leads_with_unknown_value > 0 && ` ${d.leads_with_unknown_value} leads have no approved value and are not estimated.`}</p>
          <p className="small muted">{d.method}</p>
        </Card>
        <div className="card tablewrap"><table>
          <thead><tr><th>Urgency</th><th>Lead</th><th>Stage</th><th>Reason</th><th>Evidence</th><th>Recommended intervention</th><th>Value</th></tr></thead>
          <tbody>{d.items.map((i: any, k: number) => <tr key={k}>
            <td><Badge tone={i.urgency === "high" ? "bad" : "warn"}>{i.urgency}</Badge></td>
            <td><Link to={`/leads/${i.lead_id}`}>{i.lead_name}</Link></td><td>{i.stage}</td><td>{i.reason}</td>
            <td className="small">{i.evidence.filter(Boolean).map((e: string, j: number) => <div key={j} className="quote">{e}</div>)}</td>
            <td>{i.intervention}</td>
            <td className="small">{i.value ? `${i.currency} ${Number(i.value).toLocaleString()}` : "Unknown"}<div className="muted">{i.value_basis}</div></td></tr>)}</tbody>
        </table>{!d.items.length && <p className="muted">No revenue at risk detected from current evidence.</p>}</div>
      </>}
    </>
  );
}
