import { createContext, useContext, useEffect, useState } from "react";
import { Navigate, NavLink, Route, Routes, useNavigate } from "react-router-dom";
import { api, getToken, setToken, User } from "./api";
import Login from "./pages/Login";
import Dashboard from "./pages/Dashboard";
import Leads from "./pages/Leads";
import LeadDetail from "./pages/LeadDetail";
import FollowUps from "./pages/FollowUps";
import Risk from "./pages/Risk";
import Reports from "./pages/Reports";
import DataControl from "./pages/DataControl";
import { Audit, Catalog, Settings, Users } from "./pages/Admin";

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
  if (!ready) return <div className="center muted">Loading…</div>;
  if (!user) return <Routes><Route path="*" element={<Login onLogin={(u) => { setUser(u); nav("/"); }} />} /></Routes>;
  const admin = user.role === "admin";
  return (
    <Ctx.Provider value={{ user, logout }}>
      <div className="shell">
        <aside className="side">
          <div className="brand">LeadLens<span>.AI</span></div>
          <div className="tag">See Every Lead. Understand Every Conversation. Improve Every Conversion.</div>
          <nav>
            <NavLink to="/" end>Dashboard</NavLink>
            <NavLink to="/leads">Leads</NavLink>
            <NavLink to="/followups">Follow-up Promises</NavLink>
            <NavLink to="/risk">Revenue at Risk</NavLink>
            <NavLink to="/reports">Reports</NavLink>
            {admin && <>
              <div className="navhead">Admin</div>
              <NavLink to="/admin/data">Data Control Centre</NavLink>
              <NavLink to="/admin/users">Users</NavLink>
              <NavLink to="/admin/catalog">Course Catalog</NavLink>
              <NavLink to="/admin/settings">Settings &amp; Integrations</NavLink>
              <NavLink to="/admin/audit">Audit Log</NavLink>
            </>}
          </nav>
          <div className="me">
            <div>{user.full_name}</div>
            <div className="muted">{admin ? "Admin" : "ISM"}</div>
            <button className="link" onClick={logout}>Sign out</button>
          </div>
        </aside>
        <main className="main">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/leads" element={<Leads />} />
            <Route path="/leads/:id" element={<LeadDetail />} />
            <Route path="/followups" element={<FollowUps />} />
            <Route path="/risk" element={<Risk />} />
            <Route path="/reports" element={<Reports />} />
            {admin && <>
              <Route path="/admin/data" element={<DataControl />} />
              <Route path="/admin/users" element={<Users />} />
              <Route path="/admin/catalog" element={<Catalog />} />
              <Route path="/admin/settings" element={<Settings />} />
              <Route path="/admin/audit" element={<Audit />} />
            </>}
            <Route path="*" element={<Navigate to="/" />} />
          </Routes>
        </main>
      </div>
    </Ctx.Provider>
  );
}
