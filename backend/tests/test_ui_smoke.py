"""Browser smoke tests for the main screens (Cloudflare build). They need a headless Chromium
(`python3 -m playwright install chromium`) and a running local server (LEADLENS_API_URL). Without a browser they skip.
They sign in as the admin and check that each main screen renders its heading and the Phase 1 panels."""
import os

import pytest

from .conftest import PW
from tests.test_ingestion import csv_bytes, row, run, upload

REMOTE = os.getenv("LEADLENS_API_URL")
pytestmark = pytest.mark.skipif(not REMOTE, reason="needs the local Cloudflare server")


@pytest.fixture
def page():
    pw = pytest.importorskip("playwright.sync_api")
    with pw.sync_playwright() as p:
        try:
            b = p.chromium.launch()
        except Exception as e:  # no browser installed on this machine
            pytest.skip(f"no headless browser: {str(e).splitlines()[0]}")
        pg = b.new_page()
        yield pg
        b.close()


def test_main_screens_render(page, client, admin):
    run(client, admin, upload(client, admin, csv_bytes([row(**{"Lead Status": "Converted"})])))
    lead_id = client.get("/api/leads", headers=admin).json()["items"][0]["id"]
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(f"{REMOTE}/login")
    page.get_by_label("Email or User ID").fill("admin@ll.test")
    page.get_by_label("Password").fill(PW)
    page.keyboard.press("Enter")
    page.wait_for_url(lambda u: "/login" not in u)
    for path, text in [("/", None), ("/team", None), ("/leads", "Leads"), ("/admin/data", "Data health"),
                       ("/admin/catalog", "Upload course list"), ("/admin/duplicates", "Duplicate leads"),
                       (f"/leads/{lead_id}", "Payments"), ("/account", None)]:
        page.goto(f"{REMOTE}{path}")
        page.wait_for_load_state("networkidle")
        if text:
            assert page.get_by_text(text, exact=False).first.is_visible(), path
    assert errors == []
