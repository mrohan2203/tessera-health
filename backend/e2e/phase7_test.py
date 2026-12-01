"""Phase 7 in the browser, headless: registering a SMART app (two administrators), the staging ribbon,
and an appointment confirmed by text at the front desk. Needs the API, the app on :8765, a seeded DB."""
import os, json, time, hmac, hashlib, base64, struct, sys, subprocess
from playwright.sync_api import sync_playwright
BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CREDS = json.load(open(os.path.join(BACKEND, '.dev-credentials.json')))
URL = 'http://localhost:8765/?mode=live&api=http://localhost:8787'
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp'
ENV = dict(l.strip().split('=', 1) for l in open(os.path.join(BACKEND, '.env')) if '=' in l)
def sql(q): return subprocess.run(['/opt/homebrew/opt/postgresql@15/bin/psql', '-h', 'localhost', '-p', '54329', '-U', 'tessera_owner', 'tessera', '-qAtc', q], env={**os.environ, 'PGPASSWORD': ENV['OWNER_PASSWORD']}, check=True, capture_output=True, text=True).stdout.strip()
def totp(secret):
    s = secret + '=' * (-len(secret) % 8); key = base64.b32decode(s); c = struct.pack('>Q', int(time.time()) // 30)
    h = hmac.new(key, c, hashlib.sha1).digest(); o = h[-1] & 15
    return str((struct.unpack('>I', h[o:o+4])[0] & 0x7fffffff) % 1000000).zfill(6)
fails = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)
def signin(page, user):
    page.goto(URL); page.wait_for_selector('form[data-form="live-pw"]', timeout=8000)
    page.fill('#lg-user', user); page.fill('#lg-pass', CREDS[user]['password']); page.click('form[data-form="live-pw"] button[type=submit]')
    page.wait_for_selector('#lg-code', timeout=8000); page.fill('#lg-code', totp(CREDS[user]['totpSecret'])); page.click('form[data-form="live-mfa"] button[type=submit]')
    page.wait_for_selector('.shell', timeout=8000)
with sync_playwright() as pw:
    b = pw.chromium.launch(); errors = []
    def ctx():
        c = b.new_context(viewport={'width': 1280, 'height': 900}); p = c.new_page(); p.on('pageerror', lambda e: errors.append(str(e))); return p
    # register as Dana
    p = ctx(); signin(p, 'dana.admin'); p.goto(URL + '#interop'); p.wait_for_selector('[data-act="app-new"]')
    p.click('[data-act="app-new"]'); p.fill('#an', 'Diabetes coach'); p.select_option('#ak', 'patient')
    p.check('input[name="t-Observation"]'); p.check('input[name="t-MedicationRequest"]'); p.check('input[name="offline"]')
    p.fill('#ar', 'http://coach.example.com/cb'); p.click('.modal button[type=submit]'); p.wait_for_timeout(300)
    check('Not a valid return address' in p.inner_text('#toast'), 'a plain-http return address is refused in the form')
    p.fill('#ar', 'https://coach.example.com/cb'); p.screenshot(path=os.path.join(OUT, 'register-app.png')); p.click('.modal button[type=submit]')
    p.wait_for_selector('text=Diabetes coach', timeout=8000); p.wait_for_timeout(1500)
    row = p.locator('tr', has_text='Diabetes coach').inner_text()
    check('Another administrator approves' in row and 'May stay connected' in row, 'Dana cannot approve her own registration')
    stored = sql("select count(*) from app.ops where coll = 'interop' and key = 'apps'")
    check(stored == '1', 'the interop record is on the server')
    # approve as Leo
    p2 = ctx(); signin(p2, 'leo.admin'); p2.goto(URL + '#interop'); p2.wait_for_selector('text=Diabetes coach', timeout=8000)
    p2.locator('tr', has_text='Diabetes coach').locator('[data-act="app-ok"]').click(); p2.wait_for_timeout(1500)
    p2.goto(URL + '#interop'); p2.wait_for_selector('text=Diabetes coach', timeout=8000)
    check('Approved' in p2.locator('tr', has_text='Diabetes coach').inner_text(), 'a second administrator approves it, and it stays approved on reload')
    # staging ribbon (the API's answer replaced, as a staging server would give it)
    p3 = ctx()
    p3.route('**/api/auth/config', lambda r: r.fulfill(status=200, content_type='application/json', body=json.dumps({'oidc': False, 'issuer': None, 'deployment': 'staging'})))
    p3.goto(URL); p3.wait_for_selector('.env-ribbon', timeout=8000)
    check('synthetic patients only' in p3.inner_text('.env-ribbon'), 'staging shows its ribbon')
    p3.set_viewport_size({'width': 390, 'height': 844}); p3.wait_for_timeout(200); p3.screenshot(path=os.path.join(OUT, 'staging-mobile.png'))
    # confirmed by text, seen by the front desk
    p4 = ctx(); signin(p4, 'sofia.frontdesk')
    r = p4.evaluate("""() => fetch('http://localhost:8787/api/records', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', 'x-tessera': '1' },
      body: JSON.stringify({ writes: [{ coll: 'appts', key: 'K-E7', patient: 'P03', version: 0, body: { _k: 'K-E7', patient: 'P03', time: '17:15', reason: 'Follow-up visit', provider: 'U-2002', status: 'Scheduled' } }] }) }).then((r) => r.json())""")
    check(r['results'][0]['ok'], 'a scheduled visit was booked')
    sql("insert into app.appt_replies (patient_id, appt_key) values ('P03', 'K-E7') on conflict do nothing")
    p4.goto(URL); p4.wait_for_selector('.shell', timeout=8000); p4.wait_for_timeout(800)
    txt = p4.inner_text('.content')
    row = p4.locator('tr', has_text='17:15').inner_text() if p4.locator('tr', has_text='17:15').count() else ''
    check('Confirmed by text' in row, 'the front desk sees "Confirmed by text" on the scheduled visit')
    sql("update app.appt_replies set kind = 'cancel' where appt_key = 'K-E7'")
    p4.goto(URL); p4.wait_for_selector('.shell', timeout=8000); p4.wait_for_timeout(800)
    row = p4.locator('tr', has_text='17:15').inner_text() if p4.locator('tr', has_text='17:15').count() else ''
    check('Asked by text to cancel' in row and 'Confirmed by text' not in row, 'the front desk sees "Asked by text to cancel" instead')
    check('Connected to the Tessera service' in txt and 'until Phase 4' not in txt, 'the live banner no longer mentions Phase 4')
    check(not errors, 'no page errors: ' + '; '.join(errors[:3]))
    b.close()
print('ALL PASS' if not fails else f'{len(fails)} FAILED'); sys.exit(1 if fails else 0)
