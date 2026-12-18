import { useState } from "react";
import { NavLink } from "react-router-dom";

// Sidebar icons (24px line icons) and the page watermark/footer shown on every page.
const P: Record<string, string> = {
  today: "M3 10h18M7 3v4M17 3v4M5 6h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z",
  team: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8",
  leads: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  followups: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2",
  transcripts: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  risk: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01",
  reports: "M18 20V10M12 20V4M6 20v-6",
  data: "M12 2C7 2 3 3.3 3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5c0-1.7-4-3-9-3zM3 5c0 1.7 4 3 9 3s9-1.3 9-3M3 12c0 1.7 4 3 9 3s9-1.3 9-3",
  users: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  admin: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  insights: "M3 3v18h18M7 14l4-4 4 4 5-5",
  work: "M20 7H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2zM16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16",
  catalog: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5v15zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  audit: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M16 13H8M16 17H8",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
  theme: "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z",
  key: "M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4",
  out: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  collapse: "M11 17l-5-5 5-5M18 17l-5-5 5-5",
  expand: "M13 17l5-5-5-5M6 17l5-5-5-5",
};

export function Icon({ name, size = 18 }: { name: keyof typeof P; size?: number }) {
  return <svg className="ico" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={P[name]} /></svg>;
}

// One shared hover popup, placed with fixed positioning so the scrolling sidebar can't clip it.
type Tip = { title: string; text: string; top: number; left: number } | null;
export function useTip() {
  const [tip, setTip] = useState<Tip>(null);
  const bind = (title: string, text: string) => ({
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => { const r = e.currentTarget.getBoundingClientRect(); setTip({ title, text, top: r.top + r.height / 2, left: r.right + 10 }); },
    onMouseLeave: () => setTip(null), onFocus: (e: React.FocusEvent<HTMLElement>) => { const r = e.currentTarget.getBoundingClientRect(); setTip({ title, text, top: r.top + r.height / 2, left: r.right + 10 }); },
    onBlur: () => setTip(null), "aria-description": text,
  });
  const node = tip && <div className="navtip" role="tooltip" style={{ top: tip.top, left: tip.left }}><b>{tip.title}</b><span>{tip.text}</span></div>;
  return { bind, node, hide: () => setTip(null) };
}

export function NavItem({ to, icon, label, tip, bind, end }: { to: string; icon: keyof typeof P; label: string; tip: string; end?: boolean;
  bind: ReturnType<typeof useTip>["bind"] }) {
  return <NavLink to={to} end={end} {...bind(label, tip)}><Icon name={icon} /><span className="lbl">{label}</span></NavLink>;
}

export function Watermark() {
  return <>
    <div className="watermark" aria-hidden="true"><div className="wm1">LeadLens<span>.AI</span></div><div className="wm2">Internal Use Only</div></div>
    <div className="devby" aria-hidden="true">Developed by: Abhilash B</div>
  </>;
}

export function Footer() {
  return <footer className="sitefoot">© <b>LeadLens<span>.AI</span></b> | Internal Use Only</footer>;
}

// A collapsible menu group; opens by itself when it holds the current page.
export function NavGroup({ icon, label, tip, paths, bind, children }: { icon: keyof typeof P; label: string; tip: string; paths: string[];
  bind: ReturnType<typeof useTip>["bind"]; children: React.ReactNode }) {
  const here = paths.some((p) => window.location.pathname === p || window.location.pathname.startsWith(p + "/"));
  const key = `ll_nav_${label}`;
  const [open, setOpen] = useState(() => here || localStorage.getItem(key) === "1");
  const isOpen = open || here;
  const toggle = () => { const v = !isOpen; setOpen(v); localStorage.setItem(key, v ? "1" : "0"); };
  return <div className={`navgroup${isOpen ? " open" : ""}${here ? " here" : ""}`}>
    <button type="button" className="grouphead" aria-expanded={isOpen} onClick={toggle} {...bind(label, tip)}>
      <Icon name={icon} /><span className="lbl">{label}</span><svg className="chev lbl" width="14" height="14" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg></button>
    <div className="groupbody">{children}</div>
  </div>;
}
