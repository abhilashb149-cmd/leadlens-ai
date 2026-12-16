"""Transcript retrieval adapters (architecture for FUTURE authorised integrations).

Order of sources: (1) transcripts in uploaded reports [ACTIVE], (2) authorised Salesforce API,
(3) authorised dialer/calling-platform API, (4) approved browser-assisted fallback.
(2)-(4) are deliberately NOT implemented: they need company approval, a Connected App / provider access and
least-privilege credentials stored encrypted server-side. Never use copied cookies, passwords or scraping.
A Salesforce record may only reference another calling platform; do not assume it holds the transcript.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass
class RetrievalResult:
    status: str            # AVAILABLE | PARTIAL | SUMMARY_ONLY | RECORD_ONLY | ACCESS_DENIED | RETRIEVAL_FAILED | NOT_FOUND
    transcript: str | None = None
    summary: str | None = None
    detail: str = ""


class TranscriptAdapter(Protocol):
    name: str
    approved: bool

    def fetch(self, sf_record_id: str) -> RetrievalResult: ...


class NotApproved(RuntimeError):
    pass


class SalesforceApiAdapter:
    """Would use OAuth 2.0 (JWT bearer) with least privilege to read the record's fields, related
    Tasks/Activities, custom conversation objects, Files and attachments. Disabled until approved."""
    name = "salesforce_api"
    approved = False

    def fetch(self, sf_record_id: str) -> RetrievalResult:
        raise NotApproved("Salesforce API integration requires company approval and credentials")


class DialerApiAdapter:
    name = "dialer_api"
    approved = False

    def fetch(self, sf_record_id: str) -> RetrievalResult:
        raise NotApproved("Dialer integration requires provider access and approval")


ADAPTERS: dict[str, TranscriptAdapter] = {a.name: a for a in (SalesforceApiAdapter(), DialerApiAdapter())}


def retrieve(name: str, sf_record_id: str) -> RetrievalResult:
    adapter = ADAPTERS.get(name)
    if adapter is None or not adapter.approved:
        raise NotApproved(f"Adapter {name} is not approved/active")
    return adapter.fetch(sf_record_id)
