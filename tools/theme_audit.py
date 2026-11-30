"""Light/dark audit: opens every page for every demo account in both themes and measures text contrast
against the real background (WCAG 2.1: 4.5:1 for normal text, 3:1 for large or bold text). In dark mode it
also flags large light patches that would glare. Prints a summary grouped by element, worst first.
Needs the app served on :8765 and Playwright for Python. Usage: python3 -I tools/theme_audit.py [--mobile] [--json out.json]"""
import json, sys
from playwright.sync_api import sync_playwright

PROBE = r"""
(theme) => {
  const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const L = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const mix = (top, bot) => ({ r: top.r * top.a + bot.r * (1 - top.a), g: top.g * top.a + bot.g * (1 - top.a), b: top.b * top.a + bot.b * (1 - top.a), a: 1 });
  function bgOf(el) { // composite translucent layers; give up on images and gradients
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = parse(cs.backgroundColor); if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
      if (+cs.opacity < 1 && e !== el) return null;
    }
    let base = layers.length && layers[layers.length - 1].a >= 1 ? layers.pop() : parse(getComputedStyle(document.body).backgroundColor);
    while (layers.length) base = mix(layers.pop(), base);
    return base;
  }
  const sig = (e) => { const p = []; for (let x = e, i = 0; x && i < 3 && x !== document.body; x = x.parentElement, i++) p.unshift(x.tagName.toLowerCase() + (x.classList.length ? '.' + [...x.classList].slice(0, 2).join('.') : '')); return p.join(' > '); };
  const out = [];
  const walker = document.createTreeWalker(document.querySelector('#app'), NodeFilter.SHOW_TEXT);
  const seen = new Set();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.textContent.trim(); if (!t) continue;
    const el = n.parentElement; if (!el || seen.has(el)) continue; seen.add(el);
    const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
    if (el.closest('svg, canvas, .e-mosaic, [aria-hidden="true"], .viewer, .mon, .monwrap, .anat-stage')) continue;
    let fg = parse(cs.color); if (!fg) continue;
    if (cs.webkitTextFillColor && cs.webkitTextFillColor.includes('rgba(0, 0, 0, 0)')) continue; // gradient text
    const bg = bgOf(el); if (!bg) continue;
    if (fg.a < 1) fg = mix(fg, bg);
    let op = 1; for (let x = el; x; x = x.parentElement) op *= +getComputedStyle(x).opacity;
    if (op < 1) fg = mix({ ...fg, a: op }, bg);
    const l1 = L(fg), l2 = L(bg); const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const size = parseFloat(cs.fontSize), bold = +cs.fontWeight >= 700;
    const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
    if (ratio < need && !el.disabled && !el.closest('[disabled], .disabled')) out.push({ kind: 'contrast', sig: sig(el), text: t.slice(0, 40), ratio: Math.round(ratio * 100) / 100, need, fg: cs.color, bg: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})` });
  }
  if (theme === 'dark') for (const el of document.querySelectorAll('#app *')) {
    const r = el.getBoundingClientRect(); if (r.width * r.height < 6000) continue;
    if (el.closest('svg, canvas, .viewer, .e-mosaic')) continue;
    if (getComputedStyle(el).filter !== 'none') continue; // dimmed with a filter, which computed colours do not show
    const c = parse(getComputedStyle(el).backgroundColor); if (!c || c.a < 0.6) continue;
    if (L(c) > 0.45) out.push({ kind: 'glare', sig: sig(el), text: '', ratio: Math.round(L(c) * 100) / 100, need: 0.45, fg: '', bg: getComputedStyle(el).backgroundColor });
  }
  return out;
}
"""

def main():
    found = {}
    with sync_playwright() as pw:
        b = pw.chromium.launch()
        mobile = '--mobile' in sys.argv  # phone layout: bottom tabs, the More sheet, card tables
        p = b.new_page(**({'viewport': {'width': 390, 'height': 844}, 'is_mobile': True, 'has_touch': True, 'device_scale_factor': 3} if mobile else {'viewport': {'width': 1360, 'height': 900}}))
        p.goto('http://localhost:8765/'); p.evaluate('localStorage.clear(); sessionStorage.clear()'); p.goto('http://localhost:8765/?audit=1')
        p.wait_for_function('window.Tessera && Tessera.S')
        p.add_style_tag(content='*,*::before,*::after{transition:none!important;animation:none!important}')  # measure settled colours, not mid-fade
        users = p.evaluate("Tessera.S.users.filter(u => u.status === 'active').map(u => u.id)")
        pages = 0
        for uid in users:
            p.evaluate("(id) => { const so = document.querySelector('[data-act=signout]'); if (so) so.click(); Tessera.ACT.demo({ u: id }); Tessera.ACT['mfa-ok'](); }", uid)
            p.wait_for_timeout(150)
            routes = p.evaluate("Tessera.navFor(Tessera.me()).flatMap(s => s[1].map(i => i[0]))")
            role = p.evaluate('Tessera.me().role')
            if role in ('doctor', 'nurse'): routes += ['patient-' + p.evaluate("(Tessera.myPatients(Tessera.me())[0] || {}).id") + '-' + t for t in ['overview', 'vitals', 'careplan', 'meds', 'results', 'twin']]
            for r in routes:
                p.evaluate("(r) => { history.replaceState(null, '', '#' + r); Tessera.render(); }", r); p.wait_for_timeout(60)
                for theme in ('light', 'dark'):
                    p.evaluate("(t) => { document.documentElement.dataset.theme = t; }", theme); p.wait_for_timeout(30)
                    if mobile and r == 'home': p.evaluate("() => { const b = document.querySelector('[data-act=m-more]'); if (b) b.click(); }"); p.wait_for_timeout(120)
                    for x in p.evaluate(PROBE, theme):
                        k = (theme, x['kind'], x['sig'])
                        f = found.setdefault(k, {**x, 'theme': theme, 'pages': set(), 'worst': x['ratio']})
                        f['pages'].add(f"{role}:{r.split('-')[0]}"); f['worst'] = min(f['worst'], x['ratio']) if x['kind'] == 'contrast' else max(f['worst'], x['ratio'])
                    pages += 1
            p.evaluate("delete document.documentElement.dataset.theme")
        # the sign-in screens
        p.evaluate("document.querySelector('[data-act=signout]').click()"); p.wait_for_timeout(100)
        for theme in ('light', 'dark'):
            p.evaluate("(t) => { document.documentElement.dataset.theme = t; }", theme); p.wait_for_timeout(30)
            for x in p.evaluate(PROBE, theme):
                k = (theme, x['kind'], x['sig']); f = found.setdefault(k, {**x, 'theme': theme, 'pages': set(), 'worst': x['ratio']}); f['pages'].add('sign-in')
        b.close()
    rows = sorted(found.values(), key=lambda f: (f['theme'], f['kind'], f['worst'] if f['kind'] == 'contrast' else -f['worst']))
    print(f'{pages} page views checked · {len([r for r in rows if r["kind"] == "contrast"])} contrast issues · {len([r for r in rows if r["kind"] == "glare"])} glare issues')
    for f in rows:
        print(f"{f['theme']:5} {f['kind']:8} {f['worst']:>5} (need {f['need']}) {f['sig'][:90]:90} '{f['text'][:24]}' fg {f['fg']} bg {f['bg']} · {len(f['pages'])} pages e.g. {sorted(f['pages'])[0]}")
    if '--json' in sys.argv:
        json.dump([{**f, 'pages': sorted(f['pages'])} for f in rows], open(sys.argv[sys.argv.index('--json') + 1], 'w'), indent=1)
    sys.exit(1 if rows else 0)

if __name__ == '__main__':
    main()
