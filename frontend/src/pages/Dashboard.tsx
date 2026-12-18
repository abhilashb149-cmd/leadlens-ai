import { Link } from "react-router-dom";
import { api, fmt } from "../api";
import { Badge, Card, Err, Loading, useAsync } from "../components/ui";
import { useUser } from "../App";

const greet = () => { const h = new Date().getHours(); return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening"; };

export default function Dashboard() {
  const user = useUser();
  const s = useAsync(() => api("/leads/summary"));
  const risk = useAsync(() => api("/revenue-at-risk"));
  const fu = useAsync(() => api("/followups/tracker"));
  const notes = useAsync(() => api("/notifications"));
  // "Call next": TAT breaches first, then broken promises, then high-urgency revenue at risk. Each item comes straight from an existing tracker.
  const queue: { key: string; id: number; name: string; tag: string; tone: string; why: string }[] = [
    ...(s.data?.tat_alerts || []).map((x: any) => ({ key: `t${x.lead_id}`, id: x.lead_id, name: x.name, tone: x.state === "breached" ? "hot" : "warm",
      tag: x.state === "breached" ? "TAT breached" : `TAT ${Math.round(x.minutes_remaining)} min`, why: "New lead with no first call attempt yet." })),
    ...(fu.data?.broken_promises || []).map((x: any) => ({ key: `p${x.id}`, id: x.lead_id, name: x.lead_name || `Lead #${x.lead_id}`, tone: "hot", tag: "Promise broken",
      why: `Promised: ${x.text}${x.promised_for ? ` (for ${fmt(x.promised_for)})` : ""}` })),
    ...(risk.data?.items || []).filter((x: any) => x.urgency === "high").map((x: any, i: number) => ({ key: `r${i}`, id: x.lead_id, name: x.lead_name, tone: "warm", tag: "At risk", why: x.reason })),
  ].filter((q, i, all) => all.findIndex((o) => o.id === q.id) === i);
  return (
    <>
      <div className="eyebrow">{new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short" })}</div>
      <h1>{greet()}, {user.full_name.split(" ")[0]}</h1>
      <p className="muted">{user.role === "admin" ? "All leads" : "Your assigned leads"} across the nine stages.</p>
      <Err e={s.error} /><Loading on={s.loading} />
      {queue.length > 0 && <section style={{ marginBottom: 16 }}>
        <div className="eyebrow" style={{ margin: "6px 0 8px" }}>Call next</div>
        <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 10 }}>{queue.slice(0, 6).map((q) => (
          <div key={q.key} className="queue">
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}><b>{q.name}</b><span className={`qtag ${q.tone}`}>{q.tag}</span></div>
            <div className="why">{q.why}</div>
            <Link className="btn" style={{ textAlign: "center", minHeight: 44, display: "grid", placeItems: "center" }} to={`/leads/${q.id}`}>Open lead and call prep</Link>
          </div>))}</div>
      </section>}
      <div className="stages">
        {s.data?.stages.map((x: any) => (
          <Link key={x.code} className="stage" to={`/leads?stage=${x.code}`}><span className="muted small">{x.label}</span><b>{x.count}</b></Link>
        ))}
      </div>
      <div className="grid">
        <Card title="New lead first-attempt TAT" kind="calculated">
          {s.data && !s.data.tat_alerts.length && <span className="muted">No TAT alerts.</span>}
          <ul className="list">{s.data?.tat_alerts.map((t: any) => (
            <li key={t.lead_id}><Link to={`/leads/${t.lead_id}`}>{t.name}</Link>{" "}
              <Badge tone={t.state === "breached" ? "bad" : "warn"}>{t.state === "breached" ? "TAT breached" : `${t.minutes_remaining} min left`}</Badge></li>))}
          </ul>
          {!!s.data?.tat_upcoming.length && <p className="small muted">{s.data.tat_upcoming.length} more New leads within TAT.</p>}
        </Card>
        <Card title="Revenue at Risk" kind="ai" actions={<Link to="/risk">View all</Link>}>
          {risk.data && <p><b>{risk.data.leads_at_risk}</b> leads at risk · {Object.entries(risk.data.value_at_risk_by_currency).map(([c, v]) => `${c} ${Number(v).toLocaleString()}`).join(", ") || "value unknown"}</p>}
          <ul className="list">{risk.data?.items.slice(0, 5).map((i: any, k: number) => (
            <li key={k}><Link to={`/leads/${i.lead_id}`}>{i.lead_name}</Link> — {i.reason} <Badge tone={i.urgency === "high" ? "bad" : "warn"}>{i.urgency}</Badge></li>))}</ul>
        </Card>
        <Card title="Follow-up promises" kind="calculated" actions={<Link to="/followups">Tracker</Link>}>
          {fu.data && <ul className="list">
            <li>Broken / overdue promises: <b>{fu.data.broken_promises.length}</b></li>
            <li>Overdue tasks: <b>{fu.data.overdue_tasks.length}</b></li>
            <li>Repeated postponements: <b>{fu.data.repeated_postponements.length}</b></li>
            <li>Tasks closed without contact evidence: <b>{fu.data.completed_without_contact_evidence.length}</b></li>
            <li>Adherence: <b>{fu.data.adherence.rate == null ? "—" : `${Math.round(fu.data.adherence.rate * 100)}%`}</b></li>
          </ul>}
        </Card>
        <Card title="Notifications">
          <ul className="list">{notes.data?.slice(0, 8).map((n: any) => (
            <li key={n.id} className={n.read ? "muted" : ""}>{n.lead_id ? <Link to={`/leads/${n.lead_id}`}>{n.message}</Link> : n.message} <span className="small muted">{fmt(n.created_at)}</span></li>))}</ul>
          {notes.data && !notes.data.length && <span className="muted">No notifications.</span>}
        </Card>
      </div>
    </>
  );
}
