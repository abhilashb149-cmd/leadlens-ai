"""IAM functional + security tests against the Cloudflare API (wrangler pages dev, test mode).
Run:  cd cloudflare && npm run dev   (other terminal)   then   LEADLENS_API_URL=http://127.0.0.1:8788 python -m pytest -q tests/test_iam.py
"""
import base64, hashlib, hmac, os, re, struct, time
import pytest, requests

API = os.getenv("LEADLENS_API_URL", "http://127.0.0.1:8788")
PW = "correct horse battery staple"


def totp(secret_b32, t=None, step_offset=0):
    key = base64.b32decode(secret_b32 + "=" * (-len(secret_b32) % 8))
    c = int((t or time.time()) // 30) + step_offset
    h = hmac.new(key, struct.pack(">Q", c), hashlib.sha1).digest()
    o = h[19] & 15
    return str((struct.unpack(">I", h[o:o + 4])[0] & 0x7FFFFFFF) % 1_000_000).zfill(6)


def call(method, path, token=None, **kw):
    h = kw.pop("headers", {})
    if token: h["Authorization"] = f"Bearer {token}"
    return requests.request(method, API + path, headers=h, timeout=30, **kw)


def sql(q, *args):
    r = call("POST", "/api/__test__/sql", json={"sql": q, "args": list(args)}).json()
    assert r["ok"], r
    return r["rows"]


def reset(**cfg):
    users = [{"email": "admin@ll.test", "full_name": "Ada Admin", "role": "admin", "password": PW},
             {"email": "asha@ll.test", "full_name": "Asha Rao", "role": "ism", "password": PW}]
    assert call("POST", "/api/__test__/reset", json={"users": users, "enforce_mfa": True, "config": cfg}).ok


def last_link(email, kind):
    body = sql("SELECT body FROM email_outbox WHERE to_email = ? ORDER BY id DESC LIMIT 1", email)[0]["body"]
    return re.search(rf"/{kind}\?token=([a-f0-9]{{64}})", body).group(1)


def enroll_admin():
    """Admin signs in: password -> forced authenticator setup -> full session."""
    r = call("POST", "/api/auth/login", json={"identifier": "admin@ll.test", "password": PW}).json()
    assert r.get("mfa_setup_required"), r
    st = call("POST", "/api/auth/mfa/enroll/start", json={"mfa_token": r["mfa_token"]}).json()
    assert st["otpauth_uri"].startswith("otpauth://totp/LeadLens:")
    done = call("POST", "/api/auth/mfa/enroll/confirm", json={"mfa_token": r["mfa_token"], "code": totp(st["secret"])})
    assert done.ok, done.text
    d = done.json()
    assert len(d["recovery_codes"]) == 10
    return d["access_token"], st["secret"], d["recovery_codes"]


def admin_login(secret, step_offset=1):
    r = call("POST", "/api/auth/login", json={"identifier": "admin@ll.test", "password": PW}).json()
    assert r.get("mfa_required")
    v = call("POST", "/api/auth/mfa/verify", json={"mfa_token": r["mfa_token"], "code": totp(secret, step_offset=step_offset)})
    assert v.ok, v.text
    return v.json()["access_token"]


def reauth(tok, secret, offset):
    r = call("POST", "/api/account/reauth", tok, json={"password": PW, "code": totp(secret, step_offset=offset)})
    assert r.ok, r.text


def register(email="new.person@example.com", **extra):
    body = {"first_name": "New", "last_name": "Person", "email": email, "password": "a long passphrase for testing",
            "confirm_password": "a long passphrase for testing", "accept_terms": True, "accept_privacy": True, **extra}
    return call("POST", "/api/auth/register", json=body)


@pytest.fixture(autouse=True)
def fresh():
    reset()


# ---------------------------------------------------------------- registration
def test_register_without_and_with_optional_fields_and_verify():
    assert register("a1@example.com").status_code == 202                       # no mobile, no country
    assert register("a2@example.com", mobile="+91 98765 43210", country="India").status_code == 202
    rows = sql("SELECT email, mobile, country, status, user_code FROM users WHERE email LIKE 'a_@example.com' ORDER BY email")
    assert rows[0]["mobile"] is None and rows[0]["country"] is None and rows[1]["country"] == "India"
    assert all(r["status"] == "pending_verification" and re.match(r"^LL-[0-9A-F]{8}$", r["user_code"]) for r in rows)
    # cannot sign in before verifying
    r = call("POST", "/api/auth/login", json={"identifier": "a1@example.com", "password": "a long passphrase for testing"})
    assert r.status_code == 403 and "verify" in r.json()["error"]["message"].lower()
    v = call("POST", "/api/auth/verify-email", json={"token": last_link("a1@example.com", "verify-email")})
    assert v.ok and v.json()["status"] == "pending_approval"
    # link is single-use
    assert call("POST", "/api/auth/verify-email", json={"token": last_link("a1@example.com", "verify-email")}).status_code == 400


def test_duplicate_email_gives_same_answer_and_no_second_account():
    a = register("dup@example.com"); b = register("dup@example.com"); c = register("ASHA@ll.test")
    assert a.status_code == b.status_code == c.status_code == 202 and a.json() == b.json() == c.json()
    assert len(sql("SELECT id FROM users WHERE email = 'dup@example.com'")) == 1


def test_register_validation():
    assert register("w@example.com", password="short", confirm_password="short").status_code == 422
    assert register("w@example.com", confirm_password="different but long enough").status_code == 422
    assert register("w@example.com", accept_terms=False).status_code == 422
    assert register("w@example.com", password="Password@123", confirm_password="Password@123").status_code == 422
    assert register("<script>@x.com").status_code == 422
    assert register("w@example.com", first_name="<img src=x onerror=alert(1)>").status_code == 422


# ---------------------------------------------------------------- login + MFA
def test_admin_mfa_is_mandatory_and_login_by_user_id():
    tok, secret, codes = enroll_admin()
    me = call("GET", "/api/auth/me", tok).json()
    assert me["mfa_enabled"] and me["iam_role"] == "super_admin" and "manage_roles" in me["permissions"]
    r = call("POST", "/api/auth/login", json={"identifier": me["user_code"].lower(), "password": PW}).json()
    assert r.get("mfa_required")
    assert call("POST", "/api/auth/mfa/verify", json={"mfa_token": r["mfa_token"], "code": "000000"}).status_code == 400
    assert call("POST", "/api/auth/mfa/verify", json={"mfa_token": r["mfa_token"], "recovery_code": codes[0].upper()}).ok
    # recovery code is single-use
    r2 = call("POST", "/api/auth/login", json={"identifier": "admin@ll.test", "password": PW}).json()
    assert call("POST", "/api/auth/mfa/verify", json={"mfa_token": r2["mfa_token"], "recovery_code": codes[0]}).status_code == 400


def test_totp_replay_is_rejected():
    tok, secret, _ = enroll_admin()   # enrolment used the current step
    r = call("POST", "/api/auth/login", json={"identifier": "admin@ll.test", "password": PW}).json()
    assert call("POST", "/api/auth/mfa/verify", json={"mfa_token": r["mfa_token"], "code": totp(secret)}).status_code == 400


def test_mfa_token_is_not_a_session_and_cannot_skip_enrolment():
    r = call("POST", "/api/auth/login", json={"identifier": "admin@ll.test", "password": PW}).json()
    assert call("GET", "/api/auth/me", r["mfa_token"]).status_code == 401
    assert call("GET", "/api/leads", r["mfa_token"]).status_code == 401


def test_generic_errors_and_lockout():
    a = call("POST", "/api/auth/login", json={"identifier": "nobody@ll.test", "password": "x" * 12})
    b = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": "x" * 12})
    assert a.status_code == b.status_code == 401 and a.json() == b.json()
    reset(iam_lockout_threshold=3)
    for _ in range(3): call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": "wrong password!!"})
    assert sql("SELECT status FROM users WHERE email = 'asha@ll.test'")[0]["status"] == "locked"
    r = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW})
    assert r.status_code in (403, 429)


def test_regular_user_without_mfa_and_optional_mfa_policy():
    r = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()
    assert r.get("ok") and r["user"]["mfa_enabled"] is False
    reset(iam_mfa_policy="all")
    r = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()
    assert r.get("mfa_setup_required")


# ---------------------------------------------------------------- recovery
def test_forgot_and_reset_password_revokes_sessions():
    tok = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    a = call("POST", "/api/auth/forgot-password", json={"email": "asha@ll.test"})
    b = call("POST", "/api/auth/forgot-password", json={"email": "nobody@ll.test"})
    assert a.json() == b.json()
    token = last_link("asha@ll.test", "reset-password")
    new = "another long passphrase 42"
    assert call("POST", "/api/auth/reset-password", json={"token": token, "password": new, "confirm_password": new}).ok
    assert call("GET", "/api/auth/me", tok).status_code == 401  # old session gone
    assert call("POST", "/api/auth/reset-password", json={"token": token, "password": new + "x", "confirm_password": new + "x"}).status_code == 400
    assert call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": new}).ok


# ---------------------------------------------------------------- authorisation
def test_ordinary_user_cannot_use_admin_apis_or_escalate():
    tok = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    for m, p in [("GET", "/api/iam/users"), ("GET", "/api/iam/stats"), ("GET", "/api/iam/audit"), ("GET", "/api/iam/security"),
                 ("GET", "/api/iam/outbox"), ("POST", "/api/iam/users/1/role"), ("POST", "/api/iam/users/1/status"), ("GET", "/api/iam/users/1"),
                 ("GET", "/api/iam/users/export.csv"), ("POST", "/api/iam/roles")]:
        assert call(m, p, tok, json={}).status_code == 403, p
    # profile update cannot touch role/status/permissions
    call("PATCH", "/api/account/profile", tok, json={"first_name": "Asha", "iam_role": "admin", "status": "active", "permissions": ["manage_users"]})
    u = sql("SELECT iam_role, extra_permissions FROM users WHERE email = 'asha@ll.test'")[0]
    assert u["iam_role"] == "standard" and u["extra_permissions"] == "[]"
    # IDOR: another user's avatar / sessions
    assert call("GET", "/api/users/1/avatar", tok).status_code == 404


def test_admin_user_management_flow():
    tok, secret, _ = enroll_admin()
    asha = sql("SELECT id FROM users WHERE email = 'asha@ll.test'")[0]["id"]
    admin_id = sql("SELECT id FROM users WHERE role = 'admin'")[0]["id"]
    utok = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    # reason is required
    assert call("POST", f"/api/iam/users/{asha}/status", tok, json={"action": "suspend"}).status_code == 422
    assert call("POST", f"/api/iam/users/{asha}/status", tok, json={"action": "suspend", "reason": "policy breach"}).ok
    assert call("GET", "/api/auth/me", utok).status_code == 401  # session revoked immediately
    assert call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).status_code == 403
    assert call("POST", f"/api/iam/users/{asha}/status", tok, json={"action": "reinstate", "reason": "cleared"}).ok
    # Super Admin protected, cannot act on self
    assert call("POST", f"/api/iam/users/{admin_id}/status", tok, json={"action": "deactivate", "reason": "test"}).status_code == 400
    # role change needs a fresh confirmation (a sign-in counts for 10 minutes)
    sql("UPDATE sessions SET reauth_at = '2000-01-01T00:00:00Z'")
    assert call("POST", f"/api/iam/users/{asha}/role", tok, json={"iam_role": "readonly", "reason": "rotation"}).status_code == 403
    reauth(tok, secret, 1)
    assert call("POST", f"/api/iam/users/{asha}/role", tok, json={"iam_role": "readonly", "reason": "rotation"}).ok
    assert call("POST", f"/api/iam/users/{asha}/role", tok, json={"iam_role": "super_admin", "reason": "x" * 5}).status_code == 422
    # read-only user cannot change business data but can manage own account
    rtok = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    assert call("POST", "/api/leads", rtok, json={"full_name": "X"}).status_code == 403
    assert call("PATCH", "/api/account/profile", rtok, json={"country": "India"}).ok
    # list, filter, export (audited), detail
    lst = call("GET", "/api/iam/users?q=asha&status=active", tok).json()
    assert lst["total"] == 1 and lst["items"][0]["iam_role"] == "readonly"
    csv = call("GET", "/api/iam/users/export.csv", tok)
    assert csv.ok and "user_code" in csv.text.splitlines()[0] and "password" not in csv.text
    det = call("GET", f"/api/iam/users/{asha}", tok).json()
    assert det["status_history"] and all("secret" not in str(k) for k in det["user"])
    # soft delete + restore
    assert call("POST", f"/api/iam/users/{asha}/delete", tok, json={"reason": "left company"}).ok
    assert sql("SELECT status FROM users WHERE id = ?", asha)[0]["status"] == "deleted"
    assert call("POST", f"/api/iam/users/{asha}/restore", tok, json={"reason": "came back"}).ok
    # purge anonymises after the grace period, lead history rows stay linked
    call("POST", f"/api/iam/users/{asha}/delete", tok, json={"reason": "left company"})
    sql("UPDATE users SET purge_after = '2000-01-01T00:00:00Z' WHERE id = ?", asha)
    assert call("POST", "/api/iam/purge", tok, json={}).json()["purged"] == 1
    assert sql("SELECT email FROM users WHERE id = ?", asha)[0]["email"].endswith("@deleted.invalid")


def test_admin_invite_sets_password_and_verifies():
    tok, _, _ = enroll_admin()
    r = call("POST", "/api/iam/users", tok, json={"first_name": "Ivy", "last_name": "Invite", "email": "ivy@ll.test", "iam_role": "manager"})
    assert r.status_code == 201 and r.json()["mobile"] is None
    t = last_link("ivy@ll.test", "reset-password")
    assert call("POST", "/api/auth/reset-password", json={"token": t, "password": "ivy has a long passphrase", "confirm_password": "ivy has a long passphrase"}).ok
    assert sql("SELECT status FROM users WHERE email = 'ivy@ll.test'")[0]["status"] == "active"


def test_only_super_admin_grants_admin_privileges():
    tok, secret, _ = enroll_admin()
    reauth(tok, secret, 1)
    asha = sql("SELECT id FROM users WHERE email = 'asha@ll.test'")[0]["id"]
    assert call("POST", f"/api/iam/users/{asha}/role", tok, json={"iam_role": "admin", "reason": "promotion"}).ok
    # the new Admin must set up MFA, then cannot promote others to admin or touch the Super Admin
    r = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()
    assert r.get("mfa_setup_required")
    st = call("POST", "/api/auth/mfa/enroll/start", json={"mfa_token": r["mfa_token"]}).json()
    atok = call("POST", "/api/auth/mfa/enroll/confirm", json={"mfa_token": r["mfa_token"], "code": totp(st["secret"])}).json()["access_token"]
    reauth(atok, st["secret"], 1)
    inv = call("POST", "/api/iam/users", atok, json={"first_name": "Bo", "last_name": "B", "email": "bo@ll.test", "iam_role": "standard"}).json()
    assert call("POST", f"/api/iam/users/{inv['id']}/role", atok, json={"iam_role": "admin", "reason": "try"}).status_code == 403
    assert call("POST", f"/api/iam/users/{inv['id']}/role", atok, json={"iam_role": "standard", "extra_permissions": ["manage_roles"], "reason": "try"}).status_code == 403
    admin_id = sql("SELECT id FROM users WHERE role = 'admin'")[0]["id"]
    assert call("POST", f"/api/iam/users/{admin_id}/status", atok, json={"action": "suspend", "reason": "coup"}).status_code == 403
    assert call("POST", "/api/iam/roles", atok, json={"key": "x_role", "name": "X", "rank": 5, "permissions": ["view"]}).status_code == 403


# ---------------------------------------------------------------- sessions, account
def test_sessions_list_and_revoke_scoped_to_owner():
    t1 = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    t2 = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    s = call("GET", "/api/account/sessions", t1).json()["sessions"]
    assert len(s) == 2 and sum(x["current"] for x in s) == 1
    assert call("POST", "/api/account/sessions/revoke-all", t1, json={}).ok
    assert call("GET", "/api/auth/me", t2).status_code == 401 and call("GET", "/api/auth/me", t1).ok


def test_cookie_session_requires_csrf_header():
    s = requests.Session()
    r = s.post(API + "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW})
    cookie = re.search(r"__Host-ll_session=([a-f0-9]{64})", r.headers["Set-Cookie"]).group(1)
    assert "HttpOnly" in r.headers["Set-Cookie"] and "SameSite=Strict" in r.headers["Set-Cookie"] and "Secure" in r.headers["Set-Cookie"]
    h = {"Cookie": f"__Host-ll_session={cookie}"}
    assert requests.get(API + "/api/auth/me", headers=h).ok
    assert requests.patch(API + "/api/account/profile", headers=h, json={"country": "X"}).status_code == 403
    assert requests.patch(API + "/api/account/profile", headers={**h, "X-LeadLens": "1"}, json={"country": "X"}).ok


def test_account_password_change_export_and_delete_request():
    tok = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    assert call("POST", "/api/account/password", tok, json={"current_password": "wrong", "new_password": "x" * 20}).status_code == 400
    assert call("POST", "/api/account/password", tok, json={"current_password": PW, "new_password": "short"}).status_code == 422
    new = "brand new long passphrase"
    assert call("POST", "/api/account/password", tok, json={"current_password": PW, "new_password": new}).ok
    exp = call("GET", "/api/account/export", tok)
    assert exp.ok and "password_hash" not in exp.text and new not in exp.text and PW not in exp.text and exp.json()["profile"]["email"] == "asha@ll.test"
    assert call("POST", "/api/account/delete-request", tok, json={"password": new, "reason": "moving on"}).ok
    assert call("GET", "/api/auth/me", tok).status_code == 401
    assert sql("SELECT status FROM users WHERE email = 'asha@ll.test'")[0]["status"] == "deletion_requested"


def test_avatar_validation():
    tok = call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": PW}).json()["access_token"]
    svg = "data:image/svg+xml;base64," + base64.b64encode(b"<svg onload=alert(1)>").decode()
    fake = "data:image/png;base64," + base64.b64encode(b"<html>not a png</html>").decode()
    png = "data:image/png;base64," + base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\0" * 40).decode()
    assert call("POST", "/api/account/avatar", tok, json={"data_url": svg}).status_code == 422
    assert call("POST", "/api/account/avatar", tok, json={"data_url": fake}).status_code == 422
    assert call("POST", "/api/account/avatar", tok, json={"data_url": png}).ok
    me = call("GET", "/api/auth/me", tok).json()
    img = call("GET", f"/api/users/{me['id']}/avatar", tok)
    assert img.headers["Content-Type"] == "image/png" and "sandbox" in img.headers["Content-Security-Policy"]


# ---------------------------------------------------------------- audit integrity, injection, headers
def test_audit_log_is_append_only_signed_and_free_of_secrets():
    tok, secret, codes = enroll_admin()
    rows = call("GET", "/api/iam/audit", tok).json()["items"]
    assert rows and all(r["integrity"] == "verified" for r in rows)
    assert any(r["action"] == "mfa_enrolled" for r in rows)
    blob = str(sql("SELECT * FROM audit_logs"))
    assert PW not in blob and secret not in blob and codes[1] not in blob
    upd = call("POST", "/api/__test__/sql", json={"sql": "UPDATE audit_logs SET action = 'x'"}).json()
    dele = call("POST", "/api/__test__/sql", json={"sql": "DELETE FROM audit_logs"}).json()
    assert not upd["ok"] and "append-only" in upd["error"] and not dele["ok"]
    assert sql("SELECT secret_enc FROM mfa_authenticators")[0]["secret_enc"].startswith("v1.")  # encrypted at rest
    assert all(len(r["code_hash"]) == 64 for r in sql("SELECT code_hash FROM recovery_codes"))


def test_sql_injection_attempts_are_inert():
    tok, _, _ = enroll_admin()
    for q in ["' OR 1=1 --", "x%' UNION SELECT password_hash FROM users --"]:
        r = call("GET", "/api/iam/users", tok, params={"q": q, "sort": "name; DROP TABLE users", "status": q})
        assert r.ok and r.json()["total"] == 0
    r = call("POST", "/api/auth/login", json={"identifier": "' OR '1'='1", "password": "' OR '1'='1"})
    assert r.status_code == 401
    assert sql("SELECT count(*) AS n FROM users")[0]["n"] == 2


def test_security_centre_and_stats():
    tok, _, _ = enroll_admin()
    call("POST", "/api/auth/login", json={"identifier": "asha@ll.test", "password": "bad password!!"})
    s = call("GET", "/api/iam/stats", tok).json()
    assert s["total_users"] == 2 and s["mfa_enabled"] == 1 and s["failed_logins_24h"] >= 1
    sec = call("GET", "/api/iam/security?severity=info", tok).json()
    assert "trend" in sec and sec["mfa"]["enabled"] == 1 and all(e["severity"] == "info" for e in sec["events"])


def test_security_headers():
    r = call("GET", "/api/health")
    for h in ["Strict-Transport-Security", "Content-Security-Policy", "X-Content-Type-Options", "X-Frame-Options"]:
        assert h in r.headers
