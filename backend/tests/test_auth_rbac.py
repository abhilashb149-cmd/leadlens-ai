import pytest
from sqlalchemy.exc import IntegrityError

from app.db import SessionLocal
from app.models import Role, User
from app.security import hash_password

from .conftest import uid


def test_login_and_me(client, admin):
    assert client.get("/api/auth/me", headers=admin).json()["role"] == "admin"
    assert client.get("/api/auth/me").status_code == 401
    assert client.get("/api/auth/me", headers={"Authorization": "Bearer junk"}).status_code == 401


def test_bad_password_and_lockout(client):
    for _ in range(5):
        assert client.post("/api/auth/login", json={"email": "ben@ll.test", "password": "wrongwrong"}).status_code == 401
    assert client.post("/api/auth/login", json={"email": "ben@ll.test", "password": "Password123!"}).status_code == 429


def test_single_admin_enforced_by_database():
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
