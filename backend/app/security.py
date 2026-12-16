"""Authentication (bcrypt + JWT) and server-side authorisation helpers."""
from __future__ import annotations

import os
from datetime import timedelta

import bcrypt
import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.orm import Session

from .config import settings
from .db import get_db, utcnow
from .models import Lead, Role, User

_bearer = HTTPBearer(auto_error=False)
MIN_PASSWORD_LEN = 10


def hash_password(pw: str) -> str:
    if len(pw) < MIN_PASSWORD_LEN:
        raise ValueError(f"Password must be at least {MIN_PASSWORD_LEN} characters")
    return bcrypt.hashpw(pw.encode()[:72], bcrypt.gensalt(rounds=int(os.getenv("LEADLENS_BCRYPT_ROUNDS", "12")))).decode()


def verify_password(pw: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(pw.encode()[:72], hashed.encode())
    except ValueError:
        return False


def create_token(user: User) -> str:
    now = utcnow()
    payload = {"sub": str(user.id), "role": user.role, "iat": int(now.timestamp()),
               "exp": int((now + timedelta(minutes=settings.jwt_ttl_minutes)).timestamp())}
    return jwt.encode(payload, settings.effective_jwt_secret, algorithm="HS256")


def current_user(creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
                 db: Session = Depends(get_db)) -> User:
    if creds is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not authenticated")
    try:
        payload = jwt.decode(creds.credentials, settings.effective_jwt_secret, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Invalid or expired token")
    user = db.get(User, int(payload.get("sub", 0)))
    if not user or not user.is_active:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "User inactive or not found")
    return user  # role is always re-read from DB, never trusted from the token


def require_admin(user: User = Depends(current_user)) -> User:
    if user.role != Role.admin.value:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Admin access required")
    return user


def is_admin(user: User) -> bool:
    return user.role == Role.admin.value


def lead_scope(stmt, user: User):
    """Restrict any Lead query to what the user may see."""
    return stmt if is_admin(user) else stmt.where(Lead.owner_id == user.id)


def get_lead_for_user(db: Session, lead_id: int, user: User) -> Lead:
    lead = db.scalar(lead_scope(select(Lead).where(Lead.id == lead_id), user))
    if not lead:
        # 404 (not 403) so ISMs cannot probe for other ISMs' lead IDs
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Lead not found")
    return lead
