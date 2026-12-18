"""Admins are not asked to confirm their password again for admin actions (owner request, 2026-12-18).
The actions are still written to the audit log. Cloudflare-only: the IAM routes live in the Workers app."""
import pytest

from .conftest import REMOTE, remote_sql, uid

pytestmark = pytest.mark.skipif(not REMOTE, reason="IAM routes are Cloudflare-only")


def test_admin_security_action_needs_no_reconfirm(client, admin, asha):
    asha_id = uid(client, asha)
    # Pretend the admin signed in an hour ago, so a fresh-password check would have kicked in.
    remote_sql("UPDATE sessions SET reauth_at = '2000-01-01T00:00:00.000Z'")
    r = client.post(f"/api/iam/users/{asha_id}/mfa-reset", headers=admin,
                    json={"reason": "Lost phone", "identity_verified": True})
    assert r.status_code == 200, r.text
    rows = remote_sql("SELECT action FROM audit_logs WHERE target_user_id = ?", asha_id)
    assert any("mfa" in str(x.get("action", "")) for x in rows.get("rows", rows if isinstance(rows, list) else [])), rows
