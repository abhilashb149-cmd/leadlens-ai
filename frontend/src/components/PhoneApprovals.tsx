// "Sign-in approvals on your phone": registers this browser (best: LeadLens installed on the phone's home screen)
// for push notifications, so a sign-in elsewhere shows an Approve / Deny notification here.
import { useState } from "react";
import { api, fmt } from "../api";
import { Badge, Card, useAction, useAsync } from "./ui";

const b64ToBytes = (s: string) => { const p = "=".repeat((4 - (s.length % 4)) % 4); const b = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
const bytesToB64 = (buf: ArrayBuffer | null) => buf ? btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : "";
export const pushSupported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () => window.matchMedia?.("(display-mode: standalone)").matches || (navigator as any).standalone === true;
function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : isIos() ? "iPhone" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Device";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${os} · ${br}${standalone() ? " (app)" : ""}`;
}

export async function turnOnApprovals() {
  if (!pushSupported()) throw new Error(isIos() ? "On iPhone, first add LeadLens to your Home Screen (Share → Add to Home Screen), then open it from that icon." : "This browser can't receive notifications.");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications are blocked. Allow notifications for LeadLens in your phone's settings, then try again.");
  const reg = (await navigator.serviceWorker.getRegistration()) || (await navigator.serviceWorker.register("/sw.js"));
  await navigator.serviceWorker.ready;
  const { public_key } = await api<{ public_key: string }>("/account/push/key");
  let sub = await reg.pushManager.getSubscription();
  if (sub) { const cur = bytesToB64((sub.options as any)?.applicationServerKey || null); if (cur && cur !== public_key) { await sub.unsubscribe(); sub = null; } }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(public_key) });
  await api("/account/push-devices", { body: { endpoint: sub.endpoint, p256dh: bytesToB64(sub.getKey("p256dh")), auth: bytesToB64(sub.getKey("auth")), label: deviceLabel() } });
}

export default function PhoneApprovals() {
  const list = useAsync<any[]>(() => api("/account/push-devices"));
  const a = useAction();
  const [on, setOn] = useState(false);
  const ios = isIos();
  return <Card title="Sign-in approvals on your phone">
    {a.view}
    <p className="small">When you sign in somewhere else, your phone gets a notification with <b>Approve</b> and <b>Deny</b>. The authenticator code still works if you don't have your phone.</p>
    {ios && !standalone() && <div className="alert warn small">On iPhone: tap Share → <b>Add to Home Screen</b>, open LeadLens from that icon, sign in, then come back here.</div>}
    {!list.data?.length ? <p><Badge tone="warn">No phone added</Badge></p> :
      <table><tbody>{list.data.map((d: any) => <tr key={d.id}><td>{d.label}</td><td className="small">added {fmt(d.created_at)}{d.last_used_at && <>, last used {fmt(d.last_used_at)}</>}</td>
        <td><button className="link" onClick={() => a.run(() => api(`/account/push-devices/${d.id}/delete`, { method: "POST" }), "Removed").then(list.reload)}>Remove</button></td></tr>)}</tbody></table>}
    <div className="row">
      <button disabled={a.busy} onClick={() => a.run(async () => { await turnOnApprovals(); setOn(true); }, "Approvals are on for this device").then(list.reload)}>{on ? "Turned on for this device" : "Turn on for this device"}</button>
      {!!list.data?.length && <button className="secondary" disabled={a.busy} onClick={() => a.run(async () => { const r = await api<any>("/account/push-devices/test", { method: "POST" }); if (!r.sent) throw new Error("No phone answered. Turn approvals on again on your phone."); }, "Test notification sent")}>Send a test</button>}
    </div>
  </Card>;
}
