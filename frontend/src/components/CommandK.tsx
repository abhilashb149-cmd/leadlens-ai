import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";

/** Ctrl/Cmd+K: search leads from anywhere and jump to one. */
export default function CommandK({ open, setOpen }: { open: boolean; setOpen: (o: boolean) => void }) {
  const [q, setQ] = useState(""), [items, setItems] = useState<any[]>([]), [sel, setSel] = useState(0);
  const nav = useNavigate(), box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen(true); } };
    window.addEventListener("keydown", h); return () => window.removeEventListener("keydown", h);
  }, [setOpen]);
  useEffect(() => { if (open) { setQ(""); setItems([]); setTimeout(() => box.current?.focus(), 0); } }, [open]);
  useEffect(() => {  // wait for a pause in typing so each keystroke is not a request
    if (q.trim().length < 2) { setItems([]); return; }
    const t = setTimeout(() => api(`/leads?${new URLSearchParams({ q: q.trim() })}`).then((r: any) => { setItems((r.items || []).slice(0, 8)); setSel(0); }).catch(() => setItems([])), 250);
    return () => clearTimeout(t);
  }, [q]);
  if (!open) return null;
  const go = (id: number) => { setOpen(false); nav(`/leads/${id}`); };
  return <div className="modalbg" style={{ placeItems: "start center", paddingTop: "12vh" }} onClick={() => setOpen(false)}>
    <div className="card cmdk" role="dialog" aria-label="Search leads" onClick={(e) => e.stopPropagation()}>
      <input ref={box} placeholder="Search name, email, phone or Lead ID" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
          else if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
          else if (e.key === "Enter" && items[sel]) go(items[sel].id);
        }} />
      <ul>{items.map((l, i) => <li key={l.id}><a href={`/leads/${l.id}`} className={i === sel ? "sel" : ""} onClick={(e) => { e.preventDefault(); go(l.id); }}>
        <span><b>{l.name}</b> <span className="small muted">{l.owner_name || ""}</span></span><span className="small muted">{l.stage_label}</span></a></li>)}
        {q.trim().length >= 2 && !items.length && <li className="muted small" style={{ padding: 12 }}>No matching leads</li>}
        {q.trim().length < 2 && <li className="muted small" style={{ padding: 12 }}>Type at least 2 characters. Enter opens the lead, Esc closes.</li>}</ul>
    </div></div>;
}
