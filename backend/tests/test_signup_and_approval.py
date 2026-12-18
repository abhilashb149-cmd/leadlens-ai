"""Sign-up asks for name, optional phone, designation and a Simplilearn work email; two-step sign-in can be
approved from another signed-in LeadLens device, with resend and the authenticator code as fallbacks."""
import pytest

from .conftest import PW, REMOTE, remote_sql, uid

pytestmark = pytest.mark.skipif(not REMOTE, reason="IAM routes are Cloudflare-only")
SIGNUP = {"password": "Fresh-Pass-2026!", "confirm_password": "Fresh-Pass-2026!", "accept_terms": True, "accept_privacy": True}


def test_signup_fields_and_work_domains(client, admin):
    r = client.put("/api/admin/config", headers=admin, json={"values": {"iam_allowed_email_domains": ["simplilearn.net", "simplilearn.com"]}})
    assert r.status_code == 200, r.text
    bad = client.post("/api/auth/register", json={**SIGNUP, "name": "Priya Menon", "designation": "Inside Sales Manager", "email": "priya@gmail.com"})
    assert bad.status_code == 422 and "simplilearn" in bad.text.lower()
    no_desig = client.post("/api/auth/register", json={**SIGNUP, "name": "Priya Menon", "email": "priya.menon@simplilearn.net"})
    assert no_desig.status_code == 422
    for email in ("priya.menon@simplilearn.net", "kiran.rao@simplilearn.com"):
        ok = client.post("/api/auth/register", json={**SIGNUP, "name": "Priya Anne Menon", "designation": "Sr. Inside Sales Manager", "email": email})
        assert ok.status_code == 202, ok.text
    row = remote_sql("SELECT first_name, last_name, designation, mobile FROM users WHERE email = 'priya.menon@simplilearn.net'")["rows"][0]
    assert (row["first_name"], row["last_name"], row["designation"], row["mobile"]) == ("Priya Anne", "Menon", "Sr. Inside Sales Manager", None)
    # Admin invitations follow the same rule.
    inv = client.post("/api/iam/users", headers=admin, json={"first_name": "Out", "last_name": "Sider", "email": "out@example.com"})
    assert inv.status_code == 422


def _second_step(client):
    r = client.post("/api/auth/login", json={"email": "asha@ll.test", "password": PW})
    assert r.status_code == 200 and r.json().get("mfa_required"), r.text
    return r.json()["mfa_token"]


def test_approve_sign_in_from_other_device(client, asha, ben):
    asha_id = uid(client, asha)  # asha is already signed in here (the "other device")
    remote_sql("UPDATE users SET mfa_enabled = 1 WHERE id = ?", asha_id)
    tok = _second_step(client)

    r = client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok})
    assert r.status_code == 200 and r.json()["available"] is True, r.text
    assert client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok}).json()["status"] == "pending"

    pending = client.get("/api/auth/approvals/pending", headers=asha).json()
    assert len(pending) == 1
    assert client.get("/api/auth/approvals/pending", headers=ben).json() == []
    assert client.post(f"/api/auth/approvals/{pending[0]['id']}", headers=ben, json={"approve": True}).status_code == 409

    assert client.post(f"/api/auth/approvals/{pending[0]['id']}", headers=asha, json={"approve": True}).status_code == 200
    done = client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok})
    assert done.status_code == 200 and done.json()["user"]["id"] == asha_id and done.json().get("access_token"), done.text
    # The finished pending step cannot be reused.
    assert client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok}).status_code == 401


def test_deny_expire_resend_and_code_fallback(client, asha):
    asha_id = uid(client, asha)
    remote_sql("UPDATE users SET mfa_enabled = 1 WHERE id = ?", asha_id)
    tok = _second_step(client)
    client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok})
    aid = client.get("/api/auth/approvals/pending", headers=asha).json()[0]["id"]
    client.post(f"/api/auth/approvals/{aid}", headers=asha, json={"approve": False})
    assert client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok}).json()["status"] == "denied"

    # Resend gives a fresh request; letting it lapse reports expired.
    assert client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok}).json()["available"] is True
    remote_sql("UPDATE login_approvals SET expires_at = '2000-01-01T00:00:00.000Z' WHERE status = 'pending'")
    assert client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok}).json()["status"] == "expired"
    assert client.get("/api/auth/approvals/pending", headers=asha).json() == []

    # With no other signed-in device, the screen goes straight to the code.
    remote_sql("DELETE FROM sessions WHERE user_id = ? AND kind = 'full'", asha_id)
    tok2 = _second_step(client)
    assert client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok2}).json() == {"available": False}
    assert client.post("/api/auth/mfa/verify", json={"mfa_token": tok2, "code": "000000"}).status_code == 400
