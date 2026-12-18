import { createContext, useContext, useEffect, useState } from "react";
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, can, DEMO, demo, getToken, setToken, User } from "./api";
import Login, { ForgotPassword, Register, ResetPassword, VerifyEmail } from "./pages/Auth";
import Account from "./pages/Account";
import Approve from "./pages/Approve";
import { IamAudit, IamUser, IamUsers, Roles, SecurityCentre } from "./pages/Iam";
import ChangePassword from "./pages/ChangePassword";
import Dashboard from "./pages/Dashboard";
import Leads from "./pages/Leads";
import Board from "./pages/Board";
import Records from "./pages/Records";
import LeadDetail from "./pages/LeadDetail";
import FollowUps from "./pages/FollowUps";
import Transcripts from "./pages/Transcripts";
import Risk from "./pages/Risk";
import Reports from "./pages/Reports";
import Team from "./pages/Team";
import DataControl from "./pages/DataControl";
import Duplicates from "./pages/Duplicates";
import { Ask, CallReviews, CommandCentre, Revenue, Scorecards } from "./pages/Insights2";
import Ops from "./pages/Ops";
import { Catalog, Settings } from "./pages/Admin";
import CommandK from "./components/CommandK";
import ApprovalPrompt from "./components/ApprovalPrompt";
import { Logo, useTheme } from "./components/ui";
import { Footer, groupOf, Icon, NavGroup, NavItem, useTip, Watermark } from "./components/chrome";

const Ctx = createContext<{ user: User | null; logout: () => void }>({ user: null, logout: () => {} });
export const useUser = () => useContext(Ctx).user!;

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const nav = useNavigate();
  useEffect(() => {
    if (DEMO && !getToken()) { setReady(true); return; }
    // The session is an HttpOnly cookie, so just ask the server who we are.
    api<User>(DEMO ? "/auth/me" : "/account/me").then(setUser).catch(() => setUser(null)).finally(() => setReady(true));
  }, []);
  const logout = () => { if (!DEMO) api("/auth/logout", { method: "POST" }).catch(() => {}); setToken(null); setUser(null); nav("/login"); };
  const [snapAt, setSnapAt] = useState("");
  useEffect(() => { if (DEMO) demo().then((m) => setSnapAt(m.SNAPSHOT_AT)); }, []);
  const [modal, setModal] = useState<{ title: string; text: string } | null>(null);
  const [menu, setMenu] = useState(false);  // phone layout: the menu folds away
  const [mini, setMini] = useState(() => localStorage.getItem("ll_nav_mini") === "1");  // desktop: sidebar folded to icons
  const toggleMini = () => setMini((m) => { localStorage.setItem("ll_nav_mini", m ? "0" : "1"); return !m; });
  const { bind, node: tipNode, hide: hideTip } = useTip();
  const [group, setGroup] = useState(() => groupOf(window.location.pathname));
  const grp = (g: string) => ({ open: group === g, onToggle: () => setGroup(group === g ? "" : g) });
  const [theme, toggleTheme] = useTheme();
  const loc = useLocation();
  useEffect(() => setMenu(false), [loc.pathname]);
  useEffect(() => { const g = groupOf(loc.pathname); if (g) setGroup(g); }, [loc.pathname]);
  useEffect(() => {
    const h = (e: Event) => setModal((e as CustomEvent).detail);
    window.addEventListener("demo-text", h);
    return () => window.removeEventListener("demo-text", h);
  }, []);
  if (!ready) return <div className="center muted">Loading…</div>;
  const onLogin = (u: User) => { if (DEMO) { setUser(u); nav("/"); return; } api<User>("/account/me").then((m) => { setUser(m); nav("/"); }).catch(() => setUser(u)); };
  if (!user) return <><Watermark /><Routes>
    <Route path="/register" element={<Register />} />
    <Route path="/approve" element={<Approve />} />
    <Route path="/verify-email" element={<VerifyEmail />} />
    <Route path="/forgot-password" element={<ForgotPassword />} />
    <Route path="/reset-password" element={<ResetPassword />} />
    <Route path="*" element={<Login onLogin={onLogin} />} />
  </Routes><Footer /></>;
  if (user.must_change_password && !DEMO) return <><Watermark /><ChangePassword forced onDone={() => setUser({ ...user, must_change_password: false })} /><Footer /></>;
  if (!DEMO && user.mfa_required && !user.mfa_enabled) return <><Watermark /><main className="main" style={{ maxWidth: 980, margin: "0 auto" }}><Account forceMfa onUser={setUser} /></main><Footer /></>;
  const admin = user.role === "admin";
  const iam = can(user, "manage_users"), sec = can(user, "manage_security"), rolesPerm = can(user, "manage_roles");
  return (
    <Ctx.Provider value={{ user, logout }}>
      <Watermark />
      <ApprovalPrompt />
      <div className={`shell${mini ? " mini" : ""}`}>
        <aside className={`side${menu ? " open" : ""}`} onScroll={hideTip}>
          <div className="brandrow"><div className="brand"><Logo /><div>LeadLens<span>.AI</span></div></div>
            <button className="collapse hide-phone" onClick={() => { hideTip(); toggleMini(); }} aria-expanded={!mini} aria-label={mini ? "Expand menu" : "Collapse menu"}
              {...bind(mini ? "Expand menu" : "Collapse menu", mini ? "Show the full menu with labels." : "Fold the menu to icons to give the page more room.")}>
              <Icon name={mini ? "expand" : "collapse"} /></button>
            <button className="menubtn" aria-expanded={menu} aria-label="Menu" onClick={() => setMenu(!menu)}>{menu ? "✕" : "☰"}</button></div>
          <div className="tag">See Every Lead. Understand Every Conversation. Improve Every Conversion.</div>
          <nav>
            <NavItem bind={bind} to="/" end icon="leads" label="Leads" tip="Every lead in one window: blocker, next step, last call, transcript and objections. Click a row to act on it." />
            <NavItem bind={bind} to="/today" icon="today" label="Today" tip="Your call queue and what needs attention today." />
            <NavItem bind={bind} to="/followups" icon="followups" label="Follow-ups" tip="Callbacks and promises made to learners, with due and overdue ones." />
            <NavItem bind={bind} to="/team" icon="team" label="Team pulse" tip="Team KPIs, targets and pace, leaderboard, why we lose and changes since the last upload." />
            <NavGroup bind={bind} icon="insights" label="Insights" tip="Command Centre, revenue, reports, scorecards and call reviews." {...grp("insights")}>
              <NavItem bind={bind} to="/command" icon="insights" label="Command Centre" tip="This period against the last, and what needs attention now." />
              <NavItem bind={bind} to="/revenue" icon="reports" label="Revenue" tip="Received, committed, weighted pipeline, forecast and leakage." />
              <NavItem bind={bind} to="/risk" icon="risk" label="Revenue at Risk" tip="Leads and learners flagged as at risk, with the reason." />
              <NavItem bind={bind} to="/reports" icon="reports" label="Reports" tip="Ready-made reports to view and export." />
              <NavItem bind={bind} to="/scorecards" icon="team" label="Scorecards" tip="ISM scores with the formula shown, and coaching notes." />
              <NavItem bind={bind} to="/call-reviews" icon="audit" label="Call Reviews" tip="Score calls on six points, with notes and history." />
              <NavItem bind={bind} to="/ask" icon="search" label="Ask LeadLens" tip="Ask a question in plain words and get an answer from LeadLens records." />
            </NavGroup>
            <NavGroup bind={bind} icon="work" label="Tools" tip="Transcript library and bulk lead changes." {...grp("work")}>
              <NavItem bind={bind} to="/transcripts" icon="transcripts" label="Call Transcripts" tip="Every transcript, and the calls still missing one." />
              <NavItem bind={bind} to="/leads" icon="leads" label="Bulk lead changes" tip="Select many leads to reassign or move stage, and saved views." />
            </NavGroup>
            <NavItem bind={bind} to="/account" icon="key" label="My Account" tip="Profile, password, authenticator app, sessions and your data." />
            {(admin || iam || sec || rolesPerm) && <NavGroup bind={bind} icon="admin" label="Admin" tip="Data uploads, users and access, security, course catalog, settings and audit log." {...grp("admin")}>
              {admin && <NavItem bind={bind} to="/admin/records" icon="data" label="Edit any record" tip="Add, edit or remove any record, bulk add from a file, and the recycle bin." />}
              {admin && <NavItem bind={bind} to="/admin/data" icon="data" label="Data Control Centre" tip="Upload the daily Salesforce reports and review imports." />}
              {iam && <NavItem bind={bind} to="/admin/users" icon="users" label="Users & Access" tip="Approve sign-ups, invite people, block, reset passwords and MFA." />}
              {(iam || rolesPerm) && <NavItem bind={bind} to="/admin/roles" icon="team" label="Roles & Permissions" tip="Built-in and custom roles and what each can do." />}
              {sec && <NavItem bind={bind} to="/admin/security" icon="admin" label="Security Centre" tip="Sign-in activity, alerts, locked accounts, sessions and the email outbox." />}
              {admin && <NavItem bind={bind} to="/admin/duplicates" icon="team" label="Duplicate Leads" tip="Leads that share an email or phone. Merge them or keep them apart." />}
              {admin && <NavItem bind={bind} to="/admin/catalog" icon="catalog" label="Course Catalog" tip="Courses and SKUs used to match leads." />}
              {admin && <NavItem bind={bind} to="/admin/ops" icon="settings" label="Operations" tip="Allocation rules, automations, backup, retention and sync history." />}
              {admin && <NavItem bind={bind} to="/admin/settings" icon="settings" label="Settings & Integrations" tip="App settings, time zone and connections." />}
              {sec && <NavItem bind={bind} to="/admin/audit" icon="audit" label="Audit Log" tip="Who changed what, and when. Signed and append-only." />}
            </NavGroup>}
          </nav>
          <div className="me" {...(mini ? bind(user.full_name, `${admin ? "Super Admin" : (user.iam_role || "ISM").replace(/_/g, " ")}. Expand the menu for theme, account and sign out.`) : {})}>
            <div className="avatar">{user.full_name.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase()}</div><div className="meinfo">
            <div>{user.full_name}</div>
            <div className="muted">{admin ? "Super Admin" : (user.iam_role || "ism").replace(/_/g, " ")}{user.user_code ? ` · ${user.user_code}` : ""}</div>
            <div className="row" style={{ gap: 12, marginTop: 6 }}><button className="link small" onClick={toggleTheme}>{theme === "dark" ? "Light mode" : "Dark mode"}</button>
            <NavLink className="link small" to="/account">Account</NavLink>
            <button className="link small" onClick={logout}>Sign out</button></div>
          </div></div>
        </aside>
        <main className="main">
          <div className="topbar"><CommandK admin={admin} /></div>
          {DEMO && <div className="alert warn small">Demo mode: synthetic sample data from a snapshot taken {snapAt && new Date(snapAt).toLocaleString()} (times are frozen at that moment). Changes stay in this browser tab only. Uploads in the Data Control Centre are parsed and validated in your browser; nothing is sent anywhere.</div>}
          {modal && <div className="modalbg" onClick={() => setModal(null)}><div className="card modal" onClick={(e) => e.stopPropagation()}>
            <header><h3>{modal.title}</h3><div className="row"><button className="secondary" onClick={() => navigator.clipboard?.writeText(modal.text).catch(() => {})}>Copy</button><button onClick={() => setModal(null)}>Close</button></div></header>
            <pre className="json" style={{ maxHeight: "60vh", whiteSpace: "pre-wrap" }}>{modal.text}</pre></div></div>}
          <Routes>
            <Route path="/" element={<Board />} />
            <Route path="/today" element={<Dashboard />} />
            <Route path="/team" element={<Team />} />
            <Route path="/leads" element={<Leads />} />
            <Route path="/leads/:id" element={<LeadDetail />} />
            <Route path="/followups" element={<FollowUps />} />
            <Route path="/transcripts" element={<Transcripts />} />
            <Route path="/risk" element={<Risk />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/command" element={<CommandCentre />} />
            <Route path="/ask" element={<Ask />} />
            <Route path="/scorecards" element={<Scorecards />} />
            <Route path="/call-reviews" element={<CallReviews />} />
            <Route path="/revenue" element={<Revenue />} />
            <Route path="/password" element={<ChangePassword onDone={() => {}} />} />
            <Route path="/account" element={<Account onUser={setUser} />} />
            <Route path="/approve" element={<div className="auth-page"><Approve /></div>} />
            {admin && <>
              <Route path="/admin/data" element={<DataControl />} />
              <Route path="/admin/catalog" element={<Catalog />} />
              <Route path="/admin/duplicates" element={<Duplicates />} />
              <Route path="/admin/settings" element={<Settings />} />
              <Route path="/admin/ops" element={<Ops />} />
              <Route path="/admin/records" element={<Records />} />
            </>}
            {iam && <Route path="/admin/users" element={<IamUsers />} />}
            {iam && <Route path="/admin/users/:id" element={<IamUser />} />}
            {(iam || rolesPerm) && <Route path="/admin/roles" element={<Roles />} />}
            {sec && <Route path="/admin/security" element={<SecurityCentre />} />}
            {sec && <Route path="/admin/audit" element={<IamAudit />} />}
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
          <Footer />
        </main>
        <nav className="tabbar" aria-label="Main">
          <NavLink to="/" end>Today</NavLink>
          <NavLink to="/leads">Leads</NavLink>
          <NavLink to="/team">Team</NavLink>
          <a href="#search" onClick={(e) => { e.preventDefault(); window.scrollTo({ top: 0 }); document.querySelector<HTMLInputElement>(".topsearch input")?.focus(); }}>Search</a>
        </nav>
        {tipNode}
      </div>
    </Ctx.Provider>
  );
}
