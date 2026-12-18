import { Link } from "react-router-dom";
import { api, fmt } from "../api";
import { Badge, Card, Err, Loading, useAsync } from "../components/ui";

function T({ rows, cols }: { rows: any[]; cols: [string, (r: any) => any][] }) {
  if (!rows.length) return <span className="muted">None</span>;
  return <table><thead><tr><th>Lead</th>{cols.map(([h]) => <th key={h}>{h}</th>)}</tr></thead>
    <tbody>{rows.map((r) => <tr key={r.id}><td><Link to={`/leads/${r.lead_id}`}>{r.lead_name || `Lead #${r.lead_id}`}</Link></td>{cols.map(([h, f]) => <td key={h}>{f(r)}</td>)}</tr>)}</tbody></table>;
}

export default function FollowUps() {
  const r = useAsync(() => api("/followups/tracker"));
  const d = r.data;
  const promise: [string, (r: any) => any][] = [["Promise", (x) => x.text], ["Promised for", (x) => fmt(x.promised_for)], ["Status", (x) => <Badge tone={x.status === "broken" ? "bad" : "warn"}>{x.status}</Badge>]];
  const task: [string, (r: any) => any][] = [["Task", (x) => x.title], ["Due", (x) => fmt(x.due_at)], ["Originally due", (x) => fmt(x.original_due_at)], ["Postponed", (x) => x.postpone_count]];
  return (
    <>
      <h1>Follow-up Promise Tracker</h1>
      <p className="muted">Promises to learners, internal tasks and actual contact are tracked separately.</p>
      <Err e={r.error} /><Loading on={r.loading} />
      {d && <>
        <Card title="Adherence" kind="calculated"><p>{d.adherence.kept} of {d.adherence.due_promises} due promises kept ({d.adherence.kept_on_time} on time) — <b>{d.adherence.rate == null ? "—" : `${Math.round(d.adherence.rate * 100)}%`}</b></p></Card>
        <Card title="Broken / overdue promises"><T rows={d.broken_promises} cols={promise} /></Card>
        <Card title="Overdue internal tasks"><T rows={d.overdue_tasks} cols={task} /></Card>
        <Card title="Repeated postponements"><T rows={d.repeated_postponements} cols={task} /></Card>
        <Card title="Tasks marked complete without evidence of learner contact"><T rows={d.completed_without_contact_evidence} cols={task} /></Card>
        <Card title="Kept per ISM claim only (no conversation evidence)"><T rows={d.kept_unverified} cols={promise} /></Card>
        <Card title="Upcoming promises"><T rows={d.open_promises} cols={promise} /></Card>
      </>}
    </>
  );
}
