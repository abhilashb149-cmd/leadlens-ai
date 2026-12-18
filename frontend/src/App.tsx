import { createContext, useContext, useEffect, useState } from "react";
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, can, DEMO, demo, getToken, setToken, User } from "./api";
import Login, { ForgotPassword, Register, ResetPassword, VerifyEmail } from "./pages/Auth";
import Account from "./pages/Account";
import { IamAudit, IamUser, IamUsers, Roles, SecurityCentre } from "./pages/Iam";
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
import { Catalog, Settings } from "./pages/Admin";
import CommandK from "./components/CommandK";
import { Logo, useTheme } from "./components/ui";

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
  const [cmdk, setCmdk] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const loc = useLocation();
  useEffect(() => setMenu(false), [loc.pathname]);
  useEffect(() => {
    const h = (e: Event) => setModal((e as CustomEvent).detail);
    window.addEventListener("demo-text", h);
    return () => window.removeEventListener("demo-text", h);
  }, []);
  if (!ready) return <div className="center muted">Loading…</div>;
  const onLogin = (u: User) => { if (DEMO) { setUser(u); nav("/"); return; } api<User>("/account/me").then((m) => { setUser(m); nav("/"); }).catch(() => setUser(u)); };
  if (!user) return <Routes>
    <Route path="/register" element={<Register />} />
    <Route path="/verify-email" element={<VerifyEmail />} />
    <Route path="/forgot-password" element={<ForgotPassword />} />
    <Route path="/reset-password" element={<ResetPassword />} />
    <Route path="*" element={<Login onLogin={onLogin} />} />
  </Routes>;
  if (user.must_change_password && !DEMO) return <ChangePassword forced onDone={() => setUser({ ...user, must_change_password: false })} />;
  if (!DEMO && user.mfa_required && !user.mfa_enabled) return <main className="main" style={{ maxWidth: 980, margin: "0 auto" }}><Account forceMfa onUser={setUser} /></main>;
  const admin = user.role === "admin";
  const iam = can(user, "manage_users"), sec = can(user, "manage_security"), rolesPerm = can(user, "manage_roles");
  return (
    <Ctx.Provider value={{ user, logout }}>
      <div className="shell">
        <aside className={`side${menu ? " open" : ""}`}>
          <div className="brandrow"><div className="brand"><Logo /><div>LeadLens<span>.AI</span></div></div>
            <button className="menubtn" aria-expanded={menu} aria-label="Menu" onClick={() => setMenu(!menu)}>{menu ? "✕" : "☰"}</button></div>
          <div className="tag">See Every Lead. Understand Every Conversation. Improve Every Conversion.</div>
          <div className="row hide-phone" style={{ gap: 6 }}>
            <button className="iconbtn" onClick={() => setCmdk(true)}>Search <span className="kbd" style={{ background: "#1c2030" }}>Ctrl K</span></button>
            <button className="iconbtn" aria-label="Toggle dark mode" onClick={toggleTheme}>{theme === "dark" ? "Light" : "Dark"}</button>
          </div>
          <nav>
            <NavLink to="/" end>Today</NavLink>
            <NavLink to="/team">Team pulse</NavLink>
            <NavLink to="/leads">Leads</NavLink>
            <NavLink to="/followups">Follow-up Promises</NavLink>
            <NavLink to="/transcripts">Call Transcripts</NavLink>
            <NavLink to="/risk">Revenue at Risk</NavLink>
            <NavLink to="/reports">Reports</NavLink>
            <NavLink to="/account">My Account</NavLink>
            {(admin || iam || sec) && <div className="navhead">Admin</div>}
            {admin && <NavLink to="/admin/data">Data Control Centre</NavLink>}
            {iam && <NavLink to="/admin/users">Users &amp; Access</NavLink>}
            {(iam || rolesPerm) && <NavLink to="/admin/roles">Roles &amp; Permissions</NavLink>}
            {sec && <NavLink to="/admin/security">Security Centre</NavLink>}
            {sec && <NavLink to="/admin/audit">Audit Log</NavLink>}
            {admin && <NavLink to="/admin/catalog">Course Catalog</NavLink>}
            {admin && <NavLink to="/admin/settings">Settings &amp; Integrations</NavLink>}
          </nav>
          <div className="me">
            <div>{user.full_name}</div>
            <div className="muted">{admin ? "Super Admin" : (user.iam_role || "ism").replace(/_/g, " ")}{user.user_code ? ` · ${user.user_code}` : ""}</div>
            <div className="row" style={{ gap: 12, marginTop: 6 }}><button className="link small" onClick={toggleTheme}>{theme === "dark" ? "Light mode" : "Dark mode"}</button>
            <NavLink className="link small" to="/account">Account</NavLink>
            <button className="link small" onClick={logout}>Sign out</button></div>
          </div>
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
            <Route path="/account" element={<Account onUser={setUser} />} />
            {admin && <>
              <Route path="/admin/data" element={<DataControl />} />
              <Route path="/admin/catalog" element={<Catalog />} />
              <Route path="/admin/settings" element={<Settings />} />
            </>}
            {iam && <Route path="/admin/users" element={<IamUsers />} />}
            {iam && <Route path="/admin/users/:id" element={<IamUser />} />}
            {(iam || rolesPerm) && <Route path="/admin/roles" element={<Roles />} />}
            {sec && <Route path="/admin/security" element={<SecurityCentre />} />}
            {sec && <Route path="/admin/audit" element={<IamAudit />} />}
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
        </main>
        <nav className="tabbar" aria-label="Main">
          <NavLink to="/" end>Today</NavLink>
          <NavLink to="/leads">Leads</NavLink>
          <NavLink to="/team">Team</NavLink>
          <a href="#search" onClick={(e) => { e.preventDefault(); setCmdk(true); }}>Search</a>
        </nav>
        <CommandK open={cmdk} setOpen={setCmdk} />
      </div>
    </Ctx.Provider>
  );
}
