"""Country-specific calling-hour checks (configurable by Admin)."""
from __future__ import annotations

from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo


def _rule(country: str | None, cfg: dict) -> tuple[str, dict]:
    hours = cfg["calling_hours"]
    key = (country or "").strip().lower()
    key = cfg.get("country_aliases", {}).get(key, key)
    if key in hours:
        return key, hours[key]
    return "default", hours["default"]


def calling_window(country: str | None, at: datetime, cfg: dict) -> dict:
    key, rule = _rule(country, cfg)
    tz = ZoneInfo(rule["tz"])
    local = at.astimezone(tz)
    start = time.fromisoformat(rule["start"])
    end = time.fromisoformat(rule["end"])
    days = set(rule.get("days", range(7)))
    inside = local.weekday() in days and start <= local.time() < end
    nxt = None
    if not inside:
        probe = local
        for _ in range(8):
            cand = probe.replace(hour=start.hour, minute=start.minute, second=0, microsecond=0)
            if cand > local and cand.weekday() in days:
                nxt = cand
                break
            probe = (probe + timedelta(days=1)).replace(hour=0, minute=0)
    return {"rule": key, "timezone": rule["tz"], "local_time": local.isoformat(), "within_hours": inside,
            "next_window_start": nxt.isoformat() if nxt else None,
            "assumed_default": key == "default"}
