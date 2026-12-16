from sqlalchemy.orm import Session

from .models import AuditLog

_REDACT = {"password", "password_hash", "token", "secret", "credentials", "encrypted_credentials"}


def _clean(d):
    if isinstance(d, dict):
        return {k: ("[REDACTED]" if k.lower() in _REDACT else _clean(v)) for k, v in d.items()}
    if isinstance(d, list):
        return [_clean(x) for x in d]
    return d


def audit(db: Session, actor_id, action: str, entity: str, entity_id=None, details=None, ip=None):
    db.add(AuditLog(actor_id=actor_id, action=action, entity=entity,
                    entity_id=str(entity_id) if entity_id is not None else None,
                    details=_clean(details or {}), ip=ip))
