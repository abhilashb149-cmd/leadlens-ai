import { createContext, useContext, useEffect, useState } from "react";
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, DEMO, demo, getToken, setToken, User } from "./api";
import Login from "./pages/Login";
import ChangePassword from "./pages/ChangePassword";
import Dashboard from "./pages/Dashboard";
import Leads from "./pages/Leads";
import LeadDetail from "./pages/LeadDetail";
import FollowUps from "./pages/FollowUps";
import Transcripts from "./pages/Transcripts";
import Risk from "./pages/Risk";
import Reports from "./pages/Reports";
import Team from "./pages/Team";
import DataControl from "./pages/DataControl";
import { Audit, Catalog, Settings, Users } from "./pages/Admin";
import CommandK from "./components/CommandK";
import { Logo, useTheme } from "./components/ui";
import { Footer, Icon, NavGroup, NavItem, useTip, Watermark } from "./components/chrome";

const Ctx = createContext<{ user: User | null; logout: () => void }>({ user: null, logout: () => {} });
export const useUser = () => useContext(Ctx).user!;

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const nav = useNavigate();
  useEffect(() => {
    if (!getToken()) { setReady(true); return; }
    api<User>("/auth/me").then(setUser).catch(() => setToken(null)).finally(() => setReady(true));
  }, []);
  const logout = () => { setToken(null); setUser(null); nav("/login"); };
  const [snapAt, setSnapAt] = useState("");
  useEffect(() => { if (DEMO) demo().then((m) => setSnapAt(m.SNAPSHOT_AT)); }, []);
  const [modal, setModal] = useState<{ title: string; text: string } | null>(null);
  const [menu, setMenu] = useState(false);  // phone layout: the menu folds away
  const [cmdk, setCmdk] = useState(false);
  const [mini, setMini] = useState(() => localStorage.getItem("ll_nav_mini") === "1");  // desktop: sidebar folded to icons
  const toggleMini = () => setMini((m) => { localStorage.setItem("ll_nav_mini", m ? "0" : "1"); return !m; });
  const { bind, node: tipNode, hide: hideTip } = useTip();
  const [theme, toggleTheme] = useTheme();
  const loc = useLocation();
  useEffect(() => setMenu(false), [loc.pathname]);
  useEffect(() => {
    const h = (e: Event) => setModal((e as CustomEvent).detail);
    window.addEventListener("demo-text", h);
    return () => window.removeEventListener("demo-text", h);
  }, []);
  if (!ready) return <div className="center muted">Loading…</div>;
  if (!user) return <><Watermark /><Routes><Route path="*" element={<Login onLogin={(u) => { setUser(u); nav("/"); }} />} /></Routes><Footer /></>;
  if (user.must_change_password && !DEMO) return <><Watermark /><ChangePassword forced onDone={() => setUser({ ...user, must_change_password: false })} /><Footer /></>;
  const admin = user.role === "admin";
  return (
    <Ctx.Provider value={{ user, logout }}>
      <Watermark />
      <div className={`shell${mini ? " mini" : ""}`}>
        <aside className={`side${menu ? " open" : ""}`} onScroll={hideTip}>
          <div className="brandrow"><div className="brand"><Logo /><div>LeadLens<span>.AI</span></div></div>
            <button className="menubtn" aria-expanded={menu} aria-label="Menu" onClick={() => setMenu(!menu)}>{menu ? "✕" : "☰"}</button></div>
          <div className="tag">See Every Lead. Understand Every Conversation. Improve Every Conversion.</div>
          <div className="row hide-phone tools" style={{ gap: 6 }}>
            <button className="iconbtn" onClick={() => setCmdk(true)} {...bind("Search", "Find any lead, ISM or page. Shortcut: Ctrl K.")}><Icon name="search" size={15} /><span className="lbl">Search <span className="kbd" style={{ background: "#1c2030" }}>Ctrl K</span></span></button>
            <button className="iconbtn" aria-label="Toggle dark mode" onClick={toggleTheme} {...bind(theme === "dark" ? "Light mode" : "Dark mode", "Switch the colour theme.")}><Icon name="theme" size={15} /><span className="lbl">{theme === "dark" ? "Light" : "Dark"}</span></button>
          </div>
          <nav key={loc.pathname.split("/")[1]}>
            <NavItem bind={bind} to="/" end icon="today" label="Today" tip="Your call queue and what needs attention today." />
            <NavItem bind={bind} to="/team" icon="team" label="Team pulse" tip="Team KPIs, targets and pace, leaderboard, why we lose and changes since the last upload." />
            <NavGroup bind={bind} icon="work" label="Leads & calls" tip="Leads, follow-up promises and call transcripts." paths={["/leads", "/followups", "/transcripts"]}>
              <NavItem bind={bind} to="/leads" icon="leads" label="Leads" tip="Search and filter every lead, open its timeline and update its stage." />
              <NavItem bind={bind} to="/followups" icon="followups" label="Follow-up Promises" tip="Callbacks and promises made to learners, with due and overdue ones." />
              <NavItem bind={bind} to="/transcripts" icon="transcripts" label="Call Transcripts" tip="Read call transcripts and add missing ones." />
            </NavGroup>
            <NavGroup bind={bind} icon="insights" label="Insights" tip="Revenue at risk and ready-made reports." paths={["/risk", "/reports"]}>
              <NavItem bind={bind} to="/risk" icon="risk" label="Revenue at Risk" tip="Leads and learners flagged as at risk, with the reason." />
              <NavItem bind={bind} to="/reports" icon="reports" label="Reports" tip="Ready-made reports to view and export." />
            </NavGroup>
            {admin && <NavGroup bind={bind} icon="admin" label="Admin" tip="Data uploads, users, course catalog, settings and audit log." paths={["/admin"]}>
              <NavItem bind={bind} to="/admin/data" icon="data" label="Data Control Centre" tip="Upload the daily Salesforce reports and review imports." />
              <NavItem bind={bind} to="/admin/users" icon="users" label="Users" tip="Add ISMs, reset passwords and set roles." />
              <NavItem bind={bind} to="/admin/catalog" icon="catalog" label="Course Catalog" tip="Courses and SKUs used to match leads." />
              <NavItem bind={bind} to="/admin/settings" icon="settings" label="Settings & Integrations" tip="App settings, time zone and connections." />
              <NavItem bind={bind} to="/admin/audit" icon="audit" label="Audit Log" tip="Who changed what, and when." />
            </NavGroup>}
          </nav>
          <button className="collapse hide-phone" onClick={() => { hideTip(); toggleMini(); }} aria-expanded={!mini}
            {...bind(mini ? "Expand menu" : "Collapse menu", mini ? "Show the full menu with labels." : "Fold the menu to icons to give the page more room.")}>
            <Icon name={mini ? "expand" : "collapse"} /><span className="lbl">Collapse menu</span></button>
          <div className="me" {...(mini ? bind(user.full_name, `${admin ? "Admin" : "ISM"}. Expand the menu for theme, password and sign out.`) : {})}>
            <div className="avatar">{user.full_name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase()}</div><div className="meinfo">
            <div>{user.full_name}</div>
            <div className="muted">{admin ? "Admin" : "ISM"}</div>
            <div className="row" style={{ gap: 12, marginTop: 6 }}><button className="link small" onClick={toggleTheme}>{theme === "dark" ? "Light mode" : "Dark mode"}</button>
            <NavLink className="link small" to="/password">Change password</NavLink>
            <button className="link small" onClick={logout}>Sign out</button></div>
          </div></div>
        </aside>
        <main className="main">
          {DEMO && <div className="alert warn small">Demo mode: synthetic sample data from a snapshot taken {snapAt && new Date(snapAt).toLocaleString()} (times are frozen at that moment). Changes stay in this browser tab only. Uploads in the Data Control Centre are parsed and validated in your browser; nothing is sent anywhere.</div>}
          {modal && <div className="modalbg" onClick={() => setModal(null)}><div className="card modal" onClick={(e) => e.stopPropagation()}>
            <header><h3>{modal.title}</h3><div className="row"><button className="secondary" onClick={() => navigator.clipboard?.writeText(modal.text).catch(() => {})}>Copy</button><button onClick={() => setModal(null)}>Close</button></div></header>
            <pre className="json" style={{ maxHeight: "60vh", whiteSpace: "pre-wrap" }}>{modal.text}</pre></div></div>}
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/team" element={<Team />} />
            <Route path="/leads" element={<Leads />} />
            <Route path="/leads/:id" element={<LeadDetail />} />
            <Route path="/followups" element={<FollowUps />} />
            <Route path="/transcripts" element={<Transcripts />} />
            <Route path="/risk" element={<Risk />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/password" element={<ChangePassword onDone={() => {}} />} />
            {admin && <>
              <Route path="/admin/data" element={<DataControl />} />
              <Route path="/admin/users" element={<Users />} />
              <Route path="/admin/catalog" element={<Catalog />} />
              <Route path="/admin/settings" element={<Settings />} />
              <Route path="/admin/audit" element={<Audit />} />
            </>}
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
          <Footer />
        </main>
        <nav className="tabbar" aria-label="Main">
          <NavLink to="/" end>Today</NavLink>
          <NavLink to="/leads">Leads</NavLink>
          <NavLink to="/team">Team</NavLink>
          <a href="#search" onClick={(e) => { e.preventDefault(); setCmdk(true); }}>Search</a>
        </nav>
        <CommandK open={cmdk} setOpen={setCmdk} />
        {tipNode}
      </div>
    </Ctx.Provider>
  );
}
