"""Runs the in-app suites (tessera/tests/usecases.js, tessera/tests/sweep.js) in a headless browser, so
nobody's own browser tab is touched. Needs the app served on :8765 and Playwright for Python.
Usage: python3 -I tools/run_tests.py usecases|sweep        python3 -I tools/run_tests.py probe "<js expression>"
Optional: --theme light|dark runs the suite with that theme forced."""
import sys, json
from playwright.sync_api import sync_playwright
BASE = "http://localhost:8765/"; WHICH = sys.argv[1]
theme = sys.argv[sys.argv.index('--theme') + 1] if '--theme' in sys.argv else None
with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
    p = b.new_page(viewport={"width": 1440, "height": 900}); errs = []
    p.on("pageerror", lambda e: errs.append(str(e) + " || " + (e.stack or "")[:600]))
    p.goto(BASE); p.evaluate("localStorage.clear(); sessionStorage.clear()")
    if theme: p.evaluate(f"localStorage.setItem('tessera-theme', '{theme}')")
    p.goto(BASE + "?r=t"); p.wait_for_timeout(1500)
    if WHICH == "probe":
        print(json.dumps(p.evaluate(sys.argv[2]), indent=1)[:4000])
    else:
        r = p.evaluate(f"import('/tests/{WHICH}.js?' + Date.now()).then(m => m.run())")
        print(json.dumps(r)[:3000])
    print("pageerrors", errs[:5]); b.close()
