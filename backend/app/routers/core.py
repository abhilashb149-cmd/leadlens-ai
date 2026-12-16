"""Auth, users, notifications, admin config/audit/jobs/integrations, URL tool, health."""
from __future__ import annotations

import time
from collections import defaultdict

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db, utcnow
from ..models import AuditLog, Notification, Role, SalesforceConnection, User
from ..schemas import ConfigUpdate, Login, PasswordChange, UserCreate, UserOut, UserUpdate
from ..security import create_token, current_user, hash_password, require_admin, verify_password
from ..services.app_config import DEFAULTS, get_config, set_config
from ..services.followups import refresh_promise_status
from ..services.leads import scan_tat_breaches
from ..services.sf_url import SalesforceUrlError, normalise, validate_host

router = APIRouter(prefix="/api")
_FAILS: dict[str, list[float]] = defaultdict(list)
MAX_FAILS, WINDOW = 5, 900


@router.get("/health")
def health():
    return {"status": "ok", "time": utcnow().isoformat()}


@router.post("/auth/login")
def login(body: Login, request: Request, db: Session = Depends(get_db)):
    key = body.email.strip().lower()
    now = time.time()
    _FAILS[key] = [t for t in _FAILS[key] if now - t < WINDOW]
    if len(_FAILS[key]) >= MAX_FAILS:
        raise HTTPException(429, "Too many failed attempts; try again later")
    user = db.scalar(select(User).where(User.email == key))
    if not user or not user.is_active or not verify_password(body.password, user.password_hash):
        _FAILS[key].append(now)
        audit(db, user.id if user else None, "login_failed", "user", key, ip=request.client.host if request.client else None)
        db.commit()
        raise HTTPException(401, "Invalid email or password")
    _FAILS.pop(key, None)
    user.last_login_at = utcnow()
    audit(db, user.id, "login", "user", user.id, ip=request.client.host if request.client else None)
    db.commit()
    return {"access_token": create_token(user), "token_type": "bearer", "user": UserOut.model_validate(user)}


@router.get("/auth/me", response_model=UserOut)
def me(user: User = Depends(current_user)):
    return user


@router.post("/auth/change-password")
def change_password(body: PasswordChange, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if not verify_password(body.current_password, user.password_hash):
        raise HTTPException(400, "Current password is incorrect")
    user.password_hash = hash_password(body.new_password)
    audit(db, user.id, "password_changed", "user", user.id)
    db.commit()
    return {"ok": True}


@router.get("/users", response_model=list[UserOut])
def list_users(user: User = Depends(current_user), db: Session = Depends(get_db)):
    if user.role != Role.admin.value:
        return [user]
    return db.scalars(select(User).order_by(User.role, User.full_name)).all()


@router.post("/users", response_model=UserOut, status_code=201)
def create_user(body: UserCreate, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    """Only ISM accounts can be created. The single Admin is created once via the CLI."""
    email = body.email.strip().lower()
    if db.scalar(select(User).where(User.email == email)):
        raise HTTPException(409, "A user with this email already exists")
    u = User(email=email, full_name=body.full_name.strip(), role=Role.ism.value,
             password_hash=hash_password(body.password), sf_user_name=(body.sf_user_name or "").strip() or None)
    db.add(u)
    db.flush()
    audit(db, admin.id, "user_created", "user", u.id, {"email": email, "role": "ism"})
    db.commit()
    return u


@router.patch("/users/{uid}", response_model=UserOut)
def update_user(uid: int, body: UserUpdate, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    u = db.get(User, uid)
    if not u:
        raise HTTPException(404, "User not found")
    if u.role == Role.admin.value and body.is_active is False:
        raise HTTPException(400, "The Admin account cannot be deactivated")
    changes = body.model_dump(exclude_unset=True)
    if "password" in changes:
        u.password_hash = hash_password(changes.pop("password"))
        changes["password"] = "reset"
    for k, v in changes.items():
        if k != "password":
            setattr(u, k, v)
    audit(db, admin.id, "user_updated", "user", u.id, changes)
    db.commit()
    return u


@router.get("/notifications")
def notifications(user: User = Depends(current_user), db: Session = Depends(get_db)):
    rows = db.scalars(select(Notification).where(Notification.user_id == user.id)
                      .order_by(Notification.created_at.desc()).limit(100)).all()
    return [{"id": n.id, "lead_id": n.lead_id, "kind": n.kind, "message": n.message,
             "created_at": n.created_at.isoformat(), "read": n.read_at is not None} for n in rows]


@router.post("/notifications/{nid}/read")
def read_notification(nid: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    n = db.get(Notification, nid)
    if not n or n.user_id != user.id:
        raise HTTPException(404, "Not found")
    n.read_at = utcnow()
    db.commit()
    return {"ok": True}


@router.post("/tools/normalise-url")
def normalise_url(body: dict, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Pure string standardisation. The backend never fetches the URL."""
    cfg = get_config(db)
    try:
        r = normalise(str(body.get("url", ""))[:2048], cfg["salesforce_host"])
    except SalesforceUrlError as e:
        raise HTTPException(422, str(e))
    return {**r.__dict__, "note": "Normalisation only: it does not grant transcript access or bypass Salesforce login."}


@router.get("/admin/config")
def read_config(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    return get_config(db)


@router.put("/admin/config")
def write_config(body: ConfigUpdate, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    for k, v in body.values.items():
        if k not in DEFAULTS:
            raise HTTPException(422, f"Unknown setting {k}")
        if type(DEFAULTS[k]) is not type(v) and not (isinstance(DEFAULTS[k], (int, float)) and
                                                     isinstance(v, (int, float))):
            raise HTTPException(422, f"Setting {k} must be {type(DEFAULTS[k]).__name__}")
        if k == "salesforce_host":
            try:
                v = validate_host(v)
            except SalesforceUrlError as e:
                raise HTTPException(422, str(e))
        if k == "ai_provider" and v not in ("rule_based", "local_model"):
            raise HTTPException(422, "ai_provider must be rule_based or local_model (no third-party AI)")
        set_config(db, k, v, admin.id)
    audit(db, admin.id, "config_updated", "app_config", None, body.values)
    db.commit()
    return get_config(db)


@router.get("/admin/audit")
def audit_log(limit: int = 200, action: str | None = None, admin: User = Depends(require_admin),
              db: Session = Depends(get_db)):
    q = select(AuditLog).order_by(AuditLog.at.desc()).limit(min(limit, 1000))
    if action:
        q = q.where(AuditLog.action == action)
    names = {u.id: u.full_name for u in db.scalars(select(User))}
    return [{"id": a.id, "at": a.at.isoformat(), "actor": names.get(a.actor_id), "action": a.action,
             "entity": a.entity, "entity_id": a.entity_id, "details": a.details, "ip": a.ip}
            for a in db.scalars(q)]


@router.post("/admin/jobs/run")
def run_jobs(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    cfg = get_config(db)
    res = {"tat_breaches": scan_tat_breaches(db, cfg), "promises_marked_broken": refresh_promise_status(db)}
    audit(db, admin.id, "jobs_run", "system", None, res)
    db.commit()
    return res


@router.get("/admin/integrations")
def integrations(admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    rows = db.scalars(select(SalesforceConnection)).all()
    return {
        "connections": [{"id": c.id, "provider": c.provider, "instance_host": c.instance_host, "status": c.status,
                         "auth_type": c.auth_type, "scopes": c.scopes, "has_credentials": bool(c.encrypted_credentials),
                         "notes": c.notes} for c in rows],
        "adapters": [
            {"name": "salesforce_report_upload", "status": "active", "detail": "Daily CSV/XLSX uploads"},
            {"name": "salesforce_api", "status": "blocked_pending_approval",
             "detail": "OAuth adapter scaffolded; requires company approval, a Connected App and least-privilege "
                       "credentials. Not active."},
            {"name": "dialer_api", "status": "blocked_pending_approval",
             "detail": "For transcripts held by the calling platform; requires provider access and approval."},
            {"name": "browser_assisted", "status": "disabled",
             "detail": "Limited approved fallback only; never uses copied cookies or passwords."},
        ]}
