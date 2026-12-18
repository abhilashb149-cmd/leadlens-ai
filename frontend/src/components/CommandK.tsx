import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";

/** Search the whole platform from the top bar (Ctrl/Cmd+K focuses it): pages, leads, call transcripts,
 *  follow-ups, revenue at risk, reports, courses and users. Results are grouped; Enter opens the selected one. */
type Hit = { group: string; title: string; sub?: string; to: string };

const PAGES: { title: string; to: string; words: string; admin?: boolean }[] = [
  { title: "Leads (one window)", to: "/", words: "home leads board blocker next step objections transcript upload one window" },
  { title: "Today", to: "/today", words: "dashboard call queue stages tat today" },
  { title: "Team pulse", to: "/team", words: "team kpi targets pace leaderboard why we lose going cold lead river since last upload summary print pdf jfm revenue collection" },
  { title: "Bulk lead changes", to: "/leads", words: "leads list bulk select reassign stage saved views" },
  { title: "Edit any record", to: "/admin/records", words: "edit add remove delete create record recycle bin restore bulk upload", admin: true },
  { title: "Follow-ups", to: "/followups", words: "follow up promises callbacks tasks overdue" },
  { title: "Call Transcripts", to: "/transcripts", words: "calls transcripts recordings missing paste" },
  { title: "Revenue at Risk", to: "/risk", words: "risk revenue at risk flags" },
  { title: "Reports", to: "/reports", words: "reports export" },
  { title: "Command Centre", to: "/command", words: "command centre center kpi compare period week month today attention" },
  { title: "Ask LeadLens", to: "/ask", words: "ask question answer how many conversions collections" },
  { title: "Scorecards", to: "/scorecards", words: "scorecard score ism performance coaching notes formula" },
  { title: "Call Reviews", to: "/call-reviews", words: "call review quality score qa audit coaching" },
  { title: "Revenue", to: "/revenue", words: "revenue forecast pipeline weighted committed received payments leakage" },
  { title: "Operations", to: "/admin/ops", words: "operations allocation round robin automation backup retention sync history", admin: true },
  { title: "Change password", to: "/password", words: "password account security" },
  { title: "Data Control Centre", to: "/admin/data", words: "upload import salesforce report csv xlsx data", admin: true },
  { title: "Users & Access", to: "/admin/users", words: "users isms add invite approve block reset password mfa roles", admin: true },
  { title: "Security Centre", to: "/admin/security", words: "security sign-in alerts locked sessions outbox", admin: true },
  { title: "My Account", to: "/account", words: "account profile password authenticator mfa sessions" },
  { title: "Course Catalog", to: "/admin/catalog", words: "courses catalog sku price upload csv", admin: true },
  { title: "Duplicate Leads", to: "/admin/duplicates", words: "duplicate merge same email phone learner", admin: true },
  { title: "Settings & Integrations", to: "/admin/settings", words: "settings integrations time zone config salesforce connection", admin: true },
  { title: "Audit Log", to: "/admin/audit", words: "audit log history changes", admin: true },
];
const REPORTS = ["Lead distribution across stages", "Stage ageing (days)", "Stage movement", "New lead first-attempt TAT", "ATC recovery & contact effectiveness",
  "IC follow-up quality", "On Hold validity", "Inactive reasons", "Not Interested reasons", "Reactivation outcomes", "Converted learner journey",
  "Follow-up promise adherence", "Revenue at Risk", "Transcript completeness", "Import completeness", "AI recommendation outcomes", "ISM-wise visibility"];

const has = (hay: string, q: string) => hay.toLowerCase().includes(q.toLowerCase());
const day = (s?: string) => (s ? new Date(s).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "");

export default function CommandK({ admin }: { admin: boolean }) {
  const [q, setQ] = useState(""), [srv, setSrv] = useState<any>(null), [risk, setRisk] = useState<any[] | null>(null);
  const [open, setOpen] = useState(false), [sel, setSel] = useState(0), [busy, setBusy] = useState(false);
  const nav = useNavigate(), box = useRef<HTMLInputElement>(null), wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); box.current?.focus(); box.current?.select(); setOpen(true); } };
    const out = (e: MouseEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("keydown", h); document.addEventListener("mousedown", out);
    return () => { window.removeEventListener("keydown", h); document.removeEventListener("mousedown", out); };
  }, []);
  const term = q.trim();
  useEffect(() => {  // wait for a pause in typing so each keystroke is not a request
    if (term.length < 2) { setSrv(null); return; }
    setBusy(true);
    const t = setTimeout(() => {
      api(`/search?${new URLSearchParams({ q: term })}`).then(setSrv).catch(() => setSrv(null)).finally(() => setBusy(false));
      if (risk === null) api("/revenue-at-risk").then((r: any) => setRisk(r.items || [])).catch(() => setRisk([]));
    }, 250);
    return () => clearTimeout(t);
  }, [term]);  // eslint-disable-line react-hooks/exhaustive-deps

  const hits: Hit[] = useMemo(() => {
    if (term.length < 2) return [];
    const out: Hit[] = [];
    PAGES.filter((p) => (admin || !p.admin) && (has(p.title, term) || has(p.words, term))).slice(0, 4)
      .forEach((p) => out.push({ group: "Pages", title: p.title, to: p.to }));
    (srv?.leads || []).forEach((l: any) => out.push({ group: "Leads", title: l.name || `Lead ${l.id}`, to: `/leads/${l.id}`,
      sub: [l.stage_label, l.owner, l.course_interest || l.sku, l.phone].filter(Boolean).join(" · ") }));
    (srv?.transcripts || []).forEach((t: any) => out.push({ group: "Call transcripts", title: `${t.name} · ${day(t.occurred_at)}`, to: `/leads/${t.lead_id}`, sub: `…${t.snip}…` }));
    (srv?.followups || []).forEach((f: any) => out.push({ group: "Follow-ups", title: `${f.name}: ${f.text}`, to: `/leads/${f.lead_id}`,
      sub: [f.kind, f.status, f.due && `due ${day(f.due)}`].filter(Boolean).join(" · ") }));
    (risk || []).filter((r) => has(`${r.lead_name} ${r.reason} ${r.stage}`, term)).slice(0, 6)
      .forEach((r) => out.push({ group: "Revenue at risk", title: r.lead_name, to: `/leads/${r.lead_id}`, sub: r.reason }));
    REPORTS.filter((r) => has(r, term)).slice(0, 4).forEach((r) => out.push({ group: "Reports", title: r, to: "/reports" }));
    (srv?.courses || []).forEach((c: any) => out.push({ group: "Courses", title: c.name, to: "/admin/catalog", sub: [c.sku, c.list_price && `${c.currency || ""} ${c.list_price}`].filter(Boolean).join(" · ") }));
    (srv?.users || []).forEach((u: any) => out.push({ group: "Users", title: u.full_name, to: "/admin/users", sub: `${u.email} · ${u.role === "admin" ? "Admin" : "ISM"}${u.is_active ? "" : " · inactive"}` }));
    return out;
  }, [srv, risk, term, admin]);
  useEffect(() => setSel(0), [hits.length]);

  const go = (h: Hit) => { setOpen(false); setQ(""); box.current?.blur(); nav(h.to); };
  let last = "";
  return <div className="topsearch" ref={wrap}>
    <svg className="ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3" /></svg>
    <input ref={box} type="search" aria-label="Search LeadLens" placeholder="Search leads, calls, follow-ups, reports…" value={q}
      onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); }}
      onKeyDown={(e) => {
        if (e.key === "Escape") { setOpen(false); box.current?.blur(); }
        else if (e.key === "ArrowDown") { e.preventDefault(); setSel((s) => Math.min(hits.length - 1, s + 1)); }
        else if (e.key === "ArrowUp") { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
        else if (e.key === "Enter" && hits[sel]) go(hits[sel]);
      }} />
    <span className="kbd hide-phone">Ctrl K</span>
    {open && term.length > 0 && <div className="card searchpanel" role="listbox">
      {term.length < 2 && <div className="muted small pad">Type at least 2 characters.</div>}
      {term.length >= 2 && !hits.length && <div className="muted small pad">{busy ? "Searching…" : `Nothing matches “${term}”.`}</div>}
      {hits.map((h, i) => { const head = h.group !== last; last = h.group; return <div key={i}>
        {head && <div className="sgroup">{h.group}</div>}
        <a href={h.to} role="option" aria-selected={i === sel} className={i === sel ? "sel" : ""} onMouseEnter={() => setSel(i)}
          onClick={(e) => { e.preventDefault(); go(h); }}><b>{h.title}</b>{h.sub && <span className="small muted">{h.sub}</span>}</a></div>; })}
    </div>}
  </div>;
}
