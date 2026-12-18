import { useState } from "react";
import { useParams } from "react-router-dom";
import { api, fmt, fmtDate, STAGES, stageLabel } from "../api";
import { Badge, Card, Err, InlineAsk, Json, KV, List, Loading, Status, useAction, useAsync } from "../components/ui";
import { useUser } from "../App";
import { DealCard, LostReasonPicker, lostLabel } from "../components/insights";
import { PaymentsCard } from "../components/datahub";

const TABS = ["Overview", "Intelligence", "Call Prep", "Timeline", "Conversations", "Follow-ups", "Commercials", "Evidence"];

export default function LeadDetail() {
  const id = Number(useParams().id);
  const [tab, setTab] = useState("Overview");
  const lead = useAsync(() => api(`/leads/${id}`), [id]);
  const l = lead.data;
  return (
    <>
      <Err e={lead.error} /><Loading on={lead.loading && !l} />
      {l && <>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <h1>{l.name}</h1>
            <div className="row small muted">
              <span>Lead ID {l.sf_lead_id || "—"}</span>·<Badge tone="info">{l.stage_label}</Badge>·<span>{l.days_in_stage} days in stage</span>·
              <span>Owner: {l.owner_name || "Unassigned"}</span>·<span>Data as of {fmt(l.data_as_of)}</span>
            </div>
          </div>
        </div>
        {l.no_contact && <div className="banner">Do not contact: {l.no_contact_reason}</div>}
        {!l.no_contact && l.no_contact_until && <div className="banner">No-contact period until {fmtDate(l.no_contact_until)}: {l.no_contact_reason}</div>}
        {l.stage_details?.no_contact_signal && !l.no_contact && <div className="alert warn">A conversation contains a possible no-contact request: “{l.stage_details.no_contact_signal.quote}”. Confirm before contacting.</div>}
        <div className="tabs">{TABS.map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t}</button>)}</div>
        {tab === "Overview" && <Overview l={l} reload={lead.reload} />}
        {tab === "Intelligence" && <Intelligence id={id} />}
        {tab === "Call Prep" && <CallPrep id={id} />}
        {tab === "Timeline" && <Timeline id={id} />}
        {tab === "Conversations" && <Conversations id={id} reload={lead.reload} />}
        {tab === "Follow-ups" && <FollowUpsTab id={id} />}
        {tab === "Commercials" && <Commercials id={id} />}
        {tab === "Evidence" && <Evidence id={id} />}
      </>}
    </>
  );
}

function Overview({ l, reload }: { l: any; reload: () => void }) {
  const user = useUser();
  const admin = user.role === "admin";
  return (
    <>
      <div className="grid">
        <Card title="Profile" kind="imported">
          <KV items={[["Email", l.email], ["Phone", l.phone], ["Country", l.country], ["Cluster", l.cluster],
            ["Course", l.course_interest], ["SKU", l.sku], ["Source", l.source], ["Enquiry date", fmtDate(l.enquiry_date)],
            ["Assigned at", fmt(l.assigned_at)], ["First attempt", fmt(l.first_attempt_at)], ["First connected", fmt(l.first_connected_at)],
            ["Last activity", fmt(l.last_activity_at)], ["Enrolment", l.enrolment_status], ["Preferred channel", l.preferred_channel],
            ["Preferred time", l.preferred_contact_time], ["Phone invalid", l.phone_invalid ? "Yes" : "No"]]} />
          {l.tat && <p>First-attempt TAT: <Badge tone={l.tat.state === "breached" ? "bad" : l.tat.state === "met" ? "ok" : "warn"}>{l.tat.state.replace(/_/g, " ")}</Badge>
            {l.tat.minutes_remaining != null && <span className="muted"> {l.tat.minutes_remaining} min remaining</span>}</p>}
        </Card>
        <StageCard l={l} reload={reload} />
      </div>
      <div className="grid">
        <AttemptCard l={l} reload={reload} />
        <NoteCard l={l} reload={reload} />
        <PrefsCard l={l} reload={reload} />
        {admin && <AssignCard l={l} reload={reload} />}
        <NoContactCard l={l} reload={reload} admin={admin} />
        {l.stage === "CONVERTED" && <ConvertedCard l={l} reload={reload} />}
        {l.stage === "CONVERTED" && <DealCard l={l} reload={reload} />}
        {l.stage === "CONVERTED" && <PaymentsCard leadId={l.id} reload={reload} />}
        {l.stage === "NOT_INTERESTED" && <Card title="Why lost">
          {l.stage_details?.NOT_INTERESTED?.reason && <p>Current reason: <b>{lostLabel(l.stage_details.NOT_INTERESTED.reason)}</b>{l.stage_details.NOT_INTERESTED.note && <> · “{l.stage_details.NOT_INTERESTED.note}”</>}</p>}
          <LostReasonPicker leadId={l.id} value={l.stage_details?.NOT_INTERESTED?.reason} onSaved={reload} /></Card>}
      </div>
      <div className="grid">
        <Card title="Stage history" kind="imported">
          <table><thead><tr><th>When</th><th>From → To</th><th>Source</th><th>Reason</th></tr></thead>
            <tbody>{l.stage_history.map((h: any, i: number) => <tr key={i}><td className="small">{fmt(h.at)}</td><td>{h.from ? stageLabel(h.from) + " → " : ""}{stageLabel(h.to)}</td><td>{h.source}</td><td>{h.reason}</td></tr>)}</tbody></table>
        </Card>
        <Card title="Assignments & handovers">
          <List items={l.assignments.map((a: any) => <span>{fmt(a.at)} — {a.source}: {a.reason || "assigned"}
            {a.handover?.open_promises?.length > 0 && <span className="small muted"> · {a.handover.open_promises.length} open promises handed over</span>}
            {a.handover?.offers?.length > 0 && <span className="small muted"> · {a.handover.offers.length} offers</span>}
            {a.handover?.open_concerns?.length > 0 && <span className="small muted"> · {a.handover.open_concerns.length} open concerns</span>}</span>)} />
        </Card>
        <Card title="Changed values (history)" kind="imported">
          <List items={l.field_history.slice(0, 30).map((h: any) => <span><b>{h.field}</b>: {h.old ?? "∅"} → {h.new ?? "∅"} <span className="small muted">{fmt(h.at)} · {h.source}</span></span>)} empty="No changes yet" />
        </Card>
      </div>
    </>
  );
}

const STAGE_FIELDS: Record<string, [string, string, string?][]> = {
  OH: [["hold_reason", "Reason for hold"], ["learner_timeline", "Learner's stated timeline"], ["last_requirement", "Last discussed requirement"],
    ["expected_followup_date", "Expected follow-up date", "date"], ["agreed_next_action", "Agreed next action"], ["no_contact_until", "No-contact until (if requested)", "date"]],
  NOT_INTERESTED: [["reason", "Reason"], ["note", "Note / learner's words"]],
  INACTIVE: [["reason", "Reason"], ["note", "Note"]],
  REACTIVATED: [["trigger", "Reactivation trigger"]],
  AI_REACTIVATED: [["ai_trigger_source", "AI trigger source"], ["ai_trigger_detail", "AI trigger detail"]],
  CONVERTED: [["purchased_sku", "Purchased SKU"], ["enrolment_date", "Enrolment date", "date"]],
};
const REASONS: Record<string, string[]> = {
  NOT_INTERESTED: ["course_rejection", "price", "timing", "enrolled_elsewhere", "goal_abandoned", "explicit_no_contact", "other"],
  INACTIVE: ["unresponsive_learner", "missed_ism_followup", "pricing_concern", "changed_course_interest", "unsuitable_timing", "no_purchase_intent", "other", "unknown"],
};

function StageCard({ l, reload }: { l: any; reload: () => void }) {
  const [to, setTo] = useState("");
  const [reason, setReason] = useState("");
  const [d, setD] = useState<Record<string, string>>({});
  const a = useAction();
  const [ext, setExt] = useState({ new_followup_date: "", reason: "" });
  const oh = l.stage_details?.OH;
  return (
    <Card title="Stage">
      <p>Current: <Badge tone="info">{l.stage_label}</Badge></p>
      {l.stage === "OH" && oh && <KV items={[["Hold reason", oh.hold_reason], ["Learner timeline", oh.learner_timeline], ["Follow-up date", oh.expected_followup_date],
        ["Agreed next action", oh.agreed_next_action], ["Extensions", oh.extensions ?? 0], ["No-contact until", oh.no_contact_until]]} />}
      <div className="form">
        <div><label>Move to</label><select value={to} onChange={(e) => { setTo(e.target.value); setD({}); }}>
          <option value="">Select stage…</option>{STAGES.filter(([c]) => c !== l.stage).map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></div>
        <div><label>Reason</label><input value={reason} onChange={(e) => setReason(e.target.value)} /></div>
        {(STAGE_FIELDS[to] || []).map(([k, lab, type]) => (
          <div key={k}><label>{lab}</label>
            {k === "reason" && REASONS[to] ? <select value={d[k] || ""} onChange={(e) => setD({ ...d, [k]: e.target.value })}><option value="">Select…</option>{REASONS[to].map((r) => <option key={r}>{r}</option>)}</select>
              : <input type={type || "text"} value={d[k] || ""} onChange={(e) => setD({ ...d, [k]: e.target.value })} />}</div>))}
      </div>
      <p><button disabled={!to || a.busy} onClick={() => a.run(() => api(`/leads/${l.id}/stage`, { body: { to_stage: to, reason, details: d } }), "Stage updated").then((ok) => ok && reload())}>Change stage</button></p>
      {l.stage === "OH" && <div className="form">
        <div><label>Extend hold to</label><input type="date" value={ext.new_followup_date} onChange={(e) => setExt({ ...ext, new_followup_date: e.target.value })} /></div>
        <div><label>Extension reason</label><input value={ext.reason} onChange={(e) => setExt({ ...ext, reason: e.target.value })} /></div>
        <div><button className="secondary" disabled={a.busy} onClick={() => a.run(() => api(`/leads/${l.id}/hold/extend`, { body: ext }), "Hold extended").then((ok) => ok && reload())}>Extend hold</button></div>
      </div>}
      {a.view}
    </Card>
  );
}

const OUTCOMES = ["connected", "no_answer", "busy", "voicemail", "invalid_number", "wrong_number", "call_back_requested", "do_not_call", "email_sent", "email_replied", "whatsapp_sent", "whatsapp_read", "whatsapp_replied", "other"];

function AttemptCard({ l, reload }: { l: any; reload: () => void }) {
  const [f, setF] = useState({ channel: "call", outcome: "no_answer", duration_seconds: "", notes: "" });
  const a = useAction();
  return (
    <Card title="Record contact attempt">
      <div className="form">
        <div><label>Channel</label><select value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}>{["call", "whatsapp", "email", "sms"].map((c) => <option key={c}>{c}</option>)}</select></div>
        <div><label>Outcome</label><select value={f.outcome} onChange={(e) => setF({ ...f, outcome: e.target.value })}>{OUTCOMES.map((c) => <option key={c}>{c}</option>)}</select></div>
        <div><label>Duration (sec)</label><input type="number" value={f.duration_seconds} onChange={(e) => setF({ ...f, duration_seconds: e.target.value })} /></div>
      </div>
      <label>Notes</label><input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
      <p><button disabled={a.busy || l.no_contact} onClick={() => a.run(() => api(`/leads/${l.id}/attempts`, { body: { ...f, duration_seconds: f.duration_seconds ? Number(f.duration_seconds) : null } }), "Attempt recorded").then((ok) => ok && reload())}>Save attempt</button></p>
      <p className="small muted">An attempt is not a connection: only connected/replied outcomes count as contact.</p>
      {a.view}
    </Card>
  );
}

function NoteCard({ l, reload }: { l: any; reload: () => void }) {
  const [t, setT] = useState("");
  const a = useAction();
  return (
    <Card title="ISM note">
      <textarea value={t} onChange={(e) => setT(e.target.value)} placeholder="What was discussed, learner requirements, concerns…" />
      <p><button disabled={!t || a.busy} onClick={() => a.run(async () => { const r = await api(`/leads/${l.id}/notes`, { body: { text: t } }); setT(""); return r; }, "Note saved").then((ok) => ok && reload())}>Save note</button></p>
      {a.view}
    </Card>
  );
}

function PrefsCard({ l, reload }: { l: any; reload: () => void }) {
  const [f, setF] = useState({ preferred_channel: l.preferred_channel || "", preferred_contact_time: l.preferred_contact_time || "" });
  const a = useAction();
  return (
    <Card title="Contact preferences">
      <div className="form">
        <div><label>Preferred channel</label><select value={f.preferred_channel} onChange={(e) => setF({ ...f, preferred_channel: e.target.value })}><option value="">—</option>{["call", "whatsapp", "email"].map((c) => <option key={c}>{c}</option>)}</select></div>
        <div><label>Preferred time</label><select value={f.preferred_contact_time} onChange={(e) => setF({ ...f, preferred_contact_time: e.target.value })}><option value="">—</option>{["morning", "afternoon", "evening"].map((c) => <option key={c}>{c}</option>)}</select></div>
      </div>
      <p><button className="secondary" disabled={a.busy} onClick={() => a.run(() => api(`/leads/${l.id}`, { method: "PATCH", body: f })).then((ok) => ok && reload())}>Save</button></p>
      {a.view}
    </Card>
  );
}

function AssignCard({ l, reload }: { l: any; reload: () => void }) {
  const users = useAsync(() => api("/users"));
  const [to, setTo] = useState("");
  const [reason, setReason] = useState("");
  const a = useAction();
  return (
    <Card title="Assign / reassign (Admin)">
      <div className="form">
        <div><label>ISM</label><select value={to} onChange={(e) => setTo(e.target.value)}><option value="">Select…</option>
          {users.data?.filter((u: any) => u.role === "ism" && u.is_active && u.id !== l.owner_id).map((u: any) => <option key={u.id} value={u.id}>{u.full_name}</option>)}</select></div>
        <div><label>Reason</label><input value={reason} onChange={(e) => setReason(e.target.value)} /></div>
      </div>
      <p><button disabled={!to || a.busy} onClick={() => a.run(() => api(`/leads/${l.id}/assign`, { body: { to_user_id: Number(to), reason } }), "Reassigned with full handover").then((ok) => ok && reload())}>Assign</button></p>
      <p className="small muted">The new ISM receives the full history, open promises, offers, concerns and next action.</p>
      {a.view}
    </Card>
  );
}

function NoContactCard({ l, reload, admin }: { l: any; reload: () => void; admin: boolean }) {
  const [reason, setReason] = useState("");
  const [until, setUntil] = useState("");
  const a = useAction();
  const active = l.no_contact || l.no_contact_until;
  return (
    <Card title="No-contact instruction">
      <label>Reason / learner's words</label><input value={reason} onChange={(e) => setReason(e.target.value)} />
      {!active && <><label>Until (optional, temporary)</label><input type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></>}
      <p className="row">
        {!active && <button className="danger" disabled={!reason || a.busy} onClick={() => a.run(() => api(`/leads/${l.id}/no-contact`, { body: { no_contact: true, reason, until: until ? new Date(until).toISOString() : null } })).then((ok) => ok && reload())}>Record no-contact</button>}
        {active && admin && <button className="secondary" disabled={!reason || a.busy} onClick={() => a.run(() => api(`/leads/${l.id}/no-contact`, { body: { no_contact: false, reason } })).then((ok) => ok && reload())}>Lift (learner-initiated contact)</button>}
        {active && !admin && <span className="muted small">Only Admin can lift a no-contact instruction.</span>}
      </p>
      {a.view}
    </Card>
  );
}

function ConvertedCard({ l, reload }: { l: any; reload: () => void }) {
  const cv = l.stage_details?.CONVERTED || {};
  const keys = ["purchased_sku", "enrolment_date", "course_start", "course_completion", "learning_progress", "exam_status", "satisfaction", "next_certification_interest"];
  const [f, setF] = useState<Record<string, string>>(Object.fromEntries(keys.map((k) => [k, cv[k] || ""])));
  const [issue, setIssue] = useState("");
  const a = useAction();
  return (
    <Card title="Post-enrolment journey" kind="imported">
      <div className="form">{keys.map((k) => <div key={k}><label>{k.replace(/_/g, " ")}</label><input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>)}</div>
      <label>Service issues</label>
      <List items={(cv.service_issues || []).map((s: any, i: number) => <span>{s.description} <Badge tone={s.status === "open" ? "warn" : "ok"}>{s.status}</Badge>
        {s.status === "open" && <button className="link" style={{ color: "#3b5bdb" }} onClick={() => a.run(() => api(`/leads/${l.id}/converted`, { method: "PATCH", body: { resolve_service_issue_index: i } })).then((ok) => ok && reload())}> resolve</button>}</span>)} />
      <label>New service issue</label><input value={issue} onChange={(e) => setIssue(e.target.value)} />
      <p><button disabled={a.busy} onClick={() => a.run(() => api(`/leads/${l.id}/converted`, { method: "PATCH", body: { ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)), ...(issue && { add_service_issue: issue }) } })).then((ok) => { if (ok) { setIssue(""); reload(); } })}>Save</button></p>
      {a.view}
    </Card>
  );
}

export function AnalysisView({ r }: { r: any }) {
  const n = r.next_best_action;
  return (
    <>
      <Card title={<>Next Best Action <Status s={r.decision_status} /> {n.requires_approval && <Badge tone="warn">Needs human/Admin approval</Badge>}</>} kind="ai">
        <div className="nba" style={{ paddingLeft: 12 }}>
          <h2 style={{ marginTop: 0 }}>{n.title}</h2>
          <p><b>Why:</b> {n.why}</p>
          <p><b>Goal:</b> {n.goal}</p>
          <div><b>Capture next:</b> <List items={n.capture_next} empty="—" /></div>
          {n.guardrails && <div className="alert warn">{n.guardrails.join(" ")}</div>}
          <div><b>Evidence:</b> <List items={n.evidence.map((e: any) => <Ev e={e} />)} empty="No direct evidence — treat with caution" /></div>
        </div>
        <p className="small muted">Confidence {Math.round(r.confidence * 100)}% · evidence completeness {Math.round(r.evidence_completeness * 100)}% · analysed {fmt(r.analysed_at)} · engine {r.engine_version} ({r.provider})</p>
      </Card>
      {!!r.limitations.length && <div className="alert warn"><b>Limitations:</b> {r.limitations.join(" ")}</div>}
      <div className="grid">
        <Card title="Revenue Protection checks" kind="calculated">
          <table><tbody>{r.checks.map((c: any, i: number) => <tr key={i}><td><Status s={c.status} /></td><td><b>{c.code.replace(/_/g, " ")}</b><div>{c.message}</div>
            {c.evidence?.map((e: any, k: number) => e.quote && <div key={k} className="quote">“{e.quote}”</div>)}</td></tr>)}</tbody></table>
        </Card>
        <Card title="Data freshness" kind="calculated">
          <KV items={[["Last Salesforce import", fmt(r.freshness.last_salesforce_import)], ["Lead data as of", fmt(r.freshness.lead_data_as_of)],
            ["Data stale?", r.freshness.lead_data_stale ? <Badge tone="warn">Yes</Badge> : <Badge tone="ok">No</Badge>],
            ["Last transcript retrieved", fmt(r.freshness.last_transcript_retrieved)], ["Total conversations", r.freshness.total_conversations],
            ["Transcripts available", r.freshness.transcripts_available], ["Availability", Object.entries(r.freshness.transcript_availability).map(([k, v]) => `${k}: ${v}`).join(", ") || "—"],
            ["Quote verified", r.freshness.quote_verified ? "Yes" : "No"], ["Course info current", r.freshness.course_info_current ? "Yes" : "No"]]} />
        </Card>
      </div>
      <Card title={`Stage intelligence — ${stageLabel(r.stage)}`} kind="ai"><StageInsights s={r.stage_insights} /></Card>
    </>
  );
}

function Ev({ e }: { e: any }) {
  if (e.type === "fact") return <span><Badge>{e.fact_type}</Badge> <span className="quote">“{e.quote}”</span> <span className="small muted">{e.source}{e.extracted_by === "rule_engine" ? " · machine-extracted" : ""}</span></span>;
  if (e.type === "conversation") return <span>{e.channel} {e.name || `#${e.conversation_id}`} {fmt(e.occurred_at)} — {e.outcome || "no outcome"} <Badge>{e.transcript_status}</Badge></span>;
  return <span>{e.quote || e.detail || JSON.stringify(e)}</span>;
}

function StageInsights({ s }: { s: any }) {
  const factList = (k: string, label: string) => s[k] && <div key={k}><b>{label}</b><List items={s[k].map((e: any) => <Ev e={e} />)} /></div>;
  return (
    <div className="grid">
      {s.tat && <div><b>TAT</b><Json v={s.tat} /></div>}
      {s.contact && <div><b>Contact analysis</b><KV items={[["Attempts", s.contact.total_attempts], ["Connected", s.contact.connected], ["Unanswered", s.contact.unanswered],
        ["Since last connection", s.contact.attempts_since_last_connection], ["Last 24h", s.contact.attempts_last_24h],
        ["Time slots tried", JSON.stringify(s.contact.time_slots_tried)], ["Channels tried", JSON.stringify(s.contact.channels_tried)],
        ["Calling window", s.contact.calling_window.within_hours ? "Open now" : `Opens ${fmt(s.contact.calling_window.next_window_start)}`]]} />
        {s.days_in_atc != null && <p>Days in ATC: {s.days_in_atc} {s.recovery_mode && <Badge tone="warn">Recovery mode</Badge>}</p>}</div>}
      {s.background && <div><b>Background</b><List items={s.background} /><b>Goals</b><List items={s.goals} /></div>}
      {factList("requirements", "Requirements discussed")}{factList("objections", "Objections / concerns")}
      {factList("commercials", "Price / discount / payment")}{factList("competitors", "Competitors / alternatives")}
      {factList("decision_timeline", "Decision timeline")}{factList("decision_makers", "Decision makers")}
      {factList("ism_promises", "Promises made by ISM")}{factList("learner_commitments", "Learner commitments")}
      {factList("open_questions", "Unresolved questions")}
      {s.hold_validity && <div><b>Hold Validity Monitor</b> {s.hold_validity.valid ? <Badge tone="ok">Valid</Badge> : <Badge tone="warn">Issues</Badge>}
        <List items={s.hold_validity.issues.map((i: any) => `${i.code.replace(/_/g, " ")}: ${i.detail}`)} empty="No issues" /></div>}
      {s.inactivity && <div><b>Why engagement stopped</b><List items={s.inactivity.evidence_based_reasons.map((r: any) => <span><Badge>{r.reason}</Badge> {r.evidence.join("; ")}</span>)} /></div>}
      {s.evidence_reason !== undefined && <div><b>Not Interested reason</b><p>{s.recorded_reason || "not recorded"} (evidence: {s.evidence_reason || "none"})</p></div>}
      {s.journey && <div><b>Learner journey</b><KV items={Object.entries(s.journey).filter(([k]) => k !== "missing").map(([k, v]) => [k.replace(/_/g, " "), String(v ?? "—")])} /></div>}
      {s.reactivation && <div><b>Reactivation context</b><Json v={s.reactivation} /></div>}
    </div>
  );
}

function Intelligence({ id }: { id: number }) {
  const latest = useAsync(() => api(`/leads/${id}/analysis/latest`), [id]);
  const hist = useAsync(() => api(`/leads/${id}/analyses`), [id]);
  const a = useAction();
  const [outcome, setOutcome] = useState("");
  const r = latest.data;
  return (
    <>
      <div className="row"><button disabled={a.busy} onClick={() => a.run(() => api(`/leads/${id}/analyse`, { method: "POST" }), "Analysis complete").then(() => { latest.reload(); hist.reload(); })}>{a.busy ? "Analysing…" : "Run analysis on complete history"}</button>
        <span className="small muted">Evidence-based rules engine. No customer data leaves this system.</span></div>
      {a.view}<Err e={latest.error} />
      {r ? <AnalysisView r={r} /> : !latest.loading && <p className="muted">No analysis yet.</p>}
      {r?.recommendation_id && r.recommendation_status === "open" && <Card title="Record recommendation outcome">
        <input value={outcome} placeholder="What happened?" onChange={(e) => setOutcome(e.target.value)} />
        <p className="row">{["accepted", "done", "dismissed"].map((s) => <button key={s} className="secondary" onClick={() => a.run(() => api(`/recommendations/${r.recommendation_id}/outcome`, { body: { status: s, outcome } })).then(() => { latest.reload(); hist.reload(); })}>{s}</button>)}</p>
      </Card>}
      <Card title="Analysis history" kind="ai">
        <table><thead><tr><th>When</th><th>Stage</th><th>Status</th><th>Confidence</th><th>Action</th><th>Outcome</th></tr></thead>
          <tbody>{hist.data?.map((h: any) => <tr key={h.id}><td className="small">{fmt(h.analysed_at)}</td><td>{stageLabel(h.stage)}</td><td><Status s={h.decision_status} /></td><td>{Math.round(h.confidence * 100)}%</td><td>{h.action}</td><td>{h.recommendation_status}{h.outcome ? `: ${h.outcome}` : ""}</td></tr>)}</tbody></table>
      </Card>
    </>
  );
}

function CallPrep({ id }: { id: number }) {
  const r = useAsync(() => api(`/leads/${id}/call-prep`), [id]);
  const b = r.data?.brief;
  return (
    <>
      <Err e={r.error} /><Loading on={r.loading} />
      {b && <>
        <div className="row"><Status s={r.data.decision_status} /><span className="muted small">Confidence {Math.round(r.data.confidence * 100)}% · generated {fmt(r.data.generated_at)}</span><button className="secondary" onClick={r.reload}>Refresh</button></div>
        {!!r.data.limitations.length && <div className="alert warn">{r.data.limitations.join(" ")}</div>}
        {!!b.missing_information.length && <div className="alert warn"><b>Missing information:</b> {b.missing_information.join(", ")}</div>}
        <div className="grid">
          <Card title="Learner" kind="ai"><b>Background</b><List items={b.learner_background} /><b>Objective</b><List items={b.learner_objective} />
            <b>Course & requirements</b><p>{b.course_and_requirements.course || "—"} {b.course_and_requirements.sku && `(${b.course_and_requirements.sku})`}</p><List items={b.course_and_requirements.requirements} /></Card>
          <Card title="Last meaningful conversation" kind="imported">{b.last_meaningful_conversation ? <>
            <p>{b.last_meaningful_conversation.channel} {b.last_meaningful_conversation.name} · {fmt(b.last_meaningful_conversation.occurred_at)} <Badge>{b.last_meaningful_conversation.transcript_status}</Badge></p>
            {b.last_meaningful_conversation.summary_or_excerpt && <div className="quote">{b.last_meaningful_conversation.summary_or_excerpt}</div>}
            {b.last_meaningful_conversation.url && <a href={b.last_meaningful_conversation.url} target="_blank" rel="noreferrer noopener">Open Salesforce record (your own login required)</a>}</> : <span className="muted">None on record</span>}</Card>
          <Card title="Concerns & questions" kind="ai"><b>Main concern</b><p>{b.main_concern || "—"}</p><b>Outstanding questions</b><List items={b.outstanding_questions} /></Card>
          <Card title="Commercials & promises" kind="calculated">
            <b>Quotes</b><List items={b.commercials.quotes.map((q: any) => `${q.currency} ${q.amount} ${q.discount_pct ? `(${q.discount_pct}% off)` : ""} — ${q.status}`)} />
            <b>Prices mentioned</b><List items={b.commercials.price_mentions} /><b>Discounts discussed</b><List items={b.commercials.discounts_discussed} />
            <b>Promises already made</b><List items={b.promises_already_made} /></Card>
          <Card title="Since last interaction"><List items={b.changes_since_last_interaction} /><b>Do not repeat</b><List items={b.do_not_repeat} /></Card>
          <Card title="Plan for this call" kind="ai"><KV items={[["Objective", b.call_objective], ["Suggested approach", b.suggested_approach], ["Desired outcome", b.desired_outcome]]} />
            <b>Capture</b><List items={b.information_to_capture} /></Card>
        </div>
      </>}
    </>
  );
}

function Timeline({ id }: { id: number }) {
  const r = useAsync(() => api(`/leads/${id}/timeline`), [id]);
  const [type, setType] = useState("");
  const types = Array.from(new Set((r.data || []).map((e: any) => e.type)));
  return (
    <Card title="Lead Journey Timeline" actions={<select value={type} onChange={(e) => setType(e.target.value)} style={{ width: 200 }}><option value="">All events</option>{types.map((t: any) => <option key={t}>{t}</option>)}</select>}>
      <Err e={r.error} />
      <ul className="timeline">{r.data?.filter((e: any) => !type || e.type === type).map((e: any) => (
        <li key={e.id}><div className="small muted">{fmt(e.at)} · {e.actor} · <span className={`kind kind-${e.source === "ai" ? "ai" : e.source === "import" ? "imported" : "calculated"}`}>{e.source}</span></div>
          <div><Badge>{e.type}</Badge> {e.summary}</div></li>))}</ul>
    </Card>
  );
}

function Conversations({ id, reload }: { id: number; reload: () => void }) {
  const r = useAsync(() => api(`/leads/${id}/conversations`), [id]);
  const [f, setF] = useState<any>({ channel: "call", outcome: "", connected: false, url: "", conversation_name: "", transcript: "", summary: "" });
  const a = useAction();
  const [text, setText] = useState<Record<number, string>>({});
  return (
    <>
      <Card title="Add conversation record">
        <div className="form">
          <div><label>Channel</label><select value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}>{["call", "whatsapp", "email", "other"].map((c) => <option key={c}>{c}</option>)}</select></div>
          <div><label>Conversation name</label><input value={f.conversation_name} placeholder="rc524924643" onChange={(e) => setF({ ...f, conversation_name: e.target.value })} /></div>
          <div><label>Salesforce URL or record ID</label><input value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} /></div>
          <div><label>Outcome</label><input value={f.outcome} onChange={(e) => setF({ ...f, outcome: e.target.value })} /></div>
          <div><label><input type="checkbox" style={{ width: "auto" }} checked={f.connected} onChange={(e) => setF({ ...f, connected: e.target.checked })} /> Learner connected</label></div>
        </div>
        <label>Transcript (if you have it)</label><textarea value={f.transcript} onChange={(e) => setF({ ...f, transcript: e.target.value })} />
        <label>Summary</label><textarea value={f.summary} onChange={(e) => setF({ ...f, summary: e.target.value })} />
        <p><button disabled={a.busy} onClick={() => a.run(() => api(`/leads/${id}/conversations`, { body: { ...f, url: f.url || null, conversation_name: f.conversation_name || null, transcript: f.transcript || null, summary: f.summary || null, outcome: f.outcome || null } }), "Conversation saved").then((ok) => { if (ok) { r.reload(); reload(); } })}>Save</button></p>
        <p className="small muted">URLs are only normalised and stored; LeadLens never fetches them and they grant no transcript access.</p>
        {a.view}
      </Card>
      <Err e={r.error} />
      {r.data?.map((c: any) => (
        <Card key={c.id} title={<>{c.channel} {c.conversation_name || `#${c.id}`} <Badge tone={c.transcript_status === "AVAILABLE" ? "ok" : c.transcript_status === "PARTIAL" || c.transcript_status === "SUMMARY_ONLY" ? "warn" : "neutral"}>{c.transcript_status}</Badge> {c.is_connected ? <Badge tone="ok">connected</Badge> : <Badge>not connected</Badge>} {c.dialer_url && <a className="small" href={c.dialer_url} target="_blank" rel="noopener noreferrer">Open in Revenue.io ↗</a>}</>}>
          <KV items={[["When", fmt(c.occurred_at)], ["Duration", c.duration_seconds != null ? `${c.duration_seconds}s` : "—"], ["Outcome", c.outcome], ["Record ID", c.sf_record_id],
            ["Normalised URL", c.normalized_url ? <a href={c.normalized_url} target="_blank" rel="noreferrer noopener">{c.normalized_url}</a> : "—"], ["Original URL", c.original_url]]} />
          {c.summaries.map((s: any) => <div key={s.id}><b>Summary</b> <span className="small muted">({s.source})</span><div className="quote">{s.summary}</div></div>)}
          {c.transcripts.map((t: any) => <details key={t.id}><summary>Transcript ({t.completeness}, {t.source}, {fmt(t.retrieved_at)})</summary><pre className="json" style={{ whiteSpace: "pre-wrap" }}>{t.content}</pre></details>)}
          <details><summary className="small">Provenance ({c.sources.length})</summary><List items={c.sources.map((s: any) => `${fmt(s.at)} — ${s.type}: ${s.status} ${s.detail || ""}`)} /></details>
          <div className="row" style={{ marginTop: 8 }}>
            <input style={{ maxWidth: 420 }} placeholder="Paste transcript or summary…" value={text[c.id] || ""} onChange={(e) => setText({ ...text, [c.id]: e.target.value })} />
            <button className="secondary" disabled={!text[c.id]} onClick={() => a.run(() => api(`/conversations/${c.id}/transcript`, { body: { content: text[c.id] } }), "Transcript added").then(() => r.reload())}>Add transcript</button>
            <button className="secondary" disabled={!text[c.id]} onClick={() => a.run(() => api(`/conversations/${c.id}/summary`, { body: { content: text[c.id] } }), "Summary added").then(() => r.reload())}>Add summary</button>
          </div>
        </Card>))}
    </>
  );
}

function FollowUpsTab({ id }: { id: number }) {
  const r = useAsync(() => api(`/leads/${id}/followups`), [id]);
  const convs = useAsync(() => api(`/leads/${id}/conversations`), [id]);
  const a = useAction();
  const [p, setP] = useState({ promise_text: "", promised_for: "" });
  const [t, setT] = useState({ title: "", due_at: "" });
  const [act, setAct] = useState<any>({ action_type: "call", occurred_at: "", outcome: "", learner_contacted: false, promise_id: "", task_id: "", evidence_conversation_id: "" });
  const d = r.data;
  const iso = (v: string) => new Date(v).toISOString();
  const done = (ok: boolean) => ok && r.reload();
  return (
    <>
      <p className="muted">Promises to the learner, internal tasks and actual follow-up actions are tracked separately. Closing a task is not proof of contact.</p>
      {a.view}
      <div className="grid">
        <Card title="1. Promises made to the learner">
          <List items={d?.promises.map((x: any) => <span>{x.text} — by {fmt(x.promised_for)} <Badge tone={x.status === "kept" ? "ok" : x.status === "broken" ? "bad" : x.status === "open" ? "info" : "warn"}>{x.status}</Badge></span>)} />
          <div className="form"><div><label>Promise</label><input value={p.promise_text} onChange={(e) => setP({ ...p, promise_text: e.target.value })} /></div>
            <div><label>Promised for</label><input type="datetime-local" value={p.promised_for} onChange={(e) => setP({ ...p, promised_for: e.target.value })} /></div></div>
          <p><button disabled={!p.promise_text || !p.promised_for} onClick={() => a.run(() => api(`/leads/${id}/promises`, { body: { ...p, promised_for: iso(p.promised_for) } }), "Promise recorded (task created)").then(done)}>Add promise</button></p>
        </Card>
        <Card title="2. Internal follow-up tasks">
          <List items={d?.tasks.map((x: any) => <span>{x.title} — due {fmt(x.due_at)} {x.postpone_count > 0 && <Badge tone="warn">postponed ×{x.postpone_count}</Badge>} <Badge>{x.status}</Badge>
            {x.status === "open" && <button className="link" style={{ color: "#3b5bdb" }} onClick={() => a.run(() => api(`/tasks/${x.id}/complete`, { method: "POST" }), "Task closed — now record the actual action").then(done)}> mark complete</button>}
            {x.status === "open" && <InlineAsk label="postpone" fields={[{ key: "d", label: "New due date", type: "date" }, { key: "r", label: "Reason" }]} onSubmit={(v) => v.d && v.r && a.run(() => api(`/tasks/${x.id}/postpone`, { body: { new_due_at: iso(v.d), reason: v.r } })).then(done)} />}</span>)} />
          <div className="form"><div><label>Task</label><input value={t.title} onChange={(e) => setT({ ...t, title: e.target.value })} /></div>
            <div><label>Due</label><input type="datetime-local" value={t.due_at} onChange={(e) => setT({ ...t, due_at: e.target.value })} /></div></div>
          <p><button disabled={!t.title || !t.due_at} onClick={() => a.run(() => api(`/leads/${id}/tasks`, { body: { ...t, due_at: iso(t.due_at) } })).then(done)}>Add task</button></p>
        </Card>
        <Card title="3. Actual follow-up actions">
          <List items={d?.actions.map((x: any) => <span>{fmt(x.occurred_at)} {x.type}: {x.outcome || "—"} {x.learner_contacted ? <Badge tone="ok">contacted</Badge> : <Badge>not contacted</Badge>} {x.evidence_verified ? <Badge tone="ok">evidence verified</Badge> : <Badge tone="warn">unverified</Badge>}</span>)} />
          <div className="form">
            <div><label>Type</label><select value={act.action_type} onChange={(e) => setAct({ ...act, action_type: e.target.value })}>{["call", "whatsapp", "email", "other"].map((c) => <option key={c}>{c}</option>)}</select></div>
            <div><label>When</label><input type="datetime-local" value={act.occurred_at} onChange={(e) => setAct({ ...act, occurred_at: e.target.value })} /></div>
            <div><label>For promise</label><select value={act.promise_id} onChange={(e) => setAct({ ...act, promise_id: e.target.value })}><option value="">—</option>{d?.promises.map((x: any) => <option key={x.id} value={x.id}>{x.text.slice(0, 40)}</option>)}</select></div>
            <div><label>Evidence conversation</label><select value={act.evidence_conversation_id} onChange={(e) => setAct({ ...act, evidence_conversation_id: e.target.value })}><option value="">None (unverified)</option>{convs.data?.map((c: any) => <option key={c.id} value={c.id}>{c.conversation_name || `#${c.id}`} {fmt(c.occurred_at)}</option>)}</select></div>
            <div><label><input type="checkbox" style={{ width: "auto" }} checked={act.learner_contacted} onChange={(e) => setAct({ ...act, learner_contacted: e.target.checked })} /> Learner contacted</label></div>
          </div>
          <label>Outcome</label><input value={act.outcome} onChange={(e) => setAct({ ...act, outcome: e.target.value })} />
          <p><button disabled={!act.occurred_at} onClick={() => a.run(() => api(`/leads/${id}/actions`, { body: { ...act, occurred_at: iso(act.occurred_at), promise_id: act.promise_id ? Number(act.promise_id) : null, task_id: null, evidence_conversation_id: act.evidence_conversation_id ? Number(act.evidence_conversation_id) : null } })).then(done)}>Record action</button></p>
        </Card>
      </div>
    </>
  );
}

function Commercials({ id }: { id: number }) {
  const user = useUser();
  const r = useAsync(() => api(`/leads/${id}/quotes`), [id]);
  const a = useAction();
  const [q, setQ] = useState<any>({ sku: "", amount: "", currency: "INR", discount_pct: "", payment_plan: "", valid_until: "", status: "pending_approval", notes: "" });
  return (
    <>
      <div className="alert warn">AI never changes prices, discounts, payment terms, refunds/retakes or course commitments. Quotes require Admin approval.</div>{a.view}
      <Card title="Quotes & commercial discussions">
        <table><thead><tr><th>SKU</th><th>Amount</th><th>Discount</th><th>Payment plan</th><th>Valid until</th><th>Status</th><th></th></tr></thead>
          <tbody>{r.data?.map((x: any) => <tr key={x.id}><td>{x.sku}</td><td>{x.currency} {Number(x.amount).toLocaleString()}</td><td>{x.discount_pct ? `${x.discount_pct}%` : "—"}</td><td>{x.payment_plan || "—"}</td><td>{fmtDate(x.valid_until)}</td>
            <td><Badge tone={x.status === "approved" ? "ok" : x.status === "rejected" ? "bad" : "warn"}>{x.status}</Badge></td>
            <td>{user.role === "admin" && x.status === "pending_approval" && <span className="row"><button onClick={() => a.run(() => api(`/quotes/${x.id}/approve`, { body: {} })).then(r.reload)}>Approve</button><button className="secondary" onClick={() => a.run(() => api(`/quotes/${x.id}/reject`, { body: {} })).then(r.reload)}>Reject</button></span>}</td></tr>)}</tbody></table>
      </Card>
      <Card title="Record a quote / commercial discussion">
        <div className="form">
          {["sku", "amount", "currency", "discount_pct", "payment_plan"].map((k) => <div key={k}><label>{k.replace("_", " ")}</label><input value={q[k]} onChange={(e) => setQ({ ...q, [k]: e.target.value })} /></div>)}
          <div><label>Valid until</label><input type="date" value={q.valid_until} onChange={(e) => setQ({ ...q, valid_until: e.target.value })} /></div>
          <div><label>Type</label><select value={q.status} onChange={(e) => setQ({ ...q, status: e.target.value })}><option value="pending_approval">Quote for approval</option><option value="discussed">Discussed (evidence only)</option></select></div>
        </div>
        <label>Notes</label><input value={q.notes} onChange={(e) => setQ({ ...q, notes: e.target.value })} />
        <p><button disabled={!q.amount} onClick={() => a.run(() => api(`/leads/${id}/quotes`, { body: { ...q, sku: q.sku || null, discount_pct: q.discount_pct || null, payment_plan: q.payment_plan || null, valid_until: q.valid_until ? new Date(q.valid_until).toISOString() : null, notes: q.notes || null } })).then(r.reload)}>Save</button></p>
      </Card>
    </>
  );
}

function Evidence({ id }: { id: number }) {
  const r = useAsync(() => api(`/leads/${id}/facts`), [id]);
  const a = useAction();
  const [f, setF] = useState({ fact_type: "requirement", value: "", evidence_quote: "" });
  return (
    <>
      <Card title="Record evidence" kind="imported">
        <div className="form">
          <div><label>Type</label><select value={f.fact_type} onChange={(e) => setF({ ...f, fact_type: e.target.value })}>{["requirement", "objection", "question", "background", "goal", "decision_timeline", "decision_maker", "competitor", "price_discussed", "promise_by_ism", "learner_commitment", "eligibility"].map((t) => <option key={t}>{t}</option>)}</select></div>
          <div><label>What</label><input value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} /></div>
          <div><label>Learner's exact words (optional)</label><input value={f.evidence_quote} onChange={(e) => setF({ ...f, evidence_quote: e.target.value })} /></div>
        </div>
        <p><button disabled={!f.value} onClick={() => a.run(() => api(`/leads/${id}/facts`, { body: { ...f, evidence_quote: f.evidence_quote || null } })).then(r.reload)}>Add</button></p>{a.view}
      </Card>
      <Card title="Evidence on record">
        <table><thead><tr><th>Type</th><th>Value / quote</th><th>Source</th><th>Status</th><th></th></tr></thead>
          <tbody>{r.data?.map((x: any) => <tr key={x.id}><td><Badge>{x.type}</Badge></td><td>{x.value}{x.quote && x.quote !== x.value && <div className="quote">“{x.quote}”</div>}</td>
            <td className="small">{x.source}{x.extracted_by === "rule_engine" && <div><span className="kind kind-ai">machine-extracted</span></div>}</td><td>{x.status}</td>
            <td>{x.status === "open" ? <span className="row"><button className="secondary" onClick={() => a.run(() => api(`/facts/${x.id}`, { method: "PATCH", body: { status: "resolved" } })).then(r.reload)}>Resolve</button><button className="secondary" onClick={() => a.run(() => api(`/facts/${x.id}`, { method: "PATCH", body: { status: "rejected" } })).then(r.reload)}>Not accurate</button></span>
              : <button className="secondary" onClick={() => a.run(() => api(`/facts/${x.id}`, { method: "PATCH", body: { status: "open" } })).then(r.reload)}>Reopen</button>}</td></tr>)}</tbody></table>
      </Card>
    </>
  );
}
