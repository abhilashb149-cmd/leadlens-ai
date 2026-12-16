import { useState } from "react";
import { api, STAGES, stageLabel } from "../api";
import { Card, Err, Json, Loading, useAsync } from "../components/ui";
import { useUser } from "../App";

const SECTIONS: [string, string][] = [["stage_distribution", "Lead distribution across stages"], ["stage_ageing_days", "Stage ageing (days)"],
  ["stage_movement", "Stage movement"], ["new_tat_compliance", "New lead first-attempt TAT"], ["atc_effectiveness", "ATC recovery & contact effectiveness"],
  ["ic_followup_quality", "IC follow-up quality"], ["oh_validity", "On Hold validity"], ["inactive_reasons", "Inactive reasons"],
  ["not_interested_reasons", "Not Interested reasons"], ["reactivation_outcomes", "Reactivation outcomes"], ["converted_journey", "Converted learner journey"],
  ["promise_adherence", "Follow-up promise adherence"], ["revenue_at_risk", "Revenue at Risk"], ["transcript_completeness", "Transcript completeness"],
  ["import_completeness", "Import completeness"], ["ai_recommendation_outcomes", "AI recommendation outcomes"], ["ism_visibility", "ISM-wise visibility"]];

function Section({ v }: { v: any }) {
  if (v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x !== "object" || x === null))
    return <table><tbody>{Object.entries(v).map(([k, x]) => <tr key={k}><td>{stageLabel(k)}</td><td><b>{String(x ?? "—")}</b></td></tr>)}</tbody></table>;
  return <Json v={v} />;
}

export default function Reports() {
  const user = useUser();
  const users = useAsync(() => api("/users"));
  const [f, setF] = useState<Record<string, string>>({});
  const [applied, setApplied] = useState<Record<string, string>>({});
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(applied).filter(([, v]) => v).map(([k, v]) => [k, k.startsWith("date") ? new Date(v).toISOString() : v])));
  const r = useAsync(() => api(`/reports?${qs}`), [qs.toString()]);
  return (
    <>
      <h1>Reports</h1>
      <Card title="Filters">
        <div className="form">
          <div><label>Enquiry from</label><input type="date" value={f.date_from || ""} onChange={(e) => setF({ ...f, date_from: e.target.value })} /></div>
          <div><label>Enquiry to</label><input type="date" value={f.date_to || ""} onChange={(e) => setF({ ...f, date_to: e.target.value })} /></div>
          <div><label>Stage</label><select value={f.stage || ""} onChange={(e) => setF({ ...f, stage: e.target.value })}><option value="">All</option>{STAGES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select></div>
          {user.role === "admin" && <div><label>ISM</label><select value={f.owner_id || ""} onChange={(e) => setF({ ...f, owner_id: e.target.value })}><option value="">All</option>{users.data?.filter((u: any) => u.role === "ism").map((u: any) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select></div>}
          <div><label>Country</label><input value={f.country || ""} onChange={(e) => setF({ ...f, country: e.target.value })} /></div>
          <div><label>Cluster</label><input value={f.cluster || ""} onChange={(e) => setF({ ...f, cluster: e.target.value })} /></div>
          <div><button onClick={() => setApplied(f)}>Apply</button></div>
        </div>
      </Card>
      <Err e={r.error} /><Loading on={r.loading} />
      {r.data && <>
        <p className="muted">{r.data.lead_count} leads · labels show whether a figure is an imported fact, a calculated metric or an AI assessment.</p>
        <div className="grid">{SECTIONS.filter(([k]) => r.data[k]).map(([k, t]) => <Card key={k} title={t} kind={r.data[k].type}><Section v={r.data[k].data} /></Card>)}</div>
      </>}
    </>
  );
}
