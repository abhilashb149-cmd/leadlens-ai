"""Sign-in approvals pushed to a registered phone (Web Push, RFC 8291 + VAPID), approved from the notification by token."""
import base64, json, os, struct, threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from cryptography.hazmat.primitives import hashes, hmac, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .conftest import PW, REMOTE, remote_sql, uid

pytestmark = pytest.mark.skipif(not REMOTE, reason="Web Push lives in the Workers build")

b64d = lambda s: base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
b64e = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _hkdf(salt, ikm, info, n):
    h = hmac.HMAC(salt, hashes.SHA256()); h.update(ikm); prk = h.finalize()
    h = hmac.HMAC(prk, hashes.SHA256()); h.update(info + b"\x01"); return h.finalize()[:n]


class Phone:
    """A fake push service + phone: receives pushes, checks VAPID, decrypts the payload."""
    def __init__(self):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.pub = self.key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        self.auth = os.urandom(16)
        self.got, self.status = [], 201
        phone = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                phone.got.append((dict(self.headers), body))
                self.send_response(phone.status); self.end_headers()
            def log_message(self, *a): pass
        self.srv = HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.endpoint = f"http://127.0.0.1:{self.srv.server_port}/push/{b64e(os.urandom(8))}"

    def decrypt(self, i=-1):
        headers, body = self.got[i]
        assert headers["Content-Encoding"] == "aes128gcm"
        salt, rs, idlen = body[:16], struct.unpack(">I", body[16:20])[0], body[20]
        as_pub, ct = body[21:21 + idlen], body[21 + idlen:]
        assert rs == 4096 and idlen == 65
        shared = self.key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_pub))
        ikm = _hkdf(self.auth, shared, b"WebPush: info\x00" + self.pub + as_pub, 32)
        cek, nonce = _hkdf(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16), _hkdf(salt, ikm, b"Content-Encoding: nonce\x00", 12)
        plain = AESGCM(cek).decrypt(nonce, ct, None)
        assert plain.endswith(b"\x02")
        return headers, json.loads(plain[:-1])

    def close(self): self.srv.shutdown()


def _check_vapid(headers, endpoint, server_key):
    auth = headers["Authorization"]
    assert auth.startswith("vapid ")
    parts = dict(p.strip().split("=", 1) for p in auth[6:].split(","))
    assert parts["k"] == server_key
    h, p, s = parts["t"].split(".")
    claims = json.loads(b64d(p))
    assert claims["aud"] == endpoint.split("/push/")[0] and claims["sub"]
    sig = b64d(s)
    der = encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big"))
    pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64d(server_key))
    pub.verify(der, f"{h}.{p}".encode(), ec.ECDSA(hashes.SHA256()))  # raises if forged


def test_phone_gets_approval_and_approves_by_tap(client, asha):
    phone = Phone()
    try:
        asha_id = uid(client, asha)
        key = client.get("/api/account/push/key", headers=asha).json()["public_key"]
        bad = {"endpoint": "https://evil.example.com/push/1", "p256dh": b64e(phone.pub), "auth": b64e(phone.auth)}
        assert client.post("/api/account/push-devices", json=bad, headers=asha).status_code == 422
        dev = {"endpoint": phone.endpoint, "p256dh": b64e(phone.pub), "auth": b64e(phone.auth), "label": "Android · Chrome"}
        assert client.post("/api/account/push-devices", json=dev, headers=asha).status_code == 201
        assert [d["label"] for d in client.get("/api/account/push-devices", headers=asha).json()] == ["Android · Chrome"]

        assert client.post("/api/account/push-devices/test", headers=asha).json()["sent"] == 1
        headers, msg = phone.decrypt()
        assert msg["kind"] == "test"
        _check_vapid(headers, phone.endpoint, key)

        # No other LeadLens session open: the phone alone makes approvals available.
        remote_sql("UPDATE users SET mfa_enabled = 1 WHERE id = ?", asha_id)
        remote_sql("DELETE FROM sessions WHERE user_id = ? AND kind = 'full'", asha_id)
        r = client.post("/api/auth/login", json={"email": "asha@ll.test", "password": PW})
        tok = r.json()["mfa_token"]
        r = client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok}).json()
        assert r["available"] is True and r["phones"] == 1
        headers, msg = phone.decrypt()
        assert msg["kind"] == "login_approval" and msg["id"] == r["approval_id"] and len(msg["t"]) >= 20
        assert headers["Urgency"] == "high"

        assert client.post("/api/auth/approvals/by-token", json={"id": msg["id"], "t": "x" * 32}).status_code == 404
        assert client.post("/api/auth/approvals/by-token", json={"id": msg["id"], "t": msg["t"]}).json()["status"] == "pending"
        assert client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok}).json()["status"] == "pending"
        assert client.post("/api/auth/approvals/by-token", json={"id": msg["id"], "t": msg["t"], "decision": "approve"}).json()["status"] == "approved"
        done = client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok}).json()
        assert done.get("access_token") or done.get("token") or done.get("user"), done
        assert client.post("/api/auth/approvals/by-token", json={"id": msg["id"], "t": msg["t"], "decision": "approve"}).status_code == 409
        assert remote_sql("SELECT count(*) AS n FROM audit_logs WHERE action = 'login_approved' AND target_user_id = ?", asha_id)["rows"][0]["n"] >= 1
    finally:
        phone.close()


def test_deny_from_phone_and_dead_phone_is_removed(client, asha):
    phone = Phone()
    try:
        asha_id = uid(client, asha)
        client.post("/api/account/push-devices", json={"endpoint": phone.endpoint, "p256dh": b64e(phone.pub), "auth": b64e(phone.auth)}, headers=asha)
        remote_sql("UPDATE users SET mfa_enabled = 1 WHERE id = ?", asha_id)
        remote_sql("DELETE FROM sessions WHERE user_id = ? AND kind = 'full'", asha_id)
        tok = client.post("/api/auth/login", json={"email": "asha@ll.test", "password": PW}).json()["mfa_token"]
        client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok})
        _, msg = phone.decrypt()
        client.post("/api/auth/approvals/by-token", json={"id": msg["id"], "t": msg["t"], "decision": "deny"})
        assert client.post("/api/auth/mfa/approval/status", json={"mfa_token": tok}).json()["status"] == "denied"

        phone.status = 410  # the phone uninstalled / turned notifications off
        assert client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok}).json()["phones"] == 0
        assert remote_sql("SELECT count(*) AS n FROM push_devices WHERE user_id = ?", asha_id)["rows"][0]["n"] == 0
        assert client.post("/api/auth/mfa/approval/request", json={"mfa_token": tok}).json() == {"available": False}
    finally:
        phone.close()
