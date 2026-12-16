"""Salesforce record URL normalisation.

Standardisation only: it extracts a record ID and builds a canonical URL on the configured host.
It never fetches the URL, grants no access, and does not infer object type from the ID prefix.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import urlsplit

_ID_RE = re.compile(r"^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$")
_PATH_RE = re.compile(r"^/lightning/r/(?:(?P<obj>[A-Za-z][A-Za-z0-9_]{0,79})/)?(?P<id>[A-Za-z0-9]{15}|[A-Za-z0-9]{18})/view/?$")
_SUFFIX_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"
_HOST_RE = re.compile(r"^[a-z0-9-]+(\.[a-z0-9-]+)*\.(force\.com|salesforce\.com)$")


class SalesforceUrlError(ValueError):
    pass


def _checksum(id15: str) -> str:
    out = []
    for i in range(3):
        chunk = id15[i * 5:(i + 1) * 5]
        bits = sum(1 << j for j, c in enumerate(chunk) if "A" <= c <= "Z")
        out.append(_SUFFIX_ALPHABET[bits])
    return "".join(out)


def validate_record_id(record_id: str) -> str:
    """Return the 18-char canonical key. Raises SalesforceUrlError when invalid."""
    if not isinstance(record_id, str) or not _ID_RE.match(record_id):
        raise SalesforceUrlError("Salesforce record ID must be 15 or 18 alphanumeric characters")
    if len(record_id) == 15:
        return record_id + _checksum(record_id)
    if record_id[15:].upper() != _checksum(record_id[:15]):
        raise SalesforceUrlError("Invalid 18-character Salesforce ID (checksum mismatch)")
    return record_id[:15] + record_id[15:].upper()


def validate_host(host: str) -> str:
    host = (host or "").strip().lower()
    if not _HOST_RE.match(host):
        raise SalesforceUrlError("Configured Salesforce host must be a *.force.com or *.salesforce.com hostname")
    return host


@dataclass(frozen=True)
class NormalisedRecord:
    record_id: str          # as supplied, case preserved
    record_key: str         # canonical 18-char key (for matching 15- vs 18-char forms)
    original_url: str | None
    normalized_url: str


def build_url(host: str, record_id: str) -> str:
    return f"https://{validate_host(host)}/lightning/r/{record_id}/view"


def normalise(value: str, allowed_host: str) -> NormalisedRecord:
    """Accept a Lightning record URL on the allowed host, or a bare record ID."""
    if value is None:
        raise SalesforceUrlError("Empty Salesforce URL")
    raw = str(value).strip()
    if not raw:
        raise SalesforceUrlError("Empty Salesforce URL")
    if len(raw) > 2048 or any(ord(c) < 32 for c in raw):
        raise SalesforceUrlError("Unsafe URL")
    host = validate_host(allowed_host)
    if _ID_RE.match(raw):  # bare ID
        key = validate_record_id(raw)
        return NormalisedRecord(raw, key, None, build_url(host, raw))
    try:
        parts = urlsplit(raw)
    except ValueError as exc:
        raise SalesforceUrlError("Malformed URL") from exc
    if parts.scheme.lower() != "https":
        raise SalesforceUrlError("Only https Salesforce URLs are accepted")
    if parts.username or parts.password or parts.port is not None:
        raise SalesforceUrlError("URLs with credentials or ports are rejected")
    if (parts.hostname or "").lower() != host:
        raise SalesforceUrlError(f"Host not allowed; only {host} is accepted")
    m = _PATH_RE.match(parts.path)
    if not m:
        raise SalesforceUrlError("Not a Lightning record URL (/lightning/r/{id}/view)")
    rid = m.group("id")
    key = validate_record_id(rid)
    return NormalisedRecord(rid, key, raw, build_url(host, rid))
