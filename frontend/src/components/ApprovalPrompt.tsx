// Shows a "Is this you signing in?" popup on every device where the person is already signed in, while a
// sign-in for their account waits for approval. Approve finishes that sign-in; Deny stops it.
import { useEffect, useState } from "react";
import { api, DEMO } from "../api";

type Req = { id: number; device: string | null; location: string | null; ip: string | null; created_at: string; expires_at: string };

export default function ApprovalPrompt() {
  const [req, setReq] = useState<Req | null>(null);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (DEMO) return;
    let stop = false;
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      try { const r = await api<Req[]>("/auth/approvals/pending"); if (!stop) setReq(r[0] ?? null); } catch { /* signed out or offline */ }
    };
    look();
    const t = setInterval(look, 4000);
    const v = () => look();
    document.addEventListener("visibilitychange", v);
    return () => { stop = true; clearInterval(t); document.removeEventListener("visibilitychange", v); };
  }, []);
  useEffect(() => { if (!req) return; const t = setInterval(() => setTick((x) => x + 1), 1000); return () => clearInterval(t); }, [req]);
  if (!req) return null;
  const left = Math.max(0, Math.ceil((new Date(req.expires_at).getTime() - Date.now()) / 1000));
  if (left === 0) return null;
  const decide = async (approve: boolean) => {
    setBusy(true);
    try { await api(`/auth/approvals/${req.id}`, { body: { approve } }); } catch { /* expired */ } finally { setBusy(false); setReq(null); }
  };
  return (
    <div className="approval-overlay" role="dialog" aria-modal="true" aria-labelledby="appr-title">
      <div className="approval-card">
        <h3 id="appr-title">Are you trying to sign in?</h3>
        <p className="small">Someone entered your LeadLens password and is waiting for approval.</p>
        <table className="small"><tbody>
          <tr><td className="muted">Device</td><td>{req.device || "Unknown device"}</td></tr>
          {req.location && <tr><td className="muted">Location</td><td>{req.location}</td></tr>}
          <tr><td className="muted">Time</td><td>{new Date(req.created_at).toLocaleTimeString()}</td></tr>
        </tbody></table>
        <p className="small muted">Expires in {left}s. If this wasn't you, tap Deny and change your password.</p>
        <div className="row" style={{ gap: 8 }}>
          <button disabled={busy} onClick={() => decide(true)}>Approve</button>
          <button disabled={busy} className="danger" onClick={() => decide(false)}>Deny</button>
        </div>
      </div>
    </div>
  );
}
