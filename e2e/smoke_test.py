import sys
from playwright.sync_api import sync_playwright
errs = []
with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
    pg = b.new_page(viewport={"width": 1400, "height": 900})
    pg.on("console", lambda m: m.type == "error" and errs.append(m.text))
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.goto("http://localhost:5173/")
    pg.fill("input[autocomplete=username]", "admin@demo.local"); pg.fill("input[type=password]", "DemoPassword1!")
    pg.click("button"); pg.wait_for_selector("text=Welcome"); pg.wait_for_timeout(800)
    pg.screenshot(path="/tmp/e2e/dashboard.png", full_page=True)
    pg.click("text=Leads"); pg.wait_for_selector("text=Ravi Kumar"); pg.click("text=Ravi Kumar")
    pg.wait_for_selector("text=Profile")
    pg.click(".tabs >> text=Intelligence"); pg.click("text=Run analysis on complete history"); pg.wait_for_selector("text=Next Best Action")
    pg.wait_for_timeout(500); pg.screenshot(path="/tmp/e2e/intel.png", full_page=True)
    pg.click(".tabs >> text=Call Prep"); pg.wait_for_selector("text=Plan for this call"); pg.screenshot(path="/tmp/e2e/prep.png", full_page=True)
    for t in ["Timeline", "Conversations", "Follow-ups", "Commercials", "Evidence"]:
        pg.click(f".tabs >> text={t}"); pg.wait_for_timeout(400)
    for path, txt in [("/followups", "Adherence"), ("/risk", "Summary"), ("/reports", "Lead distribution"), ("/admin/data", "Upload report"),
                      ("/admin/users", "Add ISM"), ("/admin/catalog", "DS-PG"), ("/admin/settings", "Integrations"), ("/admin/audit", "Audit Log")]:
        pg.goto("http://localhost:5173" + path); pg.wait_for_selector(f"text={txt}", timeout=8000)
    pg.goto("http://localhost:5173/reports"); pg.wait_for_selector("text=ISM-wise visibility"); pg.screenshot(path="/tmp/e2e/reports.png", full_page=True)
    pg.goto("http://localhost:5173/admin/data"); pg.set_input_files("input[type=file]", "/tmp/e2e/r.csv"); pg.click("button:has-text('Upload')")
    pg.wait_for_selector("text=Column mapping"); pg.click("button:has-text('Preview')"); pg.wait_for_selector("text=Validation preview")
    pg.click("button:has-text('Import now')"); pg.wait_for_selector("text=Import result"); pg.screenshot(path="/tmp/e2e/import.png", full_page=True)
    # ISM isolation in UI
    pg.click("text=Sign out"); pg.fill("input[autocomplete=username]", "ben@demo.local"); pg.fill("input[type=password]", "DemoPassword1!"); pg.click("button")
    pg.wait_for_selector("text=Welcome"); pg.goto("http://localhost:5173/leads"); pg.wait_for_timeout(800)
    body = pg.inner_text("main")
    assert "Ravi Kumar" not in body and "John Mathew" in body, body[:500]
    assert "Data Control Centre" not in pg.inner_text("aside")
    b.close()
print("console errors:", errs)
sys.exit(1 if errs else 0)
