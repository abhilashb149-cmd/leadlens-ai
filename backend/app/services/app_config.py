"""Admin-configurable rules with safe defaults."""
from copy import deepcopy

from sqlalchemy.orm import Session

from ..models import AppConfig

DEFAULTS: dict = {
    "salesforce_host": "simplilearn.lightning.force.com",
    "new_tat_minutes": 30,
    "tat_warning_minutes": 10,
    "atc_recovery_days": 3,
    "atc_max_attempts_per_day": 3,
    "atc_fatigue_attempts": 8,
    "ic_followup_sla_hours": 48,
    "oh_max_extensions": 2,
    "quote_stale_days": 14,
    "course_info_stale_days": 90,
    "data_stale_hours": 36,
    "high_value_threshold": {"INR": 50000, "USD": 600, "AED": 2200, "GBP": 500, "EUR": 550, "default": 600},
    "calling_hours": {
        "default": {"tz": "UTC", "start": "09:00", "end": "20:00", "days": [0, 1, 2, 3, 4, 5]},
        "india": {"tz": "Asia/Kolkata", "start": "09:00", "end": "21:00", "days": [0, 1, 2, 3, 4, 5, 6]},
        "united states": {"tz": "America/New_York", "start": "09:00", "end": "20:00", "days": [0, 1, 2, 3, 4, 5]},
        "united arab emirates": {"tz": "Asia/Dubai", "start": "09:00", "end": "21:00", "days": [0, 1, 2, 3, 4, 5, 6]},
        "united kingdom": {"tz": "Europe/London", "start": "09:00", "end": "20:00", "days": [0, 1, 2, 3, 4, 5]},
        "singapore": {"tz": "Asia/Singapore", "start": "09:00", "end": "21:00", "days": [0, 1, 2, 3, 4, 5]},
        "australia": {"tz": "Australia/Sydney", "start": "09:00", "end": "20:00", "days": [0, 1, 2, 3, 4]},
        "canada": {"tz": "America/Toronto", "start": "09:00", "end": "20:00", "days": [0, 1, 2, 3, 4, 5]},
    },
    "country_aliases": {"in": "india", "ind": "india", "us": "united states", "usa": "united states",
                        "uae": "united arab emirates", "ae": "united arab emirates", "uk": "united kingdom",
                        "gb": "united kingdom", "sg": "singapore", "au": "australia", "ca": "canada"},
    "report_timezone": "Asia/Kolkata",  # timezone of naive datetimes in Salesforce exports
    "date_order": "DMY",  # DMY or MDY for ambiguous dates like 03/04/2026
    "connected_min_seconds": 20,  # used only when a call has no explicit outcome
    "stage_value_map": {},  # extra Salesforce stage label -> LeadLens stage mappings
    "transcript_date_order": "MDY",  # Revenue.io exports use US dates
    "dialer_conversation_url": "https://analytics.revenue.io/conversations/{name}",  # link only; never fetched
    "ai_provider": "rule_based",  # rule_based | local_model (local only; no third-party AI without approval)
}


def get_config(db: Session) -> dict:
    cfg = deepcopy(DEFAULTS)
    for row in db.query(AppConfig).all():
        cfg[row.key] = row.value.get("v") if isinstance(row.value, dict) and "v" in row.value else row.value
    return cfg


def set_config(db: Session, key: str, value, user_id: int):
    if key not in DEFAULTS:
        raise KeyError(key)
    row = db.get(AppConfig, key)
    if row:
        row.value = {"v": value}
        row.updated_by_id = user_id
    else:
        db.add(AppConfig(key=key, value={"v": value}, updated_by_id=user_id))
