"""Phase 6 in the browser, headless: the SMART consent screen (sign-in first, narrow, allow, token,
Connected apps, disconnect) and staff contact details. Needs the API, the app on :8765 and a seeded DB."""
import os, json, time, hmac, hashlib, base64, struct, secrets, urllib.request, urllib.parse, sys
from playwright.sync_api import sync_playwright
BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CREDS = json.load(open(os.path.join(BACKEND, '.dev-credentials.json')))
API = 'http://localhost:8787'; CB = 'http://localhost:9750/callback'
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp'
def totp(secret):
    s = secret + '=' * (-len(secret) % 8); key = base64.b32decode(s); c = struct.pack('>Q', int(time.time()) // 30)
    h = hmac.new(key, c, hashlib.sha1).digest(); o = h[-1] & 15
    return str((struct.unpack('>I', h[o:o+4])[0] & 0x7fffffff) % 1000000).zfill(6)
fails = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)
def login_here(page, user):
    page.wait_for_selector('form[data-form="live-pw"]', timeout=8000)
    page.fill('#lg-user', user); page.fill('#lg-pass', CREDS[user]['password']); page.click('form[data-form="live-pw"] button[type=submit]')
    page.wait_for_selector('#lg-code', timeout=8000); page.fill('#lg-code', totp(CREDS[user]['totpSecret'])); page.click('form[data-form="live-mfa"] button[type=submit]')
    page.wait_for_selector('.shell', timeout=8000)

verifier = secrets.token_urlsafe(32); challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b'=').decode()
state = secrets.token_hex(8)
q = urllib.parse.urlencode({'response_type': 'code', 'client_id': 'APP-2', 'redirect_uri': CB, 'scope': 'user/Observation.read user/Patient.read', 'state': state, 'aud': API + '/fhir/r4', 'code_challenge': challenge, 'code_challenge_method': 'S256'})
with sync_playwright() as pw:
    b = pw.chromium.launch(); ctx = b.new_context(viewport={'width': 1280, 'height': 900}); page = ctx.new_page()
    errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
    landed = {}
    page.route(CB + '*', lambda route: (landed.update(url=route.request.url), route.fulfill(status=200, body='app callback')))
    page.goto(f'{API}/api/smart/authorize?{q}')
    check('#consent-' in page.url, 'authorize sends the browser to the consent screen')
    login_here(page, 'elena.cardio')
    page.wait_for_selector('form[data-form="smart-decide"]', timeout=8000)
    check('#consent-' in page.url, 'after sign-in the user is back on the consent request, not the home page')
    text = page.inner_text('.content')
    check('Cardiac risk calculator wants to connect' in text and 'localhost:9750' in text, 'consent names the app and where it returns')
    check('lab results and vital signs for patients you are allowed to see' in text, 'scopes in plain language')
    page.set_viewport_size({'width': 390, 'height': 844}); page.wait_for_timeout(300)
    page.screenshot(path=os.path.join(OUT, 'consent-mobile.png'), full_page=True)
    page.set_viewport_size({'width': 1280, 'height': 900}); page.wait_for_selector('form[data-form="smart-decide"]')
    page.uncheck('input[value="user/Patient.read"]')
    page.click('button[value="approve"]')
    page.wait_for_url(CB + '*', timeout=8000)
    p = urllib.parse.parse_qs(urllib.parse.urlparse(landed.get('url', page.url)).query)
    check(p.get('state') == [state] and 'code' in p, 'allow returns to the app with the code and state')
    body = urllib.parse.urlencode({'grant_type': 'authorization_code', 'code': p['code'][0], 'redirect_uri': CB, 'client_id': 'APP-2', 'code_verifier': verifier}).encode()
    tok = json.load(urllib.request.urlopen(urllib.request.Request(API + '/api/smart/token', data=body, headers={'content-type': 'application/x-www-form-urlencoded'})))
    check(tok.get('scope') == 'user/Observation.read', 'the token carries only what was left ticked')
    page.goto(f'http://localhost:8765/?mode=live&api={API}#apps'); page.wait_for_selector('[data-act="grant-revoke"]', timeout=8000)
    check('Cardiac risk calculator' in page.inner_text('.content'), 'Connected apps lists the app')
    page.click('[data-act="grant-revoke"]'); page.wait_for_selector('text=Disconnected', timeout=8000)
    try: urllib.request.urlopen(urllib.request.Request(API + '/fhir/r4/Observation?patient=P01', headers={'authorization': 'Bearer ' + tok['access_token']})); check(False, 'token still works after disconnecting')
    except urllib.error.HTTPError as e: check(e.code == 401, 'disconnecting ends the token')
    # dark theme render of the consent screen (a fresh request)
    page.emulate_media(color_scheme='dark')
    page.goto(f'{API}/api/smart/authorize?{q.replace(state, secrets.token_hex(8))}'); page.wait_for_selector('form[data-form="smart-decide"]', timeout=8000)
    page.screenshot(path=os.path.join(OUT, 'consent-dark.png'), full_page=True)
    page.click('button[value="decline"]'); page.wait_for_url(CB + '*', timeout=8000)
    check('error=access_denied' in landed.get('url', ''), "Don't allow returns access_denied")
    # staff contact details
    ctx2 = b.new_context(); p2 = ctx2.new_page(); p2.on('pageerror', lambda e: errors.append(str(e)))
    p2.goto(f'http://localhost:8765/?mode=live&api={API}'); login_here(p2, 'dana.admin')
    p2.goto(f'http://localhost:8765/?mode=live&api={API}#users'); p2.wait_for_selector('[data-act="contact"]', timeout=8000)
    grace = [x for x in json.load(open(os.path.join(BACKEND, 'seed', 'initial-state.json')))['state']['users'] if x['username'] == 'grace.rn'][0]['id']
    p2.click(f'[data-act="contact"][data-u="{grace}"]'); p2.fill('#ce', 'grace.lee@example.org'); p2.fill('#cs', '+1 (415) 555-0177')
    p2.click('.modal button[type=submit]'); p2.wait_for_selector('#toast:not([hidden])', timeout=8000)
    check('Contact details saved' in p2.inner_text('#toast'), 'administrator saves contact details')
    check('grace.lee@example.org' in p2.inner_text('.content'), 'the users list shows them')
    p2.click(f'[data-act="contact"][data-u="{grace}"]'); p2.fill('#cs', '4155550177'); p2.click('.modal button[type=submit]')
    p2.wait_for_timeout(400); check('international form' in p2.inner_text('#toast'), 'a number without +country code is refused')
    check(not errors, 'no page errors: ' + '; '.join(errors[:3]))
    b.close()
print('ALL PASS' if not fails else f'{len(fails)} FAILED')
sys.exit(1 if fails else 0)
