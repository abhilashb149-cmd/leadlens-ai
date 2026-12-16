import { ReactNode, useEffect, useState } from "react";
import { ApiError } from "../api";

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
    try { await fn(); setMsg({ ok: true, text: okText }); return true; }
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
