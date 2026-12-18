import os
import tempfile

# LEADLENS_API_URL=http://127.0.0.1:8788 runs this same suite against the Cloudflare (Pages Functions + D1)
# port started with `npm run dev` in cloudflare/. Unset = the in-process FastAPI app (default).
REMOTE = os.getenv("LEADLENS_API_URL")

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


SEED = [("admin@ll.test", "Admin", "admin", None), ("asha@ll.test", "Asha Rao", "ism", "Asha R"),
        ("ben@ll.test", "Ben Joy", "ism", None)]


def pytest_collection_modifyitems(config, items):
    if REMOTE:
        skip = pytest.mark.skip(reason="in-process only (Python internals); covered by a remote test where needed")
        for it in items:
            if "inprocess" in it.keywords:
                it.add_marker(skip)


def remote_sql(sql, *args):
    """Run raw SQL on the Cloudflare test database (test mode only)."""
    import httpx
    return httpx.post(f"{REMOTE}/api/__test__/sql", json={"sql": sql, "args": list(args)}, timeout=30).json()


@pytest.fixture(autouse=True)
def fresh_db():
    if REMOTE:
        import httpx
        r = httpx.post(f"{REMOTE}/api/__test__/reset", timeout=60, json={"users": [
            {"email": e, "full_name": n, "role": ro, "sf_user_name": sf, "password": PW} for e, n, ro, sf in SEED]})
        assert r.status_code == 200, r.text
        yield
        return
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
    if REMOTE:
        import httpx
        with httpx.Client(base_url=REMOTE, timeout=120) as c:
            yield c
        return
    yield TestClient(app)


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
