// Opened from the sign-in notification on the phone: approve or deny a sign-in on another device. Works signed out.
import { useEffect, useState } from "react";
import { api, fmt } from "../api";
import { AuthShell } from "./Auth";

export default function Approve() {
  const q = new URLSearchParams(location.search); const id = q.get("id"), t = q.get("t");
  const [info, setInfo] = useState<any>(null); const [err, setErr] = useState(""); const [done, setDone] = useState(""); const [busy, setBusy] = useState(false);
  useEffect(() => { api("/auth/approvals/by-token", { body: { id, t } }).then(setInfo, (e) => setErr(e.message)); }, []);
  async function decide(decision: "approve" | "deny") {
    setBusy(true);
    try { await api("/auth/approvals/by-token", { body: { id, t, decision } }); setDone(decision === "approve" ? "Sign-in approved. You can close this." : "Sign-in denied. If that wasn't you, change your password."); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  const open = info?.status === "pending";
  return <AuthShell title="Approve LeadLens sign-in?">
    {err ? <div className="alert bad">{err}</div> : done ? <div className="alert ok">{done}</div> : !info ? <p className="muted">Loading…</p> :
      !open ? <div className="alert warn">This request has {info.status === "expired" ? "expired" : `already been ${info.status === "used" ? "approved" : info.status}`}.</div> : <>
        <p>Someone is signing in to your account{info.device ? <> from <b>{info.device}</b></> : null}{info.location ? <>, near <b>{info.location}</b></> : null}.</p>
        <p className="small muted">Requested {fmt(info.created_at)}. Approve only if this is you.</p>
        <div className="row"><button disabled={busy} onClick={() => decide("approve")}>Approve</button><button className="danger" disabled={busy} onClick={() => decide("deny")}>Deny</button></div>
      </>}
  </AuthShell>;
}
