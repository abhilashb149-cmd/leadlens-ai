import { ReactNode, useEffect, useState } from "react";
import { ApiError, DEMO } from "../api";

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true);
    fn().then((d) => live && (setData(d), setError(null))).catch((e) => live && setError(e.message))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data, error, loading, reload: () => setTick((t) => t + 1) };
}

export function Status({ s }: { s?: string | null }) {
  if (!s) return null;
  const cls = s === "VERIFIED" ? "ok" : s === "BLOCKED" ? "bad" : s === "CAUTION" ? "warn" : "neutral";
  return <span className={`badge ${cls}`}>{s}</span>;
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: string }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Card({ title, children, actions, kind }: { title?: ReactNode; children: ReactNode; actions?: ReactNode; kind?: string }) {
  return (
    <section className="card">
      {(title || actions) && <header><h3>{title}{kind && <span className={`kind kind-${kind.split("+")[0]}`}>{kindLabel(kind)}</span>}</h3><div>{actions}</div></header>}
      {children}
    </section>
  );
}

const kindLabel = (k: string) => ({ imported: "Imported fact", calculated: "Calculated", ai: "AI assessment", "imported+ai": "Imported + AI" } as any)[k] || k;

export function Err({ e }: { e: string | null }) {
  return e ? <div className="alert bad" role="alert">{e}</div> : null;
}

export function Loading({ on }: { on: boolean }) {
  return on ? <div className="muted">Loading…</div> : null;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function run(fn: () => Promise<unknown>, okText = "Saved") {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ ok: true, text: DEMO ? `${okText} (demo: kept in this browser tab only, not saved)` : okText }); return true; }
    catch (e) { setMsg({ ok: false, text: e instanceof ApiError ? e.message : String(e) }); return false; }
    finally { setBusy(false); }
  }
  const view = msg ? <div className={`alert ${msg.ok ? "ok" : "bad"}`}>{msg.text}</div> : null;
  return { busy, run, view };
}

export function KV({ items }: { items: [string, ReactNode][] }) {
  return <dl className="kv">{items.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v ?? "—"}</dd></div>)}</dl>;
}

export function List({ items, empty = "None recorded" }: { items?: ReactNode[] | null; empty?: string }) {
  if (!items || !items.length) return <span className="muted">{empty}</span>;
  return <ul className="list">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>;
}

export function Json({ v }: { v: unknown }) {
  return <pre className="json">{JSON.stringify(v, null, 2)}</pre>;
}

export function InlineAsk({ label, fields, onSubmit }: { label: string; fields: { key: string; label: string; type?: string; value?: string }[]; onSubmit: (v: Record<string, string>) => void }) {
  const [open, setOpen] = useState(false);
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(fields.map((f) => [f.key, f.value || ""])));
  if (!open) return <button className="link" style={{ color: "#3b5bdb" }} onClick={() => setOpen(true)}> {label}</button>;
  return (
    <span className="row" style={{ display: "inline-flex", marginLeft: 6 }}>
      {fields.map((f) => <input key={f.key} aria-label={f.label} placeholder={f.label} type={f.type || "text"} style={{ width: 160 }} value={v[f.key]} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} />)}
      <button className="secondary" onClick={() => { onSubmit(v); setOpen(false); }}>Save</button>
      <button className="secondary" onClick={() => setOpen(false)}>Cancel</button>
    </span>
  );
}

/** Brand mark: a lens with an amber focus point. */
export function Logo({ size = 28 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 34 34" aria-hidden="true"><circle cx="15" cy="15" r="11" fill="none" stroke="#2dd4bf" strokeWidth="3" />
    <circle cx="15" cy="15" r="4" fill="#f2b544" /><path d="M23 23l8 8" stroke="#2dd4bf" strokeWidth="3" strokeLinecap="round" /></svg>;
}

/** Tiny trend line for a series of numbers. */
export function Spark({ values, color = "var(--brand)" }: { values: number[]; color?: string }) {
  if (values.length < 2) return null;
  const max = Math.max(...values, 1), w = 160, h = 34;
  const d = values.map((v, i) => `${i ? "L" : "M"}${((i * w) / (values.length - 1)).toFixed(1)} ${(h - 3 - (v / max) * (h - 6)).toFixed(1)}`).join(" ");
  return <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true"><path d={d} fill="none" stroke={color} strokeWidth="2.5" vectorEffect="non-scaling-stroke" /></svg>;
}

/** Progress ring for a 0–1 share. */
export function Ring({ value, size = 72, label }: { value: number; size?: number; label: string }) {
  const r = size / 2 - 6, c = 2 * Math.PI * r;
  return <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label}>
    <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--track)" strokeWidth="9" />
    <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--ok)" strokeWidth="9" strokeLinecap="round"
      strokeDasharray={`${Math.max(0, Math.min(1, value)) * c} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} /></svg>;
}

const reduced = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Counts up to a number on first show; jumps straight there when Reduce Motion is on. */
export function CountUp({ to }: { to: number }) {
  const [v, setV] = useState(reduced() ? to : 0);
  useEffect(() => {
    if (reduced()) { setV(to); return; }
    let raf = 0; const t0 = performance.now();
    const step = (t: number) => { const p = Math.min(1, (t - t0) / 600); setV(Math.round(to * (1 - Math.pow(1 - p, 3)))); if (p < 1) raf = requestAnimationFrame(step); };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [to]);
  return <>{v.toLocaleString()}</>;
}

/** Light/dark theme kept in this browser. */
export function useTheme() {
  const [theme, setTheme] = useState<string>(() => localStorage.getItem("ll-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  useEffect(() => {
    document.documentElement.dataset.theme = theme; localStorage.setItem("ll-theme", theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#0b0d13" : "#10131c");
  }, [theme]);
  return [theme, () => setTheme(theme === "dark" ? "light" : "dark")] as const;
}

const AVATAR = ["#fde7b0", "#ccf1ec", "#e3e0f7", "#f7dcdc", "#dbeafe", "#e7f6ec"];
export function Avatar({ name }: { name: string }) {
  const ini = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
  const bg = AVATAR[[...name].reduce((a, ch) => a + ch.charCodeAt(0), 0) % AVATAR.length];
  return <span className="avatar" style={{ background: bg }}>{ini}</span>;
}
