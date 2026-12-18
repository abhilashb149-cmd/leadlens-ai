"""Pre-made ISM accounts can be set aside as 'unclaimed': gone from the Users list and unable to sign in,
while their leads stay linked. When the ISM signs up with the same work email, they get that account back."""
import re

import pytest

from .conftest import PW, REMOTE, remote_sql, uid

pytestmark = pytest.mark.skipif(not REMOTE, reason="IAM routes are Cloudflare-only")


def test_unclaimed_hidden_then_claimed_by_signup(client, admin, asha):
    asha_id = uid(client, asha)
    remote_sql("UPDATE users SET status = 'unclaimed', is_active = 1, password_hash = '!' WHERE id = ?", asha_id)
    remote_sql("DELETE FROM sessions WHERE user_id = ?", asha_id)

    emails = [u["email"] for u in client.get("/api/iam/users?page_size=100", headers=admin).json()["items"]]
    assert "asha@ll.test" not in emails
    assert client.post("/api/auth/login", json={"email": "asha@ll.test", "password": PW}).status_code == 401

    r = client.post("/api/auth/register", json={"name": "Asha Rao", "designation": "Inside Sales Manager", "email": "asha@ll.test",
                                                "password": "Fresh-Pass-2026!", "confirm_password": "Fresh-Pass-2026!",
                                                "accept_terms": True, "accept_privacy": True})
    assert r.status_code == 202, r.text
    body = remote_sql("SELECT body FROM email_outbox WHERE to_email = 'asha@ll.test' ORDER BY id DESC LIMIT 1")
    rows = body.get("rows", body) if isinstance(body, dict) else body
    token = re.search(r"token=([^\s]+)", rows[0]["body"]).group(1)
    assert client.post("/api/auth/verify-email", json={"token": token}).status_code == 200
    r = client.post(f"/api/iam/users/{asha_id}/status", headers=admin, json={"action": "approve", "reason": "Own sign-up"})
    assert r.status_code == 200, r.text

    r = client.post("/api/auth/login", json={"email": "asha@ll.test", "password": "Fresh-Pass-2026!"})
    assert r.status_code == 200, r.text
    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {r.json()['access_token']}"}).json()["id"] == asha_id
