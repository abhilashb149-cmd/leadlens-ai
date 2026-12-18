import pytest
from sqlalchemy.exc import IntegrityError

from app.db import SessionLocal
from app.models import Role, User
from app.security import hash_password

from .conftest import REMOTE, remote_sql, uid


def test_login_and_me(client, admin):
    assert client.get("/api/auth/me", headers=admin).json()["role"] == "admin"
    assert client.get("/api/auth/me").status_code == 401
    assert client.get("/api/auth/me", headers={"Authorization": "Bearer junk"}).status_code == 401


def test_bad_password_and_lockout(client):
    for _ in range(5):
        assert client.post("/api/auth/login", json={"email": "ben@ll.test", "password": "wrongwrong"}).status_code == 401
    assert client.post("/api/auth/login", json={"email": "ben@ll.test", "password": "Password123!"}).status_code == 429


def test_single_admin_enforced_by_database():
    if REMOTE:
        r = remote_sql("INSERT INTO users (email, full_name, role, password_hash, is_active, created_at) "
                       "VALUES ('a2@ll.test', 'A2', 'admin', 'x', 1, '2026-01-01T00:00:00Z')")
        assert r["ok"] is False and "UNIQUE" in r["error"]
        return
    with SessionLocal() as db:
        db.add(User(email="a2@ll.test", full_name="A2", role=Role.admin.value, password_hash=hash_password("x" * 12)))
        with pytest.raises(IntegrityError):
            db.commit()


def test_admin_creates_only_isms(client, admin, asha):
    r = client.post("/api/users", headers=admin, json={"email": "new@ll.test", "full_name": "New", "password": "Longpassword1"})
    assert r.status_code == 201 and r.json()["role"] == "ism"
    assert client.post("/api/users", headers=asha, json={"email": "x@ll.test", "full_name": "X",
                                                          "password": "Longpassword1"}).status_code == 403


def test_ism_lead_isolation(client, admin, asha, ben):
    a_id = uid(client, asha)
    r = client.post("/api/leads", headers=admin, json={"name": "L1", "sf_lead_id": "00Q1", "owner_id": a_id})
    lid = r.json()["id"]
    assert client.get(f"/api/leads/{lid}", headers=asha).status_code == 200
    assert client.get(f"/api/leads/{lid}", headers=ben).status_code == 404
    assert client.get(f"/api/leads/{lid}/timeline", headers=ben).status_code == 404
    assert client.post(f"/api/leads/{lid}/analyse", headers=ben).status_code == 404
    assert client.get("/api/leads", headers=ben).json()["total"] == 0
    assert client.get("/api/leads", headers=asha).json()["total"] == 1
    # admin-only endpoints
    for path in ("/api/imports", "/api/admin/config", "/api/admin/audit", "/api/admin/integrations"):
        assert client.get(path, headers=asha).status_code == 403
    assert client.post(f"/api/leads/{lid}/assign", headers=asha, json={"to_user_id": a_id}).status_code == 403


def test_ism_cannot_edit_admin_fields(client, admin, asha):
    lid = client.post("/api/leads", headers=admin, json={"name": "L1", "owner_id": uid(client, asha)}).json()["id"]
    assert client.patch(f"/api/leads/{lid}", headers=asha, json={"preferred_channel": "whatsapp"}).status_code == 200
    assert client.patch(f"/api/leads/{lid}", headers=asha, json={"phone": "123"}).status_code == 403
    assert client.patch(f"/api/leads/{lid}", headers=admin, json={"phone": "123"}).status_code == 200


def test_structured_errors(client, admin):
    r = client.post("/api/leads", headers=admin, json={})
    assert r.status_code == 422 and r.json()["error"]["message"] == "Validation failed"


def test_cross_ism_object_access_denied(client, admin, asha, ben):
    lid = client.post("/api/leads", headers=admin, json={"name": "L", "owner_id": uid(client, asha)}).json()["id"]
    cid = client.post(f"/api/leads/{lid}/conversations", headers=asha, json={"connected": True}).json()["id"]
    tid = client.post(f"/api/leads/{lid}/tasks", headers=asha, json={"title": "t", "due_at": "2030-01-01T00:00:00Z"}).json()["id"]
    fid = client.post(f"/api/leads/{lid}/facts", headers=asha, json={"fact_type": "goal", "value": "x"}).json()["id"]
    assert client.post(f"/api/conversations/{cid}/transcript", headers=ben, json={"content": "x"}).status_code == 404
    assert client.post(f"/api/tasks/{tid}/complete", headers=ben).status_code == 404
    assert client.patch(f"/api/facts/{fid}", headers=ben, json={"status": "resolved"}).status_code == 404
    assert client.get(f"/api/leads/{lid}/quotes", headers=ben).status_code == 404
    assert client.get(f"/api/leads/{lid}/call-prep", headers=ben).status_code == 404
    # ben cannot attach asha's conversation as evidence on his own lead
    lid2 = client.post("/api/leads", headers=admin, json={"name": "M", "owner_id": uid(client, ben)}).json()["id"]
    r = client.post(f"/api/leads/{lid2}/actions", headers=ben, json={"action_type": "call", "occurred_at": "2026-01-01T00:00:00Z",
                                                                    "evidence_conversation_id": cid})
    assert r.status_code == 422
    assert client.get("/api/revenue-at-risk", headers=ben).json()["leads_at_risk"] == 0


def test_secrets_never_exposed(client, admin):
    r = client.get("/api/users", headers=admin).json()
    assert all("password_hash" not in u for u in r)
    client.put("/api/admin/config", headers=admin, json={"values": {"new_tat_minutes": 25}})
    login = client.post("/api/auth/login", json={"email": "admin@ll.test", "password": "Password123!"}).json()
    assert "password_hash" not in login["user"]
    r = client.get("/api/health")
    assert r.headers["x-frame-options"] == "DENY" and r.headers["x-content-type-options"] == "nosniff"
