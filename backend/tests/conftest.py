import os
import tempfile

TMP = tempfile.mkdtemp()
os.environ.setdefault("LEADLENS_DATABASE_URL", f"sqlite:///{TMP}/test.db")
os.environ["LEADLENS_UPLOAD_DIR"] = f"{TMP}/uploads"
os.environ["LEADLENS_SCHEDULER"] = "0"
os.environ["LEADLENS_BCRYPT_ROUNDS"] = "4"

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.db import Base, SessionLocal, engine  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Role, User  # noqa: E402
from app.routers import core  # noqa: E402
from app.security import hash_password  # noqa: E402

PW = "Password123!"


@pytest.fixture(autouse=True)
def fresh_db():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    core._FAILS.clear()
    with SessionLocal() as db:
        db.add_all([
            User(email="admin@ll.test", full_name="Admin", role=Role.admin.value, password_hash=hash_password(PW)),
            User(email="asha@ll.test", full_name="Asha Rao", role=Role.ism.value, password_hash=hash_password(PW),
                 sf_user_name="Asha R"),
            User(email="ben@ll.test", full_name="Ben Joy", role=Role.ism.value, password_hash=hash_password(PW)),
        ])
        db.commit()
    yield


@pytest.fixture
def client():
    return TestClient(app)


def token(client, email):
    r = client.post("/api/auth/login", json={"email": email, "password": PW})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@pytest.fixture
def admin(client):
    return token(client, "admin@ll.test")


@pytest.fixture
def asha(client):
    return token(client, "asha@ll.test")


@pytest.fixture
def ben(client):
    return token(client, "ben@ll.test")


def uid(client, h):
    return client.get("/api/auth/me", headers=h).json()["id"]
