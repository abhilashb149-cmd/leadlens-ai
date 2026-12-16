"""Pluggable AI providers. Business decisions stay in the deterministic engine; providers may only add
optional narrative, and every claim they return must quote the evidence verbatim or it is discarded.

No third-party AI service is used. A local model (e.g. Ollama on localhost) can be enabled by the Admin
by setting LEADLENS_LOCAL_MODEL_URL to a loopback address; nothing is sent off the machine.
"""
from __future__ import annotations

import json
import os
import urllib.request
from typing import Protocol
from urllib.parse import urlsplit


class AIProvider(Protocol):
    name: str

    def narrative(self, evidence_texts: list[str], question: str) -> dict: ...


class RuleBasedProvider:
    name = "rule_based"

    def narrative(self, evidence_texts, question):
        return {"provider": self.name, "claims": []}


class LocalModelProvider:
    """Optional local LLM. Disabled unless explicitly configured with a loopback URL."""
    name = "local_model"

    def __init__(self, url: str | None = None, model: str | None = None):
        self.url = url or os.getenv("LEADLENS_LOCAL_MODEL_URL", "")
        self.model = model or os.getenv("LEADLENS_LOCAL_MODEL", "llama3.1:8b")

    @property
    def enabled(self) -> bool:
        host = urlsplit(self.url).hostname or ""
        return bool(self.url) and host in ("localhost", "127.0.0.1", "::1")

    def narrative(self, evidence_texts, question):
        if not self.enabled:
            return {"provider": self.name, "claims": [], "error": "local model not configured"}
        prompt = ("Answer ONLY using quotes from the evidence. Return JSON list of {claim, quote}.\n"
                  f"Question: {question}\nEvidence:\n" + "\n".join(f"- {t}" for t in evidence_texts[:40]))
        body = json.dumps({"model": self.model, "prompt": prompt, "stream": False, "format": "json"}).encode()
        try:
            req = urllib.request.Request(self.url.rstrip("/") + "/api/generate", data=body,
                                         headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=30) as resp:  # loopback only (checked above)
                raw = json.loads(json.loads(resp.read())["response"])
        except Exception as exc:  # provider failure must never break analysis
            return {"provider": self.name, "claims": [], "error": str(exc)[:200]}
        return {"provider": self.name, "claims": validate_claims(raw, evidence_texts)}


def validate_claims(raw, evidence_texts: list[str]) -> list[dict]:
    """Keep only claims whose quote appears verbatim in the evidence (anti-fabrication)."""
    corpus = "\n".join(evidence_texts)
    items = raw if isinstance(raw, list) else raw.get("claims", []) if isinstance(raw, dict) else []
    out = []
    for c in items:
        if isinstance(c, dict) and isinstance(c.get("quote"), str) and len(c["quote"]) >= 8 and c["quote"] in corpus:
            out.append({"claim": str(c.get("claim", ""))[:300], "quote": c["quote"][:500]})
    return out


def get_provider(name: str) -> AIProvider:
    if name == "local_model":
        p = LocalModelProvider()
        return p if p.enabled else RuleBasedProvider()
    return RuleBasedProvider()
