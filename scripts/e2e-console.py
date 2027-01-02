"""E2E: urletc console. Mount, launcher (hover/grid/reorder), generators,
TTS, collapsible cards + sidebar groups, feed deletion (mouse plus real taps in a touch
context), the visual-viewport keyboard inset, code chip, theme, connect modal,
every text tool driven with real input, and the service worker precache install."""
import base64
import datetime
import glob
import hashlib
import http.server
import io
import json
import math
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from e2e_fake_relays import FakeLogRelays, log_relay_urls  # noqa: E402

# Overridable so the suite isn't pinned to one host/path (see scripts/e2e.sh, CI).
BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
SNAP = os.environ.get('E2E_SNAP', '/tmp')
passed, failed = [], []


def check(name, cond, extra=''):
    (passed if cond else failed).append(f'{name}{": " + extra if extra and not cond else ""}')
    print(('PASS' if cond else 'FAIL'), name, extra if not cond else '')


# Unique code room per run. A fixed literal lets a concurrent run of this suite, or a
# stray tab on the same network, join the same room; the "0 peers" assertions then see
# real peers and fail intermittently. Section 2b closes the other half of that hole.
OWN_CODE = 'e2e' + os.urandom(3).hex()
# The code typed into the composer in 13j: eight characters of the generated-code alphabet
# with a digit, the only shape the composer auto-joins. Random for the same reason as
# OWN_CODE. CI runs each push to main in parallel, and with a fixed literal every
# concurrent run met in one room, where one run's camera arrived as a tile in another
# run's page. The alphabet is parsed from discovery.ts so the two cannot drift apart.
CODE_ALPHABET = re.search(r"const CODE_ALPHABET = '([a-z0-9]+)'", io.open(
    os.path.join(os.path.dirname(__file__), '..', 'src', 'p2p', 'discovery.ts'), encoding='utf-8').read()).group(1)
TYPED_CODE = 'q7' + ''.join(CODE_ALPHABET[b % len(CODE_ALPHABET)] for b in os.urandom(6))


def repo_text(*parts):
    return io.open(os.path.join(os.path.dirname(__file__), '..', *parts), encoding='utf-8').read()


# The pinned OCR language files and Whisper files, read where the suite checks digests.
TESS_SHIM = repo_text('public', 'tesseract', 'worker-tt.js')
STT_ASSETS = repo_text('src', 'workers', 'stt-assets.ts')


def tool_ids():
    """Every registered tool id, parsed from src/tools/index.ts.

    Parsed rather than hardcoded so a newly registered tool is covered automatically. A
    hardcoded list drifts and quietly drops tools out of the suite.
    """
    src = io.open(os.path.join(os.path.dirname(__file__), '..', 'src', 'tools', 'index.ts'), encoding='utf-8').read()
    ids = re.findall(r"^\s*id: '([a-z0-9-]+)',", src, re.M)
    assert len(ids) >= 15, f'expected the full tool registry, parsed only {ids}'
    return ids


def tool_id_for(module):
    """The registered id of the tool whose `load:` imports `module`.

    Resolved from source because ids get renamed: a stale literal would leave the tool
    untested while the run still passed.
    """
    src = io.open(os.path.join(os.path.dirname(__file__), '..', 'src', 'tools', 'index.ts'), encoding='utf-8').read()
    for block in re.findall(r'registry\.register\(\{(.*?)\n  \}\)', src, re.S):
        if f"import('./{module}')" in block:
            m = re.search(r"id: '([a-z0-9-]+)'", block)
            if m:
                return m.group(1)
    raise AssertionError(f'no registered tool loads ./{module}')


# Third-party relays flap, so a handful of lines is tolerated. Above this the relay list
# itself is at fault: a set that refuses announces logged around 80 lines in 60s, one per
# refused announce, with discovery dead the whole time.
RELAY_NOISE_BUDGET = 12


def relay_hosts():
    """Relay hosts the app dials, parsed from src/p2p/session.ts.

    Parsed from source for the same reason as tool_ids(): a hardcoded copy drifts away
    from the list it is meant to guard.
    """
    src = io.open(os.path.join(os.path.dirname(__file__), '..', 'src', 'p2p', 'session.ts'), encoding='utf-8').read()
    decl = re.search(r'const NOSTR_RELAYS = \[(.*?)\]', src, re.S)
    assert decl, 'could not find NOSTR_RELAYS in src/p2p/session.ts'
    hosts = re.findall(r"wss://([^'\"\s]+)", decl.group(1))
    assert hosts, 'parsed no relay hosts from NOSTR_RELAYS'
    return hosts


def presence_invite_offers():
    """How many times an unanswered "?p=1" invite is re-offered, parsed from console.ts.

    Parsed rather than hardcoded so raising or lowering the cap moves this assertion with
    it instead of leaving a stale number that no longer describes the policy.
    """
    src = io.open(os.path.join(os.path.dirname(__file__), '..', 'src', 'shell', 'console.ts'), encoding='utf-8').read()
    m = re.search(r'const PRESENCE_INVITE_OFFERS = (\d+)', src)
    assert m, 'could not find PRESENCE_INVITE_OFFERS in src/shell/console.ts'
    return int(m.group(1))


def nickname_lists():
    """The adjective and noun lists a default device name is drawn from, parsed from
    src/core/nickname.ts.

    Parsed rather than hardcoded for the same reason as tool_ids(): a second copy of the
    lists here would drift, and these assertions would stop describing the scheme that
    actually ships.
    """
    src = io.open(os.path.join(os.path.dirname(__file__), '..', 'src', 'core', 'nickname.ts'), encoding='utf-8').read()
    lists = []
    for const in ('ADJECTIVES', 'NOUNS'):
        m = re.search(r'const ' + const + r' = \[(.*?)\n\]', src, re.S)
        assert m, f'could not find {const} in src/core/nickname.ts'
        words = re.findall(r"'([a-z]+)'", m.group(1))
        assert len(words) >= 16, f'{const} parsed as {words}'
        lists.append(words)
    return lists


# Page visibility, driven from the page. Headless Chromium reports every tab as visible:
# bring_to_front() changes nothing there and Emulation.setPageVisibilityOverride is gone
# from the protocol, so there is no way to make the browser itself background a tab. What
# is replaced here is exactly what the app reads (document.visibilityState) and what it
# listens for (visibilitychange), so the shipped code path is the one exercised; the only
# thing outside this harness is the browser's own decision to call a tab hidden.
VISIBILITY = """
  let hiddenNow = false
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (hiddenNow ? 'hidden' : 'visible') })
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => hiddenNow })
  window.__background = (on) => { hiddenNow = !!on; document.dispatchEvent(new Event('visibilitychange')) }
"""


def title_count(pg):
    """Events the title is reporting, 0 when it carries no mark. Reads the count out of
    the "(N) name" prefix, so it also asserts the mark is a prefix: a suffix would be the
    first thing a tab strip clips."""
    m = re.match(r'^\((\d+)\+?\) ', pg.title())
    return int(m.group(1)) if m else 0


def icon_href(pg):
    return pg.evaluate("() => document.querySelector('link[rel=icon]').getAttribute('href')")


# A real rendered-text PNG pasted as a file. A stub with only a valid PNG signature
# fails in libpng before OCR runs, so it cannot tell a working pipeline from a dead one.
# Shared by the proactive-OCR block and the clipboard block so both drive the same
# known-readable image.
PASTE_IMAGE_JS = '''async () => {
  const c = document.createElement('canvas'); c.width = 520; c.height = 140
  const g = c.getContext('2d')
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height)
  g.fillStyle = '#000'; g.font = 'bold 76px Georgia, serif'; g.textBaseline = 'middle'
  g.fillText('Hello urletc', 18, 74)
  const blob = await new Promise(r => c.toBlob(r, 'image/png'))
  const dt = new DataTransfer()
  dt.items.add(new File([blob], 'shot.png', { type: 'image/png' }))
  document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
}'''


def ocr_settle(page, pre, tries=45):
    """The recognised text once it stops being a progress line.

    The same <pre> carries progress ("Reading...", "Recognizing... 62%") before the
    result, so waiting for non-empty text captures a progress string. Fetching language
    data is slower against a live deployment than a local preview, hence the budget.
    """
    t = ''
    for _ in range(tries):
        page.wait_for_timeout(1000)
        t = (pre.inner_text() or '').strip()
        if t and '%' not in t and not t.lower().startswith(('reading', 'recognizing', 'loading', 'initial')):
            return t
    return t


def send_picture(pg, path):
    """Picks a picture and sends it from the message box."""
    pg.locator('input[type=file][accept="image/*"]').set_input_files(path)
    pg.locator('.composer .tray-item').wait_for(timeout=20000)
    pg.locator('.composer textarea').press('Enter')


def cpf_valid(s):
    d = [int(c) for c in re.sub(r'\D', '', s)]
    if len(d) != 11:
        return False
    for r in (9, 10):
        sm = sum(v * (r + 1 - i) for i, v in enumerate(d[:r]))
        dv = (sm * 10) % 11
        if (0 if dv == 10 else dv) != d[r]:
            return False
    return True


def persisted(ctx, fn, tries=6, seconds=3):
    """True once a fresh tab of `ctx` sees fn(page) hold. A setting repaints at once and
    its encrypted-store write follows, and a navigation in that window aborts the write, so
    a check that reloads right after a change first waits for the write this way."""
    for _ in range(tries):
        q = ctx.new_page()
        try:
            q.goto(BASE)
            q.wait_for_selector('.composer', timeout=30000)
            if poll_page(q, lambda: fn(q), seconds):
                return True
        finally:
            q.close()
    return False


def poll_page(pg, fn, seconds, step=0.25):
    """fn() once it is truthy, else None after `seconds`, waiting on `pg` between tries."""
    for _ in range(int(seconds / step)):
        v = fn()
        if v:
            return v
        pg.wait_for_timeout(int(step * 1000))
    return None


def row_states(pg, rows='.peer'):
    """What each row of the people list says of its peer, by the label of its dot: a word stands
    under a name only when something is off."""
    return pg.locator(f'{rows} > .dot').evaluate_all("(dots) => dots.map((d) => d.getAttribute('aria-label'))")


def clip_after(pg, want, seconds=5):
    """The clipboard text once it equals `want` (or satisfies it, when `want` is a
    predicate), else the last read after `seconds`. Copy handlers call writeText without
    awaiting it, so one read straight after the click can still see the previous text."""
    ok = want if callable(want) else (lambda t: t == want)
    t = ''
    for _ in range(int(seconds / 0.25)):
        t = pg.evaluate('navigator.clipboard.readText()')
        if ok(t):
            return t
        pg.wait_for_timeout(250)
    return t


# Markets and Weather call third-party APIs, and the suite never does: every context that can
# open either tool answers these hosts with deterministic JSON shaped like the real
# responses (measured from a browser). The payloads carry what a hostile or drifting API
# might: an `image` URL that must never be rendered, markup in a coin name, a quote the
# Frankfurter stub omits (TRY) and a coin the Coinbase stub omits (TRX).
MK_USD_PER = {'USD': 1.0, 'EUR': 1.0812, 'GBP': 1.2705, 'JPY': 0.006712, 'CNY': 0.1381, 'BRL': 0.1689, 'CAD': 0.7302,
              'AUD': 0.6598, 'CHF': 1.1324, 'INR': 0.01198, 'MXN': 0.0587, 'KRW': 0.000731, 'HKD': 0.1281,
              'SGD': 0.7443, 'SEK': 0.0957, 'NOK': 0.0931, 'ZAR': 0.0551, 'TRY': 0.0293}
MK_COINS = {'bitcoin': ('BTC', 60815.12, 1.23), 'ethereum': ('ETH', 3012.45, -0.87), 'tether': ('USDT', 1.0002, 0.01),
            'binancecoin': ('BNB', 589.3, 0.42), 'solana': ('SOL', 142.37, 3.18), 'ripple': ('XRP', 0.5213, -1.94),
            'usd-coin': ('USDC', 0.9999, 0.0), 'dogecoin': ('DOGE', 0.1834, 5.6), 'cardano': ('ADA', 0.4521, -2.3),
            'tron': ('TRX', 0.1203, 0.8), 'toncoin': ('TON', 5.43, -0.4), 'chainlink': ('LINK', 14.21, 2.05),
            'avalanche-2': ('AVAX', 27.85, -3.4), 'shiba-inu': ('SHIB', 0.00001734, 1.1), 'litecoin': ('LTC', 72.4, -0.15)}
MK_HOSTS = ('api.coingecko.com', 'api.coinbase.com', 'api.frankfurter.dev', 'cdn.jsdelivr.net/npm/@fawazahmed0')
WX_HOSTS = ('api.open-meteo.com', 'geocoding-api.open-meteo.com')


def stub_json(route, body, status=200):
    route.fulfill(status=status, body=json.dumps(body), content_type='application/json',
                  headers={'access-control-allow-origin': '*'})


def new_hold():
    """A one-shot gate for route_markets/route_weather: set hold['when'] to a URL predicate
    and the first matching request is parked, unanswered, until release_hold()."""
    return {'when': None, 'routes': [], 'answer': None}


def release_hold(hold):
    for r in hold['routes']:
        try:
            hold['answer'](r)
        except Exception:
            pass  # the page gave up on it (its own 10 s timeout), which is fine here
    hold['routes'].clear()


def stub_routes(context, log, patterns, answer, hold):
    def handle(route):
        log.append(route.request.url)
        if hold is not None and hold['when'] and hold['when'](route.request.url):
            hold['when'] = None
            hold['routes'].append(route)
            return
        answer(route)

    if hold is not None:
        hold['answer'] = answer
    for pat in patterns:
        context.route(pat, handle)


def route_markets(context, log, gecko=lambda: 200, frank=lambda: 200, hold=None, tweak=None):
    """Answer the four price hosts. `gecko` and `frank` give CoinGecko's and Frankfurter's
    status per call, for the fallbacks; `tweak(url, body)` edits a 200 body, for hostile
    values; `hold` (new_hold()) parks one request."""
    from urllib.parse import urlparse, parse_qs

    def answer(route):
        url = route.request.url

        def reply(route, body, status=200):
            stub_json(route, tweak(url, body) if status == 200 and tweak else body, status)
        u = urlparse(url)
        qs = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.hostname == 'api.coingecko.com':
            st = gecko()
            if st != 200:
                return reply(route, {'status': {'error_code': st}}, st)
            q = (qs.get('vs_currency') or qs.get('vs_currencies') or 'usd').upper()
            per = MK_USD_PER.get(q, 1.0)
            ids = [i for i in (qs.get('ids') or '').split(',') if i in MK_COINS]
            if u.path.endswith('/coins/markets'):
                rows = []
                for i in ids:
                    sym, usd, chg = MK_COINS[i]
                    p = usd / per
                    spark = [p * (1 + 0.03 * math.sin(k / 9.0 + len(i)) - chg / 100 * (167 - k) / 167) for k in range(168)]
                    rows.append({'id': i, 'symbol': sym.lower(), 'name': '<img src=x onerror=alert(1)>' + i,
                                 'image': 'https://example.invalid/logo.png', 'current_price': p,
                                 'price_change_percentage_24h_in_currency': chg, 'price_change_percentage_7d_in_currency': chg * 2,
                                 'last_updated': '2026-11-22T12:00:00.000Z', 'sparkline_in_7d': {'price': spark}})
                return reply(route, rows)
            return reply(route, {i: {q.lower(): MK_COINS[i][1] / per, q.lower() + '_24h_change': MK_COINS[i][2],
                                         'last_updated_at': 1795400000} for i in ids})
        if u.hostname == 'api.coinbase.com':
            q = (qs.get('currency') or 'USD').upper()
            per = MK_USD_PER.get(q, 1.0)
            return reply(route, {'data': {'currency': q, 'rates': {sym: repr(per / usd) for sym, usd, _ in MK_COINS.values() if sym != 'TRX'}}})
        if u.hostname == 'api.frankfurter.dev':
            st = frank()
            if st != 200:
                return reply(route, {'message': 'stub'}, st)
            base = (qs.get('base') or 'EUR').upper()
            quotes = [c for c in (qs.get('quotes') or '').split(',') if c in MK_USD_PER and c != 'TRY']
            days = ['2026-11-%02d' % d for d in range(2, 23)] if 'from' in qs else ['2026-11-22']
            return reply(route, [{'date': d, 'base': base, 'quote': c,
                                      'rate': round(MK_USD_PER[base] / MK_USD_PER[c] * (1 + 0.004 * math.sin(n / 2.0 + len(c))), 6)}
                                     for n, d in enumerate(days) for c in quotes])
        if u.hostname == 'cdn.jsdelivr.net':
            base = re.search(r'/currencies/([a-z]+)\.min\.json$', u.path)
            b = (base.group(1) if base else 'usd').upper()
            return reply(route, {'date': '2026-11-22', b.lower(): {c.lower(): MK_USD_PER[b] / v for c, v in MK_USD_PER.items()}})
        return route.continue_()

    stub_routes(context, log, ('https://api.coingecko.com/**', 'https://api.coinbase.com/**', 'https://api.frankfurter.dev/**',
                               'https://cdn.jsdelivr.net/npm/@fawazahmed0/**'), answer, hold)


WX_PLACES = [
    {'id': 2267057, 'name': 'Lisbon', 'latitude': 38.716672, 'longitude': -9.133336, 'country': 'Portugal', 'admin1': 'Lisbon'},
    {'id': 2643743, 'name': 'London', 'latitude': 51.508530, 'longitude': -0.125740, 'country': 'United Kingdom', 'admin1': 'England'},
    {'id': 4517009, 'name': 'London', 'latitude': 39.886450, 'longitude': -83.448250, 'country': 'United States', 'admin1': 'Ohio'},
]


def wx_forecast(lat, lon):
    """A forecast whose hours start at today's UTC midnight, with utc_offset 0, so "now" is always inside it."""
    import datetime
    now = datetime.datetime.now(datetime.timezone.utc)
    day0 = datetime.datetime(now.year, now.month, now.day)
    hours = [day0 + datetime.timedelta(hours=h) for h in range(168)]
    days = [(day0 + datetime.timedelta(days=d)).date().isoformat() for d in range(7)]
    codes = [0, 1, 2, 3, 61, 80, 2, 1]
    return {
        'latitude': lat, 'longitude': lon, 'utc_offset_seconds': 0, 'timezone': 'GMT',
        'current': {'time': now.strftime('%Y-%m-%dT%H:00'), 'interval': 900, 'temperature_2m': 21.4, 'apparent_temperature': 22.9,
                    'relative_humidity_2m': 64, 'precipitation': 0.2, 'weather_code': 2, 'wind_speed_10m': 14.4,
                    'wind_direction_10m': 225, 'is_day': 1},
        'hourly': {'time': [h.strftime('%Y-%m-%dT%H:%M') for h in hours],
                   'temperature_2m': [round(16 + 6 * math.sin((h.hour - 9) / 24 * 2 * math.pi), 1) for h in hours],
                   'precipitation_probability': [(i * 7) % 90 for i in range(168)],
                   'weather_code': [codes[(i // 3) % len(codes)] for i in range(168)]},
        'daily': {'time': days, 'weather_code': [2, 61, 3, 0, 95, 71, 45],
                  'temperature_2m_max': [24.1, 19.5, 21.0, 26.3, 22.8, 9.4, 17.2],
                  'temperature_2m_min': [14.2, 12.8, 13.1, 15.9, 16.0, 1.5, 9.8],
                  'precipitation_probability_max': [10, 80, 35, 0, 65, 90, 20],
                  'sunrise': [d + 'T07:12' for d in days], 'sunset': [d + 'T17:31' for d in days]},
    }


def route_weather(context, log, hold=None):
    """Answer Open-Meteo's forecast and geocoding hosts; `hold` (new_hold()) parks one request."""
    from urllib.parse import urlparse, parse_qs

    def answer(route):
        url = route.request.url
        u = urlparse(url)
        qs = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.hostname == 'geocoding-api.open-meteo.com':
            name = (qs.get('name') or '').lower()
            hits = [p for p in WX_PLACES if name and name[:3] in p['name'].lower()]
            return stub_json(route, {'results': hits, 'generationtime_ms': 0.2} if hits else {'generationtime_ms': 0.1})
        return stub_json(route, wx_forecast(float(qs.get('latitude', 0)), float(qs.get('longitude', 0))))

    stub_routes(context, log, ('https://api.open-meteo.com/**', 'https://geocoding-api.open-meteo.com/**'), answer, hold)


with sync_playwright() as p:
    # Fake mic/cam so getUserMedia flows (captions offer, device check) run headless.
    browser = p.chromium.launch(headless=True, args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'])
    ctx = browser.new_context(permissions=['clipboard-read', 'clipboard-write', 'microphone', 'camera'])
    # The mount loop below opens Markets and Weather in this context too, so their hosts get
    # the same stubs as the driven sections.
    route_markets(ctx, [])
    route_weather(ctx, [])
    page = ctx.new_page()
    logs = []
    page.on('console', lambda m: logs.append(f'{m.type}: {m.text}'))
    page.on('pageerror', lambda e: logs.append(f'pageerror: {e}'))
    page.on('dialog', lambda d: d.accept())

    page.goto(BASE)
    page.wait_for_selector('.composer', timeout=20000)
    page.wait_for_timeout(1500)

    # --- 1. mount / shell ---
    # inner_text() returns rendered text, so it reflects text-transform. Assert the DOM
    # text and the presentation separately rather than coupling them.
    check('brand mounted', page.locator('.topbar .brand').text_content() == 'urletc')
    check('brand uses the tracked uppercase treatment',
          page.eval_on_selector('.topbar .brand',
                                "e => getComputedStyle(e).textTransform") == 'uppercase')
    check('composer visible', page.locator('.composer textarea').is_visible())
    # Sized while still detached, the textarea loaded 11px tall with its placeholder cut.
    check('the message box loads tall enough to read its placeholder',
          page.evaluate("document.querySelector('.composer textarea').getBoundingClientRect().height") >= 28,
          str(page.evaluate("document.querySelector('.composer textarea').getBoundingClientRect().height")))
    check('the start screen shows', page.locator('.feed .empty').is_visible())
    # The CSP sets require-trusted-types-for 'script', which makes the Worker constructor
    # a TrustedScriptURL sink. With no default policy installed every worker throws, and
    # OCR, speech to text, live captions and the regex engine all die while the rest of
    # the UI keeps rendering. Assert the mechanism, not the rendering.
    check('Trusted Types default policy installed',
          page.evaluate('!!(window.trustedTypes && window.trustedTypes.defaultPolicy)'))
    check('same-origin module Worker can be constructed',
          page.evaluate("() => { try { new Worker(new URL('/assets/nope.js', location.origin), {type:'module'}).terminate(); return true } catch (e) { return String(e.message) } }") is True)
    check('blob Worker can be constructed (tesseract builds these)',
          page.evaluate("() => { try { const u = URL.createObjectURL(new Blob(['self.close()'],{type:'text/javascript'})); new Worker(u).terminate(); return true } catch (e) { return String(e.message) } }") is True)
    cb = page.locator('.composer').bounding_box()
    vp = page.viewport_size
    check('composer inside viewport', cb and cb['y'] + cb['height'] <= vp['height'] + 1)
    check('no page errors on boot', not any('pageerror' in l for l in logs), '; '.join(l for l in logs if 'pageerror' in l)[:300])

    # The message box's clear control takes two presses, like each card's delete: it sits beside
    # buttons pressed all the time, and one stray tap emptied the feed for good.
    clr_ctx = browser.new_context()
    clr = clr_ctx.new_page()
    clr.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    clr.wait_for_selector('.composer', timeout=20000)
    clr.wait_for_timeout(800)
    clr_n = clr.locator('.feed .feed-item').count()
    clr_btn = clr.locator('.composer button.clear-feed')
    clr_btn.click()
    check('one press on the clear button arms it and keeps the feed',
          clr.locator('.feed .feed-item').count() == clr_n and clr_n > 0
          and clr_btn.get_attribute('aria-label') == 'Press again to clear everything in the feed', f'{clr_n} items')
    clr_btn.click()
    check('the second press clears the feed', bool(poll_page(clr, lambda: clr.locator('.feed .feed-item').count() == 0, 3)))
    check('and with nothing to clear the button is gone', bool(poll_page(clr, lambda: not clr_btn.is_visible(), 3)))
    clr_ctx.close()

    # --- 2. tooltips ---
    titles = page.eval_on_selector_all('.composer .bar button', 'els => els.map(e => e.title)')
    check('composer buttons have tooltips', all(t for t in titles), str(titles))

    # --- 2b. hermetic runs: another urletc behind this public IP (a stray tab, another
    # checkout) connects over Nearby and turns the "0 peers" queue tests into real sends.
    # Switch Nearby off through its own control. ---
    page.evaluate("location.hash = '#/t/settings'")
    stn = page.locator('details.card').last
    nbl = stn.locator('label', has_text='Nearby discovery')
    # Settings appends its controls only after six store reads, on a chunk loaded cold here.
    try:
        nbl.first.wait_for(state='attached', timeout=10000)
    except Exception:
        pass
    nb_present = nbl.count() == 1
    check('settings: nearby toggle present', nb_present)
    if nb_present:
        nbx = nbl.locator('input[type=checkbox]')
        check('settings: nearby on by default', nbx.is_checked())
        nbx.uncheck()
        page.wait_for_timeout(600)
    page.evaluate("location.hash = ''")
    page.wait_for_timeout(400)

    # --- 3. code chip (auto join-code) ---
    try:
        page.wait_for_selector('button.code-chip:not(.hidden)', timeout=15000)
        code_text = page.locator('button.code-chip').inner_text().strip()
        check('code chip shows auto-generated code', re.fullmatch(r'[2-9A-Z]{8}', code_text) is not None, code_text)
        page.locator('button.code-chip').click()
        clip = clip_after(page, lambda t: t.upper() == code_text)
        check('code chip click copies code', clip.upper() == code_text, clip)
    except Exception as e:
        check('code chip shows auto-generated code', False, str(e)[:200])

    # --- 4. theme, driven from Settings ---
    # Settings is the only theme entry point now, so drive that control. Assert on the
    # painted background rather than the data-theme attribute, and assert the choice
    # survives a reload; a rendered <select> proves neither.
    check('topbar no longer carries a theme button',
          page.locator('.topbar button[title*="black and white"]').count() == 0)
    body_dark = page.eval_on_selector('body', 'e => getComputedStyle(e).backgroundColor')
    page.evaluate("location.hash = '#/t/settings'")
    page.wait_for_timeout(800)
    thsel = page.locator('details.card').last.locator('select.theme-select')
    check('settings: theme control present', thsel.count() == 1, f'{thsel.count()} matches')
    check('settings: theme control opens on the theme in force', thsel.input_value() == 'dark', thsel.input_value())
    thsel.select_option('light')
    page.wait_for_timeout(300)
    body_light = page.eval_on_selector('body', 'e => getComputedStyle(e).backgroundColor')
    check('theme switches to light from Settings', page.evaluate('document.documentElement.dataset.theme') == 'light')
    check('the light theme is actually painted', body_light != body_dark, f'dark={body_dark} light={body_light}')
    check('the light choice is persisted', page.evaluate("localStorage.getItem('wt-theme')") == 'light')
    page.evaluate("location.hash = ''")
    page.wait_for_timeout(300)
    # Boot opens the Clipboard tool card when the permission is granted and the clipboard
    # holds something, and this context copied to it two blocks ago. Blank it so a reload
    # here is testing what this block is about.
    page.evaluate("() => navigator.clipboard.writeText(' ')")
    page.reload()
    page.wait_for_selector('.composer', timeout=20000)
    page.wait_for_timeout(800)
    check('the light theme survives a reload',
          page.evaluate('document.documentElement.dataset.theme') == 'light'
          and page.eval_on_selector('body', 'e => getComputedStyle(e).backgroundColor') == body_light)
    page.evaluate("location.hash = '#/t/settings'")
    page.wait_for_timeout(800)
    thsel2 = page.locator('details.card').last.locator('select.theme-select')
    check('settings reopens showing the theme in force', thsel2.input_value() == 'light', thsel2.input_value())
    thsel2.select_option('dark')
    page.wait_for_timeout(300)
    check('theme switches back to dark from Settings',
          page.evaluate('document.documentElement.dataset.theme') == 'dark'
          and page.eval_on_selector('body', 'e => getComputedStyle(e).backgroundColor') == body_dark)
    page.evaluate("location.hash = ''")
    page.wait_for_timeout(300)

    # --- 5. tool launcher: hover to open, grid, no scroll ---
    tools_btn = page.locator('.topbar button', has_text='Tools')
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    n_tools = page.locator('.menu.tool-grid button.tool-open').count()
    check('launcher opens on hover', n_tools >= 15, f'{n_tools} tools')
    LISTED = "() => [...document.querySelectorAll('.menu.tool-grid .tool-open')].map((b) => b.dataset.tool)"
    short = page.evaluate(LISTED)
    check('the launcher leaves out the tools for particular work',
          {'clipboard', 'board', 'settings'} <= set(short) and not {'base64', 'hash', 'ocr', 'generators', 'workshop', 'ask-ai', 'shells'} & set(short), str(short))
    page.locator('.menu.tool-grid .tool-more').click()
    every = page.evaluate(LISTED)
    check('and one press lists them too, with the focus left on it',
          {'base64', 'hash', 'ocr', 'generators', 'workshop', 'ask-ai', 'shells'} <= set(every) and set(short) < set(every)
          and page.evaluate("document.activeElement.className").find('tool-more') >= 0, f'{len(short)} -> {len(every)}')
    no_scroll = page.eval_on_selector('.menu.tool-grid', 'e => e.scrollHeight <= e.clientHeight + 1')
    check('launcher not scrollable', no_scroll)
    first_before = page.locator('.menu.tool-grid button.tool-open').first.inner_text()
    page.screenshot(path=f'{SNAP}/e2e-launcher.png')

    # --- 6. drag-to-reorder persists ---
    # Share screen leads the list and is not a tool, so it takes no part in the order.
    DRAGGABLE = '.menu.tool-grid button.tool-open[draggable="true"]'
    first_before = page.locator(DRAGGABLE).first.inner_text()
    src = page.locator(DRAGGABLE).nth(2)
    dst = page.locator(DRAGGABLE).nth(0)
    moved_name = src.inner_text()
    src.drag_to(dst)
    page.wait_for_timeout(400)
    first_after = page.locator(DRAGGABLE).first.inner_text()
    check('drag reorders tool list', first_after == moved_name and first_after != first_before, f'{first_before!r} -> {first_after!r}')
    page.keyboard.press('Escape')
    page.mouse.click(400, 300)  # close launcher
    page.wait_for_timeout(300)
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    check('reorder persists on reopen', page.locator(DRAGGABLE).first.inner_text() == moved_name)
    slow = page.locator(DRAGGABLE).nth(3).inner_text()
    spot = lambda n: (lambda b: (b['x'] + b['width'] / 2, b['y'] + b['height'] / 2))(page.locator(DRAGGABLE).nth(n).bounding_box())
    page.mouse.move(*spot(3))
    page.mouse.down()
    page.mouse.move(*spot(2), steps=4)
    page.wait_for_timeout(900)
    held = page.locator('.menu.tool-grid').count()
    page.mouse.move(*spot(0), steps=4)
    page.mouse.up()
    page.wait_for_timeout(400)
    check('and a slow drag keeps the menu open until the drop', held == 1 and page.locator(DRAGGABLE).first.inner_text() == slow)

    # --- 6b. Generators hover preview: values flyout beside launcher, click-to-copy ---
    page.locator('.menu.tool-grid button', has_text='Generators').hover()
    page.wait_for_selector('.gen-flyout .gen-row', timeout=6000)
    fly_rows = page.locator('.gen-flyout .gen-row').count()
    check('hover preview lists values', fly_rows >= 10, f'{fly_rows} rows')
    fv = page.locator('.gen-flyout button.gen-value').first
    fval = fv.inner_text()
    fv.click()
    check('hover-preview value click copies', clip_after(page, fval) == fval, fval[:24])

    # --- 7. generators tool: instant values + one-click copy ---
    page.locator('.menu.tool-grid button', has_text='Generators').click()
    try:
        page.wait_for_selector('.gen-row', timeout=10000)
    except Exception:
        print('DEBUG cards:', page.locator('details.card').count())
        if page.locator('details.card').count():
            print('DEBUG last card:', page.locator('details.card').last.inner_text()[:300])
        print('DEBUG menu still open:', page.locator('.menu.tool-grid').count())
        print('DEBUG recent logs:', *logs[-8:], sep='\n  ')
        import urllib.request
        try:
            print('DEBUG server alive:', urllib.request.urlopen('http://localhost:5199/', timeout=3).status)
        except Exception as se:
            print('DEBUG server DEAD:', se)
        page.screenshot(path=f'{SNAP}/e2e-gen-fail.png')
        raise
    gen = page.locator('details.card').last
    n_rows = page.locator('.gen-row').count()
    check('generators renders rows instantly', n_rows >= 10, f'{n_rows} rows')
    # Default region follows the browser locale; Playwright defaults to en-US, so United States.
    check('locale default region en-US gives US: SSN shown',
          page.locator('.gen-row', has=page.locator('.gen-label', has_text=re.compile('^SSN$'))).count() == 1)
    check('locale default region: no CPF for en-US',
          page.locator('.gen-row', has=page.locator('.gen-label', has_text=re.compile('^CPF$'))).count() == 0)
    check('Name row present', page.locator('.gen-row', has=page.locator('.gen-label', has_text=re.compile('^Name$'))).count() == 1)
    # Switch to Brazil to expose CPF and verify its check digits + copy + regenerate.
    gen.locator('select').select_option('br')
    page.wait_for_timeout(300)
    cpf_row = page.locator('.gen-row', has=page.locator('.gen-label', has_text=re.compile('^CPF$')))
    check('Brazil region exposes CPF', cpf_row.count() == 1)
    cpf_val = cpf_row.locator('button.gen-value').inner_text()
    check('CPF has valid check digits', cpf_valid(cpf_val), cpf_val)
    cpf_row.locator('button.gen-value').click()
    check('one click copies CPF', clip_after(page, cpf_val) == cpf_val)
    cpf_row.locator('button[title^="New"]').click()
    new_val = cpf_row.locator('button.gen-value').inner_text()
    check('regenerate produces new valid CPF', new_val != cpf_val and cpf_valid(new_val), new_val)
    # A generator pinned to the top bar copies a fresh value in one press from anywhere.
    cpf_pin = cpf_row.locator('button[aria-label="Pin CPF"]')
    check('the CPF row offers a pin, not pressed', cpf_pin.count() == 1 and cpf_pin.get_attribute('aria-pressed') == 'false')
    top_cpf = page.locator('.topbar button.tool-pin[data-tool="gen:cpf"]')
    if cpf_pin.count() == 1:
        cpf_pin.click()
        check('pinning puts CPF on the top bar, named CPF',
              bool(poll_page(page, lambda: top_cpf.count() == 1 and top_cpf.inner_text() == 'CPF', 5))
              and cpf_pin.get_attribute('aria-pressed') == 'true', f'{top_cpf.count()} top-bar buttons')
        if top_cpf.count() == 1:
            top_cpf.click()
            top_val = clip_after(page, lambda t: cpf_valid(t) and t not in (cpf_val, new_val))
            check('one press on the top-bar CPF copies a new valid CPF', cpf_valid(top_val) and top_val not in (cpf_val, new_val), top_val)
            check('and the toast names what it copied', page.locator('.toast', has_text=f'Copied CPF: {top_val}').count() >= 1,
                  str(page.locator('.toast').all_inner_texts())[:200])
        cpf_pin.click()
        check('pressing the pin again takes CPF off the top bar',
              bool(poll_page(page, lambda: top_cpf.count() == 0, 5)) and cpf_pin.get_attribute('aria-pressed') == 'false')
    check('no standalone Generate button in topbar', page.locator('.topbar button', has_text='Generate').count() == 0)
    page.screenshot(path=f'{SNAP}/e2e-generators.png')

    # --- 8. collapsible card ---
    card = page.locator('details.card').last
    check('tool card is open by default', card.evaluate('e => e.open'))
    card.locator('summary').click()
    check('card collapses on summary click', not card.evaluate('e => e.open'))
    card.locator('summary').click()
    check('card re-expands', card.evaluate('e => e.open'))
    # The per-tool copy-link button was removed: on a phone it sat on top of the card's
    # own delete control, and shared history already carries a tool to the other device.
    # Deep links are unaffected and are asserted further down.
    link_btns = page.locator('button[aria-label="Copy a direct link to this tool"]').count()
    check('no per-tool copy-link button on a tool card', link_btns == 0, f'{link_btns} still rendered')

    # --- 8b. copy control: one press copies what a card shows ---
    _ctext = 'copy me ' + os.urandom(3).hex()
    page.locator('.composer textarea').fill(_ctext)
    page.locator('.composer textarea').press('Enter')
    _cwrap = page.locator('.feed-item', has=page.locator('.bubble', has_text=_ctext)).last
    _cwrap.wait_for(timeout=5000)
    _cwrap.hover()
    _cbtn = _cwrap.locator('button.copy')
    check('copy control: revealed beside delete on hover', _cbtn.is_visible() and _cbtn.get_attribute('aria-label') == 'Copy this card')
    _cbtn.click()
    check('copy control: a message card copies its text', clip_after(page, lambda t: t == _ctext) == _ctext,
          repr(page.evaluate('navigator.clipboard.readText()')[:80]))
    page.mouse.move(4, 4)

    # --- 9. feed item deletion: arms on the first click, deletes on the second ---
    # The negative assertion is the load-bearing one: a single click must leave the item
    # alone. Asserting only that two clicks delete would also pass if the first click
    # deleted and the second hit nothing.
    items_before = page.locator('.feed-item').count()
    wrap = page.locator('.feed-item').last
    wrap.hover()
    dele = wrap.locator('button.del')
    dele.click()
    check('delete: one click does not remove the item',
          page.locator('.feed-item').count() == items_before,
          f'{page.locator(".feed-item").count()} items, was {items_before}')
    check('delete: the first click arms the control',
          'armed' in (dele.get_attribute('class') or ''), dele.get_attribute('class') or '')
    check('delete: the armed state carries aria-label and aria-pressed, not colour alone',
          'confirm' in (dele.get_attribute('aria-label') or '').lower()
          and dele.get_attribute('aria-pressed') == 'true',
          f'{dele.get_attribute("aria-label")!r} pressed={dele.get_attribute("aria-pressed")!r}')
    dele.click()
    check('delete: the second click removes the item', page.locator('.feed-item').count() == items_before - 1,
          f'{page.locator(".feed-item").count()} items, was {items_before}')

    # An armed control must not stay armed. Leaving the button disarms it, so a stray
    # click on it minutes later re-arms instead of deleting.
    items_before = page.locator('.feed-item').count()
    wrap = page.locator('.feed-item').last
    wrap.hover()
    dele = wrap.locator('button.del')
    dele.click()
    page.mouse.move(4, 4)  # pointerleave
    page.wait_for_timeout(200)
    check('delete: moving the pointer away disarms the control',
          'armed' not in (dele.get_attribute('class') or '')
          and dele.get_attribute('aria-pressed') == 'false',
          f'{dele.get_attribute("class")!r} pressed={dele.get_attribute("aria-pressed")!r}')
    wrap.hover()
    dele.click()
    check('delete: a click after disarming re-arms without deleting',
          page.locator('.feed-item').count() == items_before,
          f'{page.locator(".feed-item").count()} items, was {items_before}')
    page.mouse.move(4, 4)
    page.wait_for_timeout(200)

    # By keyboard, focus moves to the next card's delete after a removal, so a held Enter
    # must not go on to arm and remove that one too.
    for _k in ('key one', 'key two', 'key three'):
        page.locator('.composer textarea').fill(f'{_k} {os.urandom(2).hex()}')
        page.locator('.composer textarea').press('Enter')
    page.wait_for_timeout(300)
    _kn = page.locator('.feed-item').count()
    _kdel = page.locator('.feed-item', has_text='key two').locator('button.del')
    _kdel.focus()
    page.keyboard.press('Enter')
    page.keyboard.down('Enter')
    page.keyboard.down('Enter')  # auto-repeat of the held key
    page.keyboard.down('Enter')
    page.keyboard.up('Enter')
    page.wait_for_timeout(200)
    _kfocus = page.evaluate("() => document.activeElement?.className || ''")
    check('delete: a held Enter removes one card, and focus moves to the next delete',
          page.locator('.feed-item').count() == _kn - 1 and 'del' in _kfocus,
          f'{page.locator(".feed-item").count()} items, was {_kn}; focus {_kfocus!r}')
    check('delete: the repeat does not arm the next card\'s delete',
          'armed' not in _kfocus, _kfocus)
    page.locator('.composer textarea').focus()

    # --- 10. text-utils auto-copy on transform ---
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text='Text Utilities').click()
    tu = page.locator('details.card').last
    tu.locator('textarea').fill('hello world')
    tu.locator('button', has_text='UPPER').click()
    page.wait_for_timeout(400)
    check('transform shows result', tu.locator('pre').inner_text() == 'HELLO WORLD')
    check('transform auto-copies', clip_after(page, 'HELLO WORLD') == 'HELLO WORLD')

    # --- 11. TTS voices UI ---
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text='Text to Speech').click()
    tts = page.locator('details.card').last
    if tts.locator('p.muted').count() and 'not supported' in tts.locator('p.muted').first.inner_text():
        check('TTS guidance when unsupported', True)
    else:
        note = tts.locator('div.muted.small').last.inner_text()
        check('TTS explains voice availability', len(note) > 10, note)
        check('TTS has cloud-voices opt-in', tts.locator('input[type=checkbox]').count() == 1)
        # Long text is queued sentence by sentence, each part at most 200 characters, and
        # the parts put back together are the text. speak() is recorded, not played.
        page.evaluate('''() => { window.__spoken = []; window.__speak = speechSynthesis.speak;
          speechSynthesis.speak = (u) => window.__spoken.push(u.text) }''')
        tts_text = ' '.join(f'Sentence number {i} is here to make this text long enough to be split.' for i in range(1, 9))
        tts.locator('textarea').fill(tts_text)
        tts.locator('button', has_text=re.compile(r'^Speak$')).click()
        spoken = page.evaluate('window.__spoken')
        page.evaluate('() => { speechSynthesis.speak = window.__speak }')
        check('TTS splits long text into parts of at most 200 characters',
              len(spoken) >= 3 and all(0 < len(t) <= 200 for t in spoken), str([len(t) for t in spoken]))
        check('TTS parts put back together are the whole text', ' '.join(spoken) == tts_text, ' | '.join(spoken)[:200])

    # --- 11b. hash tool: multi-algorithm, known digests, auto re-hash on algo change ---
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text=re.compile(r'\bHash\b')).click()
    hx = page.locator('details.card').last
    hx.locator('textarea').fill('abc')
    hx.locator('button', has_text='Hash text').click()
    page.wait_for_timeout(300)
    sha256_abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    sha1_abc = 'a9993e364706816aba3e25717850c26c9cd0d89d'
    check('hash: SHA-256(abc)', hx.locator('pre').inner_text().strip() == sha256_abc, hx.locator('pre').inner_text().strip()[:24])
    hx.locator('select').select_option('SHA-1')
    page.wait_for_timeout(300)
    check('hash: re-computes on algorithm change to SHA-1(abc)', hx.locator('pre').inner_text().strip() == sha1_abc, hx.locator('pre').inner_text().strip()[:24])

    # --- 11c. diff tool: one add + one remove ---
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text='Diff').click()
    df = page.locator('details.card').last
    df.locator('textarea').nth(0).fill('one\ntwo\nthree')
    df.locator('textarea').nth(1).fill('one\nTWO\nthree')
    df.locator('button', has_text='Diff').click()
    page.wait_for_timeout(300)
    n_add, n_del = df.locator('.diff-add').count(), df.locator('.diff-del').count()
    check('diff: marks one add + one remove', n_add == 1 and n_del == 1, f'add={n_add} del={n_del}')

    # --- 11d. timestamp tool: epoch 0 becomes the 1970 ISO string ---
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text='Timestamp').click()
    ep = page.locator('details.card').last
    ep.locator('input.mono-input').fill('0')
    page.wait_for_timeout(200)
    iso = ep.locator('.gen-row', has=page.locator('.gen-label', has_text='ISO 8601')).locator('.gen-value').inner_text()
    check('timestamp: epoch 0 becomes 1970 ISO', iso.startswith('1970-01-01T00:00:00'), iso)

    # --- 11e. pong tool (P2P PoC): board canvas present + opponent lobby renders ---
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text='Pong').click()
    pong = page.locator('details.card').last
    try:
        pong.locator('canvas.pong').wait_for(state='attached', timeout=10000)  # hidden until a match
    except Exception:
        pass
    check('pong has a board canvas', pong.locator('canvas.pong').count() == 1)
    lob = pong.locator('.pong-lobby')
    check('pong shows the opponent lobby', lob.count() == 1 and 'opponent' in lob.inner_text().lower(), (lob.inner_text()[:60] if lob.count() else 'no lobby'))

    # --- 11f. html-strip: real HTML in, plain text out ---
    # DOMParser.parseFromString is a TrustedHTML sink, so stripHtml() throws under
    # require-trusted-types-for while the card still mounts and looks fine. Mounting is
    # not exercising: this block clicks the button and reads the output.
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text=re.compile('HTML')).first.click()
    hs = page.locator('details.card').last
    hs_before = len(logs)
    # The script and style payloads are deliberate: textContent includes the source of
    # those elements, so a naive implementation strips this to "...hereSNEAKYCSSLEAK".
    # The style attributes are the style-src sink: Chromium evaluates the directive against
    # the inert document DOMParser builds, so each one logs a CSP violation unless the
    # attribute is renamed before parsing. The third paragraph carries the literal text
    # style="keep", which must survive, since a rewrite that is not confined to tag spans
    # corrupts body copy.
    hs.locator('textarea').fill(
        '<div style="color:ATTRLEAK"><h1>Title</h1>'
        '<p style=\'margin:0\'>Body <b>text</b> here.</p>'
        '<p>Write style="keep" to set it.</p>'
        '<script>var SNEAKY=1</script><style>.x{color:CSSLEAK}</style></div>')
    hs.locator('button', has_text='Strip to text').click()
    page.wait_for_timeout(400)
    hs_out = hs.locator('pre').inner_text().strip()
    check('html-strip: markup gone, text kept',
          all(w in hs_out for w in ('Title', 'Body', 'text', 'here')) and '<' not in hs_out and '>' not in hs_out,
          hs_out[:120])
    check('html-strip: script and style source do not leak into the text',
          'SNEAKY' not in hs_out and 'CSSLEAK' not in hs_out, hs_out[:120])
    check('html-strip: output is not the untouched placeholder',
          hs_out not in ('plain text output', '(empty)'), hs_out[:60])
    check('html-strip: style attribute values do not leak into the text',
          'ATTRLEAK' not in hs_out and 'margin' not in hs_out, hs_out[:120])
    check('html-strip: literal style= in body copy survives',
          'style="keep"' in hs_out, hs_out[:120])
    # The sink error reads "This document requires 'TrustedHTML' assignment", which
    # matches neither 'trustedscript' nor 'trusted type', so the run-wide filters below
    # miss it. Match that string class at the call site too.
    hs_tt = [l for l in logs[hs_before:] if 'trustedhtml' in l.lower()]
    check('html-strip: no TrustedHTML sink violation on strip', not hs_tt, ' | '.join(hs_tt[:2])[:200])
    # The run-wide filter below also catches this, but scoping it here names the sink that
    # fired instead of reporting a violation from somewhere in a 2000-line run.
    hs_csp = [l for l in logs[hs_before:] if 'content security policy' in l.lower()]
    check('html-strip: style attributes do not reach the style-src sink', not hs_csp,
          ' | '.join(hs_csp[:2])[:200])
    # Mail bodies and clipboard text/html reach stripHtml uncapped, so its regex passes must
    # stay linear. A whitespace run that does not end a line and a '<' with no '>' after it
    # each took seconds at 40k characters, and minutes at this size.
    hs.locator('textarea').evaluate("(t) => { t.value = '<p>' + ' '.repeat(200000) + 'x</p>' + '<a'.repeat(100000) }")
    hs_t = page.evaluate('performance.now()')
    hs.locator('button', has_text='Strip to text').click()
    hs_big = hs.locator('pre').inner_text().strip()
    hs_ms = page.evaluate('performance.now()') - hs_t
    check('html-strip: hostile 400 KB input strips in linear time', hs_big == 'x' and hs_ms < 3000, f'{hs_ms:.0f} ms, {hs_big[:40]!r}')

    # --- 12. sidebar groups collapsible (sidebar starts collapsed, so open it first) ---
    page.locator('.topbar button[title*="devices & people"]').click()
    page.wait_for_timeout(200)
    n_groups = page.locator('.sidebar details.pgroup').count()
    check('sidebar has tier groups', n_groups >= 1, f'{n_groups} groups')
    if n_groups:
        g = page.locator('.sidebar details.pgroup').first
        g.locator('summary').click()
        check('sidebar group collapses', not g.evaluate('e => e.open'))
        g.locator('summary').click()
    page.locator('.topbar button[title*="devices & people"]').click()
    page.wait_for_timeout(200)

    # --- 13. connect modal: code (random + user-defined), pair link, reset ---
    page.locator('.topbar button[data-tool="connect"]').click()
    page.wait_for_selector('.modal', timeout=3000)
    modal = page.locator('.modal')
    # modal content builds async (pairing section awaits crypto.subtle before the
    # Nearby/Before-a-call blocks append), so wait for the last sections, not the shell
    page.wait_for_selector('.modal .group-label:has-text("Nearby")', timeout=3000)
    check('modal: nearby section', modal.locator('.group-label', has_text='Nearby').count() == 1,
          ' | '.join(modal.locator('.group-label').all_inner_texts()))
    check('modal: pair link field', modal.locator('input[readonly]').count() == 1)
    check('modal: reset link option', modal.locator('button', has_text='Reset link').count() == 1)
    mtxt = modal.inner_text()
    mlow = mtxt.lower()  # group labels render uppercase (CSS text-transform); inner_text returns rendered text
    check('modal: join-someone comes before share-your-code', 0 <= mlow.find('join someone') < mlow.find('or have them join you'), mtxt[:120])
    check('modal: invite link button', modal.locator('button', has_text='Copy invite link').count() == 1)
    check('modal: device-check shortcut', modal.locator('button', has_text='Test mic & camera').count() == 1)
    _order = [t.lower() for t in modal.locator('.group-label').all_inner_texts()]
    _at = [next((i for i, t in enumerate(_order) if t.startswith(w)), -1) for w in ('join someone', 'or have them join you', 'my devices', 'this device', 'nearby')]
    check('modal: joining and inviting come first, this device and nearby after them', -1 not in _at and _at == sorted(_at), str(_order))
    check('modal: going offline is the last thing in it, not the first',
          0 < mlow.find('my devices') < mlow.find('go offline'), str(mlow.find('go offline')))
    modal.locator('button[title*="Invite link as a QR code"], button[aria-label*="Invite link as a QR code"]').first.click()
    check('modal: the invite link shows as a QR code',
          bool(poll_page(page, lambda: modal.locator('.qr-box .qr').count() == 1, 3)), f"{modal.locator('.qr-box .qr').count()} symbols")

    # random regenerate (old code stops working)
    big_before = modal.locator('input.code-big').input_value() if modal.locator('input.code-big').count() else ''
    modal.locator('button', has_text='Random code').click()
    page.wait_for_timeout(1200)
    big_after = page.locator('.modal input.code-big').input_value() if page.locator('.modal input.code-big').count() else ''
    check('modal: Random code regenerates', bool(big_after) and big_after != big_before, f'{big_before!r}->{big_after!r}')
    check('code chip follows new code', page.locator('button.code-chip').inner_text().strip().lower() == big_after.lower())

    # user-defined code: mixed case + punctuation normalizes to [a-z0-9]. Derived from
    # OWN_CODE so the room stays unique per run while still exercising normalization
    # (upper case, a dash and a trailing bang all have to be stripped).
    page.locator('.modal input.mono-input').fill(f'{OWN_CODE[:3].upper()}-{OWN_CODE[3:].upper()}!')
    page.locator('.modal button[title^="Connect with whoever uses this code"]').click()
    check('Join closes Connect, so the room is what shows', bool(poll_page(page, lambda: page.locator('.modal').count() == 0, 10)))
    check('and the feed names the room joined', f'Joined room {OWN_CODE.upper()}' in page.locator('.feed').inner_text(),
          page.locator('.feed').inner_text()[-160:])
    page.locator('.topbar button[data-tool="connect"]').click()
    page.wait_for_selector('.modal input.code-big', timeout=5000)
    custom = page.locator('.modal input.code-big').input_value().strip().lower()
    check('user can define own code', custom == OWN_CODE, custom)
    check('chip shows custom code', page.locator('button.code-chip').inner_text().strip().lower() == OWN_CODE)
    # The code shown under "Or have them join you" is a field: a code typed over it and
    # Enter move the room there, and a too-short one is refused and put back.
    typed_over = OWN_CODE[::-1]
    page.locator('.modal input.code-big').fill(typed_over.upper())
    page.locator('.modal input.code-big').press('Enter')
    page.wait_for_timeout(1200)
    chip_now = page.locator('button.code-chip').inner_text().strip().lower()
    check('the shown code is editable: Enter moves the room to the code typed over it',
          chip_now == typed_over and page.locator('.modal input.code-big').input_value().lower() == typed_over, chip_now)
    page.locator('.modal input.code-big').fill('ab')
    page.locator('.modal input.code-big').press('Enter')
    page.wait_for_timeout(600)
    check('the shown code refuses one under 4 characters and keeps the room',
          page.locator('button.code-chip').inner_text().strip().lower() == typed_over and page.locator('.modal input.code-big').input_value().lower() == typed_over,
          page.locator('.modal input.code-big').input_value())
    page.locator('.modal input.code-big').fill(OWN_CODE)
    page.locator('.modal input.code-big').press('Enter')
    page.wait_for_timeout(1200)
    page.screenshot(path=f'{SNAP}/e2e-connect.png')
    page.keyboard.press('Escape')
    page.mouse.click(10, 300)

    # --- 13b. the chosen code survives a full reload ---
    # Boot opens the Clipboard tool card when the permission is granted and the clipboard
    # holds something, and this context has copied to it several times by now. Blank it so
    # the reload below only exercises code persistence.
    page.evaluate("() => navigator.clipboard.writeText(' ')")
    page.reload()
    page.wait_for_selector('.composer', timeout=20000)
    page.wait_for_selector('button.code-chip:not(.hidden)', timeout=15000)
    reloaded = page.locator('button.code-chip').inner_text().strip().lower()
    check('code persists across reload', reloaded == OWN_CODE, reloaded)

    # --- 13c. flyout hover grace: values reachable across sibling items ---
    tools_btn.hover()
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    page.locator('.menu.tool-grid button', has_text='Generators').hover()
    page.wait_for_selector('.gen-flyout .gen-row', timeout=6000)
    page.locator('.menu.tool-grid button', has_text='Text Utilities').hover()  # cross a sibling
    page.wait_for_timeout(200)
    check('flyout survives crossing a sibling item', page.locator('.gen-flyout').count() == 1)
    page.locator('.gen-flyout').hover()
    page.wait_for_timeout(700)
    check('flyout stays while hovered', page.locator('.gen-flyout').count() == 1)
    page.mouse.move(150, 700)  # left of both the menu and the flyout
    try:
        page.wait_for_selector('.gen-flyout', state='detached', timeout=4000)
    except Exception:
        pass
    check('flyout closes after leaving', page.locator('.gen-flyout').count() == 0)

    # --- 13d. modal paste guard + device name field ---
    page.locator('.topbar button[data-tool="connect"]').click()
    page.wait_for_selector('.modal', timeout=3000)
    items_before = page.locator('.feed-item').count()
    page.locator('.modal input.mono-input').click()
    page.evaluate('''() => {
      const dt = new DataTransfer()
      dt.setData('text/plain', 'k4mn2x99')
      document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }''')
    page.wait_for_timeout(400)
    check('modal paste does not leak to the feed', page.locator('.feed-item').count() == items_before)
    nm = page.locator('.modal input[placeholder*="Device name"]')
    check('modal has device-name field', nm.count() == 1)
    # The default name is generated, so assert the properties the rest of the app relies
    # on rather than the one sample: the words come from the shipped lists, the avatar
    # initial exists, the roster never truncates it, and it is never the 'peer' sentinel
    # senderLabel() reads as "no name".
    adjectives, nouns = nickname_lists()
    nm_val = nm.input_value() or ''
    parts = nm_val.split('-')
    check('default name is adjective-noun-NN from the shipped word lists',
          len(parts) == 3 and parts[0] in adjectives and parts[1] in nouns and re.fullmatch(r'\d{2}', parts[2]) is not None, nm_val)
    check('default name starts with a letter, so the roster avatar has an initial',
          re.match(r'[A-Za-z]', nm_val) is not None and all(w[:1].isalpha() for w in adjectives + nouns), nm_val)
    check('default name is not the "peer" sentinel', nm_val != 'peer', nm_val)
    worst = max(len(a) for a in adjectives) + max(len(n) for n in nouns) + len('--NN')
    check('every name the scheme can mint clears the roster truncation (24) and MAX_NAME_CHARS (32)',
          worst <= 24 and 0 < len(nm_val) <= 24, f'worst case {worst}, this one {len(nm_val)}: {nm_val}')
    check('the name space is big enough that one room rarely collides',
          len(adjectives) * len(nouns) * 100 >= 100000, f'{len(adjectives)} x {len(nouns)} x 100')
    check('no corny copy in modal', 'keep it secret' not in page.locator('.modal').inner_text().lower())
    page.keyboard.press('Escape')
    page.wait_for_timeout(200)

    # --- 13d2. a device that already has a name keeps it; only a nameless one is minted ---
    # Seeded through the app's own control because the vault is encrypted at rest: a value
    # written straight into IndexedDB would be a blob the store cannot decrypt. The seed
    # uses words outside both lists, so a re-mint on boot cannot reproduce it by chance.
    SEEDED_NAME = 'stored-alias-99'
    page.locator('.topbar button[data-tool="connect"]').click()
    page.wait_for_selector('.modal', timeout=3000)
    seed_field = page.locator('.modal input[placeholder*="Device name"]')
    seed_field.fill(SEEDED_NAME)
    seed_field.dispatch_event('change')
    page.wait_for_timeout(300)
    page.keyboard.press('Escape')
    page.wait_for_timeout(200)
    page.evaluate("() => navigator.clipboard.writeText(' ')")
    page.reload()
    page.wait_for_selector('.composer', timeout=20000)
    page.locator('.topbar button[data-tool="connect"]').click()
    page.wait_for_selector('.modal', timeout=3000)
    kept = page.locator('.modal input[placeholder*="Device name"]').input_value() or ''
    check('a stored device name survives a reload instead of being re-minted', kept == SEEDED_NAME, kept)
    page.keyboard.press('Escape')
    page.wait_for_timeout(200)

    # --- 13e. offline queue: sending with no peers keeps + queues the message ---
    me_before = page.locator('.msg.me').count()
    page.locator('.composer textarea').fill('queued hello')
    page.locator('.composer textarea').press('Enter')
    page.wait_for_timeout(300)
    check('own bubble rendered whether or not anyone is connected', page.locator('.msg.me').count() == me_before + 1)
    # The nearby tier is "same public IP", so a second run on this machine is a reachable
    # device and sending, not queueing, is then correct. Read the app's own connection
    # state and assert the behaviour that belongs to it. Neither branch is a skip:
    # connected must send, unconnected must queue.
    connected_now = 'connected' in (page.locator('.topbar .badge').first.inner_text() or '')
    if connected_now:
        check('with a device connected the message is sent rather than queued',
              page.locator('.toast', has_text='queued').count() == 0,
              'queued while a device was reachable')
    else:
        check('with no device connected the message is queued, and says so',
              page.locator('.toast', has_text='queued').count() >= 1,
              'no queued toast and no connected device')
        _line = page.locator('.msg.me').last.locator('.sent-to')
        check('and the message itself says it was not sent yet',
              _line.count() == 1 and _line.inner_text().startswith('Not sent yet: no device is connected.'),
              _line.inner_text() if _line.count() else 'no delivery line')
    check('message has hover timestamp', bool(page.locator('.msg.me').last.get_attribute('title')))

    # --- 13f. sidebar: starts collapsed, single Connect entry point, no status noise ---
    check('no "looking for devices" noise', 'looking for devices' not in page.locator('.topbar').inner_text())
    check('sidebar starts collapsed', not page.locator('.sidebar').is_visible())
    page.locator('.topbar button[title*="devices & people"]').click()
    page.wait_for_timeout(200)
    check('sidebar opens via topbar toggle', page.locator('.sidebar.open').count() == 1 and page.locator('.sidebar').is_visible())
    check('no duplicate Connect in sidebar', page.locator('.sidebar button', has_text='Connect').count() == 0)
    page.locator('.topbar button[title*="devices & people"]').click()
    page.wait_for_timeout(200)
    check('sidebar collapses again', not page.locator('.sidebar').is_visible())

    # --- 13g. a pasted picture waits in the message box, and the one Clipboard card reads it ---
    _ccard = page.locator('.feed-item details.card[data-tool="clipboard"]')
    page.evaluate("() => navigator.clipboard.writeText('left alone 7731')")
    page.locator('.composer textarea').click()  # composer focus must not block image paste
    page.evaluate(PASTE_IMAGE_JS)
    check('a pasted picture shows on the one Clipboard card, and enters the feed nowhere else',
          bool(poll_page(page, lambda: _ccard.count() == 1 and _ccard.locator('img.preview').count() == 1, 15))
          and page.locator('.feed img.preview').count() == 1, f"{_ccard.count()} cards, {page.locator('.feed img.preview').count()} pictures")
    _tray = page.locator('.composer .tray-item')
    check('a pasted picture waits in the message box, with its picture and name, where Enter sends it',
          _tray.count() == 1 and _tray.locator('img').count() == 1 and 'shot.png' in _tray.inner_text()
          and page.evaluate("document.activeElement === document.querySelector('.composer textarea')"), str(_tray.all_inner_texts()))
    _tray.locator('img').click()
    check('its picture there opens at full size', poll_page(page, lambda: page.locator('.lightbox canvas').count() == 1, 3))
    page.keyboard.press('Escape')
    # The pasted image carries real rendered text, so reading it back exercises the whole
    # pipeline: worker construction under Trusted Types, WASM core load, and recognition.
    # A card that merely rendered would pass with OCR completely dead.
    ocr_text = ocr_settle(page, _ccard.locator('pre').first)
    check('proactive OCR replaces manual button', _ccard.locator('button', has_text='Run OCR').count() == 0)
    check('OCR worker starts under Trusted Types',
          'TrustedScriptURL' not in ocr_text and 'Failed to construct' not in ocr_text, ocr_text[:160])
    check('OCR actually reads the pasted image', 'urletc' in ocr_text.lower(), ocr_text[:160])
    page.wait_for_timeout(500)
    _kept = page.evaluate('navigator.clipboard.readText()')
    check('and leaves the clipboard as it was', _kept == 'left alone 7731', repr(_kept[:80]))
    _tray.locator('button').click()
    check('its remove button takes it out of the message box, leaving the Clipboard card',
          _tray.count() == 0 and not page.locator('.composer .tray').is_visible() and _ccard.count() == 1)
    page.evaluate(PASTE_IMAGE_JS)
    poll_page(page, lambda: _tray.count() == 1, 5)
    page.wait_for_timeout(500)
    check('pasted again, it waits again and is not read again', _tray.count() == 1 and _ccard.count() == 1
          and _ccard.locator('pre').first.inner_text().strip() == ocr_text, _ccard.locator('pre').first.inner_text()[:80])
    page.keyboard.press('Enter')
    page.wait_for_timeout(600)
    # Same non-hermetic nearby tier as above, so the assertion is that Enter never goes
    # silent: the picture went out as a message, or it waits on and the page says why. An
    # unhandled rejection, which a peer dropping mid-file produces, shows up here as neither.
    _pmsg = page.locator('.feed-item .msg.me', has=page.locator('img.preview'))
    toasts = page.locator('.toast').all_inner_texts()
    check('sending a picture always answers: as a message, or with "no one connected"',
          any('No one connected' in t for t in toasts) and _tray.count() == 1 or _pmsg.count() == 1
          and _pmsg.locator('.sent-to').inner_text().startswith(('Sent to ', 'Offered to ', 'Sending', 'Only on this device: no device')),
          f"{_pmsg.count()} messages, {_tray.count()} waiting, {str(toasts)[:200]}")
    if _tray.count():
        _tray.locator('button').click()

    # The copy control beside delete puts the image itself on the clipboard, with the text
    # read from it as the plain-text alternative.
    _ccard.hover()
    page.locator('.feed-item:has(details.card[data-tool="clipboard"]) > button.copy').click()
    _CTYPES = "navigator.clipboard.read().then((items) => items.flatMap((i) => i.types))"
    _ctypes = poll_page(page, lambda: (lambda t: t if 'image/png' in t else None)(page.evaluate(_CTYPES)), 5) or page.evaluate(_CTYPES)
    check('copy control: a card with an image copies the image and its text',
          'image/png' in _ctypes and 'text/plain' in _ctypes, str(_ctypes))
    # The text alternative is what OCR read, not the card's labels.
    _calt = page.evaluate("""navigator.clipboard.read().then(async (items) => {
        const i = items.find((x) => x.types.includes('text/plain'))
        return i ? (await i.getType('text/plain')).text() : '' })""")
    check('copy control: the image\'s text alternative is the OCR result',
          'urletc' in _calt.lower() and 'Run OCR' not in _calt, repr(_calt[:120]))

    # --- 13g2. AI chat: a card turned on beside the message box; the page goes in as context, the room code and the key never do ---
    # The model endpoint is answered on its real origin, so the request passes the served
    # CSP like a real one, and nothing leaves the test.
    _ai_bodies = []
    _AI_ANSWER = 'It holds a JSON object.\n\n```sh\necho ok\n```\n'

    def _ai_sse(text):
        return ''.join('data: ' + json.dumps({'choices': [{'delta': {'content': text[i:i + 10]}}]}) + '\n\n'
                       for i in range(0, len(text), 10)) + 'data: [DONE]\n\n'

    def _ai_route(route):
        if route.request.method == 'POST':
            _ai_bodies.append(route.request.post_data or '')
            route.fulfill(status=200, headers={'content-type': 'text/event-stream', 'access-control-allow-origin': '*'},
                          body=_ai_sse(_AI_ANSWER))
        else:
            route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
                                               'access-control-allow-methods': 'POST, GET'})
    ctx.route('https://generativelanguage.googleapis.com/**', _ai_route)
    _box = page.locator('.composer textarea')
    _go = page.locator('.composer .bar button.primary')
    _ait = page.locator('.composer .ai-toggle')
    _bar = page.locator('.composer .ai-bar')
    _chat = page.locator('.feed details.card[data-tool="ask-ai"]')

    def _ask(text):
        """Asks from the message box and waits for the answer to end."""
        _box.fill(text)
        _box.press('Enter')
        page.wait_for_timeout(200)
        poll_page(page, lambda: _go.inner_text().strip() == 'Send', 15)
    page.evaluate("location.hash = '#/t/json-format'")
    _jf = page.locator('details.card[data-tool="json-format"] textarea').last
    _jf.wait_for(timeout=5000)
    _jf.fill('{"probe":"ai-ctx-7731"}')
    check('ai: nothing about it is in sight until it is used or a computer with urletc is met',
          page.locator('.topbar [data-tool="ask-ai"]').count() == 0 and not _ait.is_visible())
    page.evaluate("location.hash = '#/t/ask-ai'")
    _bar.wait_for(timeout=5000)
    check('ai: turned on, its bar is over the message box and its card after the others, answered by ChatGPT, and nothing is asked first',
          poll_page(page, lambda: page.locator('.ai-provider').inner_text().strip() == 'ChatGPT' and _go.inner_text().strip() == 'Send', 3)
          and _ait.get_attribute('aria-pressed') == 'true' and not page.locator('.modal').is_visible() and _chat.count() == 1
          and page.evaluate("[...document.querySelectorAll('.feed details.card')].at(-1).dataset.tool") == 'ask-ai', _bar.inner_text()[:200])
    check('ai: its button is an icon like those beside it, colored while it is on',
          _ait.inner_text().strip() == '' and _ait.bounding_box()['width'] == page.locator('.composer .bar button.icon').first.bounding_box()['width']
          and page.evaluate("getComputedStyle(document.querySelector('.composer .ai-toggle')).color !== getComputedStyle(document.querySelector('.composer .bar button.icon')).color"))
    check('ai: its address gives way to the one of the room',
          bool(poll_page(page, lambda: page.evaluate('location.hash') == f'#/join/{OWN_CODE}', 3)), page.evaluate('location.hash').replace(OWN_CODE, '<room>'))
    page.locator('.ai-provider').click()
    page.wait_for_selector('.ai-settings', timeout=5000)
    _sites = page.locator('.ai-settings .ai-site').evaluate_all('(xs) => xs.map((x) => x.dataset.site)')
    check('ai: the settings offer the chat sites, nothing about keys in sight, and commands wait for Run',
          _sites[:2] == ['ChatGPT', 'Gemini'] and not page.locator('.ai-settings .ai-keys input').first.is_visible()
          and page.locator('.ai-settings input[name=ai-asks]:checked').get_attribute('value') == 'each'
          and page.locator('.ai-autosend').is_checked(), str(_sites))
    _src = page.locator('.ai-sources button[data-source]').evaluate_all(
        "(bs) => Object.fromEntries(bs.map((b) => [b.dataset.source, b.getAttribute('aria-pressed')]))")
    check('ai: cards, people and computers are read in by default; clipboard, history, terminals and nearby are not',
          _src.get('cards') == 'true' and _src.get('people') == 'true' and _src.get('computers') == 'true'
          and all(_src.get(k) in ('false', None) for k in ('clipboard', 'history', 'terminals', 'nearby')), str(_src))
    page.locator('.ai-keys > summary').click()
    page.locator('.ai-settings input[name=ai-provider][value=gemini]').check()
    _AI_KEY = 'AIzaSyE2EKEY-0123456789abcdefghijklmn'
    page.fill('.ai-settings input[type=password]', _AI_KEY)
    page.locator('.ai-settings button.primary', has_text='Use it').click()
    poll_page(page, lambda: page.locator('.ai-settings').count() == 0, 3)
    _ask('What is on this page?')
    poll_page(page, lambda: page.locator('.ai-assistant .ai-cmd textarea').count() > 0, 10)
    _abody = json.loads(_ai_bodies[-1]) if _ai_bodies else {}
    _amsgs = _abody.get('messages') or [{}]
    _asys = str(_amsgs[0].get('content', ''))
    check('ai: one request to the default model, with the open card in the system message',
          len(_ai_bodies) == 1 and _abody.get('model') == 'gemini-3.5-flash-lite' and 'ai-ctx-7731' in _asys
          and _amsgs[-1].get('content') == 'What is on this page?', f"{len(_ai_bodies)} {_abody.get('model')} {_amsgs[-1].get('content')!r} {_asys[-600:]!r}")
    _araw = json.dumps(_abody)
    check('ai: the room code and the key never reach the model',
          OWN_CODE not in _araw.lower() and _AI_KEY not in _araw, _asys[:200])
    check('ai: question and answer are in its card, and a proposed command is an editable block',
          _chat.locator('.ai-user .bubble').last.inner_text() == 'What is on this page?'
          and 'JSON object' in _chat.locator('.ai-assistant').last.inner_text()
          and page.locator('.ai-assistant .ai-cmd textarea').last.input_value().strip() == 'echo ok')
    _arun = page.locator('.ai-assistant button.ai-run').last
    _arun_label = _arun.inner_text().strip()
    _arun.click()
    _awhy = page.locator('.ai-assistant .ai-cmd').last.locator('.ai-warn').first
    check('ai: with no computer in the room, Run says so and links to the app instead of running',
          _arun_label == 'Run' and poll_page(page, lambda: _awhy.is_visible() and _awhy.locator('a[href="#/t/download"]').count() == 1, 3),
          f'{_arun_label} {_awhy.inner_text()}')

    # A picture with a question: the model gets the picture and the text read in it.
    _box.click()
    page.evaluate(PASTE_IMAGE_JS)
    poll_page(page, lambda: _tray.count() == 1, 5)
    _box.press('Enter')
    poll_page(page, lambda: len(_ai_bodies) == 2 and _go.inner_text().strip() == 'Send', 60)
    _last = (json.loads(_ai_bodies[-1]).get('messages') or [{}])[-1].get('content')
    _kinds = [x.get('type') for x in _last] if isinstance(_last, list) else []
    check('ai: a pasted image goes to a model that sees pictures, with the text read in it, on Enter alone',
          'image_url' in _kinds and 'urletc' in ''.join(x.get('text') or '' for x in _last).lower()
          and _tray.count() == 0 and page.locator('.feed .ai-user img.preview').count() == 1,
          f"{_kinds} {[x.get('text') for x in _last if x.get('type') == 'text'] if _kinds else _last} {_tray.count()} {page.locator('.feed .ai-user img.preview').count()}")

    # Each room has its own conversation, since the computers there read it.
    page.evaluate("(c) => { location.hash = '#/join/' + c }", OWN_CODE + 'x2')
    _left = poll_page(page, lambda: page.evaluate('location.hash') == f'#/join/{OWN_CODE}x2' and page.locator('.ai-turn').count() == 0, 20)
    _ask('Who is in this room?')
    poll_page(page, lambda: len(_ai_bodies) == 3 and _go.inner_text().strip() == 'Send', 15)
    _raw3 = _ai_bodies[-1] if len(_ai_bodies) == 3 else ''
    check('ai: in another room the conversation starts anew, and the code of the first one stays out of it',
          bool(_left) and 'Who is in this room?' in _raw3 and 'What is on this page?' not in _raw3 and OWN_CODE not in _raw3.lower(),
          f"{_left} {len(_ai_bodies)} {OWN_CODE in _raw3.lower()}")
    # A coffee is asked for once, after something worked on three different days; the answers
    # above were the first.
    _coffee = page.locator('.toast.coffee')
    _cseen = []
    for _day in ('second', 'third', 'fourth'):
        page.evaluate("(d) => { Date.prototype.toDateString = () => d }", _day)
        _ask(f'On the {_day} day')
        _cseen.append(bool(poll_page(page, lambda: _coffee.count() == 1, 4)))
        if _cseen[-1]:
            _clink = _coffee.locator('a').get_attribute('href')
            _coffee.locator('button', has_text='No, thanks').click()
    check('coffee: one notice in English on the third day something worked, and never again',
          _cseen == [False, True, False] and _clink == 'https://buymeacoffee.com/bernardovazm', str(_cseen))

    # With no instructions the model gets what a person would write: the question, and under it
    # what is on the page, in words.
    page.locator('.ai-provider').click()
    page.locator('.ai-settings .ai-plain').check()
    _held = page.locator('.ai-settings input[name=ai-asks]').evaluate_all('(xs) => xs.every((x) => x.disabled && x.checked === (x.value === "each"))')
    page.locator('.ai-settings .ai-peek-open').click()
    _peeked = page.locator('.ai-peek-text').inner_text()
    page.keyboard.press('Escape')
    page.keyboard.press('Escape')
    poll_page(page, lambda: page.locator('.modal').count() == 0, 3)
    _ask('Just this, please')
    _pm = json.loads(_ai_bodies[-1]).get('messages') or [{}]
    _pq = str(_pm[-1].get('content'))
    check('ai: without instructions there is no system message, the question comes first and the page under it in plain words',
          all(m.get('role') != 'system' for m in _pm) and _pq.startswith('Just this, please\n\n') and 'On my page, JSON' in _pq and 'ai-ctx-7731' in _pq
          and 'You are the assistant' not in _ai_bodies[-1] and not re.search(r'</?(?:page|room|card|message|line|request)', _pq) and OWN_CODE not in _ai_bodies[-1].lower(),
          str(([m.get('role') for m in _pm], _pq[:400])))
    check('ai: what is sent shows the same words, and every command waits for Run', _held and _peeked.strip() and _peeked.strip() in _pq, str((_held, _peeked[:200])))
    page.locator('.ai-provider').click()
    page.locator('.ai-settings .ai-plain').uncheck()
    page.locator('.ai-settings button[aria-label="Close"]').click()
    # Venice names its models by what they are for, and says apart which one that is now.
    _venice = []

    def _venice_route(route):
        _q = route.request
        if _q.method == 'POST':
            _venice.append(_q.post_data or '')
            route.fulfill(status=200, headers={'content-type': 'text/event-stream', 'access-control-allow-origin': '*'}, body=_ai_sse('Venice here.'))
        elif _q.method == 'GET':
            _venice.append(_q.url)
            route.fulfill(json={'data': {'default': 'e2e-model-now', 'most_uncensored': 'e2e-other'}}, headers={'access-control-allow-origin': '*'})
        else:
            route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET'})
    ctx.route('https://api.venice.ai/**', _venice_route)
    page.locator('.ai-provider').click()
    page.locator('.ai-settings input[name=ai-provider][value=venice]').check()
    page.fill('.ai-settings input[type=password]', 'e2e-venice-key')
    page.locator('.ai-settings .ai-use').click()
    poll_page(page, lambda: page.locator('.ai-settings').count() == 0, 3)
    _ask('Are you Venice?')
    _ask('And still?')
    check('ai: Venice is among the sites and the keys, and its "default" is asked for once and sent as the model it stands for',
          'Venice' in _sites and len(_venice) == 3 and _venice[0].endswith('/models/traits') and all(json.loads(x).get('model') == 'e2e-model-now' for x in _venice[1:])
          and 'Venice here.' in page.locator('.ai-assistant').last.inner_text(), str(([x[:120] for x in _venice], _sites, page.locator('.ai-error').all_inner_texts())))
    page.locator('.ai-provider').click()
    page.locator('.ai-settings input[name=ai-provider][value=gemini]').check()
    page.locator('.ai-settings .ai-use').click()
    poll_page(page, lambda: page.locator('.ai-settings').count() == 0, 3)
    _ai_calls = len(_ai_bodies)
    page.evaluate("(c) => { location.hash = '#/join/' + c }", OWN_CODE)
    check('ai: back in the first room, its conversation is back',
          bool(poll_page(page, lambda: page.locator('.ai-thread', has_text='What is on this page?').count() == 1, 20)) and _chat.count() == 1
          and page.locator('.ai-thread', has_text='Who is in this room?').count() == 0,
          str(page.locator('.ai-turn').all_inner_texts())[:300])

    # By hand: with no computer and no extension the question goes on the clipboard, and the
    # answer comes back from it.
    page.locator('.ai-provider').click()
    page.locator('.ai-settings .ai-site[data-site=Gemini]').click()
    page.locator('.ai-settings button[aria-label="Close"]').click()
    _box.fill('Moving here')
    _box.press('Enter')
    _hand = page.locator('.ai-hand')
    _hand.wait_for(timeout=20000)  # it looks for a computer first
    check('ai by hand: it offers to open the site and to bring the answer, with no field to paste into',
          _hand.locator('a.ai-open').inner_text() == 'Open Gemini' and _hand.locator('.ai-bring').is_visible() and not _hand.locator('textarea').is_visible(), _hand.inner_text())
    _hand.locator('button[aria-label="Copy the question"]').click()
    _clip = clip_after(page, lambda t: 'Moving here' in t) or ''
    check('ai by hand: a site new to the conversation gets the page and what was said',
          'ai-ctx-7731' in _clip and 'What is on this page?' in _clip and re.sub(r'\s*</request-\w+>$', '', _clip.strip()).endswith('Moving here') and _AI_KEY not in _clip and OWN_CODE not in _clip.lower(), repr(_clip[-160:]))
    # The address in it holds a character that turns the text after it around.
    page.evaluate("navigator.clipboard.writeText('Brought answer 4411\\n\\nSee https://urletc.example/a\\u202e@evil.example/moc.elgoog')")
    _hand.locator('.ai-bring').click()
    check('ai by hand: Bring the answer takes it from the clipboard into the chat',
          poll_page(page, lambda: 'Brought answer 4411' in page.locator('.ai-assistant').last.inner_text() and _hand.count() == 0, 3))
    _links = page.locator('.ai-assistant').last.locator('.ai-prose a').evaluate_all('(xs) => xs.map((a) => [a.textContent, a.href, a.dir])')
    check('ai: a link in an answer ends before a character that would turn it around', _links == [['https://urletc.example/a', 'https://urletc.example/a', 'ltr']], str(_links))
    _pass = page.locator('.ai-assistant').last.locator('.ai-pass-on')
    _offered = _pass.count() == 1
    _pass.click()
    check('ai by hand: what was brought goes to the others only once that is pressed', _offered and _pass.count() == 0 and page.locator('.ai-assistant').last.locator('.ai-sent').count() == 1)

    def _stored():
        """The messages this device holds, brought into the feed."""
        page.locator('.topbar button.tool-pin[data-tool="connect"]').click()
        page.locator('.modal button', has_text='Show what is stored').click()
        return ' '.join(page.locator('.history-card').evaluate_all('(xs) => xs.map((x) => x.textContent)'))
    _DROP_STORED = "document.querySelectorAll('.history-card').forEach((c) => c.closest('.feed-item').remove())"
    _other = _stored()
    _box.fill('And now?')
    _box.press('Enter')
    _hand.wait_for(timeout=20000)
    _hand.locator('button[aria-label="Copy the question"]').click()
    _clip = clip_after(page, lambda t: 'And now?' in t) or ''
    check('ai by hand: a later turn, whose link opens a new chat there, carries what was said too',
          'Brought answer 4411' in _clip and re.sub(r'\s*</request-\w+>$', '', _clip.strip()).endswith('And now?'), repr(_clip[-160:]))
    check("ai: what was asked in another room is among the earlier messages, and does not go with this room's questions",
          'Who is in this room?' in _other and 'What is on this page?' not in _other and 'Who is in this room?' not in _clip, f"{_other[-200:]!r} {'Who is in this room?' in _clip}")
    page.evaluate(_DROP_STORED)
    check('ai: only the turns before those called the model', len(_ai_bodies) == _ai_calls == 7, str(len(_ai_bodies)))
    # An answer folds to its first line, and is found folded after a reload with the chat still on:
    # its card comes back alone, without the start of the page's other earlier messages.
    _last_a = page.locator('.ai-assistant').last
    _last_a.locator('summary').click()
    _short = [_last_a.locator('.ai-body').is_visible(), _last_a.locator('.ai-first').inner_text()]
    check('ai: an answer folds to its first line', _short == [False, 'Brought answer 4411'] and page.locator('.ai-assistant').first.locator('.ai-body').is_visible(), str(_short))
    page.wait_for_timeout(500)
    _twin = ctx.new_page()
    _twin.goto(page.url)
    _twin.wait_for_selector('.ai-assistant', timeout=20000)
    _folds = _twin.locator('.ai-assistant').evaluate_all('(xs) => xs.map((x) => x.open)')
    check('ai: left on, a page opened anew shows the conversation, folded as it was', _folds == [True, True, False] and _twin.locator('.ai-bar').count() == 1
          and _twin.locator('.composer .ai-toggle').get_attribute('aria-pressed') == 'true', str(_folds))
    _twin.evaluate("document.querySelectorAll('.history-card').forEach((c) => (c.open = true))")
    _kept = ' '.join(_twin.locator('.history-card .bubble').all_inner_texts())
    check('ai: and the card of earlier messages does not repeat it', 'What is on this page?' not in _kept and 'Brought answer 4411' not in _kept, _kept[-200:])
    _twin.close()
    _cards = page.locator('.feed details.card:not([data-ai])').count()
    _bar.locator('button[aria-label="New chat"]').click()  # the page's dialog handler accepts the confirm
    check('ai: New chat takes the conversation out of the feed and leaves the cards',
          poll_page(page, lambda: page.locator('.ai-turn').count() == 0, 3) and page.locator('.feed details.card:not([data-ai])').count() == _cards)
    _left = _stored()
    check('ai: and out of the messages stored on this device', 'Who is in this room?' in _left and not any(x in _left for x in ('What is on this page?', 'Brought answer 4411', 'And now?')), _left[-300:])
    page.evaluate(_DROP_STORED)
    _ait.click()
    check('ai: its button in the message box turns it off, and an empty card goes with it',
          poll_page(page, lambda: _chat.count() == 0, 3) and _ait.get_attribute('aria-pressed') == 'false' and 'Ask' not in (_box.get_attribute('placeholder') or ''))
    page.locator('.topbar .tools-btn').click()
    if page.locator('.tool-more', has_text='Show more tools').count():
        page.locator('.tool-more').click()
    page.locator('.tool-item > button.tool-open', has_text='AI chat').click()
    check('ai: the AI chat entry under Tools turns it on', poll_page(page, lambda: _bar.is_visible(), 5))
    page.locator('.topbar .tools-btn').click()
    page.locator('.tool-item .pin-toggle[aria-label="Pin AI chat"]').click()
    page.keyboard.press('Escape')
    _aipin = page.locator('.topbar .tool-pin[data-tool="ask-ai"]')
    _aipin.click()
    _pin_closed = poll_page(page, lambda: not _bar.is_visible(), 3)
    _aipin.click()
    check('ai: pinned from Tools, its button on the bar turns it off and on',
          _pin_closed and poll_page(page, lambda: _bar.is_visible(), 3))
    # Its card is the tool: removing it turns the chat off.
    _chat.hover()
    for _ in range(2):
        page.locator('.feed-item:has(.ai-chat) > button.del').click()
    check('ai: removing its card turns it off', poll_page(page, lambda: _chat.count() == 0 and _ait.get_attribute('aria-pressed') == 'false', 3), str(_ait.get_attribute('aria-pressed')))
    page.locator('.topbar .tools-btn').click()
    page.locator('.tool-item .pin-toggle[aria-label="Pin AI chat"]').click()
    page.keyboard.press('Escape')
    poll_page(page, lambda: not _bar.is_visible() and _aipin.count() == 0, 3)
    ctx.unroute('https://generativelanguage.googleapis.com/**')
    page.locator('details.card[data-tool="json-format"] > summary').last.click()

    # Routines: a question asked again by the clock, with the chat on or off. The page's clock is
    # put ahead for the day to pass, which only what reads Date.now sees, and it looks for what is due
    # every 1.5 s in place of 15.
    rt_ctx = browser.new_context()
    rt_ctx.add_init_script("{ const now = Date.now; Date.now = () => now() + Number(localStorage.getItem('e2e-ahead') ?? 0);"
                           "  const every = window.setInterval; window.setInterval = (f, ms, ...a) => every(f, ms === 15_000 ? 1500 : ms, ...a) }")
    rt_asked, rt_errs, rt_held = [], [], []

    def rt_model(route):
        if route.request.method == 'POST':
            rt_all = [m['content'] for m in json.loads(route.request.post_data)['messages'] if m['role'] == 'user']
            rt_asked.append(rt_all[-1])
            if 'never answered' in rt_all[-1]:
                return rt_held.append(route)
            if 'refused' in rt_all[-1]:
                return route.fulfill(status=400, headers={'access-control-allow-origin': '*'}, body='{}')
            route.fulfill(status=200, headers={'content-type': 'text/event-stream', 'access-control-allow-origin': '*'}, body=_ai_sse(f'All fine {len(rt_asked)}.'))
        else:
            route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET'})
    rt_ctx.route('https://generativelanguage.googleapis.com/**', rt_model)

    def rt_page(code):
        pg = rt_ctx.new_page()
        pg.on('pageerror', lambda e: rt_errs.append(str(e)))
        pg.on('dialog', lambda d: d.accept())
        pg.goto(f'{BASE}/#/join/{code}')
        pg.wait_for_selector('.composer', timeout=30000)
        return pg

    def rt_day(pg):
        pg.evaluate("localStorage.setItem('e2e-ahead', String(Number(localStorage.getItem('e2e-ahead') ?? 0) + 86_400_000))")
    rt_said = lambda pg: pg.locator('.ai-assistant .ai-body').all_inner_texts()
    rt_code = f'rt{os.urandom(3).hex()}'
    rt = rt_page(rt_code)
    rt.evaluate("location.hash = '#/t/ask-ai'")
    rt.locator('.ai-provider').click()
    rt.locator('.ai-keys > summary').click()
    rt.locator('.ai-settings input[name=ai-provider][value=gemini]').check()
    rt.fill('.ai-settings input[type=password]', 'AIzaSyE2EKEY-0123456789abcdefghijklmn')
    rt.locator('.ai-settings button.primary', has_text='Use it').click()
    poll_page(rt, lambda: rt.locator('.ai-settings').count() == 0, 5)
    rt_box, rt_row = rt.locator('.composer textarea'), rt.locator('.ai-routine')
    rt_box.fill('Are the backups done?')
    rt.locator('.ai-routines-open').click()
    rt_form = rt.locator('.ai-routines')
    check('routines: a new one starts with what is in the message box', rt_form.locator('textarea').input_value() == 'Are the backups done?' and rt_row.count() == 0)
    rt_form.locator('input[type=time]').fill('07:30')
    rt_form.locator('button.primary').click()
    check('routines: it is listed with its next time, and out of the message box',
          bool(poll_page(rt, lambda: rt_row.count() == 1, 5)) and 'Every day, next' in rt_row.inner_text() and '07:30' in rt_row.inner_text() and rt_box.input_value() == '', rt_row.all_inner_texts())
    rt_row.locator('.ai-routine-run').click()
    check('routines: Run asks it at once, marked as one',
          bool(poll_page(rt, lambda: rt_said(rt) == ['All fine 1.'], 20)) and rt_asked == ['Are the backups done?'] and rt.locator('.ai-user').inner_text().split('\n')[0].strip() == 'Routine',
          str((rt_said(rt), rt_asked, rt.locator('.ai-error').all_inner_texts())))
    rt.wait_for_timeout(1500)
    rt.locator('.composer .ai-toggle').click()
    rt2 = rt_page(rt_code)
    rt_day(rt)
    rt_ran = poll_page(rt, lambda: len(rt_asked) == 2 and 'All fine 2.' in rt_said(rt) + rt_said(rt2), 40)
    rt.wait_for_timeout(4000)
    check('routines: at its time it is asked with the chat off, by one of two tabs', bool(rt_ran) and rt_asked[1:] == ['Are the backups done?'], str((rt_asked, rt_said(rt), rt_said(rt2))))
    check('routines: the message box stays the room\'s', all(pg.locator('.composer .ai-toggle').get_attribute('aria-pressed') == 'false' and not pg.locator('.ai-bar').is_visible() for pg in (rt, rt2)))
    rt2.close()
    rt.reload()
    check('routines: its answer is there on the next page too, with the chat still off',
          bool(poll_page(rt, lambda: rt_said(rt) == ['All fine 1.', 'All fine 2.'], 20)) and rt.locator('.composer .ai-toggle').get_attribute('aria-pressed') == 'false', str(rt_said(rt)))
    rt.close()
    rt = rt_page(f'rt{os.urandom(3).hex()}')
    rt_row = rt.locator('.ai-routine')
    rt_day(rt)
    rt_day(rt)
    rt.wait_for_timeout(5000)
    check('routines: it is not asked in another room', len(rt_asked) == 2, str(rt_asked))
    # Switched off and changed from there, it stays off, in its own room.
    rt.locator('.composer .ai-toggle').click()
    rt.locator('.ai-routines-open').click()
    rt_row.locator('input[type=checkbox]').uncheck()
    check('routines: the switch keeps the focus', bool(poll_page(rt, lambda: 'Off' in rt_row.inner_text() and rt_row.locator('input').evaluate('e => e === document.activeElement'), 5)), rt_row.inner_text())
    rt_row.locator('button[title="Change"], button[aria-label="Change"]').first.click()
    rt.locator('.ai-routines button.primary').click()
    rt.wait_for_timeout(500)
    check('routines: changed from another room, it stays off and in its own', 'Off · in another room' in rt_row.inner_text(), rt_row.inner_text())
    rt_row.locator('input[type=checkbox]').check()
    poll_page(rt, lambda: 'next' in rt_row.inner_text(), 5)
    rt.keyboard.press('Escape')
    rt.locator('.composer .ai-toggle').click()
    rt_day(rt)
    rt.close()
    rt = rt_page(rt_code)
    rt_box, rt_row = rt.locator('.composer textarea'), rt.locator('.ai-routine')
    check('routines: missed twice, it is asked once when its room is open again', bool(poll_page(rt, lambda: 'All fine 3.' in rt_said(rt), 45)), str((rt_asked, rt_said(rt))))
    # What the person left without an answer is not asked with it, and one waits for the answer under way.
    # (The page before was closed right after its press on the button, which may not be stored.)
    if rt.locator('.composer .ai-toggle').get_attribute('aria-pressed') == 'false':
        rt.locator('.composer .ai-toggle').click()
    for words in ('Stopped, never answered', 'Held, never answered'):
        rt_box.fill(words)
        rt_box.press('Enter')
        poll_page(rt, lambda: rt_asked[-1].startswith(words), 10)
        if words.startswith('Stopped'):
            rt.locator('.composer button.primary', has_text='Stop').click()
            rt.wait_for_timeout(500)
    rt_n = len(rt_asked)
    for _ in range(3):
        rt_day(rt)
        rt.wait_for_timeout(2000)
    check('routines: one waits while an answer is under way', len(rt_asked) == rt_n, str(rt_asked[rt_n:]))
    rt.reload()
    rt.wait_for_selector('.composer .ai-bar', timeout=30000)
    check('routines: the page closed on it meanwhile, it is asked on the next one, once and by itself',
          bool(poll_page(rt, lambda: len(rt_asked) > rt_n and any(x.startswith('All fine') for x in rt_said(rt)[-1:]), 45)) and rt_asked[rt_n:] == ['Are the backups done?'], str(rt_asked[rt_n:]))
    rt.wait_for_timeout(5000)
    check('routines: and not again for each day', len(rt_asked) == rt_n + 1, str(rt_asked[rt_n:]))
    # One the AI refuses says so with the chat off, and Ask again needs it on.
    rt.locator('.ai-routines-open').click()
    rt_row.locator('button[title="Change"], button[aria-label="Change"]').first.click()
    rt.locator('.ai-routines textarea').fill('This one is refused')
    rt.locator('.ai-routines button.primary').click()
    rt.wait_for_timeout(500)
    rt.keyboard.press('Escape')
    rt.locator('.composer .ai-toggle').click()
    rt_day(rt)
    rt_again = rt.locator('.ai-error button', has_text='Ask again')
    check('routines: refused with the chat off, it says so', bool(poll_page(rt, lambda: rt_again.count() == 1, 20)))
    rt_again.click()
    check('routines: Ask again then needs the chat on, and stays', bool(poll_page(rt, lambda: rt.locator('.toast', has_text='Turn the AI on first').count() == 1, 5)) and rt_again.count() == 1)
    rt.locator('.composer .ai-toggle').click()
    rt.locator('.ai-routines-open').click()
    rt.locator('.ai-routine button[aria-label="Remove"], .ai-routine button[title="Remove"]').first.click()
    check('routines: removed, it is gone', bool(poll_page(rt, lambda: rt.locator('.ai-routines').count() == 1 and rt.locator('.ai-routine').count() == 0, 5)))
    rt_n = len(rt_asked)
    rt_day(rt)
    rt.wait_for_timeout(4000)
    check('routines: and nothing more is asked, with no page error', len(rt_asked) == rt_n and not rt_errs, str((rt_asked[rt_n:], rt_errs[:2])))
    # The AI chat and Shells are for a computer with urletc: listed once this browser met one.
    rt_listed = lambda: {'ask-ai', 'shells'} & set(rt.evaluate(LISTED))
    rt.keyboard.press('Escape')
    rt.locator('.topbar .tools-btn').click()
    rt_few = rt_listed()
    rt.keyboard.press('Escape')
    rt.evaluate("window.dispatchEvent(new CustomEvent('wt:computers', { detail: { code: 'e2e-none', open: [] } }))")
    rt.locator('.topbar .tools-btn').click()
    check('launcher: the AI chat and Shells join the first tools once a computer with urletc was met', not rt_few and rt_listed() == {'ask-ai', 'shells'}, str((rt_few, rt_listed())))
    rt_ctx.close()

    # Memory: what an answer notes for later chats in the room, whichever AI gives it.
    mm_ctx = browser.new_context()
    mm_code, mm_reqs, mm_errs = f'mm{os.urandom(3).hex()}', [], []
    MM_SAYS = {
        'one': '\n'.join(['Noted.', '', '```memory', 'room memory', 'The backups go to drive D', f'The room is {mm_code}', 'The password: hunter2hunter2', '- Ana prefers short answers', '```']),
        'two': 'To drive D.\n\n```memory\nroom memory\nthe backups go to drive D.\n```',
        'three': 'It is drive E now.\n\n```\nroom memory\n#1 (2026-12-27) The backups go to drive E\n#2\n```',
        'five': '```memory\nroom memory\nThe key hangs by the door\n```',
        'four': 'Fine.\n\n```memory\nroom memory\nThe printer is broken\n```',
    }

    def mm_model(route):
        if route.request.method == 'POST':
            mm_reqs.append(json.loads(route.request.post_data)['messages'])
            route.fulfill(status=200, headers={'content-type': 'text/event-stream', 'access-control-allow-origin': '*'}, body=_ai_sse(MM_SAYS[mm_reqs[-1][-1]['content'].split()[-1]]))
        else:
            route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET'})
    mm_ctx.route('https://generativelanguage.googleapis.com/**', mm_model)
    mm = mm_ctx.new_page()
    mm.on('pageerror', lambda e: mm_errs.append(str(e)))
    mm.on('dialog', lambda d: d.accept())
    mm.goto(f'{BASE}/#/join/{mm_code}')
    mm.wait_for_selector('.composer', timeout=30000)
    mm.evaluate("location.hash = '#/t/ask-ai'")
    mm.locator('.ai-provider').click()
    mm.locator('.ai-keys > summary').click()
    mm.locator('.ai-settings input[name=ai-provider][value=gemini]').check()
    mm.fill('.ai-settings input[type=password]', 'AIzaSyE2EKEY-0123456789abcdefghijklmn')
    mm.locator('.ai-settings button.primary', has_text='Use it').click()

    def mm_ask(text):
        n = mm.locator('.ai-assistant').count()
        mm.fill('.composer textarea', text)
        mm.locator('.composer textarea').press('Enter')
        poll_page(mm, lambda: mm.locator('.ai-assistant[aria-busy=false]').count() == n + 1, 20)
        mm.wait_for_timeout(400)
        return mm.locator('.ai-assistant').last
    # The part of the last request that is the memory, '' for none.
    mm_told = lambda: (lambda s: s[s.index('<memory>'):s.index('</memory>')] if '</memory>' in s else '')(mm_reqs[-1][0]['content'])
    mm_kept = lambda: poll_page(mm, lambda: mm.locator('.ai-kept').last.inner_text(), 5) or ''
    mm_one = mm_ask('Question one')
    check('memory: the first chat in a room is told there is none', '(none yet)' in mm_told(), mm_told())
    check('memory: an answer says what it noted, without its block, a room code or a password',
          'The backups go to drive D · Ana prefers short answers' in mm_kept() and mm_one.locator('.ai-body').inner_text().strip() == 'Noted.', str((mm_kept(), mm_one.inner_text())))
    mm.locator('.ai-new').click()
    mm_two = mm_ask('Question two')
    check('memory: a new chat starts with it and with nothing else of the one before',
          'The backups go to drive D' in mm_told() and '#2' in mm_told() and [m['role'] for m in mm_reqs[-1]] == ['system', 'user'] and 'hunter2' not in str(mm_reqs[-1]), str(mm_reqs[-1])[-600:])
    check('memory: what it holds already is not noted again', mm_two.locator('.ai-kept').count() == 0 and mm_two.locator('.ai-body').inner_text().strip() == 'To drive D.', mm_two.inner_text())
    mm_ask('Question three')
    mm.locator('.ai-kept').last.click()
    mm_notes = lambda: mm.locator('.ai-note > span:first-child').all_inner_texts()
    check('memory: an answer corrects a note and removes another, also in a block that lost its name', bool(poll_page(mm, lambda: mm_notes() == ['The backups go to drive E'], 5)), str(mm_notes()))
    mm.fill('.ai-memory input.full', 'The lab is upstairs')
    mm.locator('.ai-memory button.primary').click()
    check('memory: a note can be added by hand', bool(poll_page(mm, lambda: mm_notes() == ['The backups go to drive E', 'The lab is upstairs'], 5)), str(mm_notes()))
    mm.locator('.ai-note button').first.click()
    check('memory: and taken out', bool(poll_page(mm, lambda: mm_notes() == ['The lab is upstairs'], 5)), str(mm_notes()))
    mm.fill('.ai-memory input.full', 'A senha do wifi: hunter2hunter2')
    mm.locator('.ai-memory button.primary').click()
    check('memory: a password is refused, in other languages too', mm.locator('.toast', has_text='passwords and codes are not kept').count() == 1 and mm_notes() == ['The lab is upstairs'], str(mm_notes()))
    mm.keyboard.press('Escape')
    mm_five = mm_ask('Question five')
    check('memory: the same chat no longer carries what was taken out', len(mm_reqs[-1]) > 4 and 'The backups go to drive E' not in str(mm_reqs[-1]) and 'room memory' not in str(mm_reqs[-1][1:]), str(mm_reqs[-1])[-900:])
    check('memory: an answer that only notes something says so', mm_five.locator('.ai-body').inner_text().strip() == 'Noted.' and 'The key hangs by the door' in mm_kept(), mm_five.inner_text())
    mm_tab = mm_ctx.new_page()
    mm_tab.goto(f'{BASE}/#/join/{mm_code}')
    mm_tab.wait_for_selector('.ai-new:enabled', timeout=30000)
    mm.locator('.ai-kept').last.click()
    mm.locator('.ai-memory-on').uncheck()
    mm.keyboard.press('Escape')
    mm_tab.locator('.ai-provider').click()
    check('memory: turned off in one tab, it is off in the others', mm_tab.locator('.ai-settings [data-source=memory]').get_attribute('aria-pressed') == 'false')
    mm_tab.close()
    mm_four = mm_ask('Question four')
    check('memory: off, it is neither sent nor added to', not mm_told() and 'room memory' not in mm_reqs[-1][0]['content'] and mm_four.locator('.ai-kept').count() == 0, str((mm_told(), mm_four.inner_text())))
    mm.locator('.ai-provider').click()
    mm.locator('.ai-settings [data-source=memory]').click()
    check('memory: the settings turn it on again, and say how many notes there are', mm.locator('.ai-settings [data-source=memory]').inner_text().split() == ['Memory', '2'], mm.locator('.ai-settings [data-source=memory]').inner_text())
    mm.keyboard.press('Escape')
    mm.goto(f'{BASE}/#/join/mm{os.urandom(3).hex()}')
    mm.reload()
    mm.wait_for_selector('.ai-new:enabled', timeout=30000)
    mm_ask('Question four')
    check('memory: another room has its own', '(none yet)' in mm_told() and 'lab' not in mm_told() and 'The printer is broken' in mm_kept(), mm_told())
    check('memory: no page error', not mm_errs, str(mm_errs[:2]))
    mm_ctx.close()

    # Notices: beside the message box where there is room for them, above it where there is not.
    _toast_at = {}
    for _w in (1600, 1280, 390):
        page.set_viewport_size({'width': _w, 'height': 860})
        page.wait_for_timeout(300)
        _toast_at[_w] = page.evaluate("[parseFloat(getComputedStyle(document.querySelector('#toasts')).bottom), document.querySelector('.composer-wrap').offsetHeight + 16]")
    page.set_viewport_size({'width': 1280, 'height': 860})
    check('notices: in the corner beside the message box, and above it in a narrower window',
          _toast_at[1600][0] == 16 and all(_toast_at[w][0] == _toast_at[w][1] > 60 for w in (1280, 390)), str(_toast_at))

    # --- 13g3. dictation page: a recognizer that keeps going, spoken punctuation, errors that say what to do ---
    # SpeechRecognition is replaced by a stand-in the test drives: results, errors and the
    # end of a session arrive when the test says, as the browser's service would send them.
    # It also keeps the real available({processLocally: true}) away from Playwright's headless
    # shell, whose renderer crashes on it (Chrome and full Chromium answer it).
    page.evaluate("location.hash = '#/t/stt'")
    _stt = page.locator('details.card[data-tool="stt"]').last
    _stt.locator('button', has_text='Dictate').wait_for(timeout=15000)
    check('stt: the card offers Dictate and no longer a Live button',
          _stt.locator('button', has_text='Dictate').count() == 1 and _stt.locator('button', has_text='Live').count() == 0)
    with ctx.expect_page() as _dnew:
        _stt.locator('button', has_text='Dictate').click()
    _dp = _dnew.value
    check('stt: Dictate opens the dictation page in a tab of its own', bool(poll_page(_dp, lambda: _dp.url.endswith('/#/dictate'), 5)), _dp.url)
    _dp.close()
    _stt.locator(':scope > summary').click()
    FAKE_SR = """
      window.__sr = []
      class FakeSR {
        constructor() { this.continuous = false; this.interimResults = false; this.lang = ''; window.__sr.push(this) }
        start() { this.started = true }
        stop() { setTimeout(() => this.onend && this.onend(), 0) }
        abort() { setTimeout(() => this.onend && this.onend(), 0) }
      }
      FakeSR.available = async ({ processLocally }) => (processLocally ? 'unavailable' : 'available')
      window.SpeechRecognition = FakeSR
      window.webkitSpeechRecognition = FakeSR
      window.__emit = (i, results, resultIndex) =>
        window.__sr[i].onresult({ resultIndex, results: results.map(([t, fin]) => Object.assign([{ transcript: t }], { isFinal: fin })) })
      window.__err = (i, error) => window.__sr[i].onerror({ error, message: '' })
      window.__end = (i) => window.__sr[i].onend()
    """
    dctx = browser.new_context(locale='pt-BR', viewport={'width': 1000, 'height': 760})
    dctx.add_init_script(FAKE_SR)
    dpg = dctx.new_page()
    _derrs = []
    dpg.on('pageerror', lambda e: _derrs.append(str(e)))
    dpg.goto(f'{BASE}/#/dictate')
    dpg.wait_for_selector('.dict-text', timeout=20000)
    _dengines = dpg.locator('select.dict-engine option').evaluate_all('(os) => os.map((o) => o.value)')
    check('dictate: with no on-device pack the online service comes first, Whisper is offered too', _dengines == ['cloud', 'whisper'], str(_dengines))
    dpg.locator('.dict-mic').click()
    check('dictate: the online service asks once, on the page, before listening',
          poll_page(dpg, lambda: dpg.locator('.dict-fixes button.primary').count() == 1, 3) and dpg.evaluate('window.__sr.length') == 0)
    dpg.locator('.dict-fixes button.primary').click()
    _dstart = poll_page(dpg, lambda: dpg.evaluate('window.__sr.length === 1 && window.__sr[0].started'), 5)
    check('dictate: it listens continuously in the language of the page',
          bool(_dstart) and dpg.evaluate('[window.__sr[0].lang, window.__sr[0].continuous, window.__sr[0].interimResults]') == ['pt-BR', True, True],
          str(dpg.evaluate('window.__sr.map((r) => [r.lang, r.continuous, r.interimResults])')))
    dpg.evaluate("__emit(0, [['olá', false]], 0)")
    check('dictate: words still being recognized show apart from the text', dpg.locator('.dict-interim').inner_text().strip() == 'olá' and dpg.input_value('.dict-text') == '')
    dpg.evaluate("__emit(0, [['olá mundo vírgula tudo bem ponto de interrogação', true]], 0)")
    check('dictate: a final phrase lands in the text, with spoken punctuation and a capital',
          dpg.input_value('.dict-text') == 'Olá mundo, tudo bem?', repr(dpg.input_value('.dict-text')))
    dpg.evaluate("__err(0, 'no-speech'); __end(0)")
    check('dictate: a silence that ends the session starts another without a word', bool(poll_page(dpg, lambda: dpg.evaluate('window.__sr.length') == 2, 5)))
    dpg.evaluate("__emit(1, [['nova linha sim', false]], 0)")
    dpg.evaluate('__end(1)')
    check('dictate: words in progress when a session ends are kept',
          poll_page(dpg, lambda: dpg.input_value('.dict-text') == 'Olá mundo, tudo bem?\nSim', 3), repr(dpg.input_value('.dict-text')))
    poll_page(dpg, lambda: dpg.evaluate('window.__sr.length') == 3, 5)
    dpg.evaluate("__err(2, 'not-allowed'); __end(2)")
    _dstatus = dpg.locator('.dict-status').inner_text()
    check('dictate: a blocked microphone stops, says where to allow it and offers to try again',
          poll_page(dpg, lambda: 'microfone' in dpg.locator('.dict-status').inner_text().lower(), 3)
          and dpg.locator('.dict-fixes button').count() >= 1 and poll_page(dpg, lambda: dpg.evaluate('window.__sr.length') == 3, 1), _dstatus)
    dpg.wait_for_timeout(800)
    dpg.reload()
    dpg.wait_for_selector('.dict-text', timeout=20000)
    check('dictate: the text survives a reload', poll_page(dpg, lambda: dpg.input_value('.dict-text') == 'Olá mundo, tudo bem?\nSim', 3), repr(dpg.input_value('.dict-text')))

    # Notes: the picker opens another one, and the last words go to the note they were said for.
    def _dlisten():
        n = dpg.evaluate('window.__sr.length')
        dpg.locator('.dict-mic').click()
        poll_page(dpg, lambda: dpg.evaluate('window.__sr.length') > n, 5)
        return dpg.evaluate('window.__sr.length') - 1

    # The service gives its last words after it is told to stop.
    dpg.evaluate("""() => {
      const stop = window.SpeechRecognition.prototype.stop
      window.SpeechRecognition.prototype.stop = function () {
        const last = this.last
        if (!last) return stop.call(this)
        setTimeout(() => { this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: last }], { isFinal: true })] }); this.onend() }, 400)
      }
    }""")
    _di = _dlisten()
    dpg.evaluate('(i) => { window.__sr[i].last = "fim da primeira" }', _di)
    dpg.locator('.dict-bar button[aria-label="Nova nota"]').click()
    poll_page(dpg, lambda: dpg.locator('.dict-mic.on').count() == 0, 5)
    dpg.fill('.dict-text', 'Segunda nota')
    dpg.wait_for_timeout(900)
    _dsecond = dpg.input_value('.dict-text')
    dpg.locator('select.dict-notes').select_option(index=1)
    check('dictate: another note opens from the list, with the last words said for it',
          _dsecond == 'Segunda nota' and poll_page(dpg, lambda: dpg.input_value('.dict-text') == 'Olá mundo, tudo bem?\nSim fim da primeira', 4), repr((_dsecond, dpg.input_value('.dict-text'))))
    _di = _dlisten()
    dpg.locator('select.dict-lang').select_option('en-US')
    check('dictate: another language chosen while dictating goes on in it',
          poll_page(dpg, lambda: dpg.evaluate('(i) => window.__sr.length > i + 1 && window.__sr.at(-1).lang === "en-US" && window.__sr.at(-1).started', _di), 5),
          str(dpg.evaluate('window.__sr.map((r) => r.lang)')))
    dpg.locator('.dict-mic').click()
    poll_page(dpg, lambda: dpg.locator('.dict-mic.on').count() == 0, 5)

    # A second tab with the same note: what one saves shows in the other, and the older copy is
    # not written back when that tab closes.
    dp2 = dctx.new_page()
    dp2.goto(f'{BASE}/#/dictate')
    dp2.wait_for_selector('.dict-text', timeout=20000)
    dpg.fill('.dict-text', 'Texto novo da primeira aba')
    _dsync = poll_page(dp2, lambda: dp2.input_value('.dict-text') == 'Texto novo da primeira aba', 5)
    dp2.close(run_before_unload=True)
    dpg.wait_for_timeout(500)
    dpg.reload()
    dpg.wait_for_selector('.dict-text', timeout=20000)
    check('dictate: two tabs on the same note keep the newest text',
          _dsync and poll_page(dpg, lambda: dpg.input_value('.dict-text') == 'Texto novo da primeira aba', 3), repr((_dsync, dpg.input_value('.dict-text'))))
    check('dictate: no page error', not _derrs, str(_derrs[:3]))
    dctx.close()

    # --- 13g4. dictation into the message box: offered when the microphone goes on, sent only by hand ---
    bctx = browser.new_context(locale='en-US', viewport={'width': 1280, 'height': 800}, permissions=['microphone'])
    bctx.add_init_script(FAKE_SR)
    bpg = bctx.new_page()
    bpg.set_default_timeout(8000)
    _berrs = []
    bpg.on('pageerror', lambda e: _berrs.append(str(e)))
    bpg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    bpg.wait_for_selector('.composer textarea', timeout=30000)
    B_BOX, B_ROW = '.composer textarea', '.composer .dictate-row'
    def _bsent(text):
        return bpg.locator('.msg', has_text=text).count()
    def _bmic():
        bpg.locator('.composer .bar button[title^="Share your microphone"]').click()
    bpg.fill(B_BOX, 'Before after')
    bpg.evaluate("(q) => document.querySelector(q).setSelectionRange(6, 6)", B_BOX)
    _bmic()
    _bwrite = bpg.locator('.mic-writes button', has_text='In the message box')
    _bwrite.wait_for(timeout=15000)
    check('box dictation: nothing listens for text until it is asked for', bpg.evaluate('window.__sr.length') == 0 and bpg.locator(B_ROW).count() == 0)
    _bwrite.click()
    check('box dictation: the offer leaves the feed once it is taken', bool(poll_page(bpg, lambda: bpg.locator('.mic-writes').count() == 0, 5)))
    _bask = bpg.locator(f'{B_ROW} button.primary')
    check('box dictation: the online service asks once, over the box, before listening',
          bool(poll_page(bpg, lambda: _bask.count() == 1, 8)) and bpg.evaluate('window.__sr.length') == 0,
          bpg.locator(B_ROW).inner_text() if bpg.locator(B_ROW).count() else 'no row')
    _bask.click()
    check('box dictation: it listens in the language of the page',
          bool(poll_page(bpg, lambda: bpg.evaluate('window.__sr.length === 1 && window.__sr[0].started && window.__sr[0].lang.startsWith("en")'), 5)),
          str(bpg.evaluate('window.__sr.map((r) => [r.lang, r.started])')))
    bpg.evaluate("__emit(0, [['the build', false]], 0)")
    check('box dictation: words still being recognized show over the box and not in it',
          bpg.locator('.dictate-interim').inner_text().strip() == 'the build' and bpg.input_value(B_BOX) == 'Before after')
    bpg.evaluate("__emit(0, [['the build failed comma', true]], 0)")
    check('box dictation: what was said goes in where the caret is, with spoken punctuation',
          bool(poll_page(bpg, lambda: bpg.input_value(B_BOX) == 'Before the build failed, after', 3)), repr(bpg.input_value(B_BOX)))
    check('box dictation: nothing is sent by itself', _bsent('the build failed') == 0)
    # Send ends the dictation, and takes along the words that show over the box and are not in it yet.
    bpg.evaluate("__emit(0, [['the build failed comma', true], ['twice', false]], 1)")
    bpg.locator('.composer .bar button', has_text='Send').click()
    check('box dictation: Send takes along the words still shown over the box, in one message',
          bool(poll_page(bpg, lambda: _bsent('Before the build failed, twice after') == 1 and bpg.input_value(B_BOX) == '', 5)),
          repr((bpg.input_value(B_BOX), bpg.locator('.msg').all_inner_texts()[-2:])))
    check('box dictation: it has stopped and its line is gone', bool(poll_page(bpg, lambda: not bpg.locator(B_ROW).is_visible(), 5)))
    bpg.evaluate("__emit(0, [['late words', true]], 0)")
    check('box dictation: a word that comes after the end is not written in the next message', bpg.input_value(B_BOX) == '', repr(bpg.input_value(B_BOX)))
    # The microphone the room hears is apart from it, and the offer is not repeated.
    bpg.locator('.composer .bar button[title*="Stop sharing"]').click()
    bpg.wait_for_timeout(600)
    _bmic()
    bpg.locator('.composer .bar button[title="Mute your microphone"]').wait_for(timeout=10000)
    bpg.wait_for_timeout(800)
    check('box dictation: the offer comes once for each page', bpg.locator('.mic-writes').count() == 0)
    bpg.locator('.composer .bar button[title*="Stop sharing"]').click()
    bpg.locator('.topbar .tools-btn').click()
    bpg.locator('.tool-more').click()
    bpg.locator('.tool-item > button.tool-open', has_text='AI chat').click()
    bpg.wait_for_timeout(600)
    _bmic()
    check('box dictation: with the AI chat on, the microphone offers it again',
          bool(poll_page(bpg, lambda: bpg.locator('.mic-writes button', has_text='In the message box').count() == 1, 8)))
    bpg.locator('.mic-writes button', has_text='In the message box').click()
    _bn = poll_page(bpg, lambda: bpg.evaluate('window.__sr.length === 2 && window.__sr[1].started'), 6)
    bpg.evaluate("__emit(1, [['why did it fail question mark', true]], 0)")
    check('box dictation: the consent given once is kept, and a question can be said to the AI chat',
          bool(_bn) and bool(poll_page(bpg, lambda: bpg.input_value(B_BOX) == 'Why did it fail?', 3)), repr(bpg.input_value(B_BOX)))
    bpg.locator(f'{B_ROW} button[title="Stop dictating"]').click()
    check('box dictation: its X stops it and leaves what was written',
          bool(poll_page(bpg, lambda: not bpg.locator(B_ROW).is_visible(), 5)) and bpg.input_value(B_BOX) == 'Why did it fail?')
    bpg.fill(B_BOX, '')
    # The microphone need not be shared with anybody.
    bpg.locator('.composer .bar button[title*="Stop sharing"]').click()
    bpg.locator('.topbar .tools-btn').click()
    bpg.keyboard.type('dictate')
    bpg.locator('.tool-item > button.tool-open', has_text='Dictate').first.click()
    check('box dictation: it starts from the tools with the microphone shared with nobody',
          bool(poll_page(bpg, lambda: bpg.evaluate('window.__sr.length === 3 && window.__sr[2].started'), 6))
          and bpg.locator('.composer .bar button[title^="Share your microphone"]').is_visible(), str(bpg.evaluate('window.__sr.length')))
    bpg.evaluate("__err(2, 'not-allowed'); __end(2)")
    check('box dictation: a blocked microphone says so over the box',
          bool(poll_page(bpg, lambda: 'microphone' in bpg.locator(B_ROW).inner_text().lower(), 3)), bpg.locator(B_ROW).inner_text())
    check('box dictation: no page error', not _berrs, str(_berrs[:3]))
    bctx.close()

    # --- 13h. locale drives the default generator region, pt-BR gives Brazil ---
    ctx2 = browser.new_context(locale='pt-BR')
    pg2 = ctx2.new_page()
    pg2.goto(f'{BASE}/#/t/generators')
    pg2.wait_for_selector('.gen-row', timeout=20000)
    check('pt-BR locale defaults region to Brazil', pg2.locator('details.card select').input_value() == 'br')
    check('pt-BR default exposes CPF', pg2.locator('.gen-row', has=pg2.locator('.gen-label', has_text=re.compile('^CPF$'))).count() == 1)
    check('fresh profile: sidebar collapsed by default', not pg2.locator('.sidebar').is_visible())
    ctx2.close()

    # --- 13i. invite link: copying it lets another page land in the same room ---
    page.locator('.topbar button[data-tool="connect"]').click()
    page.wait_for_selector('.modal', timeout=3000)
    page.locator('.modal button', has_text='Copy invite link').click()
    invite = clip_after(page, lambda t: t.startswith(BASE) and f'#/join/{OWN_CODE}' in t)
    check('invite link format (#/join/<code>)', invite.startswith(BASE) and f'#/join/{OWN_CODE}' in invite, invite)
    page.keyboard.press('Escape')
    page.wait_for_timeout(200)
    pg3 = ctx.new_page()
    pg3.goto(invite)
    pg3.wait_for_selector('.composer', timeout=20000)
    try:
        pg3.wait_for_function(
            f"() => (document.querySelector('button.code-chip')?.textContent || '').trim().toLowerCase() === '{OWN_CODE}'",
            timeout=20000)
        check('invite link auto-joins the room', True)
    except Exception:
        chip3 = pg3.locator('button.code-chip').inner_text() if pg3.locator('button.code-chip').count() else 'no chip'
        check('invite link auto-joins the room', False, chip3)
    pg3.close()

    # --- 13i2. public-list invite (?p=1): a question that survives a reload ---
    # A "?p=1" invite link says the sender is on the public list. Joining it makes a device
    # visible to every other user, so the link may only ask. The first syncCodeUrl() rewrites
    # the address bar from this device's own state and drops the flag, so the pending question
    # has to be stored: without that, a reload throws the invitation away in silence.
    def presence_box(pg):
        # The public list is switched in Settings. Its card opens from Tools, which leaves the
        # address bar, and so the #/join link under test, as it is.
        box = pg.locator('details.card[data-tool="settings"] input.presence-chk')
        if box.count() == 0:
            pg.locator('.topbar button', has_text='Tools').first.click()
            pg.locator('.menu.tool-grid button.tool-open[data-tool="settings"]').click()
            box.first.wait_for(timeout=10000)
            pg.keyboard.press('Escape')
        return box.last

    # Its own code room, so these contexts never become peers of the main page.
    PRES_CODE = 'p' + os.urandom(3).hex()
    pctx = browser.new_context()
    ppg = pctx.new_page()
    ppg.goto(f'{BASE}/#/join/{PRES_CODE}?p=1')
    ppg.wait_for_selector('.composer', timeout=20000)
    try:
        ppg.wait_for_selector('.presence-offer', timeout=15000)
    except Exception:
        pass
    check('?p=1 asks whether to join the public list', ppg.locator('.presence-offer').count() == 1)
    check('?p=1 does not join the public list on its own', not presence_box(ppg).is_checked())
    ppg.reload()
    ppg.wait_for_selector('.composer', timeout=20000)
    try:
        ppg.wait_for_selector('.presence-offer', timeout=15000)
    except Exception:
        pass
    check('the public-list invite is re-offered after a reload',
          ppg.locator('.presence-offer').count() == 1, ppg.evaluate('location.hash'))
    check('the re-offered invite still has not joined the public list', not presence_box(ppg).is_checked())
    # The chromeless stage route returns before the presence bootstrap, so an OBS browser
    # source neither raises the question nor spends one of the offers behind it. Its own
    # page, because a goto that only changes the hash never remounts, and the chromeless
    # assertion guards against that: without it a page that stayed on the console route
    # would report a clean pass.
    spg = pctx.new_page()
    spg.goto(f'{BASE}/#/stage/{PRES_CODE}')
    spg.wait_for_selector('.app-shell', timeout=20000)
    spg.wait_for_timeout(1500)
    check('the stage route entered chromeless mode',
          spg.evaluate("document.documentElement.classList.contains('stage-view')"))
    check('the stage route never offers the public list', spg.locator('.presence-offer').count() == 0)
    spg.close()
    # A page opened at the plain #/join URL: nothing in this address bar says "?p=1", so an
    # offer here can only have come out of storage. syncCodeUrl strips the flag on its own
    # schedule (it waits on the code-room join), so asserting on the address bar instead
    # would be asserting on relay timing.
    ppg.close()
    ppg = pctx.new_page()
    ppg.goto(f'{BASE}/#/join/{PRES_CODE}')
    ppg.wait_for_selector('.composer', timeout=20000)
    try:
        ppg.wait_for_selector('.presence-offer', timeout=15000)
    except Exception:
        pass
    check('the pending invite is offered on a URL that never carried ?p=1',
          ppg.locator('.presence-offer').count() == 1, ppg.evaluate('location.hash'))
    _accept = ppg.locator('.presence-offer button', has_text='Turn it on')
    check('the public-list invite can be accepted', _accept.count() == 1)
    if _accept.count():
        _accept.click()
        ppg.wait_for_timeout(500)
        check('accepting the invite turns the public list on', presence_box(ppg).is_checked())
        ppg.reload()
        ppg.wait_for_selector('.composer', timeout=20000)
        ppg.wait_for_timeout(2500)
        check('an accepted invite is not offered again', ppg.locator('.presence-offer').count() == 0)
        check('an accepted invite leaves the public list on', presence_box(ppg).is_checked())
    pctx.close()

    # Declining is final too: the question is recorded as closed, so no reload re-asks.
    dctx = browser.new_context()
    dpg = dctx.new_page()
    dpg.goto(f'{BASE}/#/join/{PRES_CODE}?p=1')
    dpg.wait_for_selector('.composer', timeout=20000)
    try:
        dpg.wait_for_selector('.presence-offer', timeout=15000)
    except Exception:
        pass
    _declined = dpg.locator('.presence-offer button', has_text='Not now')
    check('the public-list invite can be declined', _declined.count() == 1)
    if _declined.count():
        _declined.click()
        dpg.wait_for_timeout(300)
        dpg.reload()
        dpg.wait_for_selector('.composer', timeout=20000)
        dpg.wait_for_timeout(2500)
        check('a declined invite is not offered again', dpg.locator('.presence-offer').count() == 0)
        check('declining leaves the public list off', not presence_box(dpg).is_checked())
    dctx.close()

    # Ignoring it is bounded: the invite is raised a fixed number of times and then drops, so
    # an invitation nobody answers cannot become a prompt on every visit. Each pass opens the
    # ?p=1 link again rather than reloading, because that is the case the budget has to hold
    # against: the flag is still in the address bar when the app mounts (syncCodeUrl only
    # strips it once the code room is joined), and a mount that re-armed on it would ask
    # forever.
    offers = presence_invite_offers()
    ictx = browser.new_context()
    seen = []
    for i in range(offers + 1):
        ipg = ictx.new_page()
        ipg.goto(f'{BASE}/#/join/{PRES_CODE}?p=1')
        ipg.wait_for_selector('.composer', timeout=20000)
        # The spent offer is written down before the offer renders, so a read that beats the
        # render still uses one up. The last pass looks for an absence, which needs a wait.
        if i < offers:
            try:
                ipg.wait_for_selector('.presence-offer', timeout=15000)
            except Exception:
                pass
        else:
            ipg.wait_for_timeout(2500)
        seen.append(ipg.locator('.presence-offer').count())
        ipg.close()
    check(f'reopening an ignored ?p=1 link asks {offers} times and then stops',
          seen == [1] * offers + [0], str(seen))
    ictx.close()

    # --- 13j. composer: typing a join code connects ---
    # The placeholder names the field and does not explain join codes; the room-link
    # button in the topbar is the discovery path. Assert the behaviour and that the
    # placeholder stayed short, rather than pinning any particular wording.
    ph = page.locator('.composer textarea').get_attribute('placeholder') or ''
    check('placeholder names the field without a lecture', 0 < len(ph) <= 48 and 'join code' not in ph, ph)
    page.locator('.composer textarea').fill(TYPED_CODE)
    page.locator('.composer textarea').press('Enter')
    try:
        page.wait_for_function(
            "c => (document.querySelector('button.code-chip')?.textContent || '').trim() === c",
            arg=TYPED_CODE.upper(), timeout=20000)
        check('typed join code connects', True)
    except Exception:
        check('typed join code connects', False, page.locator('button.code-chip').inner_text())
    check('auto-join announced in feed', page.locator('.sys', has_text='is a join code').count() >= 1)

    # --- 13k. mic share: live captions offered once (opt-in, on-device) ---
    page.locator('.composer .bar button[title^="Share your microphone"]').click()
    try:
        page.wait_for_selector('.sys button', timeout=10000)
        _offer = page.locator('.sys.mic-writes')
        check('mic share offers to write what is said, in the message box or as live captions',
              _offer.count() == 1 and [b.strip() for b in _offer.locator('button').all_inner_texts()] == ['In the message box', 'As live captions'],
              str(_offer.locator('button').all_inner_texts()))
    except Exception:
        check('mic share offers to write what is said, in the message box or as live captions', False, 'no offer card appeared')
    check('a live microphone shows one microphone button, the mute, and the stop button beside it',
          page.locator('.composer .bar button[title="Mute your microphone"]').is_visible()
          and not page.locator('.composer .bar button[title^="Share your microphone"]').is_visible()
          and page.locator('.composer .bar button[title*="Stop sharing"]').is_visible())
    # The browser's stand-in microphone beeps.
    MIC_LEVEL = """() => {
      const b = document.querySelector('.composer .bar .live-toggle:not(.hidden)'), f = b?.querySelector('.mic-fill')
      return b && { level: +b.style.getPropertyValue('--level'), cut: f && +getComputedStyle(f).clipPath.match(/[\\d.]+/)[0] }
    }"""
    mic_top = poll_page(page, lambda: (lambda m: m if m and m['level'] > 0.2 else None)(page.evaluate(MIC_LEVEL)), 10, 0.05)
    check('the microphone fills with the sound it picks up', bool(mic_top) and mic_top['cut'] is not None and mic_top['cut'] < 55, str(mic_top))
    page.locator('.composer .bar button[title="Mute your microphone"]').click()
    page.wait_for_timeout(700)
    mic_off = page.evaluate(MIC_LEVEL)
    check('and shows no level while it is muted', mic_off == {'level': 0, 'cut': None}, str(mic_off))
    page.locator('.composer .bar button[title="Unmute your microphone"]').click()
    mic_again = poll_page(page, lambda: (lambda m: m if m and m['level'] > 0.2 else None)(page.evaluate(MIC_LEVEL)), 10, 0.05)
    check('and fills again once it is back on', bool(mic_again), str(page.evaluate(MIC_LEVEL)))
    check('captions stay off until opted in', not page.locator('.captions').is_visible())
    # The captions strip is collapsible (minimize keeps transcribing) as well as
    # dismissable. Both controls are wired while the strip is hidden, since opt-in gates
    # the Whisper worker, which headless cannot run.
    check('captions have a minimize (collapse) control', page.locator('.captions button[title*="Minimize"]').count() == 1)
    check('captions have a separate off control', page.locator('.captions button[title*="Turn captions off"]').count() == 1)
    # Present only if the share above started; a missing button would wait out the default
    # timeout and abort the run before the summary.
    _stop = page.locator('.composer .bar button[title*="Stop sharing"]')
    if _stop.is_visible():
        _stop.click()
    page.wait_for_timeout(300)

    # --- 13k2. video tiles region is collapsible (streams keep running) ---
    check('tiles region hidden when nothing is shared', not page.locator('.tiles-region').is_visible())
    check('mute/blank toggles stay hidden until something is published',
          not page.locator('.composer .bar button[title*="Mute your microphone"]').is_visible()
          and not page.locator('.composer .bar button[title*="your camera o"]').is_visible())
    check('and the stop button with them', not page.locator('.composer .bar button[title*="Stop sharing"]').is_visible())
    page.locator('.composer .bar button[title^="Share your camera"]').click()
    try:
        page.wait_for_selector('.tiles .stage-tile', timeout=10000)
        check('sharing camera shows a video tile', page.locator('.tiles .stage-tile').count() >= 1)
        check('tiles region now visible', page.locator('.tiles-region').is_visible())
        # Only a screen share expands the stage. A camera doing it too would hide the feed
        # every time anyone turned a webcam on.
        check('a camera share leaves the stage at its usual size',
              not page.evaluate("document.documentElement.classList.contains('stage-max')"))
        tcol = page.locator('.tiles-head button[title*="Collapse"]')
        check('tiles region has a collapse toggle', tcol.count() == 1)
        # stage controls live in the head row, next to the source count
        check('with one source the stage head has nothing to arrange and no number to give',
              page.locator('.tiles-head .stage-layouts button').count() == 3 and not page.locator('.tiles-head .stage-layouts').is_visible()
              and not page.locator('.tiles-head .stage-count').is_visible() and not page.locator('.tiles .stage-tile .tile-pin').is_visible())
        exp = page.locator('.tiles-head button[title*="Expand the stage"]')
        check('stage has an expand-to-window toggle', exp.count() == 1)
        exp.click()
        page.wait_for_timeout(200)
        # 1280x720, a wide window: the feed stays as a column beside the expanded stage.
        check('expanding the stage moves the feed into a column beside it',
              page.evaluate("document.documentElement.classList.contains('stage-max')")
              and page.evaluate("() => document.querySelector('.feed').getBoundingClientRect().left"
                                " >= document.querySelector('.tiles-region').getBoundingClientRect().right - 1"))
        page.locator('.tiles-head button[title*="Shrink the stage"]').click()
        page.wait_for_timeout(200)
        check('shrinking the stage restores the feed', page.locator('.feed').is_visible())
        # a live camera exposes a blank-camera toggle that flips track.enabled
        cam_mute = page.locator('.composer .bar button[title="Turn your camera off"]')
        check('sharing camera reveals a camera-off toggle', cam_mute.count() == 1)
        cam_mute.click()
        page.wait_for_timeout(150)
        check('camera-off disables the track, it does not stop it',
              page.evaluate("!!document.querySelector('video.tile')") )
        check('camera-off toggle flips to on', page.locator('.composer .bar button[title="Turn your camera on"]').count() == 1)
        page.locator('.composer .bar button[title="Turn your camera on"]').click()
        page.wait_for_timeout(150)
        # a peer tile double-click affordance is advertised in the fullscreen control
        check('tile fullscreen control is labelled per source',
              page.locator('.stage-tile button[title^="Full screen "]').count() >= 1)
        tcol.click()
        page.wait_for_timeout(200)
        check('collapsing hides the tiles grid', not page.locator('.tiles').is_visible())
        check('but the stream keeps running (tile still in DOM)', page.locator('.tiles .stage-tile').count() >= 1)
        tcol.click()
        page.wait_for_timeout(200)
        check('expanding shows the tiles grid again', page.locator('.tiles').is_visible())
    except Exception as e:
        check('sharing camera shows a video tile', False, str(e)[:160])
    _stop = page.locator('.composer .bar button[title*="Stop sharing"]')
    if _stop.is_visible():
        _stop.click()
    # Poll instead of sleeping a fixed 300ms. A loaded runner still had the region on screen
    # when the check ran, which failed a run for timing rather than for behaviour. This still
    # fails if the region never hides, it just stops calling a slow teardown a broken one.
    hidden = False
    for _ in range(50):
        if not page.locator('.tiles-region').is_visible():
            hidden = True
            break
        page.wait_for_timeout(100)
    check('stopping share hides the tiles region again', hidden)

    # --- 13k3. close guard: live media arms it, independently of the stored preference ---
    # beforeunload cannot be observed from Playwright, so close-guard.ts mirrors its
    # arming decision on <html data-close-guard>; a real camera share drives the publish
    # and unpublish paths under it.
    def guard_armed():
        return page.evaluate("document.documentElement.dataset.closeGuard") == 'on'

    def set_ask_on_close(on):
        """Flip the preference through the Settings checkbox, the only control for it."""
        page.evaluate("location.hash = '#/t/settings'")
        page.wait_for_selector('details.card[data-tool="settings"] input[type=checkbox]', timeout=10000)
        page.wait_for_timeout(300)
        box = page.locator('details.card[data-tool="settings"]').last.locator('label', has_text='Ask when closing tab').locator('input[type=checkbox]')
        if box.is_checked() != on:
            box.click()
            page.wait_for_timeout(300)

    set_ask_on_close(False)
    check('close guard: off with no share and the preference off', not guard_armed())
    page.locator('.composer .bar button[title^="Share your camera"]').click()
    try:
        page.wait_for_selector('.tiles .stage-tile', timeout=10000)
        check('close guard: a live share arms it while the preference is off', guard_armed())
        set_ask_on_close(True)
        check('close guard: armed with the preference on while sharing', guard_armed())
        set_ask_on_close(False)
        check('close guard: turning the preference off mid-share keeps it armed', guard_armed())
        set_ask_on_close(True)
    except Exception as e:
        check('close guard: a live share arms it while the preference is off', False, str(e)[:160])
    _stop = page.locator('.composer .bar button[title*="Stop sharing"]')
    if _stop.is_visible():
        _stop.click()
    page.wait_for_timeout(400)
    check('close guard: stopping the share keeps it armed for the preference', guard_armed())
    set_ask_on_close(False)  # restore the default, so later pages do not boot guarded
    check('close guard: disarms with nothing live and the preference off', not guard_armed())

    # --- 13l. device check tool: live preview + meter with fake devices ---
    page.evaluate("location.hash = '#/t/device-check'")
    page.wait_for_timeout(500)
    dc = page.locator('details.card').last
    check('device check renders', 'Device Check' in dc.locator('summary').first.inner_text())
    dc.locator('button', has_text='Start test').click()
    live = False
    for _ in range(30):
        if 'Live.' in dc.inner_text():
            live = True
            break
        page.wait_for_timeout(500)
    check('device check goes live (fake devices)', live, dc.inner_text()[:140])
    check('level meter present', dc.locator('.meter').count() == 1)
    check('self-view video visible', dc.locator('video.preview').is_visible())
    check('speaker test available', dc.locator('button', has_text='Test speakers').count() == 1)
    dc.locator('button', has_text='Stop').first.click()
    page.wait_for_timeout(300)
    check('device check stops cleanly', 'Stopped' in dc.inner_text())

    # --- 13m. settings: proactivity controls, persisted ---
    page.evaluate("location.hash = '#/t/settings'")
    page.wait_for_timeout(800)
    st = page.locator('details.card').last
    check('settings: by default OCR reads and never copies',
          st.locator('select.ocr-select').input_value() == 'show', st.locator('select.ocr-select').input_value())
    check('settings: captions toggle present', st.locator('input[type=checkbox]').count() >= 1)
    # The presence ("public list") tier announces you to everyone else, so unlike nearby
    # it must be opt-in, start off, and NEVER carry traffic.
    pr = st.locator('label', has_text='Public list').locator('input[type=checkbox]')
    check('settings: public-list toggle present', pr.count() == 1)
    check('settings: public list is opt-in (off by default)', not pr.is_checked())
    check('settings: public list is described as presence-only',
          'no messages, files or media' in st.locator('label', has_text='Public list').inner_text().lower())
    check('roster shows no public-list group while opted out',
          page.locator('.pgroup summary', has_text='Public list').count() == 0)
    st.locator('select.ocr-select').select_option('off')
    page.wait_for_timeout(300)
    page.evaluate("location.hash = '#/t/base64'")
    page.wait_for_timeout(300)
    page.evaluate("location.hash = '#/t/settings'")
    page.wait_for_timeout(800)
    st2 = page.locator('details.card').last
    check('settings: OCR mode persists', st2.locator('select.ocr-select').input_value() == 'off')
    about = st2.locator('p.settings-about')
    about_links = about.locator('a').evaluate_all("as => as.map(a => [a.textContent, a.href, a.target, a.rel])") if about.count() == 1 else []
    check('settings: the card ends with the source and sponsor links, opening in a new tab',
          about.count() == 1 and about_links == [
              ['Source code', 'https://github.com/bernardovazm/urletc', '_blank', 'noopener noreferrer'],
              ['Sponsor', 'https://github.com/sponsors/bernardovazm', '_blank', 'noopener noreferrer'],
              ['Buy Me a Coffee', 'https://buymeacoffee.com/bernardovazm', '_blank', 'noopener noreferrer'],
          ] and about.evaluate('p => p === p.parentElement.lastElementChild'),
          str(about_links))
    st2.locator('select.ocr-select').select_option('show')  # restore the default for reruns
    page.wait_for_timeout(200)

    # --- 13m2. Connect's public list, top-bar icons and the tile's bottom bar ---
    # A fresh context so the presence toggles below cannot seed peers into the driven page.
    ax_ctx = browser.new_context(permissions=['camera', 'microphone'])
    ax = ax_ctx.new_page()
    ax.goto(BASE)
    ax.wait_for_selector('.composer', timeout=30000)
    top_share = ax.locator('.topbar button.screen-share')
    check('Share screen shows its icon before its text',
          top_share.count() == 1
          and top_share.evaluate("e => e.firstElementChild?.tagName.toLowerCase() === 'svg'")
          and top_share.inner_text().strip() == 'Share screen',
          top_share.inner_text() if top_share.count() else 'absent')
    ax.locator('.topbar button[data-tool="connect"]').click()
    ax.wait_for_selector('.modal .group-label:has-text("Nearby")', timeout=5000)
    ax.wait_for_selector('.modal input.presence-chk', timeout=5000)
    conn_chk = ax.locator('.modal input.presence-chk').first
    check('Connect carries the public list switch with the presence-only explanation',
          conn_chk.count() == 1
          and 'no messages, files or media' in ax.locator('.modal label:has(input.presence-chk)').first.inner_text().lower())
    conn_chk.check()
    ax.keyboard.press('Escape')
    ax.evaluate("location.hash = '#/t/settings'")
    ax.wait_for_selector('details.card input.presence-chk', timeout=20000)
    set_chk = ax.locator('details.card input.presence-chk').last
    check('turning on the Connect switch turns on the Settings switch', set_chk.is_checked())
    set_chk.uncheck()
    ax.evaluate("location.hash = ''")
    ax.locator('.topbar button[data-tool="connect"]').click()
    ax.wait_for_selector('.modal input.presence-chk', timeout=5000)
    check('turning off the Settings switch updates the open Connect dialog',
          not ax.locator('.modal input.presence-chk').first.is_checked())
    ax.keyboard.press('Escape')

    ax.locator('.composer .bar button[title^="Share your camera"]').click()
    ax.wait_for_selector('.tiles .stage-tile', timeout=10000)
    tile_bar = ax.evaluate("""() => {
      const t = document.querySelector('.tiles .stage-tile');
      const bar = t && t.querySelector(':scope > .tile-foot, .tile-media > .tile-foot');
      const ctl = bar && bar.querySelector('.tile-ctl');
      const name = bar && bar.querySelector('.tile-name');
      const bs = ctl ? [...ctl.querySelectorAll('button')].filter(b => b.offsetParent) : [];
      const box = e => e.getBoundingClientRect();
      return { bar: !!bar, ctl: !!ctl,
        nameLeft: !!name && !!ctl && box(name).left < box(ctl).left,
        count: bs.length, labels: bs.map(b => b.getAttribute('aria-label') || b.title),
        minSide: bs.length ? Math.min(...bs.map(b => Math.min(box(b).width, box(b).height))) : 0,
        bottomGap: t && bar ? box(t).bottom - box(bar).bottom : -1 };
    }""")
    check('tile controls sit in a bottom bar beside the name and carry accessible names',
          tile_bar['bar'] and tile_bar['ctl'] and tile_bar['nameLeft'] and tile_bar['count'] >= 2
          and all(tile_bar['labels']) and tile_bar['minSide'] >= 24 and tile_bar['bottomGap'] < 4,
          str(tile_bar))
    ax.locator('.composer .bar button[title*="Stop sharing"]').first.click()
    ax_ctx.close()

    # ============ tools driven with real inputs: regressions ============
    # poll() is defined further down, beside the file-transfer contexts, so this section
    # carries a copy bound to the page it waits on.
    def rpoll(pg, fn, seconds, step=0.25):
        for _ in range(int(seconds / step)):
            v = fn()
            if v:
                return v
            pg.wait_for_timeout(int(step * 1000))
        return None

    def rf_open(perms=()):
        """A fresh context in a code room of its own, so no other run's peer joins it."""
        c = browser.new_context(permissions=list(perms))
        pg = c.new_page()
        pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
        pg.wait_for_selector('.composer', timeout=20000)
        return c, pg

    # An open Clipboard card leaves a paste aimed at a text field to that field, and still
    # takes one made with nothing editable focused. Its listener is document-wide and the
    # card opens by itself once clipboard-read is granted.
    rc, rp = rf_open(['clipboard-read', 'clipboard-write'])
    # The console opens a Clipboard card by itself when the clipboard already holds
    # something, so the card this deep link opens is the last one, not the only one.
    rp.evaluate("location.hash = '#/t/clipboard'")
    rcb = rp.locator('details.card[data-tool="clipboard"]').last
    rcb.locator('button', has_text='Scan clipboard').wait_for(timeout=10000)
    rp.evaluate("navigator.clipboard.writeText('plain words to paste')")
    rta = rp.locator('.composer textarea')
    rta.click()
    rp.keyboard.press('Control+V')
    check('clipboard card open: Ctrl+V into the composer inserts the text',
          bool(rpoll(rp, lambda: rta.input_value() == 'plain words to paste', 5)), repr(rta.input_value()))
    rta.fill('')
    rp.evaluate('document.activeElement.blur()')
    rp.evaluate("navigator.clipboard.writeText('card words arrive')")
    rp.keyboard.press('Control+V')
    check('clipboard card open: a paste with no field focused lands in the card',
          bool(rpoll(rp, lambda: 'card words arrive' in rcb.inner_text(), 5)), rcb.inner_text()[-160:])
    rc.close()

    # Workshop script and HTML-app tiers run. A blob: guest inherited the host CSP, whose
    # script-src refused the guest's inline bootstrap, so every script timed out after 30 s
    # and every app rendered an empty frame. Drive both tiers to their output.
    rc, rp = rf_open()
    rlogs = []
    rp.on('console', lambda m: rlogs.append(m.text))
    rp.evaluate("location.hash = '#/t/workshop'")
    rws = rp.locator('details.card[data-tool="workshop"]')
    rws.locator('button', has_text='Sign & install').wait_for(timeout=15000)

    def ws_install(kind, name, source=None):
        rws.locator('select[aria-label="Tool type"]').select_option(kind)
        rws.locator('input[placeholder="Tool name"]').fill(name)
        if source is not None:
            rws.locator('textarea').fill(source)
        rws.locator('button', has_text='Sign & install').click()
        rp.locator('.modal button', has_text='Install').click()
        row = rws.locator('.card', has_text=name)
        row.wait_for(timeout=10000)
        row.locator('button', has_text=re.compile(r'^Run$')).click()
        rp.locator('.modal button', has_text='Run once').click()

    ws_install('script', 'Adder', 'host.log("adding"); return 20 + 22')
    rout = rws.locator('pre').last
    rpoll(rp, lambda: rout.inner_text().startswith(('Result', 'Error')), 20)
    ws_res = rout.inner_text()
    check('workshop: a sandboxed script returns its value and its logs', ws_res.startswith('Result: 42') and 'adding' in ws_res, ws_res[:160])
    ws_install('html', 'Pinger')
    rapp = rp.frame_locator('iframe.ws-app-frame').locator('button', has_text='ping room')
    try:
        rapp.wait_for(timeout=10000)
        app_ok = rapp.is_visible()
    except Exception:
        app_ok = False
    check('workshop: an HTML app renders its own UI in the frame', app_ok)
    check('workshop: running both tiers logs no CSP violation',
          not [m for m in rlogs if 'content security policy' in m.lower()], ' | '.join(rlogs)[:200])
    # Served from the app's origin, a guest must still be opaque when opened top-level,
    # and must not expose the capability API there.
    rtop = rc.new_page()
    rtop.goto(f'{BASE}/sandbox/app.html')
    check('workshop: a guest opened top-level has an opaque origin and no host API',
          rtop.evaluate('self.origin') == 'null' and rtop.evaluate('typeof window.host') == 'undefined',
          f"origin={rtop.evaluate('self.origin')!r}")
    rc.close()

    # A failed traineddata download fails the OCR run and the next run retries. tesseract.js
    # swallows that failure, so the shared worker promise used to stay pending and every
    # later recognition in the tab hung on "Loading the OCR engine". A fresh context has no
    # cached traineddata, so blocking the CDN fails the first load for real.
    rc, rp = rf_open()
    rc.route('https://tessdata.projectnaptha.com/**', lambda r: r.abort())
    rpng = base64.b64decode(rp.evaluate('''() => {
      const c = document.createElement('canvas'); c.width = 520; c.height = 140
      const g = c.getContext('2d')
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height)
      g.fillStyle = '#000'; g.font = 'bold 76px Georgia, serif'; g.textBaseline = 'middle'
      g.fillText('Hello urletc', 18, 74)
      return c.toDataURL('image/png').split(',')[1]
    }'''))
    rp.evaluate("location.hash = '#/t/ocr'")
    rocr = rp.locator('details.card[data-tool="ocr"]')
    rocr.locator('input[type=file]').wait_for(timeout=10000)
    rstatus = rocr.locator('div.muted').first
    rocr.locator('input[type=file]').set_input_files(files=[{'name': 'a.png', 'mimeType': 'image/png', 'buffer': rpng}])
    check('ocr: a blocked language download ends the run with an error',
          bool(rpoll(rp, lambda: rstatus.inner_text().startswith('OCR failed'), 20)), rstatus.inner_text()[:120])
    rc.unroute('https://tessdata.projectnaptha.com/**')
    # A language file that does not match its pinned SHA-256 fails the run the same way and
    # is not kept. The body has eng's pinned length, so the digest is what refuses it.
    _tpins = {k: (int(n), h) for k, n, h in re.findall(r"(\w{3}): \[(\d+), '([0-9a-f]{64})'\]", TESS_SHIM)}
    _tlangs = set(re.findall(r"^\s+\w+: '(\w{3})',$", re.search(r'const LANG_BY_PREFIX[^{]*\{(.*?)\n\}', repo_text(
        'src', 'tools', 'ocr', 'index.ts'), re.S).group(1), re.M)) | {'eng'}
    check('ocr: every language the tool can load has a pinned digest', len(_tlangs) > 1 and _tlangs == set(_tpins),
          f'{sorted(_tlangs ^ set(_tpins))}')
    rc.route('https://tessdata.projectnaptha.com/**', lambda r: r.fulfill(
        status=200, body=bytes(_tpins['eng'][0]), headers={'access-control-allow-origin': '*', 'content-type': 'application/gzip'}))
    # What the library cached in IndexedDB before the shim checked anything is dropped.
    rp.evaluate('''() => new Promise((res, rej) => {
      const q = indexedDB.open('keyval-store')
      q.onupgradeneeded = () => q.result.createObjectStore('keyval')
      q.onsuccess = () => {
        const t = q.result.transaction('keyval', 'readwrite')
        t.objectStore('keyval').put(new Uint8Array(8), './eng.traineddata')
        t.oncomplete = () => { q.result.close(); res() }
        t.onerror = () => rej(t.error)
      }
      q.onerror = () => rej(q.error)
    })''')
    rocr.locator('input[type=file]').set_input_files(files=[{'name': 'c.png', 'mimeType': 'image/png', 'buffer': rpng}])
    check('ocr: a language file that does not match its pinned digest fails the run',
          bool(rpoll(rp, lambda: rstatus.inner_text().startswith('OCR failed'), 20)) and 'SHA-256' in rstatus.inner_text(),
          rstatus.inner_text()[:160])
    TESS_CACHED = '''async (lang) => {
      const r = await (await caches.open('tessdata-4.0.0_fast')).match('https://tessdata.projectnaptha.com/4.0.0_fast/' + lang + '.traineddata.gz')
      if (!r) return null
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()))
      return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('')
    }'''
    check('ocr: the refused language file is not cached', rp.evaluate(TESS_CACHED, 'eng') is None)
    check('ocr: the unchecked IndexedDB copy from before the pin is gone', rp.evaluate('''() => new Promise((res) => {
      const q = indexedDB.open('keyval-store')
      q.onsuccess = () => {
        const g = q.result.transaction('keyval').objectStore('keyval').get('./eng.traineddata')
        g.onsuccess = () => { q.result.close(); res(g.result === undefined) }
        g.onerror = () => res(false)
      }
      q.onerror = () => res(false)
    })'''))
    rc.unroute('https://tessdata.projectnaptha.com/**')
    rocr.locator('input[type=file]').set_input_files(files=[{'name': 'b.png', 'mimeType': 'image/png', 'buffer': rpng}])
    rpoll(rp, lambda: rstatus.inner_text() == 'Done.' or rstatus.inner_text().startswith('OCR failed'), 60)
    check('ocr: the next run after a failed load retries and reads the text',
          'hello' in rocr.locator('pre').inner_text().lower(), f'{rstatus.inner_text()[:80]!r} {rocr.locator("pre").inner_text()[:80]!r}')
    check('ocr: the language file is cached as pinned', rp.evaluate(TESS_CACHED, 'eng') == _tpins['eng'][1],
          str(rp.evaluate(TESS_CACHED, 'eng')))
    # A stored copy that no longer matches is dropped and downloaded again: the next worker
    # reads the cache, and the network still answers.
    rp.evaluate('''async () => (await caches.open('tessdata-4.0.0_fast'))
      .put('https://tessdata.projectnaptha.com/4.0.0_fast/eng.traineddata.gz', new Response(new Uint8Array(16)))''')
    rp.reload()
    rp.wait_for_selector('.composer', timeout=20000)
    rp.evaluate("location.hash = '#/t/ocr'")
    rocr = rp.locator('details.card[data-tool="ocr"]')
    rocr.locator('input[type=file]').wait_for(timeout=10000)
    rstatus = rocr.locator('div.muted').first
    rocr.locator('input[type=file]').set_input_files(files=[{'name': 'd.png', 'mimeType': 'image/png', 'buffer': rpng}])
    rpoll(rp, lambda: rstatus.inner_text() == 'Done.' or rstatus.inner_text().startswith('OCR failed'), 60)
    check('ocr: a cached language file that no longer matches is replaced from the network',
          'hello' in rocr.locator('pre').inner_text().lower() and rp.evaluate(TESS_CACHED, 'eng') == _tpins['eng'][1],
          f'{rstatus.inner_text()[:80]!r} {rp.evaluate(TESS_CACHED, "eng")}')
    # With the host unreachable, a new worker reads its language file from the shim's cache.
    rc.route('https://tessdata.projectnaptha.com/**', lambda r: r.abort())
    try:
        rp.reload()
        rp.wait_for_selector('.composer', timeout=20000)
        rp.evaluate("location.hash = '#/t/ocr'")
        rocr = rp.locator('details.card[data-tool="ocr"]')
        rocr.locator('input[type=file]').wait_for(timeout=10000)
        rstatus = rocr.locator('div.muted').first
        rocr.locator('input[type=file]').set_input_files(files=[{'name': 'e.png', 'mimeType': 'image/png', 'buffer': rpng}])
        rpoll(rp, lambda: rstatus.inner_text() == 'Done.' or rstatus.inner_text().startswith('OCR failed'), 60)
        check('ocr: a cached language file is read without the network',
              'hello' in rocr.locator('pre').inner_text().lower(), f'{rstatus.inner_text()[:120]!r}')
    finally:
        rc.unroute('https://tessdata.projectnaptha.com/**')
    rc.close()

    # Text read from an image in a language the browser does not list is translated into
    # the browser's language (src/tools/translate.ts). The browser's own Translator is
    # stood in for here, recording each call and whether it ran inside a click: creating
    # one whose language pack must be downloaded needs that click's activation.
    FAKE_TRANSLATOR = """
      window.__tr = { state: 'available', created: [], calls: [] }
      Object.defineProperty(globalThis, 'Translator', { configurable: true, value: {
        availability: async () => window.__tr.state,
        create: (o) => {
          window.__tr.created.push([o.sourceLanguage, o.targetLanguage, !!navigator.userActivation?.isActive])
          window.__tr.state = 'available'
          return Promise.resolve({ translate: async (t) => { window.__tr.calls.push(t); return '[EN] ' + t }, destroy() {} })
        },
      } })
      Object.defineProperty(globalThis, 'LanguageDetector', { configurable: true, value: undefined })
    """
    NO_TRANSLATOR = """
      Object.defineProperty(globalThis, 'Translator', { configurable: true, value: undefined })
      Object.defineProperty(globalThis, 'LanguageDetector', { configurable: true, value: undefined })
    """
    PT_LINES = ['As instrucoes de instalacao do servidor estao na', 'pasta compartilhada. Nao esqueca de reiniciar o', 'roteador depois da atualizacao do sistema.']
    EN_LINES = ['The server installation instructions are in the', 'shared folder. Remember to restart the router', 'after the system update finishes.']

    def text_png(pg, lines):
        return base64.b64decode(pg.evaluate('''(lines) => {
          const c = document.createElement('canvas'); c.width = 1100; c.height = 60 + lines.length * 56
          const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height)
          g.fillStyle = '#000'; g.font = '36px Arial, sans-serif'; g.textBaseline = 'top'
          lines.forEach((l, i) => g.fillText(l, 20, 20 + i * 56))
          return c.toDataURL('image/png').split(',')[1] }''', lines))

    def ocr_card(pg, lines, name):
        """Open an OCR card, read an image of `lines`, and return the card once done."""
        pg.evaluate("location.hash = '#/t/ocr'")
        card = pg.locator('details.card[data-tool="ocr"]').last
        card.locator('input[type=file]').wait_for(timeout=10000)
        card.locator('input[type=file]').set_input_files(files=[{'name': name, 'mimeType': 'image/png', 'buffer': text_png(pg, lines)}])
        rpoll(pg, lambda: card.locator('div.muted').first.inner_text() in ('Done.',) or card.locator('div.muted').first.inner_text().startswith('OCR failed'), 90)
        return card

    tc = browser.new_context(locale='en-US')
    tc.add_init_script(FAKE_TRANSLATOR)
    tp = tc.new_page()
    tlogs = []
    tp.on('console', lambda m: tlogs.append(m.text))
    tp.goto(BASE)
    tp.wait_for_selector('.composer', timeout=20000)
    card = ocr_card(tp, PT_LINES, 'pt.png')
    out = rpoll(tp, lambda: card.locator('.translation-out:not(.hidden)').count() and card.locator('.translation-out').inner_text(), 30) or ''
    calls = tp.evaluate('window.__tr.calls')
    check('translate: Portuguese read by OCR is translated at once when the browser has the pair',
          out.startswith('[EN] ') and 'compartilhada' in out and card.locator('.translation button', has_text='Translate from').count() == 0,
          f'{out[:160]!r} {card.locator(".translation").all_inner_texts()!r}')
    check('translate: lines of one paragraph go to the translator as one text, not line by line',
          len(calls) == 1 and 'na pasta compartilhada' in calls[0] and calls[0].endswith('sistema.'), repr(calls))
    check('translate: the OCR text is marked with its detected language',
          card.locator('pre').first.get_attribute('lang') == 'pt', str(card.locator('pre').first.get_attribute('lang')))
    check('translate: the card names the source language and says it ran on this device',
          'Translated from Portuguese on this device' in card.locator('.translation-head').inner_text(), card.locator('.translation-head').inner_text())
    # English on an English browser is left alone.
    card2 = ocr_card(tp, EN_LINES, 'en.png')
    tp.wait_for_timeout(1500)
    check('translate: text in the browser language gets no translation',
          card2.locator('.translation').count() == 0 and card2.locator('pre').first.get_attribute('lang') == 'en',
          f'{card2.locator(".translation").count()} {card2.locator("pre").first.get_attribute("lang")}')

    # A pair whose language pack is not on the device waits for a click, and the
    # translator is created inside that click.
    tp2 = tc.new_page()
    tp2.goto(BASE)
    tp2.wait_for_selector('.composer', timeout=20000)
    tp2.evaluate("window.__tr.state = 'downloadable'")
    card = ocr_card(tp2, PT_LINES, 'pt2.png')
    btn = card.locator('.translation button', has_text='Translate from Portuguese')
    shown = rpoll(tp2, lambda: btn.count() > 0, 30)
    check('translate: a pair that needs a language pack download offers a button instead',
          bool(shown) and 'downloads the language pack once' in card.locator('.translation-head').inner_text() and tp2.evaluate('window.__tr.created.length') == 0,
          card.locator('.translation').all_inner_texts().__repr__())
    if shown:
        btn.click()
        out = rpoll(tp2, lambda: card.locator('.translation-out:not(.hidden)').count() and card.locator('.translation-out').inner_text(), 15) or ''
        created = tp2.evaluate('window.__tr.created')
        check('translate: the click creates the translator while its activation is still live',
              out.startswith('[EN] ') and created == [['pt', 'en', True]], f'{created!r} {out[:80]!r}')

    # A detection the detector is unsure of (Portuguese without accents, barely ahead of
    # Italian) waits for a click even when the pair is ready.
    tp2.evaluate("window.__tr.state = 'available'; window.__tr.calls = []")
    card = ocr_card(tp2, ['Selecione uma opcao no menu de configuracao'], 'unsure.png')
    btn = card.locator('.translation button', has_text='Translate from Portuguese')
    check('translate: an unsure detection offers a button instead of translating unasked',
          bool(rpoll(tp2, lambda: btn.count() > 0, 30)) and tp2.evaluate('window.__tr.calls.length') == 0,
          f'{card.locator(".translation").all_inner_texts()!r} {card.locator("pre").first.inner_text()!r}')

    # "Only when I click Translate" in Settings holds even a pair that needs no download.
    tp2.evaluate("location.hash = '#/t/settings'")
    sel = tp2.locator('details.card[data-tool="settings"]').last.locator('select.translate-select')
    sel.wait_for(timeout=10000)
    sel.select_option('ask')
    tp3 = tc.new_page()
    def ask_mode_holds():
        tp3.goto(BASE)
        tp3.wait_for_selector('.composer', timeout=20000)
        c = ocr_card(tp3, PT_LINES, 'pt3.png')
        b = c.locator('.translation button', has_text='Translate from Portuguese')
        return bool(rpoll(tp3, lambda: b.count() > 0, 20)) and tp3.evaluate('window.__tr.calls.length') == 0
    held = False
    for _ in range(3):  # the store write can trail the select's change event
        if ask_mode_holds():
            held = True
            break
    check('translate: with "only when I click", an available pair still waits for the click', held)
    tp3.evaluate("location.hash = '#/t/settings'")
    sel = tp3.locator('details.card[data-tool="settings"]').last.locator('select.translate-select')
    sel.wait_for(timeout=10000)
    sel.select_option('auto')
    tp3.wait_for_timeout(1500)
    check('translate: no CSP violation or error from the translation path',
          not [m for m in tlogs if 'content security policy' in m.lower() or 'trusted' in m.lower()], ' | '.join(tlogs)[:300])
    tc.close()

    # Without a browser Translator, a pinned OPUS-MT model translates after a consent
    # dialog that names its size and host, and once cached it runs without asking.
    tc = browser.new_context(locale='en-US')
    tc.add_init_script(NO_TRANSLATOR)
    tp = tc.new_page()
    tlogs = []
    tp.on('console', lambda m: tlogs.append(m.text))
    tp.goto(BASE)
    tp.wait_for_selector('.composer', timeout=20000)
    card = ocr_card(tp, PT_LINES, 'pt.png')
    btn = card.locator('.translation button', has_text='Translate from Portuguese')
    shown = rpoll(tp, lambda: btn.count() > 0, 30)
    check('translate: without a browser translator the model is offered with its download size',
          bool(shown) and 'Downloads 119 MB once' in card.locator('.translation-head').inner_text(), card.locator('.translation').all_inner_texts().__repr__())
    if shown:
        btn.click()
        modal = tp.locator('.modal')
        modal.wait_for(timeout=10000)
        mtext = modal.inner_text()
        check('translate: the model download asks first, naming the host and size',
              'huggingface.co' in mtext and '119 MB' in mtext, mtext[:200])
        modal.locator('button', has_text='Download & translate').click()
        out = rpoll(tp, lambda: card.locator('.translation-out:not(.hidden)').count() and card.locator('.translation-out').inner_text(), 300) or ''
        check('translate: the pinned model translates Portuguese into English on the device',
              'server' in out.lower() and ('folder' in out.lower() or 'router' in out.lower()) and 'OPUS-MT' in card.locator('.translation-head').inner_text(),
              f'{out[:200]!r} {card.locator(".translation-head").inner_text()[:200]!r}')
        tp2 = tc.new_page()
        tp2.goto(BASE)
        tp2.wait_for_selector('.composer', timeout=20000)
        card = ocr_card(tp2, PT_LINES, 'pt2.png')
        out = rpoll(tp2, lambda: card.locator('.translation-out:not(.hidden)').count() and card.locator('.translation-out').inner_text(), 120) or ''
        check('translate: once cached, the model translates without a click or a dialog',
              'server' in out.lower() and tp2.locator('.modal').count() == 0, f'{out[:120]!r}')
        # A cached file that no longer matches its pin is never replaced from the network
        # unasked: the worker drops it and refuses, and the card asks with the size again.
        hf = []
        tc.on('request', lambda r: hf.append(r.url) if 'huggingface.co' in r.url else None)
        tp2.evaluate('''async () => {
          const c = await caches.open('translation-models')
          const k = 'https://huggingface.co/Xenova/opus-mt-ROMANCE-en/resolve/main/config.json'
          const n = (await (await c.match(k)).blob()).size
          await c.put(k, new Response(new Uint8Array(n).fill(32)))
        }''')
        tp3 = tc.new_page()
        tp3.goto(BASE)
        tp3.wait_for_selector('.composer', timeout=20000)
        card = ocr_card(tp3, PT_LINES, 'pt3.png')
        btn = card.locator('.translation button', has_text='Translate from Portuguese')
        shown = rpoll(tp3, lambda: btn.count() > 0 and 'Downloads' in card.locator('.translation-head').inner_text(), 60)
        check('translate: a damaged cached model file is not fetched again without asking',
              bool(shown) and not hf and tp3.locator('.modal').count() == 0,
              f'{card.locator(".translation").all_inner_texts()!r} {hf[:3]!r}')
        if shown:
            btn.click()
            tp3.locator('.modal').wait_for(timeout=10000)
            tp3.locator('.modal button', has_text='Download & translate').click()
            out = rpoll(tp3, lambda: card.locator('.translation-out:not(.hidden)').count() and card.locator('.translation-out').inner_text(), 120) or ''
            check('translate: after consent the damaged file is replaced and translation runs', 'server' in out.lower() and bool(hf), f'{out[:120]!r}')
    check('translate: no CSP violation from the translation worker',
          not [m for m in tlogs if 'content security policy' in m.lower() or 'trusted' in m.lower()], ' | '.join(tlogs)[:300])
    tc.close()

    # A worker that cannot load (its chunk gone after a deploy) fails the card instead of
    # leaving it waiting. No service worker, so the blocked chunk cannot come from its cache.
    tc = browser.new_context(locale='en-US', service_workers='block')
    tc.add_init_script(NO_TRANSLATOR)
    tc.route('**/assets/mt.worker-*.js', lambda r: r.abort())
    tp = tc.new_page()
    tp.goto(BASE)
    tp.wait_for_selector('.composer', timeout=20000)
    card = ocr_card(tp, PT_LINES, 'pt.png')
    btn = card.locator('.translation button', has_text='Translate from Portuguese')
    if rpoll(tp, lambda: btn.count() > 0, 30):
        btn.click()
        tp.locator('.modal').wait_for(timeout=10000)
        tp.locator('.modal button', has_text='Download & translate').click()
    head = rpoll(tp, lambda: 'failed' in card.locator('.translation-head').inner_text() and card.locator('.translation-head').inner_text(), 60) or ''
    check('translate: a translation worker that fails to load ends in an error, not a wait', 'Translation failed' in head, card.locator('.translation').all_inner_texts().__repr__())
    tc.close()

    # A getUserMedia that resolves after a newer Start, a Stop or the card closing is
    # stopped, so the camera light goes off. The init script holds each stream back for
    # half a second, standing in for a permission prompt, and keeps every stream it hands
    # out so the test can count live tracks the page itself can no longer reach.
    SLOW_GUM = """
      window.__gum = []
      const md = navigator.mediaDevices
      const orig = md.getUserMedia.bind(md)
      window.__gumLog = []
      md.getUserMedia = async (c) => {
        const from = performance.now(), note = (what) => window.__gumLog.push(`${what} after ${Math.round(performance.now() - from)} ms`)
        window.__gumLog.push('asked')
        const s = await orig(c).catch((e) => { note(e.name + ' ' + e.message); throw e })
        note('given')
        window.__gum.push(s)
        await new Promise((r) => setTimeout(r, 500))
        return s
      }
    """
    GUM_LIVE = "() => window.__gum.flatMap((s) => s.getTracks()).filter((t) => t.readyState === 'live').length"
    rc, rp = rf_open(['microphone', 'camera'])
    rc.add_init_script(SLOW_GUM)
    rp.reload()
    rp.wait_for_selector('.composer', timeout=20000)
    rp.evaluate("location.hash = '#/t/device-check'")
    rdc = rp.locator('details.card[data-tool="device-check"]')
    rstart = rdc.locator('button', has_text='Start test')
    rstart.wait_for(timeout=10000)
    rstart.click()
    rstart.click()
    # Generous: this browser's first camera can take far longer with other suites beside it.
    rpoll(rp, lambda: 'Live.' in rdc.inner_text() and rp.evaluate('window.__gum.length') >= 2, 90)
    rpoll(rp, lambda: rp.evaluate(GUM_LIVE) <= 2, 3)
    check('device check: two quick Starts leave one stream live', rp.evaluate(GUM_LIVE) == 2,
          f"{rp.evaluate('window.__gum.length')} streams, {rp.evaluate(GUM_LIVE)} live tracks, {rp.evaluate('window.__gumLog')}")
    rdc.locator('button', has_text='Stop').click()
    check('device check: Stop after two quick Starts ends every track',
          bool(rpoll(rp, lambda: rp.evaluate(GUM_LIVE) == 0, 3)), f'{rp.evaluate(GUM_LIVE)} live tracks')
    rdc.locator('button', has_text='Start test').click()
    rwrap = rp.locator('.feed-item', has=rdc)
    rwrap.hover()
    rwrap.locator('button.del').click()
    rwrap.locator('button.del').click()
    rpoll(rp, lambda: rp.evaluate('window.__gum.length') >= 3, 5)
    check('device check: closing the card during the prompt stops the late stream',
          bool(rpoll(rp, lambda: rp.evaluate(GUM_LIVE) == 0, 3)), f'{rp.evaluate(GUM_LIVE)} live tracks')
    # Speech to text records from the mic the same way: a second click while the prompt
    # is up must not start a second recorder that nothing can stop.
    rp.evaluate("location.hash = '#/t/stt'")
    rstt = rp.locator('details.card[data-tool="stt"]')
    rrec = rstt.locator('button', has_text='Record')
    rrec.wait_for(timeout=10000)
    rn0 = rp.evaluate('window.__gum.length')
    rrec.click()
    rrec.click()
    rstop = rstt.locator('button', has_text='Stop & transcribe')
    rstop.wait_for(timeout=60000)
    check('stt: a double click on Record opens the mic once', rp.evaluate('window.__gum.length') - rn0 == 1,
          f"{rp.evaluate('window.__gum.length') - rn0} getUserMedia calls")
    rstop.click()
    check('stt: stopping the recording ends the mic track',
          bool(rpoll(rp, lambda: rp.evaluate(GUM_LIVE) == 0, 3)), f'{rp.evaluate(GUM_LIVE)} live tracks')
    # A real transcription, end to end. Every file and recording used to fail with "no
    # available backend found": ONNX Runtime's loader came from a CDN as a blob: module,
    # which script-src 'self' refuses, and its thread workers met Trusted Types with no
    # policy in the worker. The sample is the one the transformers.js docs use.
    _jfk = None
    try:
        _jr = rp.request.get('https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav', timeout=60000)
        _jfk = _jr.body() if _jr.ok else None
    except Exception:
        _jfk = None
    check('stt: the speech sample is reachable', bool(_jfk))
    if _jfk:
        # The recording stopped above asks for the model download first; that one is declined.
        _scancel = rp.locator('.modal button', has_text='Cancel')
        if rpoll(rp, lambda: _scancel.count() > 0, 3):
            _scancel.click()
        _hf_ranges = []
        rc.on('request', lambda r: _hf_ranges.append(r.url) if 'huggingface.co/' in r.url and r.headers.get('range') else None)
        rstt.locator('select').first.select_option('Xenova/whisper-tiny')
        rstt.locator('input[type=file]').set_input_files(files=[{'name': 'jfk.wav', 'mimeType': 'audio/wav', 'buffer': _jfk}])
        rstt.locator('button', has_text='Transcribe file').click()
        _sgo = rp.locator('.modal button', has_text='Download')
        if rpoll(rp, lambda: _sgo.count() > 0, 5):
            _sgo.click()
        _sst = rstt.locator('div.muted').first
        rpoll(rp, lambda: _sst.inner_text().startswith(('Done', 'Failed')), 300, 1)
        _sout = rstt.locator('pre').last.inner_text()
        check('stt: a speech file transcribes on-device', 'ask not what your country' in _sout.lower(),
              f'{_sst.inner_text()[:160]!r} {_sout[:80]!r}')
        # Auto-detect is real: transformers.js prompts <|en|> when no language is given, so
        # every other language came back as English. The worker detects it first.
        check('stt: auto-detect names the language it found', 'Detected language: English' in _sst.inner_text(), _sst.inner_text()[:160])
        try:
            _fr = rp.request.get('https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/french-audio.mp3', timeout=60000)
            _frb = _fr.body() if _fr.ok else None
        except Exception:
            _frb = None
        if _frb:
            rstt.locator('input[type=file]').set_input_files(files=[{'name': 'french.mp3', 'mimeType': 'audio/mpeg', 'buffer': _frb}])
            rstt.locator('button', has_text='Transcribe file').click()
            rpoll(rp, lambda: _sst.inner_text().startswith(('Done', 'Failed')) and 'French' in _sst.inner_text() or _sst.inner_text().startswith('Failed'), 180, 1)
            _frout = rstt.locator('pre').last.inner_text().lower()
            check('stt: French speech is detected and transcribed in French, not translated',
                  'Detected language: French' in _sst.inner_text() and any(w in _frout for w in ('aime', 'adore', 'déteste')),
                  f'{_sst.inner_text()[:120]!r} {_frout[:120]!r}')
        # The keys keep main and fetch the commit, so the cache is named after the pins.
        _skeys = rp.evaluate('() => caches.keys()')
        check('stt: the model is cached under the name stt-assets.ts fixes',
              re.search(r"MODEL_CACHE = '([\w-]+)'", STT_ASSETS).group(1) in _skeys and 'transformers-cache' not in _skeys, str(_skeys))
        # Every file comes through the worker's checked fetch, which forwards no request
        # headers, and each file is stored under the key transformers.js asks for.
        check('stt: no request to the model host carries a Range header', not _hf_ranges, str(_hf_ranges[:3]))
        _spins = {f: (int(n), h) for f, n, h in re.findall(r"'([\w./]+)': \[(\d+), '([0-9a-f]{64})'\]", re.search(
            r"'Xenova/whisper-tiny': \{(.*?)\n  \}", STT_ASSETS, re.S).group(1))}
        check('stt: every pinned model has its files pinned',
              set(re.findall(r"'(Xenova/[\w-]+)': '[0-9a-f]{40}'", STT_ASSETS)) == set(re.findall(r"'(Xenova/[\w-]+)': \{", STT_ASSETS))
              and len(_spins) == 7, f'{sorted(_spins)}')
        STT_CACHED = '''async ({ cache, key }) => {
          const r = await (await caches.open(cache)).match(key)
          if (!r) return null
          const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()))
          return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('')
        }'''
        _sarg = {'cache': next((k for k in _skeys if k.startswith('transformers-cache-')), ''),
                 'key': 'https://huggingface.co/Xenova/whisper-tiny/resolve/main/preprocessor_config.json'}
        _sgood = _spins['preprocessor_config.json'][1]
        check('stt: each file is stored as pinned', rp.evaluate(STT_CACHED, _sarg) == _sgood, str(rp.evaluate(STT_CACHED, _sarg)))

        def stt_run(pg):
            pg.evaluate("location.hash = '#/t/stt'")
            card = pg.locator('details.card[data-tool="stt"]')
            card.locator('button', has_text='Transcribe file').wait_for(timeout=10000)
            card.locator('select').first.select_option('Xenova/whisper-tiny')
            card.locator('input[type=file]').set_input_files(files=[{'name': 'jfk.wav', 'mimeType': 'audio/wav', 'buffer': _jfk}])
            card.locator('button', has_text='Transcribe file').click()
            go = pg.locator('.modal button', has_text='Download')
            if rpoll(pg, lambda: go.count() > 0, 5):
                go.click()
            st = card.locator('div.muted').first
            rpoll(pg, lambda: st.inner_text().startswith(('Done', 'Failed')), 300, 1)
            return st.inner_text(), card.locator('pre').last.inner_text()

        # A stored copy that no longer matches is dropped, and a download that does not match
        # fails the load instead of running. Both stand for the disk or the host handing over
        # other bytes. One digit changes, so the length still matches and the digest refuses
        # it. A new page starts a new worker, which reads every file again.
        _sbad = rp.evaluate('''async ({ cache, key }) => {
          const r = await (await caches.open(cache)).match(key)
          return r ? (await r.text()).replace(/\\d/, (d) => String((+d + 1) % 10)) : null
        }''', _sarg)
        check('stt: the tamper checks have a stored file to change', bool(_sbad))
        _sroute = re.compile(r'huggingface\.co/Xenova/whisper-tiny/resolve/[0-9a-f]{40}/preprocessor_config\.json')
        if _sbad:
            rp.evaluate('async ({ cache, key, body }) => (await caches.open(cache)).put(key, new Response(body))', {**_sarg, 'body': _sbad})
            rc.route(_sroute, lambda r: r.fulfill(status=200, body=_sbad, headers={'access-control-allow-origin': '*', 'content-type': 'application/json'}))
            sp = rc.new_page()
            try:
                sp.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
                sp.wait_for_selector('.composer', timeout=20000)
                _sst, _sout = stt_run(sp)
                check('stt: a model file that does not match its pinned digest fails the load', 'pinned SHA-256' in _sst, repr(_sst[:200]))
                check('stt: the stored copy that no longer matched is dropped', rp.evaluate(STT_CACHED, _sarg) is None,
                      str(rp.evaluate(STT_CACHED, _sarg)))
                rc.unroute(_sroute)
                _sst, _sout = stt_run(sp)
                check('stt: the next load downloads the pinned file again and transcribes',
                      'ask not what your country' in _sout.lower() and rp.evaluate(STT_CACHED, _sarg) == _sgood, f'{_sst[:120]!r} {_sout[:60]!r}')
            finally:
                rc.unroute(_sroute)
                sp.close()
        # The probes need no network and every file is stored, so a stored model loads with
        # the network gone.
        rc.set_offline(True)
        try:
            op = rc.new_page()
            op.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
            op.wait_for_selector('.composer', timeout=20000)
            _ost, _oout = stt_run(op)
        except Exception as e:  # noqa: BLE001
            _ost, _oout = f'error {e}', ''
        finally:
            rc.set_offline(False)
        check('stt: a stored model transcribes offline', 'ask not what your country' in _oout.lower(), f'{_ost[:160]!r}')
        # A voice note pasted on the feed transcribes there, with no STT card open. Copied in
        # a file manager it can arrive with no type, so the name is what marks it as audio.
        fp = rc.new_page()
        fp.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
        fp.wait_for_selector('.composer', timeout=20000)
        fp.evaluate('''(b64) => {
          const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
          const dt = new DataTransfer()
          dt.items.add(new File([bin], 'voice-note.ogg', { type: '' }))
          document.querySelector('.composer textarea').focus()
          document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
        }''', base64.b64encode(_jfk).decode())
        _fgo = fp.locator('.modal button', has_text='Download')
        if rpoll(fp, lambda: _fgo.count() > 0, 8):
            _fgo.click()
        _fcard = fp.locator('.feed .feed-item', has=fp.locator('audio.feed-audio'))
        check('stt: a pasted voice note lands as an audio card with a player', bool(rpoll(fp, lambda: _fcard.count() == 1, 10)))
        _fdone = rpoll(fp, lambda: 'ask not what your country' in _fcard.locator('pre').inner_text().lower()
                       or 'failed' in _fcard.locator('pre').inner_text().lower(), 300, 1)
        check('stt: and transcribes on the feed, on this device', bool(_fdone) and 'ask not what your country' in _fcard.locator('pre').inner_text().lower(),
              _fcard.locator('pre').inner_text()[:160] if _fcard.count() else 'no card')
        check('stt: the transcript is what the card copies', 'stt-out' in (_fcard.locator('pre').get_attribute('class') or ''))
        # The card names the language and the model, and can run again in another language or
        # with the larger model, without opening the STT card.
        check('stt: the audio card names the language and the model it used',
              'English, detected' in _fcard.locator('.stt-lang').inner_text() and 'whisper-' in _fcard.locator('.stt-lang').inner_text(),
              _fcard.locator('.stt-lang').inner_text())
        check('stt: the audio card offers another language and the more accurate model',
              _fcard.locator('.stt-redo select').count() == 1 and _fcard.locator('.stt-redo button', has_text='More accurate').count() == 1)
        _fcard.locator('.stt-redo select').select_option('english')
        rpoll(fp, lambda: 'stt-out' in (_fcard.locator('pre').get_attribute('class') or '') and 'detected' not in _fcard.locator('.stt-lang').inner_text(), 240, 1)
        check('stt: choosing a language transcribes again in it',
              _fcard.locator('.stt-lang').inner_text().startswith('English ·') and 'ask not what your country' in _fcard.locator('pre').inner_text().lower(),
              _fcard.locator('.stt-lang').inner_text() + ' | ' + _fcard.locator('pre').inner_text()[:80])
        # A file copied in a Linux file manager pastes as its location. The page cannot read a
        # path, so a card offers the picker, filtered to audio, and the chosen file transcribes.
        fp.evaluate('''() => { const dt = new DataTransfer(); dt.setData('text/uri-list', 'file:///home/u/%C3%81udio/voice-note.ogg')
          dt.setData('text/plain', 'file:///home/u/%C3%81udio/voice-note.ogg'); document.querySelector('.composer textarea').focus()
          document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) }''')
        _floc = fp.locator('.feed .sys.file-location').last
        check('paste: a pasted file location explains itself and offers the picker',
              bool(rpoll(fp, lambda: _floc.count() == 1, 5)) and 'voice-note.ogg' in _floc.inner_text()
              and _floc.locator('button', has_text='Choose the audio file').count() == 1
              and fp.locator('.composer textarea').input_value() == '', _floc.inner_text()[:160] if _floc.count() else 'no card')
        _naudio = fp.locator('.feed audio.feed-audio').count()
        with fp.expect_file_chooser() as _fc:
            _floc.locator('button', has_text='Choose the audio file').click()
        check('paste: the picker asks for audio', 'audio/*' in (_fc.value.element.get_attribute('accept') or ''))
        _fc.value.set_files(files=[{'name': 'voice-note.ogg', 'mimeType': 'audio/ogg', 'buffer': _jfk}])
        check('paste: the chosen file lands as an audio card', bool(rpoll(fp, lambda: fp.locator('.feed audio.feed-audio').count() == _naudio + 1, 10)))
        fp.evaluate('''() => { const dt = new DataTransfer(); dt.setData('text/plain', '/etc/hosts'); document.querySelector('.composer textarea').blur()
          document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) }''')
        fp.wait_for_timeout(500)
        check('paste: a path to something that is not media stays text', fp.locator('.feed .sys.file-location').count() == 1)
        fp.close()
    rc.close()

    # Both Pong players see the match end. Only the host scores, and the state carrying
    # the winning point used to be gated on `playing`, which that point had just cleared,
    # so the guest kept the previous score and never saw a result. Both paddles park at
    # the top edge, where a serve from the centre can never reach them, so every rally is
    # a point and the match finishes in seconds. Invites go by device name, because the
    # lobby also lists nearby-tier peers from other contexts on this machine. The invited one is
    # slow to finish the handshake, and listed at the other before it has: an invitation sent then
    # used to be dropped there.
    rpcode = 'x' + os.urandom(3).hex()
    rpong = []
    for _slow in (False, True):
        _c = browser.new_context()
        if _slow:
            _c.add_init_script("""(() => {
              const real = SubtleCrypto.prototype.deriveBits
              SubtleCrypto.prototype.deriveBits = function (...a) { return new Promise((r) => setTimeout(r, 1500)).then(() => real.apply(this, a)) }
            })()""")
        _p = _c.new_page()
        _p.goto(f'{BASE}/#/join/{rpcode}')
        _p.wait_for_selector('.composer', timeout=20000)
        _p.evaluate("location.hash = '#/t/pong'")
        rpong.append((_c, _p, _p.locator('input[aria-label="This device name"]').first.input_value(),
                      _p.locator('details.card[data-tool="pong"]')))
    (_ca, _pa, _na, _ka), (_cb, _pb, _nb, _kb) = rpong
    _row = _ka.locator('.pong-lobby .row', has_text=_nb)
    _inv = _kb.locator('.pong-lobby .row', has_text=f'{_na} invited you')
    _listed = rpoll(_pa, lambda: _row.count() == 1, 90)
    if _listed:
        _row.locator('button', has_text='Invite').click()
    _invited = bool(_listed and rpoll(_pb, lambda: _inv.count() == 1, 20))
    check('pong: an invitation sent as soon as a player is listed arrives', _invited, 'no invitation' if _listed else f'{_nb} never reached the lobby of {_na}')
    if _invited:
        _inv.locator('button', has_text='Accept').click()
        for _k in (_ka, _kb):
            _k.locator('canvas.pong').wait_for(state='visible', timeout=10000)
            _k.locator('canvas.pong').hover(position={'x': 10, 'y': 2})

        def _ended(k):
            t = k.locator('.pong-score').inner_text()
            return 'you win' in t or 'you lose' in t
        rpoll(_pa, lambda: _ended(_ka) and _ended(_kb), 45)
        _sa, _sb = _ka.locator('.pong-score').inner_text(), _kb.locator('.pong-score').inner_text()
        check('pong: both players see the result when the match ends', _ended(_ka) and _ended(_kb), f'{_sa!r} | {_sb!r}')

        def _score(t):
            m = re.match(r'You (\d+), .* (\d+), you', t)
            return (int(m.group(1)), int(m.group(2))) if m else None
        check('pong: the two players agree on a best of 3',
              _score(_sa) is not None and _score(_sb) == _score(_sa)[::-1] and max(_score(_sa)) == 2, f'{_sa!r} | {_sb!r}')
    _ca.close()
    _cb.close()

    # URL Check: one phishing page on a shared host or one short link in a feed does not
    # flag every other link there. The registrable domain of any *.vercel.app host is
    # vercel.app, so a single listed page used to mark every Vercel site, this app's own
    # included, as a related listing. The feed is stubbed so the listed entries are known.
    rc, rp = rf_open()
    rc.route('https://raw.githubusercontent.com/openphish/public_feed/main/feed.txt',
             lambda r: r.fulfill(status=200, body='https://phish-page.vercel.app/login\nhttps://tinyurl.com/abc123\nhttps://login.evil-example.com/x\n',
                                 headers={'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain'}))
    rp.evaluate("location.hash = '#/t/url-check'")
    ruc = rp.locator('details.card[data-tool="url-check"] .card-body')
    ruc.locator('input.full').wait_for(timeout=10000)

    def uc_feed(url):
        ruc.locator('input.full').fill(url)
        ruc.locator('button', has_text='Check').first.click()
        rpoll(rp, lambda: ruc.locator('.url-check-feedresult').count() == 1, 15)
        return ruc.locator('.url-check-feedresult').inner_text() if ruc.locator('.url-check-feedresult').count() else '(no feed result)'
    for _url, _want, _label in [
        ('https://someone-else.vercel.app/', 'Not on OpenPhish', 'another site on a listed shared host is not a listing'),
        ('https://phish-page.vercel.app/other', 'this hostname is listed', 'the listed host on a shared platform still matches'),
        ('https://tinyurl.com/zzz999', 'Not on OpenPhish', 'another short link on a listed shortener is not a listing'),
        ('https://tinyurl.com/abc123', 'this exact URL is listed', 'the listed short link itself still matches'),
        ('https://sub.evil-example.com/', 'the registrable domain is listed', 'a sibling of a listed ordinary domain still matches'),
    ]:
        _got = uc_feed(_url)
        check(f'url-check feeds: {_label}', _want in _got, f'{_url}: {_got[:120]!r}')
    rc.close()

    # Reformatting JSON keeps every number as written. A round trip through JSON.parse
    # turned 1234567890123456789 into 1234567890123456800, output that still looks valid
    # and gets copied. Driven through the formatter, the Clipboard card's JSON view and
    # the Workshop's default JSON Sorter automation, which parses, sorts keys and prints.
    RJSON = '{"n": 42, "id": 1234567890123456789, "b": 1.50}'
    rc, rp = rf_open(['clipboard-read', 'clipboard-write'])
    rp.evaluate("location.hash = '#/t/json-format'")
    rjf = rp.locator('details.card[data-tool="json-format"]')
    rjf.locator('textarea').fill(RJSON)
    rjf.locator('button', has_text='Format').click()
    _fmt = rjf.locator('pre').inner_text()
    check('json-format: Format keeps an integer above 2^53 and a decimal as written',
          '"id": 1234567890123456789' in _fmt and '"b": 1.50' in _fmt, repr(_fmt))
    rjf.locator('button', has_text='Minify').click()
    _min = rjf.locator('pre').inner_text()
    check('json-format: Minify keeps them too', _min == '{"n":42,"id":1234567890123456789,"b":1.50}', repr(_min))
    rp.evaluate("location.hash = '#/t/clipboard'")
    rcb = rp.locator('details.card[data-tool="clipboard"]').last
    rcb.locator('button', has_text='Scan clipboard').wait_for(timeout=10000)
    rp.evaluate(f'navigator.clipboard.writeText({RJSON!r})')
    rp.evaluate('document.activeElement.blur()')
    rp.keyboard.press('Control+V')
    rpoll(rp, lambda: '1234567890123456' in rcb.inner_text(), 5)
    check('clipboard card: the JSON view keeps an integer above 2^53',
          '"id": 1234567890123456789' in rcb.inner_text(), rcb.inner_text()[-160:])
    # The same from a paste with no tool open.
    fjc, fjp = rf_open(['clipboard-write'])
    fjp.evaluate(f'navigator.clipboard.writeText({RJSON!r})')
    fjp.evaluate('document.activeElement.blur()')
    fjp.keyboard.press('Control+V')
    fj_out = fjp.locator('details.card[data-tool="clipboard"] pre')
    rpoll(fjp, lambda: fj_out.count() > 0, 10)
    fj_txt = fj_out.first.inner_text() if fj_out.count() else ''
    check('clipboard card: opened by a paste, it keeps an integer above 2^53 and a decimal as written',
          '"id": 1234567890123456789' in fj_txt and '"b": 1.50' in fj_txt, repr(fj_txt))
    fjc.close()
    rp.evaluate("location.hash = '#/t/workshop'")
    rws = rp.locator('details.card[data-tool="workshop"]')
    rws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
    rws.locator('button', has_text='Sign & install').click()
    rp.locator('.modal button', has_text='Install').click()
    _row = rws.locator('.card', has_text='JSON Sorter')
    _row.wait_for(timeout=10000)
    rp.evaluate(f'navigator.clipboard.writeText({RJSON!r})')
    _row.locator('button', has_text=re.compile(r'^Run$')).click()
    rp.locator('.modal button', has_text='Run once').click()
    _auto = rws.locator('pre').last
    rpoll(rp, lambda: _auto.inner_text().startswith('{'), 5)
    check('workshop automation: sorting keys keeps an integer above 2^53',
          _auto.inner_text() == '{\n  "b": 1.50,\n  "id": 1234567890123456789,\n  "n": 42\n}', repr(_auto.inner_text()))
    rc.close()

    # HTML to Text keeps block boundaries in minified markup. textContent puts nothing
    # between elements, so paragraphs, list items, cells and <br> ran together, and a
    # verification mail laid out as <td>Your code</td><td>483920</td> read "Your code483920".
    # Pretty-printed markup, which already carries its own line breaks, must not gain blank
    # lines from the same pass.
    rc, rp = rf_open()
    rp.evaluate("location.hash = '#/t/html-strip'")
    rhs = rp.locator('details.card[data-tool="html-strip"]')
    rhs.locator('textarea').wait_for(timeout=10000)
    for _src, _want, _label in [
        ('<p>Hello</p><p>World</p><ul><li>One</li><li>Two</li></ul>Line 1<br>Line 2',
         'Hello\nWorld\nOne\nTwo\nLine 1\nLine 2', 'paragraphs, list items and <br> each start a line'),
        ('<table><tr><td>Your code</td><td>483920</td></tr><tr><td>Expires</td><td>10 min</td></tr></table>',
         'Your code\t483920\nExpires\t10 min', 'table cells are tab-separated and rows are lines'),
        ('Intro<div>Block</div>tail <b>bold</b> end', 'Intro\nBlock\ntail bold end', 'inline text around a block breaks at the block only'),
        ('<div>\n  <h1>Title</h1>\n  <p>Para one</p>\n\n  <p>Para two</p>\n</div>',
         'Title\n  Para one\n\n  Para two', 'pretty-printed markup keeps its own line breaks'),
    ]:
        rhs.locator('textarea').fill(_src)
        rhs.locator('button', has_text='Strip to text').click()
        _got = rhs.locator('pre').inner_text()
        check(f'html-strip: {_label}', _got == _want, repr(_got))
    rc.close()

    # URL Check reads Microsoft's own Outlook and OneDrive addresses as first party. The
    # brand sits in a subdomain of another domain the same company owns, and each used to
    # draw a high "brand in a subdomain" finding. The same brand in front of a stranger's
    # domain must still be flagged. The feed is stubbed so no network answer is involved.
    rc, rp = rf_open()
    rc.route('https://raw.githubusercontent.com/openphish/public_feed/main/feed.txt',
             lambda r: r.fulfill(status=200, body='https://login.evil-example.com/x\n',
                                 headers={'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain'}))
    rp.evaluate("location.hash = '#/t/url-check'")
    ruc = rp.locator('details.card[data-tool="url-check"] .card-body')
    ruc.locator('input.full').wait_for(timeout=10000)
    for _url, _flag in [
        ('https://outlook.office.com/mail/', False),
        ('https://onedrive.live.com/', False),
        ('https://outlook.live.com/owa/', False),
        ('https://outlook.office.com.evil-login.tk/', True),
        ('https://onedrive.live-files.com/', True),
    ]:
        ruc.locator('input.full').fill(_url)
        ruc.locator('button', has_text='Check').first.click()
        rpoll(rp, lambda: ruc.locator('.url-check-structural').count() == 1, 5)
        _st = ruc.locator('.url-check-structural').inner_text()
        check(f"url-check: {_url} {'is' if _flag else 'is not'} flagged as a brand in a subdomain",
              ('sits in a subdomain' in _st) == _flag, _st[:140])
    rc.close()

    # Title case capitalises a word that opens with an accented letter on that letter, where
    # an ASCII-only \w would give "óTimo" and "ÚLtima".
    rc, rp = rf_open()
    rp.evaluate("location.hash = '#/t/text-utils'")
    rtu = rp.locator('details.card[data-tool="text-utils"]')
    rtu.locator('textarea').wait_for(timeout=10000)
    rtu.locator('textarea').fill('ótimo ângela ÚLTIMA NOTÍCIA (test) 3rd')
    rtu.locator('button', has_text=re.compile(r'^Title$')).click()
    _tc = rtu.locator('pre').inner_text()
    check('text-utils: Title capitalises accented initials, bracketed words and leaves 3rd alone',
          _tc == 'Ótimo Ângela Última Notícia (Test) 3rd', repr(_tc))
    rc.close()

    # An open Studio card follows the code room: stopping it swaps the stage link for the
    # hint, and creating a new one brings the link back with the new code in it.
    rc, rp = rf_open(['clipboard-read', 'clipboard-write'])
    rp.evaluate("location.hash = '#/t/studio'")
    rst = rp.locator('details.card[data-tool="studio"]')
    rst.locator('button', has_text='Publish camera').wait_for(timeout=10000)
    rsl = rst.locator('button', has_text='Copy stage link')
    check('studio: a card opened inside a code room offers the stage link', bool(rpoll(rp, lambda: rsl.count() == 1, 5)))
    rp.locator('.topbar button[data-tool="connect"]').click()
    rp.locator('.modal button', has_text='Leave room').click()
    rp.locator('.modal button', has_text='Create a code').wait_for(timeout=5000)
    check('studio: stopping the code room swaps the link for the join hint',
          bool(rpoll(rp, lambda: rsl.count() == 0 and 'start or join a code room' in rst.inner_text(), 5)), rst.inner_text()[-160:])
    rp.locator('.modal button', has_text='Create a code').click()
    rp.locator('.modal button', has_text='Leave room').wait_for(timeout=10000)
    rp.keyboard.press('Escape')
    _code = (rpoll(rp, lambda: rp.locator('button.code-chip').inner_text().strip().lower(), 5) or '')
    check('studio: a new code room brings the stage link back', bool(_code) and bool(rpoll(rp, lambda: rsl.count() == 1, 5)))
    if rsl.count():
        rsl.click()
        _clip = rpoll(rp, lambda: rp.evaluate('navigator.clipboard.readText()'), 5) or ''
        check('studio: the refreshed stage link points at the new code', ('#/stage/' + _code) in _clip.lower(), f'{_code!r} {_clip!r}')
    rc.close()

    # A signed tool whose type names one tier and whose body carries another is refused on
    # import, while the same body under its own type installs and lists as that type. The
    # manifests are signed in the page with a fresh key, the way another author would.
    RSIGN = """async ([type, kind, name]) => {
      const enc = new TextEncoder()
      const canon = (v) => v === null || typeof v !== 'object' ? JSON.stringify(v)
        : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
        : '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
      const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('')
      const hash = async (v) => 'sha256:' + hex(await crypto.subtle.digest('SHA-256', enc.encode(canon(v))))
      const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
      const pub = hex(await crypto.subtle.exportKey('raw', kp.publicKey))
      const body = { kind, source: '<p>app body</p>' }
      const permissions = ['storage']
      const contentHash = await hash(body)
      const id = await hash({ name, version: '1', type, permissions, contentHash })
      const meta = { id, name, version: '1', type, author: { pubkey: 'ed25519:' + pub, displayName: 'peer' }, createdAt: 1, permissions, contentHash }
      const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', kp.privateKey, enc.encode(canon(meta))))
      return JSON.stringify({ ...meta, body, sig: 'ed25519:' + btoa(String.fromCharCode(...sig)) })
    }"""
    rc, rp = rf_open()
    rp.evaluate("location.hash = '#/t/workshop'")
    rws = rp.locator('details.card[data-tool="workshop"]')
    rws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
    _bad = rp.evaluate(RSIGN, ['automation', 'html', 'Disguised'])
    rws.locator('input[type=file]').set_input_files(files=[{'name': 'd.wtool.json', 'mimeType': 'application/json', 'buffer': _bad.encode()}])
    check('workshop import: an automation carrying an html body is rejected',
          bool(rpoll(rp, lambda: rp.locator('.toast', has_text='type / body mismatch').count() > 0, 5)),
          ' | '.join(rp.locator('.toast').all_inner_texts()))
    check('workshop import: the mislabelled tool gets no consent dialog and no list entry',
          rp.locator('.modal').count() == 0 and rws.locator('.card', has_text='Disguised').count() == 0)
    _good = rp.evaluate(RSIGN, ['html', 'html', 'Honest'])
    rws.locator('input[type=file]').set_input_files(files=[{'name': 'h.wtool.json', 'mimeType': 'application/json', 'buffer': _good.encode()}])
    rp.locator('.modal button', has_text='Install').click(timeout=5000)
    _hrow = rws.locator('.card', has_text='Honest')
    check('workshop import: the same body under its own type installs and lists as html',
          bool(rpoll(rp, lambda: _hrow.count() == 1 and 'v1, html' in _hrow.inner_text(), 5)))
    rc.close()

    # A pairing link that would replace this device's secret asks first. Holding the secret
    # makes a device an own device, so one click on a mailed link must not hand that over.
    # Declined, the device keeps its own link; accepted, it adopts the new one.
    def pair_field(pg):
        pg.locator('.topbar button[data-tool="connect"]').click()
        f = pg.locator('.modal input[aria-label="Pairing link"]')
        f.wait_for(timeout=5000)
        v = f.input_value()
        pg.keyboard.press('Escape')
        return v

    pkc, pkp = rf_open()
    _own = pair_field(pkp)
    _pq = base64.b64encode(os.urandom(32)).decode().replace('+', '%2B').replace('/', '%2F').replace('=', '%3D')
    _pdlg = []
    pkp.once('dialog', lambda d: (_pdlg.append(d.message), d.dismiss()))
    pkp.goto(f'{BASE}/?r=1#/pair?s={_pq}')
    pkp.wait_for_selector('.composer', timeout=20000)
    check('pair link: replacing a stored secret asks first', len(_pdlg) == 1 and 'Pair this browser' in _pdlg[0], str(_pdlg))
    check('pair link: declined, the device keeps its own link', pair_field(pkp) == _own)
    pkp.once('dialog', lambda d: d.accept())
    pkp.goto(f'{BASE}/?r=2#/pair?s={_pq}')
    pkp.wait_for_selector('.composer', timeout=20000)
    _padopt = pair_field(pkp)
    check('pair link: accepted, the device adopts the new link', _padopt != _own and _padopt.endswith(_pq), _padopt[-60:])
    pkc.close()

    # Session tool and game handlers fan out per card. Workshop shares and relays on the
    # personal room, so two contexts open one pairing link and meet only there. On B,
    # closing one of two Workshop cards leaves the other listing a tool A shares, and a
    # Workshop app keeps hearing A's copy of the app while a Pong card is open and after
    # it closes.
    _hpair = base64.b64encode(os.urandom(32)).decode().replace('+', '%2B').replace('/', '%2F').replace('=', '%3D')

    def rf_peer():
        c = browser.new_context()
        pg = c.new_page()
        pg.goto(f'{BASE}/#/pair?s={_hpair}')
        pg.wait_for_selector('.composer', timeout=20000)
        return c, pg

    def ws_card_install(pg, card, kind, name):
        card.locator('select[aria-label="Tool type"]').select_option(kind)
        card.locator('input[placeholder="Tool name"]').fill(name)
        card.locator('button', has_text='Sign & install').click()
        pg.locator('.modal button', has_text='Install').click()
        row = card.locator('.card', has_text=name)
        row.wait_for(timeout=10000)
        return row

    def rf_until(pg, act, cond, seconds, every=3):
        """Repeat a send until its effect shows: a send before the pair's handshake is lost."""
        for _ in range(int(seconds / every)):
            act()
            if rpoll(pg, cond, every):
                return True
        return False

    _no_device = "document.querySelector('.sidebar').textContent.includes('None yet. Open Connect to pair a device.')"
    ha, hpa = rf_peer()
    hb, hpb = rf_peer()
    _hpaired = rpoll(hpa, lambda: not hpa.evaluate(_no_device) and not hpb.evaluate(_no_device), 150)
    check('handlers: two contexts on one pairing link list each other under My devices', bool(_hpaired))
    check('and the feed calls the other one a paired device, not a stranger met by code',
          bool(rpoll(hpa, lambda: 'one of your paired devices' in hpa.locator('.feed').inner_text(), 60)), hpa.locator('.feed').inner_text()[-200:])
    if _hpaired:
        hpb.evaluate("location.hash = '#/t/workshop'")
        hpb.locator('details.card[data-tool="workshop"] button', has_text='Sign & install').first.wait_for(timeout=15000)
        hpb.evaluate("location.hash = ''")
        hpb.evaluate("location.hash = '#/t/workshop'")
        _bws = hpb.locator('details.card[data-tool="workshop"]')
        rpoll(hpb, lambda: _bws.nth(1).locator('button', has_text='Sign & install').count() == 1, 15)
        _bwrap = hpb.locator('.feed-item', has=hpb.locator('details.card[data-tool="workshop"]')).first
        _bwrap.hover()
        _bwrap.locator('button.del').click()
        _bwrap.locator('button.del').click()
        check('handlers: one of two Workshop cards on B is closed', bool(rpoll(hpb, lambda: _bws.count() == 1, 5)))
        hpa.evaluate("location.hash = '#/t/workshop'")
        _aws = hpa.locator('details.card[data-tool="workshop"]')
        _aws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
        _ashare = ws_card_install(hpa, _aws, 'automation', 'Fanout Sorter').locator('button', has_text='Share to room')
        check('handlers: the Workshop card left open on B lists the tool A shares',
              rf_until(hpb, _ashare.click, lambda: 'Shared by peers' in _bws.inner_text() and 'Fanout Sorter' in _bws.inner_text(), 60),
              _bws.inner_text()[:200])
        for _pg, _card in ((hpa, _aws), (hpb, _bws)):
            ws_card_install(_pg, _card, 'html', 'Fanout Pinger').locator('button', has_text=re.compile(r'^Run$')).click()
            _pg.locator('.modal button', has_text='Run once').click()
        _aping = hpa.frame_locator('iframe.ws-app-frame').locator('button', has_text='ping room')
        _aping.wait_for(timeout=10000)
        hpb.frame_locator('iframe.ws-app-frame').locator('button', has_text='ping room').wait_for(timeout=10000)
        hpb.evaluate("location.hash = '#/t/pong'")
        _bpong = hpb.locator('details.card[data-tool="pong"]')
        _bpong.locator('.pong-lobby').wait_for(state='attached', timeout=10000)
        _bout = _bws.locator('pre').last
        check('handlers: a Workshop app on B hears the room while a Pong card is open',
              rf_until(hpb, _aping.click, lambda: _bout.inner_text().count('from ') >= 1, 15), _bout.inner_text()[-160:])
        _bpwrap = hpb.locator('.feed-item', has=_bpong)
        _bpwrap.hover()
        _bpwrap.locator('button.del').click()
        _bpwrap.locator('button.del').click()
        rpoll(hpb, lambda: _bpong.count() == 0, 5)
        _heard = _bout.inner_text().count('from ')
        check('handlers: the app on B still hears the room after the Pong card closes',
              rf_until(hpb, _aping.click, lambda: _bout.inner_text().count('from ') > _heard, 15), _bout.inner_text()[-160:])
    ha.close()
    hb.close()

    # A Workshop install the tool quota refuses says so, and the refused tool does not come
    # back with the next write. Two apps near the 512 KiB body cap together pass the 1 MiB
    # namespace quota. Removing the first one afterwards leaves an empty list across a reload.
    rc, rp = rf_open()
    rp.evaluate("location.hash = '#/t/workshop'")
    rws = rp.locator('details.card[data-tool="workshop"]')
    rws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
    rws.locator('select[aria-label="Tool type"]').select_option('html')
    for _name in ('Big One', 'Big Two'):
        rws.locator('input[placeholder="Tool name"]').fill(_name)
        rws.locator('textarea').fill('<p>' + _name[-3:] * 174758 + '</p>')
        rws.locator('button', has_text='Sign & install').click()
        rp.locator('.modal button', has_text='Install').click()
        rpoll(rp, lambda: rp.locator('.toast', has_text=re.compile('Installed|failed')).count() > 0, 10)
        if _name == 'Big One':
            check('workshop quota: the first large app installs', rws.locator('.card', has_text='Big One').count() == 1)
            rpoll(rp, lambda: rp.locator('.toast').count() == 0, 5)
    check('workshop quota: an install past the quota shows why it failed',
          rp.locator('.toast', has_text='Install failed: tool storage quota exceeded').count() == 1,
          ' | '.join(rp.locator('.toast').all_inner_texts()))
    check('workshop quota: the refused app is not listed', rws.locator('.card', has_text='Big Two').count() == 0)
    _big = rws.locator('.card', has_text='Big One')
    _big.locator('button', has_text='Remove').click()
    rpoll(rp, lambda: _big.count() == 0, 5)
    rp.reload()
    rp.wait_for_selector('.composer', timeout=20000)
    rws = rp.locator('details.card[data-tool="workshop"]')
    rws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
    check('workshop quota: after a reload the refused app stays gone and the removed one too',
          bool(rpoll(rp, lambda: 'Nothing installed yet.' in rws.inner_text(), 5)), rws.inner_text()[:300])
    rc.close()

    # An app's storage shares the Workshop's 1 MiB namespace. Sets fired without awaiting
    # each passed the quota check against the same stale total, so 30 of 100 KB all landed,
    # and the Workshop could then not write its own list, not even to remove the app.
    QAPP = """<pre id=o>run</pre><script>
    const puts = []
    for (let i = 0; i < 30; i++) puts.push(host.storage.set('k' + i, 'x'.repeat(100000)).then(() => 1, () => 0))
    Promise.all(puts).then(async (r) => {
      let long = 'ok'
      try { await host.storage.set('k'.repeat(1000), 1) } catch (e) { long = 'refused' }
      document.getElementById('o').textContent = 'stored=' + r.reduce((a, b) => a + b, 0) + ' long=' + long
    })
    </script>"""
    qc, qp = rf_open()
    qp.evaluate("location.hash = '#/t/workshop'")
    qws = qp.locator('details.card[data-tool="workshop"]')
    qws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
    qws.locator('select[aria-label="Tool type"]').select_option('html')
    qws.locator('input[placeholder="Tool name"]').fill('Filler')
    qws.locator('textarea').fill(QAPP)
    qws.locator('button', has_text='Sign & install').click()
    qp.locator('.modal button', has_text='Install').click()
    _qrow = qws.locator('.card', has_text='Filler')
    _qrow.wait_for(timeout=10000)
    _qrow.locator('button', has_text='Run').click()
    _qgo = qp.locator('.modal button', has_text=re.compile('Run|Open'))
    if rpoll(qp, lambda: _qgo.count() > 0, 5):
        _qgo.first.click()
    _qframe = qp.frame_locator('iframe.ws-app-frame')
    _qtxt = rpoll(qp, lambda: (lambda t: t if 'stored=' in t else None)(_qframe.locator('#o').inner_text(timeout=1000)), 30) or ''
    _qn = int(_qtxt.split('stored=')[1].split()[0]) if 'stored=' in _qtxt else -1
    check('workshop quota: sets in flight together cannot pass the cap', 0 <= _qn <= 10, _qtxt)
    check('workshop quota: an oversized storage key is refused', 'long=refused' in _qtxt, _qtxt)
    # Its data goes with it, so the removal asks first; declined, nothing changes.
    _qdlg = []
    qp.once('dialog', lambda d: (_qdlg.append(d.message), d.dismiss()))
    _qrow.locator('button', has_text='Remove').click()
    qp.wait_for_timeout(1000)
    check('workshop quota: removing an app with saved data asks first, and No keeps it',
          len(_qdlg) == 1 and 'data it saved' in _qdlg[0] and _qrow.count() == 1, str(_qdlg))
    qp.once('dialog', lambda d: d.accept())
    _qrow.locator('button', has_text='Remove').click()
    check('workshop quota: an app that filled the quota can be removed', bool(rpoll(qp, lambda: _qrow.count() == 0, 10)),
          ' | '.join(qp.locator('.toast').all_inner_texts()))
    qws.locator('input[placeholder="Tool name"]').fill('After')
    qws.locator('textarea').fill('<p>after</p>')
    qws.locator('button', has_text='Sign & install').click()
    qp.locator('.modal button', has_text='Install').click()
    check('workshop quota: its data goes with it, so the next install fits',
          bool(rpoll(qp, lambda: qws.locator('.card', has_text='After').count() == 1, 10)), ' | '.join(qp.locator('.toast').all_inner_texts()))
    qc.close()

    # The guest's own RTCPeerConnection is poisoned, but a child frame is a realm of its own
    # and CSP stops no srcdoc navigation, so a frame the app inserts used to open WebRTC
    # with no net permission. Inserted by every route, none may load; the app still runs.
    RCHILD = "<scr\" + \"ipt>try{new RTCPeerConnection();parent.postMessage('rtc-open','*')}catch(e){}</scr\" + \"ipt>"
    RAPP = """<pre id=o>wait</pre><p id=legit>legit</p><script>
    const res = { open: 0 }
    addEventListener('message', (e) => { if (e.data === 'rtc-open') res.open++ })
    const CH = "RCHILD", q = (s) => s.replace(/"/g, '&quot;')
    const tries = {
      create: () => { const f = document.createElement('iframe'); f.srcdoc = CH; document.body.append(f) },
      inner: () => { const d = document.createElement('div'); d.innerHTML = '<iframe srcdoc="' + q(CH) + '"></iframe>'; document.body.append(d) },
      tamper: () => { Object.defineProperty(NodeList.prototype, 'length', { get: () => 0 }); Element.prototype.remove = function () {}; const f = document.createElement('iframe'); f.srcdoc = CH; document.body.append(f) },
      shadow: () => { document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }).innerHTML = '<iframe srcdoc="' + q(CH) + '"></iframe>' },
      clone: () => { const h = document.createElement('div'); const r = h.attachShadow({ mode: 'open', clonable: true }); r.append(document.createElement('p')); const c = h.cloneNode(true); res.cloned = c.shadowRoot ? 'kept' : 'empty'; document.body.append(c) },
      dsd: () => { document.body.setHTMLUnsafe('<div><template shadowrootmode="open"><iframe srcdoc="' + q(CH) + '"></iframe></template></div>') },
      write: () => { document.open(); document.write('<iframe srcdoc="' + q(CH) + '"></iframe>') },
    }
    for (const [k, f] of Object.entries(tries)) { try { f(); res[k] = 'ran' } catch (e) { res[k] = 'threw' } }
    customElements.define('x-card', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<b>web component</b>' } })
    document.body.append(document.createElement('x-card'))
    setTimeout(() => { res.wc = document.querySelector('x-card')?.shadowRoot?.textContent || ''; document.getElementById('o').textContent = 'R ' + JSON.stringify(res) }, 4000)
    </script>""".replace('RCHILD', RCHILD)
    fc, fp = rf_open()
    fp.evaluate("location.hash = '#/t/workshop'")
    fws = fp.locator('details.card[data-tool="workshop"]')
    fws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
    fws.locator('select[aria-label="Tool type"]').select_option('html')
    fws.locator('input[placeholder="Tool name"]').fill('Framer')
    fws.locator('textarea').fill(RAPP)
    fws.locator('button', has_text='Sign & install').click()
    fp.locator('.modal button', has_text='Install').click()
    _frow = fws.locator('.card', has_text='Framer')
    _frow.wait_for(timeout=10000)
    _frow.locator('button', has_text='Run').click()
    _fgo = fp.locator('.modal button', has_text=re.compile('Run|Open'))
    if rpoll(fp, lambda: _fgo.count() > 0, 5):
        _fgo.first.click()
    _fframe = fp.frame_locator('iframe.ws-app-frame')
    _ftxt = rpoll(fp, lambda: (lambda t: t if t.startswith('R ') else None)(_fframe.locator('#o').inner_text(timeout=1000)), 20) or ''
    _fres = json.loads(_ftxt[2:]) if _ftxt else {}
    check('workshop sandbox: no frame the app inserts gets WebRTC', _fres.get('open') == 0, _ftxt)
    check('workshop sandbox: declarative shadow roots and document.write are refused',
          _fres.get('dsd') == 'threw' and _fres.get('write') == 'threw', _ftxt)
    check('workshop sandbox: a shadow root cannot be made clonable, so no copy brings one in unseen', _fres.get('cloned') == 'empty', _ftxt)
    check('workshop sandbox: a web component still attaches its shadow root', _fres.get('wc') == 'web component', _ftxt)
    check('workshop sandbox: the app itself still renders and runs', bool(_ftxt) and _fframe.locator('#legit').count() == 1, _ftxt)
    fc.close()

    # A tool is known across versions by name and type, since its id is a content hash and
    # every version is a new one. The same key's newer version replaces the old and keeps its
    # data, an older one asks first, and another key under the same name asks first too.
    UAPP = """<pre id=o>wait</pre><script>
    host.storage.get('n').then((v) => { document.getElementById('o').textContent = 'n=' + v; if (!v) host.storage.set('n', 'kept') })
    </script>"""
    uc, up = rf_open()
    up.evaluate("location.hash = '#/t/workshop'")
    uws = up.locator('details.card[data-tool="workshop"]')
    uws.locator('button', has_text='Sign & install').wait_for(timeout=15000)
    _urow = uws.locator('.card', has_text='Upd')

    def u_install(version):
        uws.locator('select[aria-label="Tool type"]').select_option('html')
        uws.locator('input[placeholder="Tool name"]').fill('Upd')
        uws.locator('input[placeholder="Version"]').fill(version)
        uws.locator('textarea').fill(UAPP)
        uws.locator('button', has_text='Sign & install').click()
        up.locator('.modal button', has_text='Install').click()
        up.wait_for_timeout(800)

    def u_run():
        _urow.first.locator('button', has_text=re.compile(r'^Run$')).click()
        _ugo = up.locator('.modal button', has_text=re.compile('Run|Open'))
        if rpoll(up, lambda: _ugo.count() > 0, 5):
            _ugo.first.click()
        _uout = up.frame_locator('iframe.ws-app-frame').locator('#o')
        return rpoll(up, lambda: (lambda t: t if t.startswith('n=') else None)(_uout.inner_text(timeout=1000)), 15) or ''

    u_install('1.0.0')
    _ufirst = u_run()
    check('workshop update: the first version starts empty and stores its data', _ufirst in ('n=null', 'n=undefined'), _ufirst)
    up.wait_for_timeout(500)
    u_install('2.0.0')
    check('workshop update: a newer version from the same key replaces the old one',
          _urow.count() == 1 and 'v2.0.0' in _urow.first.inner_text(), _urow.first.inner_text()[:80])
    _udata = u_run()
    check('workshop update: the newer version keeps the data the old one saved', _udata == 'n=kept', _udata)
    _udlg = []
    up.once('dialog', lambda d: (_udlg.append(d.message), d.dismiss()))
    u_install('1.5.0')
    check('workshop update: an older version from the same key asks first, and No keeps the newer',
          len(_udlg) == 1 and 'older than the installed' in _udlg[0] and _urow.count() == 1 and 'v2.0.0' in _urow.first.inner_text(),
          f'{_udlg} {_urow.first.inner_text()[:60]!r}')
    _uother = up.evaluate(RSIGN, ['html', 'html', 'Upd'])
    _udlg.clear()
    up.once('dialog', lambda d: (_udlg.append(d.message), d.dismiss()))
    uws.locator('input[type=file]').set_input_files(files=[{'name': 'u.wtool.json', 'mimeType': 'application/json', 'buffer': _uother.encode()}])
    _uimp = up.locator('.modal button', has_text='Install')
    if rpoll(up, lambda: _uimp.count() > 0, 5):
        _uimp.click()
    up.wait_for_timeout(800)
    check('workshop update: the same name from another key asks first, and No installs nothing',
          len(_udlg) == 1 and 'signed by another key' in _udlg[0] and _urow.count() == 1, f'{_udlg} rows={_urow.count()}')
    uc.close()

    # --- 13n. Studio (VDO.ninja-style A/V): publish controls, labeled source, layouts, stage link ---
    page.evaluate("location.hash = '#/t/studio'")
    studio = page.locator('details.card').last
    try:
        studio.locator('button', has_text='Publish camera').wait_for(timeout=10000)
    except Exception:
        pass
    check('studio renders publish controls', studio.locator('button', has_text='Publish camera').count() == 1)
    check('studio has camera + mic + res selects', studio.locator('select').count() == 3)
    check('studio has grid/focus/solo layout switch',
          studio.locator('button', has_text=re.compile(r'^(Grid|Focus|Solo)$')).count() == 3)
    # publish the fake camera, so a labeled stage tile and a source-list entry appear
    studio.locator('button', has_text='Publish camera').click()
    try:
        page.wait_for_selector('.tiles.stage .stage-tile', timeout=10000)
        check('publishing camera creates a stage tile', page.locator('.stage-tile').count() >= 1)
        check('stage tile has a nameplate', page.locator('.stage-tile .tile-name').count() >= 1)
        check('source appears in the studio list', studio.locator('.src-name').count() >= 1)
        # switch layout, so the stage container reflects it and a tile is spotlighted.
        # The button reads Focus, the layout value and its stage class stay 'spotlight'.
        studio.locator('button', has_text=re.compile(r'^Focus$')).click()
        page.wait_for_timeout(200)
        check('layout switch applies to the stage', page.locator('.tiles.stage.layout-spotlight').count() == 1)
        check('a tile is spotlighted', page.locator('.stage-tile.spot').count() == 1)
    except Exception as e:
        check('publishing camera creates a stage tile', False, str(e)[:160])
    # stage link (OBS): a code room is auto-active, so the link is offered
    slink = studio.locator('button', has_text='Copy stage link')
    check('studio offers an OBS stage link', slink.count() == 1)
    code_now = (page.locator('button.code-chip').inner_text().strip().lower() if page.locator('button.code-chip').count() else '')
    if slink.count() and code_now:
        slink.click()
        clip = clip_after(page, lambda t: ('#/stage/' + code_now) in t.lower())
        check('stage link is a #/stage/<code> URL', ('#/stage/' + code_now) in clip.lower(), clip)
    studio.locator('button', has_text='Stop all').click()
    page.wait_for_timeout(300)

    # --- 13o. chromeless stage route (#/stage/<code>) renders only the stage (OBS source) ---
    if code_now:
        stage_pg = ctx.new_page()
        stage_pg.goto(f'{BASE}/#/stage/{code_now}')
        stage_pg.wait_for_selector('.app-shell', timeout=20000)
        stage_pg.wait_for_timeout(800)
        check('stage route enters chromeless mode', stage_pg.evaluate("document.documentElement.classList.contains('stage-view')"))
        check('stage route hides the topbar', not stage_pg.locator('.topbar').is_visible())
        check('stage route hides the composer', not stage_pg.locator('.composer-wrap').is_visible())
        stage_pg.close()

    # --- 13p. disposable email: an address is really issued, not just mounted ---
    # The tool depends on a live third party handing back a working address, so drive it:
    # wait for a real address on a real domain, copy it, and check it survives into a fresh
    # page, where the only place it can come from is ctx.storage (per-card state is a
    # WeakMap, so a new page has none). A machine without egress cannot reach the provider,
    # so that branch asserts the status line says so instead of hanging or sitting blank.
    tm_before = len(logs)
    page.evaluate("location.hash = '#/t/tempmail'")
    tm = page.locator('details.card').last
    try:
        tm.locator('.tm-status').first.wait_for(timeout=10000)
    except Exception:
        pass
    check('tempmail card renders', 'Disposable Email' in tm.locator('summary').inner_text(),
          tm.locator('summary').inner_text()[:80])
    check('tempmail states the inbox is public and third-party run',
          'never for anything private' in tm.inner_text().lower(), tm.inner_text()[:140])
    # The address lands before the first inbox fetch returns, so waiting on the address
    # alone samples a half-finished claim. Wait for a terminal status instead: polling
    # started, or the provider named as unreachable.
    tm_addr, tm_status = '', ''
    for _ in range(40):
        tm_addr = tm.locator('input.tm-addr').first.input_value().strip()
        tm_status = tm.locator('.tm-status').first.inner_text().strip().lower()
        if 'checking every' in tm_status or 'did not answer' in tm_status or 'rate limiting' in tm_status:
            break
        page.wait_for_timeout(500)
    online = bool(re.match(r'^[a-z][a-z0-9]{5,}@[a-z0-9.-]+\.[a-z]{2,}$', tm_addr)) and 'checking every' in tm_status
    graceful = 'did not answer' in tm_status or 'rate limiting' in tm_status
    check('tempmail issues an address and starts polling, or reports the provider is unreachable',
          online or graceful, f'addr={tm_addr!r} status={tm_status[:110]!r}')
    if online:
        check('tempmail renders an inbox list (empty is a real state)',
              tm.locator('.tm-list').inner_text().strip() != '')
        tm.locator('button', has_text='Copy').first.click()
        clip_tm = clip_after(page, lambda t: t.strip() == tm_addr).strip()
        check('tempmail copies the issued address', clip_tm == tm_addr, f'{clip_tm!r} vs {tm_addr!r}')
        # Reload equivalence. A second page in the same browser context shares IndexedDB
        # but gets a fresh module instance, so an address that comes back there came out
        # of ctx.storage rather than a module-level variable.
        pg4 = ctx.new_page()
        pg4.goto(f'{BASE}/#/t/tempmail')
        pg4.wait_for_selector('input.tm-addr', timeout=20000)
        again = ''
        for _ in range(20):
            again = pg4.locator('input.tm-addr').first.input_value().strip()
            if again:
                break
            pg4.wait_for_timeout(500)
        check('tempmail keeps the same inbox across a reload (ctx.storage)',
              again == tm_addr, f'{again!r} vs {tm_addr!r}')
        pg4.close()
        # Throwing the inbox away must actually claim a different one, not relabel the old.
        tm.locator('button', has_text='New address').click()
        rotated = ''
        for _ in range(40):
            rotated = tm.locator('input.tm-addr').first.input_value().strip()
            if rotated and rotated != tm_addr:
                break
            page.wait_for_timeout(500)
        check('tempmail can throw the inbox away and claim another',
              bool(rotated) and rotated != tm_addr, f'{rotated!r} vs {tm_addr!r}')
    else:
        check('tempmail names the failure instead of stalling on a half-claim',
              graceful and 'claiming' not in tm_status, tm_status[:110])
    # A live inbox is empty, so the render path for an incoming message never runs against
    # the real provider. Drive it with API-shaped payloads on a page whose fetch is stubbed
    # for api.mail.gw only: the transport is canned, the message is not. The body carries
    # markup plus a script tag so the strip is exercised. Works with no egress at all.
    STUB = """
      const REAL = window.fetch.bind(window)
      const AT = String.fromCharCode(64)
      const M = {id: 'm1', from: {address: 'sender' + AT + 'stub.example', name: 'Sender'},
                 subject: 'Confirm your signup', seen: false, createdAt: new Date().toISOString()}
      const BODY = Object.assign({}, M, {text: '',
        html: ['<p>Your code is <b>424242</b></p>' + '<scr' + 'ipt>alert(1)</scr' + 'ipt>']})
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : (input && input.url) || ''
        if (url.indexOf('https://api.mail.gw') !== 0) return REAL(input, init)
        const json = (o, s) => Promise.resolve(new Response(JSON.stringify(o),
          {status: s || 200, headers: {'Content-Type': 'application/json'}}))
        if (url.endsWith('/domains')) return json({'hydra:member': [{domain: 'stub.example', isActive: true}]})
        if (url.endsWith('/accounts')) return json({address: 'stub' + AT + 'stub.example'}, 201)
        if (url.endsWith('/token')) return json({token: 'stub-token'})
        if (/\\/messages\\/[^/]+$/.test(url)) return json(BODY)
        if (url.endsWith('/messages')) return json({'hydra:member': [M]})
        return json({}, 404)
      }
    """
    pg5 = ctx.new_page()
    pg5_errs = []
    pg5.on('pageerror', lambda e: pg5_errs.append(str(e)))
    pg5.add_init_script(STUB)
    pg5.goto(f'{BASE}/#/t/tempmail')
    try:
        pg5.wait_for_selector('.tm-msg', timeout=20000)
        row = pg5.locator('.tm-msg').first.inner_text()
        check('tempmail lists a received message with sender and subject',
              'sender' in row and 'stub.example' in row and 'Confirm your signup' in row, row[:120])
        pg5.locator('.tm-msg').first.click()
        pg5.wait_for_timeout(600)
        body = pg5.locator('.tm-body').first.inner_text()
        check('tempmail renders the message body as text', '424242' in body, body[:120])
        check('tempmail strips markup and script content out of the body',
              '<b>' not in body and 'alert(1)' not in body and '<p>' not in body, body[:120])
    except Exception as e:
        check('tempmail lists a received message with sender and subject', False, str(e)[:140])
    check('tempmail raises no page error while rendering a hostile body', not pg5_errs, ' | '.join(pg5_errs)[:160])
    pg5.close()

    # Rendering a message that was already there covers only the render. Mail has to show
    # up on its own, so the stub holds the inbox empty for the first check and opens it on
    # the next: the row can then only come from a second, unprompted fetch. Nothing is
    # clicked. A tool that renders on demand but never polls is indistinguishable from one
    # that is not receiving mail.
    def mailgw_stub(body):
        return """
          const REAL = window.fetch.bind(window)
          const AT = String.fromCharCode(64)
          window.__polls = 0
          window.__accounts = 0
          window.__tokens = 0
          const M = {id: 'm2', from: {address: 'later' + AT + 'stub.example', name: 'Later'},
                     subject: 'Arrived while you waited', seen: false,
                     createdAt: new Date().toISOString(), text: 'body 987654'}
          window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : (input && input.url) || ''
            if (url.indexOf('https://api.mail.gw') !== 0) return REAL(input, init)
            const json = (o, s) => Promise.resolve(new Response(JSON.stringify(o),
              {status: s || 200, headers: {'Content-Type': 'application/json'}}))
            if (url.endsWith('/domains')) return json({'hydra:member': [{domain: 'stub.example', isActive: true}]})
            if (url.endsWith('/accounts')) { window.__accounts++; %s }
            if (url.endsWith('/token')) { window.__tokens++; return json({token: 'stub-token'}) }
            if (/\\/messages\\/[^/]+$/.test(url)) return json(M)
            if (url.endsWith('/messages')) { window.__polls++; %s }
            return json({}, 404)
          }
        """ % body

    def drive_stub(script, want, budget=45):
        """Open the tool on a stubbed page and wait for `want(page)`. Returns (page, met).

        Its own browser context rather than `ctx`, because the tool restores a saved
        address from IndexedDB: a page sharing storage with the live run above never
        reaches the claim path, so claim assertions would pass for the wrong reason. A
        fresh context is the only way to reach a first-run inbox.
        """
        c = browser.new_context()
        pg = c.new_page()
        pg.add_init_script(script)
        pg.goto(f'{BASE}/#/t/tempmail')
        pg.wait_for_selector('input.tm-addr', timeout=20000)
        for _ in range(budget):
            if want(pg):
                return (pg, c), True
            pg.wait_for_timeout(1000)
        return (pg, c), False

    ARRIVES = mailgw_stub(("return json({address: 'stub' + AT + 'stub.example'}, 201)",
                           "return json({'hydra:member': window.__polls > 1 ? [M] : []})"))
    (pg6, cx6), arrived = drive_stub(ARRIVES, lambda p: p.locator('.tm-msg').count() > 0)
    check('tempmail shows mail that arrives after the first check, with nothing clicked',
          arrived, f'polls={pg6.evaluate("window.__polls")} status={pg6.locator(".tm-status").first.inner_text()[:80]!r}')
    check('tempmail re-reads the one inbox it claimed instead of claiming another per poll',
          pg6.evaluate('window.__accounts') == 1, f'accounts={pg6.evaluate("window.__accounts")}')
    cx6.close()

    # A refused claim is the only state with no address on screen, so it is the one that
    # most needs to retry. A status line promising a next check proves nothing on its own,
    # because no timer need be armed behind it. Two claim attempts is the assertion; one
    # means it wedged until Refresh.
    REFUSED = mailgw_stub(('return json({}, 429)', "return json({'hydra:member': []})"))
    (pg7, cx7), retried = drive_stub(REFUSED, lambda p: p.evaluate('window.__accounts') >= 2, budget=40)
    check('tempmail retries a claim the provider refused instead of wedging with no address',
          retried, f'accounts={pg7.evaluate("window.__accounts")}')
    check('tempmail names the rate limit while it keeps retrying',
          'rate limiting' in pg7.locator('.tm-status').first.inner_text().lower(),
          pg7.locator('.tm-status').first.inner_text()[:110])
    cx7.close()

    # A 401 on /messages means an expired token, not a dead account. Re-claiming on it
    # throws away an inbox that may already hold mail, so the tool has to log in again and
    # keep the address it is showing.
    EXPIRED = mailgw_stub(("return json({address: 'stub' + AT + 'stub.example'}, 201)",
                           "if (window.__polls === 1) return json({}, 401);\n"
                           "              return json({'hydra:member': [M]})"))
    (pg8, cx8), recovered = drive_stub(EXPIRED, lambda p: p.locator('.tm-msg').count() > 0)
    check('tempmail logs in again on an expired token rather than abandoning the inbox',
          recovered and pg8.evaluate('window.__accounts') == 1 and pg8.evaluate('window.__tokens') >= 2,
          f'accounts={pg8.evaluate("window.__accounts")} tokens={pg8.evaluate("window.__tokens")}')
    cx8.close()

    tm_errs = [l for l in logs[tm_before:] if l.startswith('pageerror:')]
    check('tempmail raises no page error on either path', not tm_errs, ' | '.join(tm_errs)[:160])

    # --- 14. slash command: one match opens that tool, several open the filtered launcher ---
    page.locator('.composer textarea').click()
    page.keyboard.type('/')
    _all = poll_page(page, lambda: page.locator('.menu.tool-grid button.tool-open').count(), 3) or 0
    page.keyboard.type('json')
    _some = page.eval_on_selector_all('.menu.tool-grid button.tool-open', 'els => els.map(e => e.textContent)')
    check('typing "/" lists the tools at once and narrows them letter by letter', _all > 10 and len(_some) == 1 and 'JSON' in _some[0], f'{_all} then {_some}')
    check('and the focus stays in the message box while typing',
          page.evaluate("document.activeElement === document.querySelector('.composer textarea')"))
    _over = page.evaluate("""() => { const m = document.querySelector('.menu.tool-grid').getBoundingClientRect(); const c = document.querySelector('.composer textarea').getBoundingClientRect(); return m.bottom <= c.top + 1 }""")
    check('and the list does not cover what is typed', _over)
    page.locator('.composer textarea').fill('hello')
    check('and it closes once the text is no command', bool(poll_page(page, lambda: page.locator('.menu.tool-grid').count() == 0, 3)))
    page.locator('.composer textarea').fill('')
    page.locator('.composer textarea').fill('/json')
    page.locator('.composer textarea').press('Enter')
    poll_page(page, lambda: page.locator('details.card[open] summary', has_text='JSON Formatter').count() > 0, 3)
    check('slash command with one match opens that tool',
          page.locator('details.card[open] summary', has_text='JSON Formatter').count() >= 1 and page.locator('.menu.tool-grid').count() == 0)
    page.locator('.composer textarea').fill('/text')
    page.locator('.composer textarea').press('Enter')
    page.wait_for_selector('.menu.tool-grid', timeout=3000)
    names = page.eval_on_selector_all('.menu.tool-grid button.tool-open', 'els => els.map(e => e.textContent)')
    check('slash filter narrows tools', len(names) >= 2 and all('text' in n.lower() for n in names), str(names))
    check('slash launcher takes the keyboard focus',
          page.evaluate("!!document.activeElement?.closest('.menu.tool-grid')"))
    page.keyboard.press('Escape')
    page.mouse.click(400, 300)

    # --- 15. tool deep-link (#/t/<id>) opens the tool ---
    page.evaluate("location.hash = '#/t/base64'")
    page.wait_for_timeout(500)
    check('deep-link #/t/base64 opens the tool', page.locator('details.card summary', has_text='Base64').count() >= 1)

    # window.scrollY is always 0 here because .app-shell is overflow:hidden, so asserting
    # on it says nothing: the composer can be squeezed to its padding and pushed under the
    # viewport edge while scrollY stays 0. Two separate bugs hid behind that. .composer-wrap
    # carries overflow:hidden to reserve the scrollbar gutter, and a grid item only gets an
    # automatic min-content floor while overflow is visible, so the row collapsed to 24px
    # against the 122px it needed. Separately .center placed its rows positionally while the
    # stage and captions are display:none when idle, so the feed slid onto the auto row and
    # grew to full content height. Measure the geometry instead.
    # The row-shift half only appears with an idle stage, since .tiles-region and .captions
    # are display:none then and the remaining children slide up a row. Late in this run the
    # stage may still hold tiles, which restores the correct order by accident, so the
    # precondition is forced rather than assumed.
    page.evaluate("() => { const t=document.querySelector('.tiles-region');"
                 " return t ? getComputedStyle(t).display : 'absent' }")
    check('stage is idle for the composer geometry check',
          page.evaluate("() => { const t=document.querySelector('.tiles-region');"
                        " return !t || getComputedStyle(t).display === 'none' }"))
    check('feed is full enough to claim the free space',
          page.evaluate("() => { const f=document.querySelector('.feed');"
                        " return f.scrollHeight > f.clientHeight }"))
    layout = page.evaluate("""() => {
      const cw = document.querySelector('.composer-wrap')
      const ta = document.querySelector('.composer textarea')
      const send = [...document.querySelectorAll('.composer button')].pop()
      const r = cw.getBoundingClientRect()
      return {scrollY: window.scrollY,
              clipped: cw.scrollHeight > Math.ceil(r.height) + 1,
              belowFold: Math.round(r.bottom) > window.innerHeight + 1,
              taH: ta.getBoundingClientRect().height,
              sendVisible: send ? send.getBoundingClientRect().bottom <= window.innerHeight + 1 : false}
    }""")
    check('document never scrolls', layout['scrollY'] == 0)
    check('composer is not clipped by its own overflow', not layout['clipped'], str(layout))
    check('composer sits inside the viewport with a full feed', not layout['belowFold'], str(layout))
    check('composer textarea has real height', layout['taH'] > 10, str(layout))
    check('send button is reachable on screen', layout['sendVisible'], str(layout))
    check('topbar still visible at end', page.locator('.topbar .brand').is_visible())
    page.screenshot(path=f'{SNAP}/e2e-final-dark.png', full_page=False)
    # Snapshot artifact only, no assertion; the theme itself is asserted through the
    # Settings control in section 4. Flipped on the element here so the light snapshot does
    # not depend on opening a tool card this late in the run.
    page.evaluate("document.documentElement.setAttribute('data-theme', 'light')")
    page.screenshot(path=f'{SNAP}/e2e-final-light.png', full_page=False)
    page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')")

    # --- every registered tool must mount without crashing or violating the CSP ---
    # A tool nothing here opens can be entirely dead and leave the run green: a Worker
    # constructor blocked by Trusted Types silently takes out every feature behind it.
    # Opening every registered tool is what keeps a whole tool from going dark unnoticed.
    ids = tool_ids()
    print(f'\n--- mounting all {len(ids)} tools ---')
    mount_failures = []
    for tid in ids:
        before = len(logs)
        cards_before = page.locator('details.card').count()
        try:
            # cards accumulate in the feed, so mounting is "one more card", not "any card". The
            # Clipboard card is one, and what was pasted above opened it.
            page.evaluate(f"location.hash = '#/t/{tid}'")
            page.wait_for_timeout(1200)
            if page.locator('details.card').count() <= cards_before - (tid == 'clipboard' and page.locator(f'details.card[data-tool="{tid}"]').count() == 1):
                mount_failures.append(f'{tid}: card did not render')
                continue
            if tid == 'ask-ai':  # off again, or it would take what is typed after this
                page.locator('.composer .ai-toggle').click()
        except Exception as e:
            mount_failures.append(f'{tid}: {str(e)[:80]}')
            continue
        new = logs[before:]
        fatal_here = [l for l in new
                      if 'trustedscript' in l.lower() or 'trustedhtml' in l.lower()
                      or 'trusted type' in l.lower()
                      or 'content security policy' in l.lower() or 'refused to load' in l.lower()
                      or l.startswith('pageerror:')]
        if fatal_here:
            mount_failures.append(f'{tid}: {fatal_here[0][:110]}')
    check(f'all {len(ids)} tools mount without a CSP violation or crash',
          not mount_failures, ' | '.join(mount_failures[:4]))

    # --- every pure text tool is driven with real input, not just mounted ---
    # Mounting only covers the module import; the loop above passed on html-strip for as
    # long as html-strip was broken. Each tool with an obvious input and output gets a
    # known input, a real trigger, and an assertion that something non-empty and non-error
    # came back.
    # (id, [(selector, nth, value)], trigger button text or None, output selector, reject substrings)
    SMOKE = [
        ('base64', [('textarea', 0, 'urletc')], 'Encode', 'pre', ('error', 'invalid')),
        ('hash', [('textarea', 0, 'abc')], 'Hash text', 'pre', ('failed', 'hex digest')),
        ('json-format', [('textarea', 0, '{"b":1,"a":[2,3]}')], 'Format', 'pre', ('invalid json',)),
        ('text-utils', [('textarea', 0, 'hello world')], 'UPPER', 'pre', ()),
        ('diff', [('textarea', 0, 'one\ntwo'), ('textarea', 1, 'one\nTWO')], 'Diff', 'pre.diff', ('too many lines', 'line diff appears')),
        ('epoch', [('input.mono-input', 0, '1700000000')], None, '.gen-value', ()),
        ('html-strip', [('textarea', 0, '<p>plain <b>result</b></p>')], 'Strip to text', 'pre', ('plain text output',)),
    ]
    print(f'\n--- driving {len(SMOKE)} text tools ---')
    for tid, fills, trigger, out_sel, reject in SMOKE:
        before = len(logs)
        try:
            page.evaluate(f"location.hash = '#/t/{tid}'")
            page.wait_for_timeout(700)
            card = page.locator('details.card').last
            for sel, nth, val in fills:
                card.locator(sel).nth(nth).fill(val)
            if trigger:
                card.locator('button', has_text=trigger).first.click()
            page.wait_for_timeout(350)
            text = card.locator(out_sel).first.inner_text().strip()
        except Exception as e:
            check(f'{tid}: driven input produces output', False, str(e)[:110])
            continue
        low = text.lower()
        bad = [l for l in logs[before:]
               if 'trustedhtml' in l.lower() or 'trusted type' in l.lower()
               or 'trustedscript' in l.lower() or l.startswith('pageerror:')]
        ok = bool(text) and text not in ('-', '(empty)') and not any(r in low for r in reject) and not bad
        check(f'{tid}: driven input produces output',
              ok, (bad[0][:110] if bad else f'output={text[:70]!r}'))

    # The driven cards are still open. html lang="en" makes the browser offer translation
    # to any other locale, and accepting it would rewrite hashes, base64 and JSON in place.
    _mo = page.evaluate("""() => { const all = [...document.querySelectorAll('pre:not(.tm-body), code, kbd, samp')]
        return [all.length, all.filter((e) => e.translate).map((e) => e.tagName + '.' + e.className).slice(0, 4)] }""")
    check('machine output opts out of page translation', _mo[0] > 0 and not _mo[1], f'{_mo[0]} nodes; translatable: {_mo[1]}')

    # ===================== url check + shorten (driven) =====================
    # Self-contained block; nothing above is restructured. Both tools get real input and
    # are asserted on real output rather than on a card having rendered.

    # The link under inspection must never be fetched, and the 3.6 MB bulk feed must never
    # be pulled without being asked for. Both are watched on the wire.
    offsite = []

    def _watch_request(r):
        if r.url.startswith(('http://', 'https://')) and not r.url.startswith(BASE):
            offsite.append(r.url)

    page.on('request', _watch_request)

    UC = tool_id_for('url-safety')

    # A live known-bad URL, taken from OpenPhish at test time. The feed rotates, so a
    # hardcoded sample stops being listed and the assertion then passes for the wrong
    # reason or fails forever. Fetched out of band through Playwright's request context,
    # so choosing the sample is independent of what the page can reach.
    OPENPHISH = 'https://raw.githubusercontent.com/openphish/public_feed/main/feed.txt'
    # Asked again after a pause: one refused request there says nothing about the app.
    sample, feed_lines, feed_said = None, 0, []
    for _wait in (0, 5, 20, 60):
        page.wait_for_timeout(_wait * 1000)
        try:
            fr = page.request.get(OPENPHISH, timeout=30000)
            feed_said.append(fr.status)
            lines = [ln.strip() for ln in fr.text().splitlines()] if fr.ok else []
        except Exception as e:
            feed_said.append(type(e).__name__)
            continue
        listed = [ln for ln in lines if ln.startswith(('http://', 'https://')) and ' ' not in ln]
        feed_lines = len(listed)
        if feed_lines > 10:
            sample = listed[0]
            break
    check('url-check: the OpenPhish feed is reachable and non-empty', bool(sample),
          f'{feed_lines} usable lines, answers {feed_said}')
    sample_host = re.sub(r'^https?://', '', sample or '').split('/')[0].split(':')[0] if sample else ''

    # Every structural trick at once: credentials before the @, a brand in a subdomain, a
    # punycode label that decodes to Latin + Cyrillic, a free-registration TLD, an odd
    # port, plain http, and double percent-encoding. The @ is spelled with chr(64) so the
    # literal is not mistaken for an address.
    NASTY = ('http://admin:hunter2' + chr(64) + 'paypal.com.login-verify.xn--pypal-4ve.tk:8081'
             '/reset%2Fpass%2Fnow%252Fdeep%2Fx%2Fy?to=%2Faccount%2Fx')
    # URL Inspector was merged into URL Check, so #/t/url-info is a retired id. Links to
    # it are already out in shared history and must land on the merged tool instead of
    # dead-ending on a card that never opens.
    uc_cards = page.locator('details.card summary', has_text='URL Check')
    n_uc = uc_cards.count()  # the mount-all pass above already left one, so count the delta
    page.evaluate("location.hash = '#/t/url-info'")
    page.wait_for_timeout(900)
    check('retired #/t/url-info redirects to the merged tool',
          page.evaluate('location.hash') == '#/t/url-check', page.evaluate('location.hash'))
    check('the redirect really opens URL Check, it does not just rewrite the hash',
          uc_cards.count() == n_uc + 1, f'{n_uc} URL Check cards before, {uc_cards.count()} after')
    check('URL Inspector is no longer a tool of its own',
          'url-info' not in tool_ids() and not page.locator('details.card summary', has_text='URL Inspector').count())
    page.evaluate("location.hash = ''")
    page.wait_for_timeout(400)

    page.evaluate(f"location.hash = '#/t/{UC}'")
    page.wait_for_timeout(800)
    us = page.locator('details.card').last.locator('.card-body')

    def uc_run(value, want_feeds=True, budget=25):
        # Type a URL, press Check, and wait for the feed layer as well as the local one.
        us.locator('input.full').fill(value)
        us.locator('button', has_text='Check').first.click()
        for _ in range(budget):
            page.wait_for_timeout(500)
            if not want_feeds or us.locator('.url-check-feedresult').count() == 1:
                break
        return us.locator('.url-check-out').inner_text().lower()

    us_text = uc_run(NASTY)
    n_find = us.locator('.url-check-finding').count()
    check('url-check: a nasty URL yields a full set of structural findings', n_find >= 7,
          f'{n_find} findings, out={us_text[:120]!r}')
    for label, needle in [
        ('credentials before the @', 'login credentials in the url'),
        ('mixed-script homograph host', 'homograph attack'),
        ('decoded punycode is shown', 'displays as'),
        ('brand in a subdomain, not the domain', 'sits in a subdomain'),
        ('free-registration TLD', 'free-registration domain'),
        ('non-standard port', 'non-standard port 8081'),
        ('plain http', 'plain http, not https'),
        ('double percent-encoding', 'double percent-encoding'),
        ('deep subdomain nesting', 'levels of subdomain'),
    ]:
        check(f'url-check: reports {label}', needle in us_text, f'missing {needle!r}')
    # The same trick with the username left empty puts the brand in the password half.
    _pw_text = uc_run('https://:paypal.com' + chr(64) + 'login-verify.example/', want_feeds=False)
    check('url-check: reports a lure parked in the password half of the userinfo',
          'login credentials in the url' in _pw_text and 'paypal.com' in _pw_text, _pw_text[:160])
    us_text = uc_run(NASTY)
    score_badge = us.locator('.url-check-score .badge').first.inner_text().strip()
    check('url-check: scores the nasty URL as high risk',
          score_badge.split('/')[0].isdigit() and int(score_badge.split('/')[0]) >= 45, f'score={score_badge!r}')
    check('url-check: separates the heuristic layer from the fact layer',
          us.locator('.url-check-structural').count() == 1 and 'heuristic' in us_text, us_text[-200:])

    # The merged URL Inspector: the same component breakdown, driven by the same input,
    # now a section of this card. Labels alone are a proxy, so the parsed values are
    # asserted too, and the section must sit under the verdict, since "what is in this
    # link" is only worth reading once "is it safe" has been answered.
    parts_txt = us.locator('.url-check-parts').inner_text().lower()
    check('url-check: the merged breakdown reports protocol, host, path and query',
          us.locator('.url-check-parts').count() == 1
          and all(k in parts_txt for k in ('protocol:', 'host:', 'hostname:', 'path:', 'query to:')),
          parts_txt[:200])
    check('url-check: the breakdown carries the parsed values, not just the labels',
          all(v in parts_txt for v in ('http:', 'xn--pypal-4ve.tk', '8081', '/reset%2fpass')), parts_txt[:200])
    check('url-check: the breakdown sits beneath the verdict, not above it',
          us.evaluate("e => { const v = e.querySelector('.url-check-structural');"
                      " const b = e.querySelector('.url-check-parts');"
                      " return !!(v && b) && !!(v.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) }"))
    # The local layer reads the URL text without opening it.
    check('url-check: never fetches the link it is judging',
          not any('login-verify' in u or 'xn--pypal' in u for u in offsite), str(offsite[-4:])[:160])

    # --- the fact layer: a URL the feed actually lists right now ---
    if sample:
        bad_text = uc_run(sample)
        listed = us.locator('.url-check-feedresult').inner_text().lower()
        check('url-check: a live OpenPhish URL is reported as listed', 'listed by openphish' in listed, listed[:200])
        check('url-check: an exact URL hit is named as an exact URL hit',
              'this exact url is listed' in listed, listed[:200])
        # The usual phishing-kit link is the listed host's root with a query. The query used
        # to be read as part of the host, so the host and domain lookups both missed.
        if sample_host:
            uc_run(f'https://{sample_host}/?utm_source=mail')
            _qlisted = us.locator('.url-check-feedresult').inner_text().lower()
            check('url-check: a listed host is found when its root URL carries a query',
                  'listed by openphish' in _qlisted, _qlisted[:200])
            uc_run(sample)
        check('url-check: the listing states the age of the feed',
              ' old' in listed and 'entries' in listed, listed[:200])
        check('url-check: a listing reads as a fact, not a score',
              us.locator('.url-check-feedresult .badge.danger').count() == 1, listed[:200])
        # The listing above shows the app has the feed, not that it fetched one. The feed
        # is cached in IndexedDB, so a lookup here is usually answered locally and
        # watching the wire during it says nothing either way. Drive the row's own Refresh
        # button, the one path that must always reach the network, and watch that.
        _pre = len(offsite)
        _op_row = us.locator('.url-check-feed-row', has_text='OpenPhish')
        _refresh = _op_row.locator('button').filter(has_text=re.compile(r'^(Refresh|Download)$'))
        check('url-check: the OpenPhish row offers a refresh', _refresh.count() >= 1,
              f'{_refresh.count()} buttons in {_op_row.count()} rows')
        if _refresh.count():
            _refresh.first.click()
            us.page.wait_for_timeout(6000)
            check('url-check: refreshing really goes to the OpenPhish feed over the network',
                  any('openphish/public_feed' in u for u in offsite[_pre:]),
                  str(offsite[_pre:][-5:])[:200])
        check('url-check: checking a listed URL still never fetches it',
              sample_host == '' or not any(sample_host in u for u in offsite), str(offsite[-4:])[:200])
        check('url-check: the copy-report text carries the listing',
              'openphish' in bad_text, bad_text[:160])

    # A verdict that flags everything is useless, so the clean case is asserted in both
    # layers: no structural findings and no listing.
    clean_text = uc_run('https://example.com/pricing')
    clean_feeds = us.locator('.url-check-feedresult').inner_text().lower()
    check('url-check: an ordinary https URL raises nothing structural',
          us.locator('.url-check-finding').count() == 0 and 'nothing structurally suspicious' in clean_text,
          clean_text[:140])
    check('url-check: an ordinary https URL is not reported as listed',
          'listed by' not in clean_feeds and 'not on' in clean_feeds, clean_feeds[:200])
    check('url-check: a clean answer still names the feed and its age',
          'openphish' in clean_feeds and ' old' in clean_feeds, clean_feeds[:200])

    check('url-check: rejects a non-URL', 'not a valid url' in uc_run('not a url at all', want_feeds=False))
    check('url-check: a non-URL gets no breakdown either', us.locator('.url-check-parts').count() == 0)

    # The 3.6 MB list is opt in, so nothing may pull it on load or during a check.
    check('url-check: the bulk feed is never downloaded unasked',
          not any('phishing-domains-ACTIVE' in u for u in offsite), str([u for u in offsite if 'jsdelivr' in u])[:200])
    rows = us.locator('.url-check-feed-row')
    check('url-check: every feed is listed with its state', rows.count() == 3, f'{rows.count()} rows')
    check('url-check: the undownloaded bulk feed says so, with its size',
          'not downloaded' in rows.nth(1).inner_text().lower() and 'mb' in rows.nth(1).inner_text().lower(),
          rows.nth(1).inner_text()[:160])
    check('url-check: a cached feed shows entry count, size and age',
          re.search(r'\d+ entries.*(kb|mb).*fetched.*old', rows.nth(0).inner_text().lower(), re.S) is not None,
          rows.nth(0).inner_text()[:160])
    check('url-check: a cached feed can be refreshed and deleted',
          rows.nth(0).locator('button', has_text='Refresh').count() == 1
          and rows.nth(0).locator('button', has_text='Delete').count() == 1)

    # --- paste: the verdict must land on the card without opening the tool ---
    PASTE_JS = '''(url) => {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur()
      const dt = new DataTransfer()
      dt.setData('text/plain', url)
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }'''

    _pcard = page.locator('.feed-item details.card[data-tool="clipboard"]')

    def paste_verdict(url):
        """Pastes a link and returns where its verdict goes on the Clipboard card."""
        page.evaluate("location.hash = '#/'")
        page.wait_for_timeout(400)
        page.evaluate(PASTE_JS, url)
        # Drawn behind two dynamic imports, so poll rather than guess a delay; a fixed wait
        # turns a slow chunk load into a phantom failure.
        poll_page(page, lambda: _pcard.locator('.url-paste-link').all_inner_texts() == [url], 10)
        return _pcard.locator('.url-check-card')

    # With the switch off a pasted link must get a button and nothing else, and that
    # button must still produce the full verdict.
    auto = page.locator('.url-check-auto input[type="checkbox"]').last
    check('url-check: pasted links are checked by default', auto.is_checked())
    auto.uncheck()
    page.wait_for_timeout(300)
    offv = paste_verdict('https://example.org/quiet')
    check('url-check: with the switch off a pasted link is not checked automatically',
          offv.locator('.url-check-structural').count() == 0
          and offv.locator('button', has_text='Check this link').count() == 1,
          offv.inner_text()[:160])
    offv.locator('button', has_text='Check this link').first.click()
    manual = ''
    for _ in range(30):
        page.wait_for_timeout(500)
        if offv.locator('.url-check-feedresult').count() == 1:
            manual = offv.locator('.url-check-feedresult').inner_text().lower()
            break
    check('url-check: the manual button on a pasted card produces the full verdict',
          offv.locator('.url-check-structural').count() == 1 and 'openphish' in manual,
          manual[:160] or 'no verdict rendered')
    auto.check()
    page.wait_for_timeout(300)

    ovc = paste_verdict(f'{BASE}/#/t/qr')
    _own = poll_page(page, lambda: ovc.locator('.url-check-structural, .muted').count() and ovc.inner_text(), 5) or ''
    check('a pasted link to this app says so, and is not judged as a stranger\'s site',
          'A link to urletc itself.' in _own and ovc.locator('.url-check-structural').count() == 0, _own[:160])

    if sample:
        vc = paste_verdict(sample)
        check('pasted link is checked without opening the tool, on the one Clipboard card',
              vc.count() == 1 and _pcard.count() == 1, f'{vc.count()} verdicts on {_pcard.count()} cards')
        # The local layer paints before the network answers, which is why the paste is
        # not blocked. Asserted while the feed answer may still be pending.
        check('pasted link shows the instant local verdict first',
              vc.locator('.url-check-structural').count() == 1, 'no structural block on the card')
        verdict = ''
        for _ in range(40):
            if vc.locator('.url-check-feedresult').count() == 1:
                verdict = vc.locator('.url-check-feedresult').inner_text().lower()
                break
            page.wait_for_timeout(500)
        check('pasted known-bad link is reported as listed, on the card',
              'listed by openphish' in verdict, verdict[:200] or 'no verdict rendered')
        check('pasted verdict names the strength of the match',
              'this exact url is listed' in verdict, verdict[:200])

    cvc = paste_verdict('https://example.com/pricing')
    check('clean url paste is checked on the card too', cvc.count() == 1 and _pcard.count() == 1, f'{cvc.count()} verdicts on {_pcard.count()} cards')
    check('a pasted link stays verdict-first, with what the link is made of under it',
          _pcard.locator('.url-check-card ~ .url-check-parts').count() == 1)
    cverdict = ''
    for _ in range(30):
        if cvc.locator('.url-check-feedresult').count() == 1:
            cverdict = cvc.locator('.url-check-feedresult').inner_text().lower()
            break
        page.wait_for_timeout(500)
    check('pasted clean link is not reported as listed',
          bool(cverdict) and 'listed by' not in cverdict, cverdict[:200] or 'no verdict rendered')
    check('a pasted link card shows the link itself', _pcard.locator('.url-paste-link').all_inner_texts() == ['https://example.com/pricing'],
          _pcard.inner_text()[:160])
    check('the feed answer is the first thing on a pasted link card, findings below it',
          'url-check-feedresult' in (cvc.evaluate('e => e.firstElementChild ? e.firstElementChild.className : ""') or ''),
          cvc.evaluate('e => e.firstElementChild ? e.firstElementChild.className : "(empty)"'))
    check('the pasted link card still carries the structural reading as the second layer',
          cvc.locator('.url-check-structural').count() == 1, cvc.inner_text()[:160])
    check('the pasted link answer names the feed and its age',
          'entries' in cverdict and ('old' in cverdict or 'listed' in cverdict), cverdict[:200])
    check('pasted clean link still names the feed it was checked against',
          'openphish' in cverdict, cverdict[:200])

    # --- shorten: a link posted to spoo.me ---
    page.evaluate(f"location.hash = '#/t/{tool_id_for('shorten')}'")
    page.wait_for_timeout(800)
    sh = page.locator('details.card').last.locator('.card-body')
    check('shorten: the card says the URL is sent to spoo.me', 'spoo.me' in sh.inner_text().lower())

    # The local gate has to reject before anything leaves the device.
    pre_reqs = len(offsite)
    sh.locator('input.full').fill('definitely not a url')
    sh.locator('button', has_text='Shorten').first.click()
    page.wait_for_timeout(500)
    check('shorten: rejects a non-URL locally', 'not a url' in sh.locator('.shorten-status').inner_text().lower(),
          sh.locator('.shorten-status').inner_text()[:110])
    check('shorten: invalid input never reaches the network', len(offsite) == pre_reqs, str(offsite[pre_reqs:])[:140])
    # A room or pairing key sits in the fragment, which is posted with the rest, and a short
    # link is public: such links are refused before anything is sent.
    for kl_label, kl_url in (('member link', f'{BASE}/#/r/xF5SEYzWaZ505LsS6MSFNA'),
                             ('read link', f'https://urletc.vercel.app/#/v/{"zMyS_lCX" * 8}'),
                             ('pairing link', f'{BASE}/#/pair?s=QUJDREVGR0hJSktMTU5PUA%3D%3D'),
                             ('member link wrapped by a mail redirector',
                              'https://nam12.safelinks.protection.outlook.com/?url=https%3A%2F%2Furletc.vercel.app%2F%23%2Fr%2FxF5SEYzWaZ505LsS6MSFNA&data=05')):
        sh.locator('input.full').fill(kl_url)
        sh.locator('button', has_text='Shorten').first.click()
        page.wait_for_timeout(400)
        kl_st = sh.locator('.shorten-status').inner_text().lower()
        check(f'shorten: a {kl_label} is refused, naming the key in it', 'room or pairing key' in kl_st, kl_st[:140])
    check('shorten: a refused key link never reaches the network', len(offsite) == pre_reqs, str(offsite[pre_reqs:])[:140])

    err_before = len(logs)
    sh.locator('input.full').fill('https://example.com/a/long/path/worth/shortening?utm_source=e2e')
    sh.locator('button', has_text='Shorten').first.click()
    waited = 0
    while waited < 20000:
        st = sh.locator('.shorten-status').inner_text().strip()
        if st and 'sending' not in st.lower():
            break
        page.wait_for_timeout(500)
        waited += 500
    st = sh.locator('.shorten-status').inner_text().strip()
    link = sh.locator('.shorten-short')
    got = link.count() > 0 and link.first.inner_text().strip().startswith('http')
    check('shorten: the request actually goes to spoo.me',
          any('spoo.me' in u for u in offsite[pre_reqs:]), str(offsite[pre_reqs:])[:140])
    # Success or a rendered failure; never a spinner that never resolves.
    check('shorten: ends in a real short link or a graceful message', got or bool(st), f'status={st!r} link={got}')
    if got:
        check('shorten: the short link points at spoo.me', 'spoo.me' in link.first.inner_text())
        check('shorten: the session history records it', sh.locator('.shorten-history-item').count() >= 1)
    else:
        # Offline, rate limited or refused: the card must explain it in words.
        check('shorten: an offline provider is explained in the card', bool(st) and 'sending' not in st.lower(), f'status={st!r}')
    net_errs = [l for l in logs[err_before:] if l.startswith('pageerror:')]
    check('shorten: the network path raises no unhandled error', not net_errs, ' | '.join(net_errs[:2])[:160])
    page.remove_listener('request', _watch_request)
    # =================== end url check + shorten block ===================

    # ===================== subtitles (driven, exact output) =====================
    # Self-contained block; nothing above is restructured. The tool is pure computation on
    # text, so the assertions are on exact bytes: a known SRT goes in and the WebVTT that
    # comes back is compared character for character, which pins the comma-to-dot
    # separator change.
    SUB_SRT = ('1\n'
               '00:00:01,000 --> 00:00:02,500\n'
               'Hello there\n'
               '\n'
               '3\n'                      # SRT numbering is not always sequential
               '00:00:04,250 --> 00:00:06,000\n'
               'General Kenobi\n')
    SUB_VTT = ('WEBVTT\n'
               '\n'
               '00:00:01.000 --> 00:00:02.500\n'
               'Hello there\n'
               '\n'
               '00:00:04.250 --> 00:00:06.000\n'
               'General Kenobi\n')
    # Same cues, every timing pushed 2.5s later.
    SUB_VTT_SHIFTED = ('WEBVTT\n'
                       '\n'
                       '00:00:03.500 --> 00:00:05.000\n'
                       'Hello there\n'
                       '\n'
                       '00:00:06.750 --> 00:00:08.500\n'
                       'General Kenobi\n')

    subs_before = len(logs)
    page.evaluate("location.hash = '#/t/subtitles'")
    page.wait_for_timeout(700)
    sub = page.locator('details.card').last
    check('subtitles: the card mounts', sub.locator('.subs-in').count() == 1)

    sub.locator('.subs-in').fill(SUB_SRT)
    sub.locator('.subs-format').select_option('vtt')
    sub.locator('button', has_text='Convert').first.click()
    page.wait_for_timeout(300)
    vtt = sub.locator('.subs-out').input_value()
    check('subtitles: SRT converts to exactly the expected WebVTT', vtt == SUB_VTT, repr(vtt)[:220])
    check('subtitles: the SRT comma separator is gone from the WebVTT',
          ',' not in vtt.split('\n')[2], repr(vtt.split('\n')[2]))
    check('subtitles: the WebVTT header is present', vtt.startswith('WEBVTT\n\n'), repr(vtt[:20]))
    check('subtitles: non-sequential SRT numbering is not carried into the WebVTT',
          '\n3\n' not in vtt and not vtt.split('\n')[2].strip().isdigit(), repr(vtt)[:180])
    rep = sub.locator('.subs-report').inner_text()
    check('subtitles: the report counts both cues and names the source format',
          '2 cues' in rep and 'SubRip' in rep, rep[:120])
    check('subtitles: a clean file reports no problems', sub.locator('.subs-issue').count() == 0,
          sub.locator('.subs-issues').inner_text()[:120])
    check('subtitles: a download is offered', sub.locator('.subs-download').count() == 1
          and 'hidden' not in (sub.locator('.subs-download').get_attribute('class') or ''))

    # Shift: same cues, both timings moved by +2.5s, still exact.
    sub.locator('.subs-offset').fill('2.5')
    sub.locator('button', has_text='Convert').first.click()
    page.wait_for_timeout(300)
    shifted = sub.locator('.subs-out').input_value()
    check('subtitles: a +2.5s shift moves every timing by exactly that much',
          shifted == SUB_VTT_SHIFTED, repr(shifted)[:220])

    # A negative shift may not invent a negative timestamp.
    sub.locator('.subs-offset').fill('-30')
    sub.locator('button', has_text='Convert').first.click()
    page.wait_for_timeout(300)
    clamped = sub.locator('.subs-out').input_value()
    check('subtitles: a negative shift clamps at zero instead of going negative',
          '00:00:00.000 --> 00:00:00.000' in clamped and '-00' not in clamped, repr(clamped)[:200])

    # Frame-rate rescale, back at zero offset: 25 fps timings against 23.976 fps video.
    sub.locator('.subs-offset').fill('0')
    sub.locator('.subs-rate').select_option(label='25 fps file, 23.976 fps video')
    page.wait_for_timeout(200)
    check('subtitles: the fps preset fills in the multiplier',
          abs(float(sub.locator('.subs-factor').input_value()) - 25 / 23.976) < 1e-5,
          sub.locator('.subs-factor').input_value())
    sub.locator('button', has_text='Convert').first.click()
    page.wait_for_timeout(300)
    scaled = sub.locator('.subs-out').input_value()
    check('subtitles: rescaling stretches the timings by the factor',
          '00:00:01.043 --> 00:00:02.607' in scaled, repr(scaled)[:200])

    # Round trip back to SRT: renumbered from 1, comma separator restored.
    sub.locator('.subs-rate').select_option(label='Keep the timings as they are')
    sub.locator('.subs-format').select_option('srt')
    sub.locator('button', has_text='Convert').first.click()
    page.wait_for_timeout(300)
    srt = sub.locator('.subs-out').input_value()
    check('subtitles: writing SRT renumbers from 1 and restores the comma',
          srt == SUB_SRT.replace('\n3\n', '\n2\n'), repr(srt)[:220])

    # Plain transcript: text only, no timings, no markup.
    sub.locator('.subs-in').fill(SUB_SRT.replace('General Kenobi', 'General <i>Kenobi</i>'))
    sub.locator('.subs-format').select_option('txt')
    sub.locator('button', has_text='Convert').first.click()
    page.wait_for_timeout(300)
    txt = sub.locator('.subs-out').input_value()
    check('subtitles: the transcript drops timings and inline tags',
          txt == 'Hello there\nGeneral Kenobi\n', repr(txt)[:200])

    # Malformed input has to be reported rather than swallowed, since a file that will
    # not parse is the case the tool exists to diagnose.
    sub.locator('.subs-in').fill('1\n00:00:01,000 --> 0:0:xx\nbroken timing\n\n'
                                 '2\n00:00:09,000 --> 00:00:08,000\nbackwards\n')
    sub.locator('.subs-format').select_option('vtt')
    sub.locator('button', has_text='Convert').first.click()
    page.wait_for_timeout(300)
    problems = sub.locator('.subs-issues').inner_text().lower()
    check('subtitles: an unreadable timestamp is reported with its line number',
          'unreadable timestamp' in problems and 'line 2' in problems, problems[:160])
    check('subtitles: a cue that ends before it starts is reported',
          'ends before it starts' in problems, problems[:160])
    check('subtitles: the good cue still survives a broken neighbour',
          '00:00:09.000 --> 00:00:08.000' in sub.locator('.subs-out').input_value(),
          sub.locator('.subs-out').input_value()[:120])

    # The file input is the other way in, and it also names the download. Fed as a real
    # File so the reader path runs alongside the paste path.
    sub.locator('.subs-file').set_input_files(files=[{
        'name': 'episode.01.srt', 'mimeType': 'text/plain', 'buffer': SUB_SRT.encode()}])
    page.wait_for_timeout(400)
    check('subtitles: a loaded file lands in the source box',
          sub.locator('.subs-in').input_value() == SUB_SRT, repr(sub.locator('.subs-in').input_value())[:160])
    check('subtitles: loading a file converts it straight away',
          sub.locator('.subs-out').input_value() == SUB_VTT, repr(sub.locator('.subs-out').input_value())[:200])
    dl_href = sub.locator('.subs-download').get_attribute('href') or ''
    check('subtitles: the download is a same-origin blob, not a remote fetch',
          dl_href.startswith('blob:'), dl_href[:60])
    check('subtitles: the download keeps the loaded file name with the new extension',
          sub.locator('.subs-download').get_attribute('download') == 'episode.01.vtt',
          str(sub.locator('.subs-download').get_attribute('download')))

    subs_bad = [l for l in logs[subs_before:]
                if 'trustedhtml' in l.lower() or 'trusted type' in l.lower()
                or 'content security policy' in l.lower() or l.startswith('pageerror:')]
    check('subtitles: no CSP, Trusted Types or runtime error while converting',
          not subs_bad, ' | '.join(subs_bad[:2])[:200])
    # =================== end subtitles block ===================


    # ===================== OCR quality: small text keeps its punctuation =====================
    # A browser screenshot whose address bar held a dotted hostname came back with the dots
    # gone. At 96 DPI the period between two labels is one or two pixels, and it is the
    # first feature an LSTM drops when the bitmap is handed over at native size.
    #
    # The fixture is generated here rather than committed: a real screenshot carries
    # personal data that does not belong in a public repository, and a committed binary is
    # opaque in a diff. This canvas reproduces the two properties that made that image
    # hard, and nothing else.
    #
    # Driven through the OCR tool's own file input, so it exercises the shipped path:
    # preprocessing, the shared Trusted Types worker, and recognition. The tool rendered
    # fine while it was dropping dots, so a rendered card is not evidence.
    ocr_png = base64.b64decode(page.evaluate('''async () => {
      // Synthetic on purpose: a real screenshot carries an address bar, form fields and
      // an email address, none of which belongs in a public repository. The two properties
      // that made the original hard are reproduced instead. Small glyphs (13px, about what
      // an address bar renders at 96 DPI, where a period between two hostname labels is
      // one or two pixels), and mixed polarity, light text on dark chrome above and dark
      // text on a light page below, which rules out one global threshold for the frame.
      const c = document.createElement('canvas'); c.width = 760; c.height = 420
      const g = c.getContext('2d')
      g.fillStyle = '#f2f2f2'; g.fillRect(0, 0, 760, 420)
      g.fillStyle = '#2b2b2b'; g.fillRect(0, 0, 760, 34)
      // 'sans-serif' rather than 'system-ui': the runner and a dev machine resolve
      // system-ui to different faces, and the fixture must not depend on which.
      g.font = '13px sans-serif'; g.textBaseline = 'middle'
      // No path after the host. The assertion is about the separators between labels
      // surviving, and a trailing '/login' only adds a slash-and-l ambiguity that is not
      // the property under test; it is also what made this fail on the runner.
      g.fillStyle = '#e8e8e8'; g.fillText('docs.example-site.org', 96, 17)
      // a mid-grey block, standing in for the photo that occupied half the reported image
      g.fillStyle = '#8a8a8a'; g.fillRect(470, 34, 290, 386)
      g.fillStyle = '#ffffff'; g.fillRect(24, 150, 410, 40)
      g.strokeStyle = '#c9c9c9'; g.strokeRect(24, 150, 410, 40)
      g.fillStyle = '#111111'; g.fillText('support.example-site.org', 38, 170)
      g.font = 'bold 22px serif'
      g.fillText('Reset your password', 24, 80)
      const blob = await new Promise(r => c.toBlob(r, 'image/png'))
      const buf = new Uint8Array(await blob.arrayBuffer())
      let out = ''
      for (let i = 0; i < buf.length; i++) out += String.fromCharCode(buf[i])
      return btoa(out)
    }'''))
    ocr_fx = os.path.join(tempfile.gettempdir(), 'urletc-ocr-dotted.png')
    io.open(ocr_fx, 'wb').write(ocr_png)
    page.evaluate(f"location.hash = '#/t/{tool_id_for('ocr')}'")
    page.wait_for_timeout(800)
    ocr_card = page.locator('details.card').last
    ocr_before = len(logs)
    ocr_card.locator('input[type=file]').set_input_files(ocr_fx)
    # Same shape as the feed OCR wait: the <pre> carries the placeholder, then progress,
    # then the result, so poll for text that is none of the first two.
    shot_text = ''
    for _ in range(60):
        page.wait_for_timeout(1000)
        t_ = (ocr_card.locator('pre').first.inner_text() or '').strip()
        if t_ and '%' not in t_ and t_ != 'extracted text' and not t_.lower().startswith(('recognizing', 'loading')):
            shot_text = t_
            break
        shot_text = t_
    low = shot_text.lower()
    check('OCR reads the rendered page at all', len(low) > 20, repr(shot_text[:120]))
    # The regression itself. Both halves carry a dotted hostname, one in light-on-dark
    # chrome and one in a dark-on-light field, so a fix that rescues only one polarity
    # still fails here.
    check('OCR keeps the dots in a hostname on dark chrome',
          'docs.example-site.org' in low, repr(shot_text[:200]))
    check('OCR does not run hostname labels together',
          'docsexample' not in low and 'examplesite' not in low, repr(shot_text[:200]))
    check('OCR keeps the dots in a hostname on a light background',
          'support.example-site.org' in low, repr(shot_text[:200]))
    ocr_bad = [l for l in logs[ocr_before:]
               if 'trustedhtml' in l.lower() or 'trustedscript' in l.lower()
               or 'trusted type' in l.lower() or 'content security policy' in l.lower()
               or l.startswith('pageerror:')]
    check('OCR preprocessing raises no CSP, Trusted Types or runtime error',
          not ocr_bad, ' | '.join(ocr_bad[:2])[:200])

    # A meme caption: white letters with a black outline over a textured pitch and a bright
    # advertising board. Grayscale kept the grass at the letters' contrast and the reading
    # was noise at 7% confidence; the light-text retry reads it.
    def ocr_caption(fill, stroke):
        return base64.b64decode(page.evaluate('''async ([fill, stroke]) => {
          const c = document.createElement('canvas'); c.width = 640; c.height = 200
          const g = c.getContext('2d')
          for (let y = 0; y < 200; y += 4) for (let x = 0; x < 640; x += 4) {
            const n = Math.abs((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1)
            g.fillStyle = `rgb(${40 + n * 60},${110 + n * 70},${40 + n * 40})`
            g.fillRect(x, y, 4, 4)
          }
          g.fillStyle = '#e8e8f0'; g.fillRect(0, 0, 640, 18)
          g.fillStyle = '#1a2a6a'; g.font = 'bold 12px sans-serif'; g.fillText('SUZUKI   Emirates', 20, 13)
          g.font = 'bold 40px Arial, sans-serif'; g.textBaseline = 'middle'; g.lineJoin = 'round'; g.lineWidth = 5
          for (const [t, y] of [['Me: they started shouting', 85], ['the both of us', 140]]) {
            g.strokeStyle = stroke; g.strokeText(t, 60, y)
            g.fillStyle = fill; g.fillText(t, 60, y)
          }
          const blob = await new Promise(r => c.toBlob(r, 'image/png'))
          const buf = new Uint8Array(await blob.arrayBuffer())
          let out = ''
          for (let i = 0; i < buf.length; i++) out += String.fromCharCode(buf[i])
          return btoa(out)
        }''', [fill, stroke]))

    def ocr_file(name, data):
        ocr_card.locator('input[type=file]').set_input_files(files=[{'name': name, 'mimeType': 'image/png', 'buffer': data}])
        page.wait_for_timeout(500)
        st_ = ocr_card.locator('div.muted').first
        for _ in range(120):
            if st_.inner_text() == 'Done.' or st_.inner_text().startswith('OCR failed'):
                break
            page.wait_for_timeout(500)
        return (ocr_card.locator('pre').first.inner_text() or '').strip()

    for fill, stroke, label in (('#ffffff', '#000000', 'white'), ('#ffe600', '#000000', 'yellow'), ('#111111', '#ffffff', 'black')):
        cap = ocr_file(f'caption-{label}.png', ocr_caption(fill, stroke))
        check(f'OCR reads a {label} outlined caption over a busy photo',
              'they started shouting' in cap.lower() and 'both of us' in cap.lower(), repr(cap[:160]))
    # =================== end OCR quality block ===================


    # Heavy features build a Worker, so check each kind can be constructed under the live
    # CSP rather than inferring it from the UI having rendered.
    check('OCR worker shim is reachable and parses',
          page.evaluate("async () => { const r = await fetch('/tesseract/worker-tt.js');"
                        " return r.ok && (await r.text()).includes('createPolicy') }"))

    # =================== ICE configuration ===================
    # Trystero defaults to four STUN servers and concatenates turnConfig onto them, so the
    # earlier config produced six entries and Firefox warned on every peer connection:
    # "WebRTC: Using five or more STUN/TURN servers slows down discovery", 20 to 25 lines
    # per page, with up to four rooms open at once. Passing rtcConfig.iceServers replaces
    # that default instead of adding to it, which is what makes the count controllable.
    # Read the argument the app hands RTCPeerConnection rather than the source, since the
    # source can set the field while Trystero still wins the merge.
    icx = browser.new_context()
    icp = icx.new_page()
    icp.add_init_script("""
      window.__ice = [];
      const RealPC = window.RTCPeerConnection;
      window.RTCPeerConnection = new Proxy(RealPC, {
        construct(target, args) {
          const cfg = args[0] || {};
          window.__ice.push(Array.isArray(cfg.iceServers) ? cfg.iceServers : null);
          return new target(...args);
        },
      });
    """)
    icp.goto(f'{BASE}/#/join/{OWN_CODE}')
    icp.wait_for_selector('.composer', timeout=20000)
    ice_lists = []
    for _ in range(60):
        icp.wait_for_timeout(500)
        ice_lists = icp.evaluate('window.__ice')
        if len(ice_lists) >= 2:
            break
    check('the app builds peer connections at all (ICE probe saw a constructor call)',
          len(ice_lists) >= 1, f'{len(ice_lists)} RTCPeerConnection constructions observed')

    def ice_urls(entries):
        out = []
        for e in entries or []:
            u = e.get('urls')
            out.extend([u] if isinstance(u, str) else (u or []))
        return out

    inherited = [l for l in ice_lists if l is None]
    check('every peer connection carries an explicit ICE list, never the library default',
          not inherited, f'{len(inherited)} of {len(ice_lists)} were constructed with no iceServers')
    worst = max((ice_urls(l) for l in ice_lists if l), key=len, default=[])
    check('no peer connection is given five or more ICE server URLs',
          len(worst) < 5, f'{len(worst)} urls: {worst}')
    check('a STUN server survives the trim, so peers can still find a route',
          any(u.startswith('stun:') for u in worst), str(worst))
    # A relay that answers Allocate with "400 TURN allocate error" relays nothing while
    # still costing every connection a full gathering timeout and a slot in the count
    # above. Any TURN entry here has to be one expected to work, so the retired openrelay
    # credentials must stay out.
    check('the retired openrelay TURN endpoint is not in the ICE list',
          not any('openrelay' in u for u in worst), str(worst))
    icx.close()

    # =================== peer to peer file transfer ===================
    # Two real browser contexts, a real code room over the real relays, and a real
    # multi-chunk image. The assertion is on the decoded image on the far side rather than
    # on a card having appeared, which is all the earlier coverage checked.
    FILE_CODE = 'x' + os.urandom(3).hex()
    SEND_PNG = os.path.join(SNAP, f'wt-send-{FILE_CODE}.png')
    DROP_PNG = os.path.join(SNAP, f'wt-drop-{FILE_CODE}.png')
    IMG_W, IMG_H = 900, 700
    DROP_W, DROP_H = 1700, 1300  # ~6 MB, so cutting the sender lands mid-file

    def make_png(path, w, h):
        """An incompressible PNG, so the file is many 64 KiB chunks rather than one."""
        import zlib, struct
        rnd = os.urandom(w * h * 3)
        raw = bytearray()
        for y in range(h):
            raw.append(0)
            raw += rnd[y * w * 3:(y + 1) * w * 3]

        def ch(tag, data):
            body = tag + data
            return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xffffffff)

        png = (b'\x89PNG\r\n\x1a\n'
               + ch(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
               + ch(b'IDAT', zlib.compress(bytes(raw), 1)) + ch(b'IEND', b''))
        io.open(path, 'wb').write(png)
        return len(png)

    send_bytes = make_png(SEND_PNG, IMG_W, IMG_H)
    make_png(DROP_PNG, DROP_W, DROP_H)

    def join_room(label):
        c = browser.new_context()
        c.add_init_script(VISIBILITY)
        pg = c.new_page()
        pg.goto(f'{BASE}/#/join/{FILE_CODE}')
        pg.wait_for_selector('.composer', timeout=30000)
        # Every page in this run shares a nearby room too, derived from the public IP. A file goes
        # there when that connection is up first, as an offer that waits for a yes and is
        # withdrawn as its sender leaves. Off, so the code room is the only way between these.
        pg.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
        return c, pg

    def feed_text(pg):
        return pg.locator('.feed').inner_text()

    def poll(fn, seconds, step=0.5):
        for _ in range(int(seconds / step)):
            v = fn()
            if v:
                return v
            page.wait_for_timeout(int(step * 1000))
        return None

    ctx_a, pg_a = join_room('A')
    ctx_b, pg_b = join_room('B')
    paired = poll(lambda: 'Secure channel established' in feed_text(pg_a)
                  and 'Secure channel established' in feed_text(pg_b), 150)
    check('two contexts in one code room reach a secure channel', bool(paired),
          f'A: {feed_text(pg_a)[-120:]!r} B: {feed_text(pg_b)[-120:]!r}')

    # "Secure channel established" prints when the handshake completes, but the send path
    # asks reachableCount(), which is driven by the roster. On a slow runner the click can
    # land in the gap between the two and sendFileAll finds nobody, which is how CI failed
    # here with B's feed ending at the channel message and no file activity, while the same
    # assertions passed locally. Wait for A to report a reachable peer, the condition the
    # send itself tests.
    reachable_a = poll(lambda: 'connected' in (pg_a.locator('.topbar .badge').inner_text() or ''), 60) if paired else None
    check('the sender counts the peer as reachable before sending', bool(reachable_a),
          f"A chip={pg_a.locator('.topbar .badge').inner_text()!r}" if paired else 'not paired')

    def transfer_diag():
        # Both sides plus A's chip. A diagnostic showing only B cannot distinguish "A
        # never sent" from "B never received".
        return (f"A chip={pg_a.locator('.topbar .badge').inner_text()!r} "
                f"A feed={feed_text(pg_a)[-200:]!r} B feed={feed_text(pg_b)[-200:]!r}")

    if paired and reachable_a:
        send_picture(pg_a, SEND_PNG)
        sent_a = pg_a.locator('.feed-item .msg.me', has=pg_a.locator('img.preview'))
        check('a picture enters the feed as a message as it is sent, and leaves the message box',
              bool(poll(lambda: sent_a.count() == 1, 5)) and pg_a.locator('.composer .tray-item').count() == 0
              and sent_a.locator('button', has_text='Send again').count() == 1 and sent_a.locator('button', has_text='Run OCR').count() == 1, transfer_diag())
        offered = poll(lambda: 'Incoming file' in feed_text(pg_b), 90)
        check('the receiving device is told a file is coming', bool(offered), transfer_diag())
        covered = poll(lambda: pg_b.locator('.card .pic-cover').count() == 1, 180)
        check('a picture from somebody new arrives covered, and is not loaded', bool(covered) and pg_b.locator('.card img').count() == 0
              and 'you have not opened a picture from' in pg_b.locator('.pic-cover').inner_text(), transfer_diag())
        if covered:
            pg_b.locator('.pic-cover button', has_text='Show').click()
        landed = poll(lambda: pg_b.locator('.card img.preview').count() > 0, 10)
        check('a sent image actually arrives on the other device', bool(landed) and pg_b.locator('.pic-cover').count() == 0, transfer_diag())
        if landed:
            # A truncated transfer produces a card with a broken <img>, so the assertion
            # is on the decoded pixels: matching dimensions mean every chunk was
            # decrypted and reassembled in order. Put in by the press on Show just before, it may still
            # be loading: a truncated one ends loading too, with no size.
            poll(lambda: pg_b.locator('.card img.preview').last.evaluate('e => e.complete'), 20)
            dims = pg_b.locator('.card img.preview').last.evaluate(
                'e => ({w: e.naturalWidth, h: e.naturalHeight, done: e.complete})')
            check('the received image decodes to the bytes that were sent',
                  dims['done'] and dims['w'] == IMG_W and dims['h'] == IMG_H,
                  f'{dims} expected {IMG_W}x{IMG_H} from {send_bytes} bytes')
            size_line = pg_b.locator('.card', has=pg_b.locator('img.preview')).last.inner_text()
            check('the received file is reported at its real size',
                  f'{round(send_bytes / 1024)} KB' in size_line, size_line[:120])
        said_a = poll(lambda: (lambda t: t if t.startswith(('Sent to ', 'Offered to ')) else None)(sent_a.locator('.sent-to').inner_text()), 20)
        check('and the line under it says who it went to', bool(said_a), sent_a.inner_text()[:200])
        check('and all of it is in view', pg_a.evaluate("() => { const f = document.querySelector('.feed'); return f.scrollHeight - f.scrollTop - f.clientHeight < 60 }"))
        ratio_a = sent_a.locator('img.preview').evaluate('i => { const r = i.getBoundingClientRect(); return r.width / r.height / (i.naturalWidth / i.naturalHeight) }')
        check('and it keeps its aspect ratio', abs(ratio_a - 1) < 0.04, str(ratio_a))
        b_errs = poll(lambda: 'Failed to decrypt' in feed_text(pg_b), 1)
        check('no chunk failed to decrypt on the way', not b_errs, feed_text(pg_b)[-160:])

        # An address in a message is a link that opens in a new tab, and one that would pair this
        # browser with the sender's devices stays text.
        lk_words = f'see {BASE}/icon.svg, then {BASE}/#/pair?s={"A" * 43}='
        pg_a.locator('.composer textarea').fill(lk_words)
        pg_a.locator('.composer textarea').press('Enter')
        lk_b = pg_b.locator('.msg .bubble', has_text='icon.svg')
        check('link: a message with an address arrives as it was written', bool(poll(lambda: lk_b.count() == 1, 20)) and lk_b.inner_text() == lk_words, feed_text(pg_b)[-300:])
        check('link: the address is a link and the pairing link is not', lk_b.locator('a').evaluate_all('l => l.map(a => a.href)') == [f'{BASE}/icon.svg'],
              str(lk_b.locator('a').all_inner_texts()))
        check('link: the sender has it too', pg_a.locator('.msg.me .bubble a').all_inner_texts() == [f'{BASE}/icon.svg'])
        lk_at = pg_b.url
        # Nothing opens at the press: a dialog shows where the link leads first.
        lk_ask = pg_b.locator('.link-ask')
        lk_yes = lk_ask.locator('button', has_text=re.compile('^Open '))
        lk_tabs = lambda: len(ctx_b.pages)
        lk_n = lk_tabs()
        lk_b.locator('a').dblclick()
        lk_ask.wait_for()
        pg_b.wait_for_timeout(300)
        check('link: a double press opens nothing, it asks and shows the address', lk_tabs() == lk_n and lk_ask.count() == 1
              and lk_ask.locator('.link-full').inner_text() == f'{BASE}/icon.svg' and lk_ask.locator('.link-site').inner_text() == BASE.split('//')[1], lk_ask.inner_text())
        check('link: Enter there is Cancel, which has the focus', lk_ask.locator('button', has_text='Cancel').evaluate('b => b === document.activeElement'))
        check('link: a link to this site itself cannot be let through for good', lk_ask.locator('.link-trust').count() == 0)
        pg_b.keyboard.press('Enter')
        lk_ask.wait_for(state='detached')
        lk_b.locator('a').click(button='middle')
        lk_ask.wait_for()
        pg_b.keyboard.press('Escape')
        lk_ask.wait_for(state='detached')
        check('link: the wheel button asks too, and Escape opens nothing', lk_tabs() == lk_n)
        lk_b.locator('a').click()
        with ctx_b.expect_page(timeout=10000) as lk_new:
            lk_yes.click()
        lk_new.value.wait_for_load_state()
        check('link: confirmed, it opens in a new tab that knows nothing of this one', lk_new.value.url == f'{BASE}/icon.svg' and pg_b.url == lk_at
              and lk_new.value.evaluate('[window.opener, document.referrer]') == [None, ''] and lk_ask.count() == 0, lk_new.value.url)
        lk_new.value.close()

        ctx_b.route(re.compile(r'^https?://(docs\.example\.com|192\.0\.2\.7)/'), lambda r: r.fulfill(content_type='text/html', body='<title>there</title>'))
        pg_a.locator('.composer textarea').fill('https://docs.example.com/one https://docs.example.com/two http://192.0.2.7/login')
        pg_a.locator('.composer textarea').press('Enter')
        lk_s = pg_b.locator('.msg .bubble', has_text='docs.example.com').locator('a')
        poll(lambda: lk_s.count() == 3, 20)
        lk_s.nth(2).click()
        lk_ask.locator('.link-doubt.grave').wait_for()
        check('link: an address with something against it says so and is not one to let through',
              lk_ask.locator('.link-trust').count() == 0 and lk_ask.locator('button.danger').inner_text() == 'Open it anyway', lk_ask.inner_text())
        lk_ask.locator('button', has_text='Cancel').click()
        lk_s.nth(0).click()
        lk_ask.wait_for()
        check('link: the site itself stands out from what comes before it', lk_ask.locator('.link-site strong').inner_text() == 'example.com', lk_ask.inner_text())
        lk_ask.locator('.link-trust input').check()
        with ctx_b.expect_page(timeout=10000) as lk_new:
            lk_yes.click()
        lk_new.value.close()
        with ctx_b.expect_page(timeout=10000) as lk_new:
            lk_s.nth(1).click()
        lk_new.value.wait_for_load_state()
        check('link: a site let through opens at the press from then on', lk_new.value.url == 'https://docs.example.com/two' and lk_ask.count() == 0
              and lk_new.value.evaluate('[window.opener, document.referrer]') == [None, ''], lk_new.value.url)
        lk_new.value.close()
        ctx_b.unroute(re.compile(r'^https?://(docs\.example\.com|192\.0\.2\.7)/'))

        # An interrupted transfer has to terminate and say so. A half-file held with no
        # card and no error still occupies a slot against the sixteen-file ceiling, and
        # enough of them make every later file be refused.
        ctx_c, pg_c = join_room('C')
        # With both: a file goes to whoever is there as it is sent.
        met = poll(lambda: feed_text(pg_c).count('Secure channel established') == 2, 150)
        check('a third device joins the same room', bool(met), feed_text(pg_c)[-200:])
        if met:
            drop_name = os.path.basename(DROP_PNG)
            send_picture(pg_c, DROP_PNG)
            # Wait for this file's offer by name. Waiting for the words "Incoming file"
            # matches the transfer that already succeeded above and would cut the sender
            # before it had sent anything.
            offered_drop = poll(lambda: drop_name in feed_text(pg_b), 90, step=0.1)
            check('the second offer is seen before its sender is cut', bool(offered_drop),
                  feed_text(pg_b)[-200:])
            ctx_c.close()  # sender vanishes mid-file
            # The assertion is that the receive reaches an end: either the repair round
            # completed it, or it was abandoned in the feed. Silence is the failure mode
            # being guarded, since a half-file that sits there holds one of the sixteen
            # concurrent-receive slots for the life of the page.
            def drop_resolved():
                txt = feed_text(pg_b)
                if drop_name in txt and 'did not finish' in txt:
                    return 'abandoned'
                if pg_b.locator('.card', has_text=drop_name).locator('img.preview, .pic-cover').count() > 0:
                    return 'completed'
                return None

            outcome = poll(drop_resolved, 60)
            check('a transfer whose sender vanishes reaches an end instead of hanging silently',
                  bool(outcome), feed_text(pg_b)[-250:])
            if outcome == 'abandoned':
                check('the abandoned transfer names the file and how far it got',
                      drop_name in feed_text(pg_b) and 'pieces' in feed_text(pg_b),
                      feed_text(pg_b)[-250:])
    # =============== a backgrounded tab reports what it missed ===============
    # Rides on the pair above instead of opening its own. The scarce thing here is a real
    # handshake between two contexts over real relays, and this needs exactly the one that
    # is already standing.
    if paired and reachable_a:
        # Nearby is off here (join_room): a stranger from an earlier block finishing its
        # handshake with B would be a real arrival and a real mark, inside the own-send control
        # below.
        base_title = pg_b.title()
        base_icon = icon_href(pg_b)
        check('the tab title carries no mark while the tab is in front', title_count(pg_b) == 0, base_title)
        name_a = pg_a.locator('.sidebar input[aria-label="This device name"]').first.input_value()
        check('the tab title says who is connected', base_title.startswith(name_a) and base_title.endswith(' · urletc') and pg_b.locator('button.code-chip').inner_text().strip() not in base_title, str((base_title, name_a)))

        pg_b.evaluate('() => window.__background(true)')
        pg_a.locator('.composer textarea').fill('background one')
        pg_a.locator('.composer textarea').press('Enter')
        check('a peer message reaches the backgrounded tab', bool(poll(lambda: 'background one' in feed_text(pg_b), 60)),
              feed_text(pg_b)[-160:])
        n1 = poll(lambda: title_count(pg_b), 10) or 0
        check('a peer message marks the title of a backgrounded tab', n1 >= 1, pg_b.title())
        check('the mark leaves the original title intact behind the count',
              pg_b.title().endswith(f') {base_title}'), pg_b.title())
        check('the favicon swaps while the tab is marked', icon_href(pg_b) == '/icon-alert.svg', str(icon_href(pg_b)))

        pg_a.locator('.composer textarea').fill('background two')
        pg_a.locator('.composer textarea').press('Enter')
        check('a second peer message reaches the backgrounded tab', bool(poll(lambda: 'background two' in feed_text(pg_b), 60)),
              feed_text(pg_b)[-160:])
        n2 = poll(lambda: title_count(pg_b) > n1 and title_count(pg_b), 10) or title_count(pg_b)
        check('a second event raises the count instead of repeating one mark', n2 > n1, f'{n1} then {n2}')

        # Focus is the second way back, and it has to clear on its own: a window manager can
        # hand a tab focus without the platform ever having reported it hidden. Driven here
        # while the page still reports hidden, so the visibility path cannot stand in for it.
        pg_b.evaluate("() => window.dispatchEvent(new Event('focus'))")
        check('window focus clears the mark by itself', pg_b.title() == base_title, pg_b.title())

        # The negative control. Every feed item goes through one append point, the composer's
        # own card included, so a mark hung there would count the user typing to themselves.
        pg_b.locator('.composer textarea').fill('a message of my own')
        pg_b.locator('.composer textarea').press('Enter')
        check('the backgrounded tab really did send its own message',
              bool(poll(lambda: 'a message of my own' in feed_text(pg_b), 20)), feed_text(pg_b)[-160:])
        check('sending your own message never marks the tab', title_count(pg_b) == 0, pg_b.title())

        pg_a.locator('.composer textarea').fill('background three')
        pg_a.locator('.composer textarea').press('Enter')
        poll(lambda: 'background three' in feed_text(pg_b), 60)
        check('the title marks again after an earlier mark was cleared',
              bool(poll(lambda: title_count(pg_b) >= 1, 10)), pg_b.title())
        pg_b.evaluate('() => window.__background(false)')
        check('coming back restores the title as it was', pg_b.title() == base_title, pg_b.title())
        check('coming back restores the original favicon', icon_href(pg_b) == base_icon, str(icon_href(pg_b)))

    ctx_a.close()
    ctx_b.close()

    # =================== a screen share takes the stage ===================
    # The stage is capped at the feed column, so a screen share that arrives unexpanded is
    # a thumbnail behind a control most people never find. Real peers and a real media
    # track, because the receiver reads {kind} off the stream metadata and an unlabelled
    # video track is treated as a camera, which must not expand anything.
    SCREEN_CODE = 's' + os.urandom(3).hex()
    # Only the OS picker is replaced; headless has no display to grant. Everything after
    # it (publish, transport, metadata, the receiving stage) is the shipped path.
    FAKE_SCREEN = """
      navigator.mediaDevices.getDisplayMedia = async () => {
        const c = document.createElement('canvas'); c.width = 640; c.height = 360
        const g = c.getContext('2d')
        setInterval(() => {
          g.fillStyle = '#204060'; g.fillRect(0, 0, 640, 360)
          g.fillStyle = '#ffffff'; g.fillRect((Date.now() / 20) % 600, 0, 40, 360)
        }, 100)
        return c.captureStream(12)
      }
    """

    def theater(pg):
        return pg.evaluate("document.documentElement.classList.contains('stage-max')")

    # Switches covering off from inside the page, for sections about uncovered video. An
    # evaluate from the harness would also work, but it hands the page user activation.
    COVER_OFF = """
      let coverOffTries = 0
      const coverOff = setInterval(() => {
        window.dispatchEvent(new CustomEvent('wt:cover-video', { detail: false }))
        if (++coverOffTries > 40) clearInterval(coverOff)
      }, 250)
    """

    # The newest screen tile has decoded video: its playhead has moved.
    PAINTS = ("() => { const v = [...document.querySelectorAll('.tiles .stage-tile.kind-screen video')].pop();"
              " return !!v && v.currentTime > 0.5 }")
    PAINTS_DIAG = ("() => [...document.querySelectorAll('.tiles video.tile')].map(v => ({ t: v.currentTime,"
                   " paused: v.paused, tracks: v.srcObject ? v.srcObject.getTracks().map(k => k.kind + (k.muted ? '/muted' : '')) : [] }))")

    sctx_a = browser.new_context()
    sctx_a.add_init_script(FAKE_SCREEN)
    sctx_b = browser.new_context()
    sctx_b.add_init_script(VISIBILITY)
    # This section is about how an uncovered share takes the stage, so covering is off.
    sctx_b.add_init_script(COVER_OFF)
    sh_a, sh_b = sctx_a.new_page(), sctx_b.new_page()
    for _pg in (sh_a, sh_b):
        _pg.goto(f'{BASE}/#/join/{SCREEN_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
    # B spends this section in the background, so the handshake and the share are both
    # things it missed. Backgrounded before anything else, and before the code room is even
    # joined: with warm relays the handshake lands in the first couple of seconds, and a
    # peer that arrives while the tab is in front is correctly not marked.
    sh_b.evaluate('() => window.__background(true)')
    # Nearby is the other way a peer can arrive, and leaving it on makes the source of a
    # mark ambiguous. The wait is for the listener: mountConsole registers it past an await,
    # so it can still be missing at the moment the composer appears.
    sh_b.wait_for_timeout(2000)
    sh_b.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    sh_paired = poll(lambda: 'Secure channel established' in sh_a.locator('.feed').inner_text()
                     and 'Secure channel established' in sh_b.locator('.feed').inner_text(), 150)
    check('the two screen-share contexts reach a secure channel', bool(sh_paired),
          f"A: {sh_a.locator('.feed').inner_text()[-120:]!r} B: {sh_b.locator('.feed').inner_text()[-120:]!r}")
    sh_reach = poll(lambda: 'connected' in (sh_a.locator('.topbar .badge').inner_text() or ''), 60) if sh_paired else None
    check('the sharing device counts the peer as reachable', bool(sh_reach),
          f"A chip={sh_a.locator('.topbar .badge').inner_text()!r}" if sh_paired else 'not paired')
    if sh_paired and sh_reach:
        check('a peer joining marks the title of a backgrounded tab',
              bool(poll(lambda: title_count(sh_b) >= 1, 30)), sh_b.title())
        before_share = title_count(sh_b)
        share_btn = sh_a.locator('.composer .bar button[title^="Share your screen"]')
        share_btn.click()
        arrived = poll(lambda: sh_b.locator('.tiles .stage-tile').count() > 0, 90)
        check('a peer screen share arrives as a stage tile', bool(arrived),
              sh_b.locator('.feed').inner_text()[-160:])
        # A tile is not a picture. These two devices met in the nearby room and the code room,
        # and B then left nearby, which is the sequence where a connection shared across rooms
        # lost the answer to the share: the tile appeared and never painted a frame.
        check('the arriving screen share paints frames', bool(arrived) and bool(poll(lambda: sh_b.evaluate(PAINTS), 15)),
              str(sh_b.evaluate(PAINTS_DIAG)))
        check('a screen share starting marks the backgrounded tab too',
              bool(arrived) and bool(poll(lambda: title_count(sh_b) > before_share, 15)),
              f'{before_share} then {title_count(sh_b)}')
        sh_b.evaluate('() => window.__background(false)')
        sh_name = sh_a.locator('input[aria-label="This device name"]').first.input_value()
        check('the backgrounded receiver has no mark on return, and the title says who is there', sh_b.title() == f'{sh_name} · urletc', str((sh_b.title(), sh_name)))
        check('sharing your own screen expands the stage', theater(sh_a))
        # The screen's video track is not a camera: "Turn your camera off" on a screen share
        # blanked the screen for every viewer.
        check('a screen share raises no camera or microphone toggle',
              not sh_a.locator('.composer .bar button[title*="your camera o"]').is_visible()
              and not sh_a.locator('.composer .bar button[title*="Mute your microphone"]').is_visible())
        check('an arriving screen share expands the receiving stage', bool(arrived) and theater(sh_b))
        check('the arriving screen share is the spotlight', sh_b.locator('.stage-tile.spot').count() == 1)
        # The class is set past the button, so the button has to be told; otherwise it
        # keeps offering "Expand" on an already expanded stage.
        check('the expand control reads as shrink once a share expanded the stage',
              sh_b.locator('.tiles-head button[title*="Shrink the stage"]').count() == 1)
        # Collapsing the tiles of an expanded stage used to leave it expanded over hidden
        # tiles with the feed hidden too: an empty window.
        sh_b.locator('.tiles-head button[title*="Collapse"]').click()
        check('collapsing an expanded stage gives the window back to the feed',
              bool(poll(lambda: not theater(sh_b) and sh_b.locator('.feed').is_visible(), 5)),
              'stage-max=%s feed=%s' % (theater(sh_b), sh_b.locator('.feed').is_visible()))
        sh_a.locator('.topbar button.screen-share').click()
        ended = poll(lambda: sh_b.locator('.tiles .stage-tile').count() == 0, 60)
        check('the tile goes when the share stops', bool(ended), sh_b.locator('.feed').inner_text()[-160:])
        check('the receiving stage shrinks back when the share ends', bool(ended) and not theater(sh_b))
        check('the sharing stage shrinks back too', not theater(sh_a))

        # Shrinking by hand while the share runs is obeyed. Expanding by hand again and then
        # ending the share releases the stage anyway: with no video left, an expanded stage
        # would be an empty head over a hidden feed.
        share_btn.click()
        again = poll(lambda: sh_b.locator('.tiles .stage-tile').count() > 0, 90)
        check('the second screen share paints frames too', bool(again) and bool(poll(lambda: sh_b.evaluate(PAINTS), 15)),
              str(sh_b.evaluate(PAINTS_DIAG)))
        expanded_again = bool(again) and theater(sh_b)
        check('a second screen share expands the stage again', expanded_again)
        # The collapse above outlived the first share, so this share would expand a stage
        # with its tiles still hidden: blank for this viewer alone.
        check('a share arriving after a collapse shows its tile',
              bool(again) and sh_b.locator('.tiles .stage-tile').first.is_visible())
        # The shrink control only exists once something expanded the stage, so the two
        # assertions below are reported rather than clicked into a timeout that would
        # abort every section after this one.
        if expanded_again:
            sh_b.locator('.tiles-head button[title*="Shrink the stage"]').click()
            sh_b.wait_for_timeout(200)
            check('shrinking while the share runs is obeyed', not theater(sh_b))
            sh_b.locator('.tiles-head button[title*="Expand the stage"]').click()
            sh_b.wait_for_timeout(200)
            sh_a.locator('.topbar button.screen-share').click()
            poll(lambda: sh_b.locator('.tiles .stage-tile').count() == 0, 60)
            check('the last video ending releases even an expansion set by hand', not theater(sh_b))
        else:
            check('shrinking while the share runs is obeyed', False, 'the stage never expanded')
            check('the last video ending releases even an expansion set by hand', False,
                  'the stage never expanded')
            if again:
                sh_a.locator('.topbar button.screen-share').click()
    sctx_a.close()
    sctx_b.close()

    # =================== a connection that fails says so ===================
    # Three contexts in one code room over the real relays. A and B connect normally, so
    # the 'connected' badge below comes out of a real handshake. C's WebRTC is confined to
    # a relay while none is configured, which is the symmetric or carrier-grade NAT case
    # the copy names and the one failure a headless run can produce faithfully: the ICE
    # agent gathers nothing, no candidate pair can form, and Trystero's handshake with a
    # peer it found on a relay times out. Nothing here sets a class or a word by hand.
    #
    # The other failure branch, a connection that was up and then broke, is not forced
    # here: every way of stopping a peer from Playwright (closing the page, closing its
    # RTCPeerConnection) shuts the transport down gracefully, which is a departure and is
    # reported as one. Measured in Chromium: about 15s of consent failure reaches 'failed',
    # and Trystero drops the peer 5s after 'disconnected', so even an abrupt end is a peer
    # that left before it is a peer that broke.
    FAIL_CODE = 'c' + os.urandom(3).hex()
    RELAY_ONLY = """
      const RealPC = window.RTCPeerConnection;
      window.RTCPeerConnection = new Proxy(RealPC, {
        construct(target, args) {
          const cfg = Object.assign({}, args[0] || {});
          cfg.iceServers = [];
          cfg.iceTransportPolicy = 'relay';
          return new target(cfg, ...args.slice(1));
        },
      });
    """

    def fail_join(ctx):
        pg = ctx.new_page()
        pg.goto(f'{BASE}/#/join/{FAIL_CODE}')
        pg.wait_for_selector('.composer', timeout=30000)
        # Nearby is a second rendezvous tier every page in this run shares, and a peer
        # reachable on it renders under nearby rather than under the code room. The wait is
        # for the listener: mountConsole registers it past an await, so it can still be
        # missing at the moment the composer appears.
        pg.wait_for_timeout(2000)
        pg.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
        return pg

    def chip_of(pg):
        return pg.evaluate("() => { const b = document.querySelector('.topbar .badge');"
                           " return b ? [b.textContent, b.className] : ['', ''] }")

    def sys_lines(pg):
        return pg.evaluate("() => [...document.querySelectorAll('.feed .sys')].map(s => s.textContent)")

    fctx_a, fctx_b = browser.new_context(), browser.new_context()
    fa, fb = fail_join(fctx_a), fail_join(fctx_b)
    f_paired = poll(lambda: 'Secure channel established' in feed_text(fa)
                    and 'Secure channel established' in feed_text(fb), 150)
    check('failure: two contexts in one code room reach a secure channel', bool(f_paired),
          f'A: {feed_text(fa)[-120:]!r} B: {feed_text(fb)[-120:]!r}')
    healthy = poll(lambda: 'connected' in row_states(fa), 60) if f_paired else None
    check('failure: a real handshake puts the peer row on connected', bool(healthy), str(row_states(fa)))

    # Negative control: the words only appear when something is actually wrong.
    pre_chip = chip_of(fa)
    check('failure: a healthy room says nothing about failure',
          'failed' not in (pre_chip[0] or '') and 'danger' not in (pre_chip[1] or '')
          and not [w for w in row_states(fa) if w in ('reconnecting', 'lost', 'unreachable')]
          and fa.locator('.peer .peer-state').count() == 0,
          f'chip={pre_chip} rows={row_states(fa)}')

    fctx_c = browser.new_context()
    fctx_c.add_init_script(RELAY_ONLY)
    fc = fail_join(fctx_c)
    got = poll(lambda: 'failed' in (chip_of(fa)[0] or ''), 120)
    check('failure: a connection that cannot be built is counted on the chip instead of hiding it',
          bool(got), f'chip={chip_of(fa)} sys={sys_lines(fa)[-2:]}')
    chip_now = chip_of(fa)
    check('failure: the chip keeps counting the working connection beside the failed one',
          'connected' in (chip_now[0] or '') and 'failed' in (chip_now[0] or ''), str(chip_now))
    check('failure: the chip carries the danger class while a connection is failed',
          'danger' in (chip_now[1] or ''), str(chip_now))
    said = [l for l in sys_lines(fa) if l.startswith('Could not connect to')]
    check('failure: the feed says a connection could not be made', bool(said), str(sys_lines(fa)[-3:]))
    # One clause, and only the cause the code can establish: TURN_SERVERS is empty.
    check('failure: the report names the missing relay and nothing it cannot know',
          bool(said) and 'only be reached through a relay' in said[0]
          and 'none is set in Settings' in said[0], str(said[:1]))
    check('failure: the same failure is reported once however often it is retried',
          len(said) == 1, str(said))
    check('failure: a failure elsewhere does not repaint a working connection',
          'connected' in row_states(fa), str(row_states(fa)))
    check('failure: the peer that could not connect reports it on its own side too',
          bool(poll(lambda: [l for l in sys_lines(fc) if l.startswith('Could not connect to')], 90)),
          str(sys_lines(fc)[-3:]))
    fctx_a.close()
    fctx_b.close()
    fctx_c.close()

    # A device that has been in its room longer than Trystero's offerTtl (57 s) and leads the
    # offer hands a newcomer a pooled offer that is ICE-restarted on the way out. In Chromium
    # that offer carried no data channel section, so both sides exchanged SDP, gathered
    # nothing and reported each other unreachable. Trystero draws its per-page id from
    # Math.random when the engine loads, and the lower id leads, so the idle device boots
    # with Math.random pinned low until it has joined.
    LOW_ID = "(() => { const r = Math.random; window.__lowId = true; Math.random = () => (window.__lowId ? 0.00001 : r()) })()"
    PC_BORN = """
      (() => {
        const Real = window.RTCPeerConnection
        window.__pcsBorn = []
        window.RTCPeerConnection = class extends Real {
          constructor(...a) { super(...a); this.__born = Date.now(); window.__pcsBorn.push(this) }
        }
      })()
    """
    IDLE_CODE = 'i' + os.urandom(3).hex()
    ictx_old, ictx_new = browser.new_context(), browser.new_context()
    ictx_old.add_init_script(LOW_ID)
    ictx_old.add_init_script(PC_BORN)
    i_old = ictx_old.new_page()
    i_old.goto(f'{BASE}/#/join/{IDLE_CODE}')
    i_old.wait_for_selector('.composer', timeout=30000)
    poll(lambda: 'Joined code' in feed_text(i_old), 20)
    i_old.wait_for_timeout(3000)
    i_old.evaluate('window.__lowId = false')
    i_old.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    i_old.wait_for_timeout(62000)
    i_new = ictx_new.new_page()
    i_new.goto(f'{BASE}/#/join/{IDLE_CODE}')
    i_new.wait_for_selector('.composer', timeout=30000)
    i_new.wait_for_timeout(2000)
    i_new.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    i_paired = poll(lambda: 'Secure channel established' in feed_text(i_old)
                    and 'Secure channel established' in feed_text(i_new), 60)
    i_lead = i_old.evaluate("window.__pcsBorn.filter((p) => p.connectionState === 'connected')"
                            ".map((p) => [Math.round((Date.now() - p.__born) / 1000), p.currentLocalDescription?.type])")
    check('failure: a device in its room for over a minute connects a newcomer when it leads the offer',
          bool(i_paired) and any(age >= 57 and kind == 'offer' for age, kind in i_lead),
          f'paired={bool(i_paired)} lead={i_lead} new={sys_lines(i_new)[-2:]}')
    ictx_old.close()
    ictx_new.close()

    # A device whose clock is off subscribed with its own "now" as Trystero's `since` and
    # stamped its events with it, so the relays held back the room's answers from one running
    # ahead, and the room dropped the events of one running behind, until the clocks met
    # (src/p2p/clock-core.mjs). The page now takes the site's time from a Date header. The
    # skew is a minute so the unfixed case cannot pass by chance: it waited the whole minute.
    def code_count(pg, code):
        m = re.search(rf'Code {code.upper()} \((\d+)\)', pg.evaluate("() => document.querySelector('.peers')?.textContent || ''"))
        return int(m.group(1)) if m else 0

    def skew_join(skew_ms):
        code = 'k' + os.urandom(3).hex()
        nonear = ("(() => { const t = setInterval(() => window.dispatchEvent(new CustomEvent('wt:nearby', "
                  "{ detail: false })), 50); setTimeout(() => clearInterval(t), 8000) })()")
        on_time, off = browser.new_context(), browser.new_context()
        on_time.add_init_script(nonear)
        off.add_init_script(nonear)
        off.add_init_script("(() => { const real = Date.now.bind(Date); Date.now = () => real() + %d })()" % skew_ms)
        a = on_time.new_page()
        a.goto(f'{BASE}/#/join/{code}')
        a.wait_for_selector('.composer', timeout=30000)
        a.wait_for_timeout(3000)
        b = off.new_page()
        start = time.time()
        b.goto(f'{BASE}/#/join/{code}')
        met = poll(lambda: code_count(a, code) >= 1 and code_count(b, code) >= 1, 45)
        return on_time, off, a, b, (time.time() - start) if met else None

    for skew_ms, word in ((60000, 'ahead'), (-60000, 'behind')):
        sk_on, sk_off, sk_a, sk_b, took = skew_join(skew_ms)
        check(f'clock: a device whose clock runs a minute {word} meets the room within 20 s',
              took is not None and took < 20, f'took={took} a={sys_lines(sk_a)[-2:]} b={sys_lines(sk_b)[-2:]}')
        if skew_ms > 0:
            # The device that runs ahead goes without saying goodbye: a closed context runs no
            # unload, so Trystero's leave is never sent, as with a laptop closed mid-call.
            sk_off.close()
            lost_said = poll(lambda: [l for l in sys_lines(sk_a) if l.startswith('Lost the connection to')], 90)
            check('failure: a peer that vanishes without a goodbye is said in the feed', bool(lost_said), str(sys_lines(sk_a)[-3:]))
            check('failure: and is not counted on the chip as a failure, since it left',
                  'failed' not in (chip_of(sk_a)[0] or '') and 'danger' not in (chip_of(sk_a)[1] or ''), str(chip_of(sk_a)))
            sk_on.close()
        else:
            sk_on.close()
            sk_off.close()

    # ============ sound the autoplay policy held back ============
    # Someone who opened an invite link and never clicked has no activation, and Chromium
    # refuses autoplay with sound for them, so the remote <video> stayed on a black first
    # frame for that one viewer. Headless Chromium does not apply the policy on its own,
    # so this browser is launched with the policy desktop Chrome runs with.
    #
    # Every Playwright query into a page (evaluate, locators, wait_for_selector) runs as a
    # user gesture and would hand the viewer the activation under test, so the viewer is
    # never queried until the click that is meant to activate it. An init script reports
    # its state on the console instead, and the waits run on the main page.
    ap_browser = p.chromium.launch(headless=True, args=[
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
        '--autoplay-policy=user-gesture-required'])
    AP_CODE = 'a' + os.urandom(3).hex()
    AP_REPORT = """
      setInterval(() => {
        const v = document.querySelector('.tiles video.tile')
        const feed = document.querySelector('.feed')
        console.log('AP ' + JSON.stringify({
          paired: !!feed && feed.textContent.includes('Secure channel established'),
          active: navigator.userActivation.hasBeenActive,
          vid: v ? { paused: v.paused, muted: v.muted, t: v.currentTime } : null,
          notice: !!document.querySelector('.stage-tile .tile-sound'),
          card: [...document.querySelectorAll('.feed button')].some(b => b.textContent === 'Turn sound on'),
        }))
      }, 250)
    """
    ap_state = {}

    def ap_seen(m):
        if m.text.startswith('AP '):
            ap_state.clear()
            ap_state.update(json.loads(m.text[3:]))

    actx_a = ap_browser.new_context(permissions=['microphone', 'camera'])
    actx_b = ap_browser.new_context()
    actx_b.add_init_script(AP_REPORT)
    # The camera comes from a code-room peer, so it would arrive covered, and a covered
    # stream is silent until shown, which never meets the autoplay policy. Covering is
    # switched off from inside the page, since a query from the harness would activate it.
    actx_b.add_init_script(COVER_OFF)
    ap_a, ap_b = actx_a.new_page(), actx_b.new_page()
    ap_b.on('console', ap_seen)
    ap_a.goto(f'{BASE}/#/join/{AP_CODE}')
    ap_a.wait_for_selector('.composer', timeout=30000)
    ap_b.goto(f'{BASE}/#/join/{AP_CODE}')
    ap_paired = poll(lambda: 'Secure channel established' in ap_a.locator('.feed').inner_text()
                     and ap_state.get('paired'), 150)
    check('the autoplay contexts reach a secure channel', bool(ap_paired), str(ap_state))
    if ap_paired:
        poll(lambda: 'connected' in (ap_a.locator('.topbar .badge').inner_text() or ''), 60)
        ap_a.locator('.composer .bar button[title^="Share your camera"]').click()
        ap_got = poll(lambda: ap_state.get('vid'), 90)
        check('a camera with sound reaches a viewer who never interacted', bool(ap_got), str(ap_state))
        check('that viewer has no activation, so the policy applies to it',
              ap_state.get('active') is False, str(ap_state))
        ap_playing = poll(lambda: (ap_state.get('vid') or {}).get('t', 0) > 0
                          and not ap_state['vid']['paused'], 20)
        check('the video plays rather than holding a black first frame', bool(ap_playing), str(ap_state))
        check('it plays muted until the viewer interacts',
              bool(ap_playing) and ap_state['vid']['muted'], str(ap_state))
        check('the tile and the feed both say the browser held its sound back',
              bool(poll(lambda: ap_state.get('notice') and ap_state.get('card'), 5)), str(ap_state))
        if ap_state.get('notice'):
            ap_b.locator('.stage-tile .tile-sound').click()
        ap_back = poll(lambda: (ap_state.get('vid') or {}).get('muted') is False
                       and not ap_state['vid']['paused'], 10)
        check('the first click gives the sound back', bool(ap_back), str(ap_state))
        check('and takes both notices away',
              bool(poll(lambda: not ap_state.get('notice') and not ap_state.get('card'), 5)), str(ap_state))
        # Any first click gives it back, so one on the mute in the list of people, which stays open
        # from one visit to the next, must not mute it again.
        ap_b.locator('.topbar button.roster-toggle').click()
        # The list is open the next time once that is written down, which a reload does not wait for.
        AP_STORED = """() => new Promise((res, rej) => { const r = indexedDB.open('wt-data'); r.onerror = () => rej(r.error);
          r.onsuccess = () => { const q = r.result.transaction('kv').objectStore('kv').getKey('sidebar-open');
            q.onsuccess = () => { r.result.close(); res(q.result === 'sidebar-open') } } })"""
        poll(lambda: ap_b.evaluate(AP_STORED), 30)
        ap_state.clear()
        ap_b.reload()
        ap_held = poll(lambda: ap_state.get('notice') and (ap_state.get('vid') or {}).get('muted') and not ap_state.get('active'), 150)
        ap_b.locator('.sidebar .peer .sound button').click()
        ap_b.wait_for_timeout(600)
        check('and one on their mute in the list of people does too', bool(ap_held) and (ap_state.get('vid') or {}).get('muted') is False, str(ap_state))
    actx_a.close()
    actx_b.close()
    ap_browser.close()

    # ============ two live sources reach a peer that joins late ============
    # Trystero pairs stream metadata with ontrack events first in first out, and ontrack
    # fires per track. A peer joining while camera (audio + video) and screen were both
    # live received both offers at once: the camera's second track took the screen's label,
    # so the camera was shown twice and the screen never arrived.
    TWO_CODE = 'm' + os.urandom(3).hex()
    tctx_a = browser.new_context(permissions=['microphone', 'camera'])
    tctx_a.add_init_script(FAKE_SCREEN)
    two_a = tctx_a.new_page()
    two_errs = []
    two_a.on('console', lambda m: two_errs.append(m.text) if m.type == 'error' else None)
    two_a.on('pageerror', lambda e: two_errs.append(str(e)))
    two_a.goto(f'{BASE}/#/join/{TWO_CODE}')
    two_a.wait_for_selector('.composer', timeout=30000)
    two_a.locator('.composer .bar button[title^="Share your camera"]').click()
    two_a.locator('.composer .bar button[title^="Share your screen"]').click()
    check('the late-join sender has camera and screen live before anyone joins',
          bool(poll(lambda: two_a.locator('.tiles .stage-tile').count() == 2, 15)),
          '%d tiles' % two_a.locator('.tiles .stage-tile').count())
    tctx_b = browser.new_context()
    two_b = tctx_b.new_page()
    two_b.goto(f'{BASE}/#/join/{TWO_CODE}')
    two_b.wait_for_selector('.composer', timeout=30000)
    TWO_TILES = ("() => [...document.querySelectorAll('.tiles .stage-tile')].map(t => ({"
                 " kind: [...t.classList].find(c => c.startsWith('kind-')),"
                 " stream: t.querySelector('video').srcObject && t.querySelector('video').srcObject.id,"
                 " video: t.querySelector('video').srcObject ? t.querySelector('video').srcObject.getVideoTracks().length : 0 }))")
    two_got = poll(lambda: len(two_b.evaluate(TWO_TILES)) >= 2, 120)
    two_b.wait_for_timeout(1500)  # let any duplicate report land before counting
    two = two_b.evaluate(TWO_TILES)
    check('a late joiner receives both live sources', bool(two_got), str(two))
    check('as exactly one camera tile and one screen tile',
          sorted(t['kind'] for t in two) == ['kind-cam', 'kind-screen'], str(two))
    check('carried by two different streams', len({t['stream'] for t in two}) == 2, str(two))
    # Both contexts are behind one public IP, so they also meet in the nearby room. The
    # sender belongs under the code room the two of them joined, which otherwise read
    # "Waiting for someone with the code" beside a Nearby group listing that same device.
    GROUPS = "() => [...document.querySelectorAll('.peers details.pgroup > summary')].map(s => s.textContent)"
    two_groups = two_b.evaluate(GROUPS)
    check('a device sharing the code is listed in the code room, not under Nearby',
          any(g.startswith('Code ') and g.endswith('(1)') for g in two_groups)
          and 'Waiting for someone with the code' not in two_b.locator('.peers').inner_text(), str(two_groups))
    check('the sender logged no track or negotiation error',
          not [e for e in two_errs if 'addTrack' in e or 'sender already exists' in e or 'negotiat' in e.lower()],
          ' | '.join(two_errs)[:200])
    tctx_a.close()
    tctx_b.close()

    # ============ transfer, handshake and ratchet: regressions ============
    # Settings' nearby toggle dispatches this. Off, so a code room is the only path between
    # the contexts of a block and nothing reaches the other pages of this run.
    NEARBY_OFF = "() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))"

    def downloaded_sha(pg, name):
        """SHA-256 of what the file card's Download link saves, or None before it exists.
        Clicked for real: the page CSP blocks fetch() on blob URLs, and the saved file is
        what a person ends up with anyway."""
        link = pg.locator(f'.feed a[download="{name}"]')
        if not link.count():
            return None
        with pg.expect_download() as dl:
            link.last.click()
        return hashlib.sha256(io.open(dl.value.path(), 'rb').read()).hexdigest()

    # Per-sender chunk gate: a chunk counts only from the peer that offered its file, since
    # every recipient of a broadcast holds the same fileId and key. One sender and two
    # recipients in one code room; both downloads must hash to the bytes attached, so the
    # gate keeps co-recipients from blocking each other. A co-recipient forging chunks needs
    # a modified client and is not staged.
    CR_CODE = 'x' + os.urandom(3).hex()
    cr_name = f'wt-cr-{CR_CODE}.bin'
    cr_bytes = os.urandom(500 * 1024)
    io.open(os.path.join(SNAP, cr_name), 'wb').write(cr_bytes)
    cr_sha = hashlib.sha256(cr_bytes).hexdigest()
    cr_ctxs = [browser.new_context() for _ in range(3)]
    cr_pages = []
    for _c in cr_ctxs:
        _c.add_init_script(VISIBILITY)
        _pg = _c.new_page()
        _pg.goto(f'{BASE}/#/join/{CR_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.evaluate(NEARBY_OFF)
        cr_pages.append(_pg)
    cr_s, cr_r1, cr_r2 = cr_pages
    cr_paired = poll(lambda: row_states(cr_s) == ['connected', 'connected'], 150)
    check('one sender reaches two recipients in a code room', bool(cr_paired), str(row_states(cr_s)))
    if cr_paired:
        cr_s.locator('.composer-wrap > input[type=file]:not([accept])').set_input_files(os.path.join(SNAP, cr_name))
        cr_s.wait_for_selector(f'.card:has-text("{cr_name}") button:has-text("Send to devices")', timeout=20000)
        cr_s.locator('.card', has_text=cr_name).locator('button', has_text='Send to devices').click()
        poll(lambda: all(_pg.locator(f'.feed a[download="{cr_name}"]').count() > 0 for _pg in (cr_r1, cr_r2)), 90)
        cr_got = [downloaded_sha(_pg, cr_name) for _pg in (cr_r1, cr_r2)]
        check('both recipients of a broadcast file get it byte-exact', cr_got == [cr_sha, cr_sha],
              f'got={[g and g[:12] for g in cr_got]} want={cr_sha[:12]}')
    for _c in cr_ctxs:
        _c.close()

    # Handshake reservation: onPeerJoin and the first inbound hs share one PeerState and send
    # one hs. Two contexts in one code room, nearby off so the code tier is the only path
    # between them, must reach exactly one secure channel each with one connected roster row.
    # A duplicate PeerState would print a second channel card or leave a peer stuck at '...'.
    HS_CODE = 'x' + os.urandom(3).hex()
    hctx_a = browser.new_context()
    hctx_a.add_init_script(VISIBILITY)
    hctx_b = browser.new_context()
    hctx_b.add_init_script(VISIBILITY)
    hs_a, hs_b = hctx_a.new_page(), hctx_b.new_page()
    for _pg in (hs_a, hs_b):
        _pg.goto(f'{BASE}/#/join/{HS_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.evaluate(NEARBY_OFF)
    hs_paired = poll(lambda: 'Secure channel established' in feed_text(hs_a)
                     and 'Secure channel established' in feed_text(hs_b), 150)
    check('two contexts in a code room reach a secure channel', bool(hs_paired),
          f'A: {feed_text(hs_a)[-120:]!r} B: {feed_text(hs_b)[-120:]!r}')
    if hs_paired:
        # Exactly one card per side: the join race would have created a second PeerState and
        # sent a second hs, doubling this.
        na = feed_text(hs_a).count('Secure channel established')
        nb = feed_text(hs_b).count('Secure channel established')
        check('one peer yields one secure-channel card, not two', na == 1 and nb == 1, f'A={na} B={nb}')
        # The roster settles to one connected peer each. A stuck handshake leaves it at
        # 'connecting' instead.
        settled = poll(lambda: row_states(hs_a) == ['connected'] and row_states(hs_b) == ['connected'], 30)
        check('each side shows exactly one connected peer, none stuck connecting', bool(settled),
              f'A={row_states(hs_a)} B={row_states(hs_b)}')
        # A deploy while a device is connected: messages reach this visible tab, so it waits with
        # its reload until that device is gone. A live camera holds it too, further down.
        hs_a.wait_for_function("() => navigator.serviceWorker.getRegistration().then((r) => !!(r && r.active))", timeout=20000)
        hs_a.evaluate('window.__upAlive = 1')
        hs_a.evaluate("document.querySelector('script[type=module][src]').setAttribute('src', '/assets/index-e2e-stale.js')")
        hs_a.evaluate("() => navigator.serviceWorker.register('/sw.js?e2e=' + Math.random().toString(36).slice(2))")
        hs_told = poll(lambda: hs_a.locator('.toast.update-ready').count() == 1, 20)
        hs_a.wait_for_timeout(6000)  # one pass of the 5 s check
        check('update: a tab with a device connected says an update is ready and keeps running',
              bool(hs_told) and hs_a.evaluate('window.__upAlive') == 1, f'said={hs_told} rows={row_states(hs_a)}')
        hs_b.goto('about:blank')
        try:
            hs_a.wait_for_function('() => window.__upAlive === undefined', timeout=60000)
            hs_reloaded = True
        except Exception:
            hs_reloaded = False
        check('update: once that device leaves, the tab reloads onto the update', hs_reloaded, str(row_states(hs_a)))
    hctx_a.close()
    hctx_b.close()

    # Outgoing repair window: the send pass holds the file as `sending` and opens the TTL
    # only after the fend. A plain attachment (the attach input, so no OCR) goes from A to
    # B, and the bytes behind B's Download link must hash to what A attached. A transfer
    # longer than the TTL with a lost chunk is not staged here.
    TTL_CODE = 'x' + os.urandom(3).hex()
    ttl_name = f'wt-ttl-{TTL_CODE}.bin'
    ttl_path = os.path.join(SNAP, ttl_name)
    ttl_bytes = os.urandom(700 * 1024)  # 11 chunks of 64 KiB
    io.open(ttl_path, 'wb').write(ttl_bytes)
    ttl_sha = hashlib.sha256(ttl_bytes).hexdigest()

    tctx_s = browser.new_context()
    tctx_s.add_init_script(VISIBILITY)
    tctx_r = browser.new_context()
    tctx_r.add_init_script(VISIBILITY)
    ttl_s, ttl_r = tctx_s.new_page(), tctx_r.new_page()
    for _pg in (ttl_s, ttl_r):
        _pg.goto(f'{BASE}/#/join/{TTL_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.evaluate(NEARBY_OFF)
    ttl_paired = poll(lambda: 'Secure channel established' in feed_text(ttl_s)
                      and 'Secure channel established' in feed_text(ttl_r)
                      and 'connected' in (ttl_s.locator('.topbar .badge').inner_text() or ''), 150)
    check('sender and receiver pair for the attachment transfer', bool(ttl_paired),
          f'S: {feed_text(ttl_s)[-120:]!r} R: {feed_text(ttl_r)[-120:]!r}')
    if ttl_paired:
        ttl_s.locator('.composer-wrap > input[type=file]:not([accept])').set_input_files(ttl_path)
        ttl_s.wait_for_selector('.card button:has-text("Send to devices")', timeout=20000)
        ttl_s.locator('.card button', has_text='Send to devices').last.click()
        poll(lambda: ttl_r.locator(f'.feed a[download="{ttl_name}"]').count() > 0, 90)
        got = downloaded_sha(ttl_r, ttl_name)
        check('an attached file arrives and its download hashes to the bytes that were sent',
              got == ttl_sha, f'got={got!r} want={ttl_sha[:12]} R: {feed_text(ttl_r)[-160:]!r}')
        check('the attachment finished without a repair failure',
              'did not finish' not in feed_text(ttl_r) and 'Failed to decrypt' not in feed_text(ttl_r),
              feed_text(ttl_r)[-160:])
    tctx_s.close()
    tctx_r.close()

    # Pending chunk buffers: chunks that outrun their offer wait in a per-sender buffer that
    # is now timed and closed once its file finishes. Two attachments sent back to back put
    # both offers and their early chunks in flight together, and both downloads must hash
    # to the bytes attached. A refused or unopenable offer, the case the purge bounds,
    # needs a tampered peer and is not staged.
    PEND_CODE = 'x' + os.urandom(3).hex()
    pend_files = []
    for _n in (1, 2):
        _name = f'wt-pend{_n}-{PEND_CODE}.bin'
        _bytes = os.urandom(300 * 1024 * _n)
        io.open(os.path.join(SNAP, _name), 'wb').write(_bytes)
        pend_files.append((_name, hashlib.sha256(_bytes).hexdigest()))
    pctx_s = browser.new_context()
    pctx_s.add_init_script(VISIBILITY)
    pctx_r = browser.new_context()
    pctx_r.add_init_script(VISIBILITY)
    pend_s, pend_r = pctx_s.new_page(), pctx_r.new_page()
    for _pg in (pend_s, pend_r):
        _pg.goto(f'{BASE}/#/join/{PEND_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.evaluate(NEARBY_OFF)
    pend_paired = poll(lambda: 'Secure channel established' in feed_text(pend_s)
                       and 'Secure channel established' in feed_text(pend_r)
                       and 'connected' in (pend_s.locator('.topbar .badge').inner_text() or ''), 150)
    check('sender and receiver pair for the back-to-back transfer', bool(pend_paired),
          f'S: {feed_text(pend_s)[-120:]!r} R: {feed_text(pend_r)[-120:]!r}')
    if pend_paired:
        for _name, _ in pend_files:
            pend_s.locator('.composer-wrap > input[type=file]:not([accept])').set_input_files(os.path.join(SNAP, _name))
            pend_s.wait_for_selector(f'.card:has-text("{_name}") button:has-text("Send to devices")', timeout=20000)
        # Both presses in one task, so the two sends overlap on the wire.
        pend_s.evaluate("() => [...document.querySelectorAll('.card button')].filter(b => b.textContent.trim() === 'Send to devices').slice(-2).forEach(b => b.click())")
        poll(lambda: all(pend_r.locator(f'.feed a[download="{n}"]').count() > 0 for n, _ in pend_files), 90)
        got = [downloaded_sha(pend_r, n) for n, _ in pend_files]
        check('two attachments sent together both arrive byte-exact',
              got == [h for _, h in pend_files],
              f'got={[g and g[:12] for g in got]} R: {feed_text(pend_r)[-160:]!r}')
    pctx_s.close()
    pctx_r.close()

    # Rejoin during a leave: Trystero returns the same room object for a roomId until its
    # leave has finished (a leave frame, then 99 ms), so turning the public list off and on
    # in one go used to attach the new session to a room that then destroyed its peers and
    # stopped announcing. Both devices must see each other again afterwards. Nearby is off
    # on both, since a device reachable there is listed under Nearby instead of Public list.
    PRESENCE_ROW = ("n => { const g = [...document.querySelectorAll('details.pgroup')]"
                    ".find(d => (d.querySelector('summary')?.textContent || '').startsWith('Public list'));"
                    " const r = g && [...g.querySelectorAll('.peer')].find(x => (x.querySelector('.claimed')?.textContent || '').trim() === n);"
                    " return r ? r.querySelector('.dot').getAttribute('aria-label') : null }")
    rctx_a = browser.new_context()
    rctx_a.add_init_script(VISIBILITY)
    rctx_b = browser.new_context()
    rctx_b.add_init_script(VISIBILITY)
    rj_a, rj_b = rctx_a.new_page(), rctx_b.new_page()
    for _pg in (rj_a, rj_b):
        _pg.goto(f'{BASE}/')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.evaluate(NEARBY_OFF)
        _pg.locator('.topbar button.roster-toggle').click()  # the sidebar starts collapsed
        presence_box(_pg).check()
    name_a = rj_a.locator('input[aria-label="This device name"]').first.input_value()
    name_b = rj_b.locator('input[aria-label="This device name"]').first.input_value()
    rj_met = poll(lambda: rj_a.evaluate(PRESENCE_ROW, name_b) == 'visible'
                  and rj_b.evaluate(PRESENCE_ROW, name_a) == 'visible', 150)
    check('two devices on the public list see each other', bool(rj_met),
          f'A sees {rj_a.evaluate(PRESENCE_ROW, name_b)!r}, B sees {rj_b.evaluate(PRESENCE_ROW, name_a)!r}')
    if rj_met:
        # Off and on in one task: two real clicks on the switch, well inside the leave.
        presence_box(rj_a).evaluate('el => { el.click(); el.click() }')
        check('the public-list switch is back on after the flip', presence_box(rj_a).is_checked())
        rj_back = poll(lambda: rj_a.evaluate(PRESENCE_ROW, name_b) == 'visible'
                       and rj_b.evaluate(PRESENCE_ROW, name_a) == 'visible', 60)
        check('after an off-and-on flip both devices list each other again, none stuck connecting', bool(rj_back),
              f'A sees {rj_a.evaluate(PRESENCE_ROW, name_b)!r}, B sees {rj_b.evaluate(PRESENCE_ROW, name_a)!r}')
    rctx_a.close()
    rctx_b.close()

    # Ratchet receive path: open() now keeps keys for skipped counters and opens a late
    # message with them. Two renames typed back to back on B are two sealed messages on the
    # ratchet, and A's roster must end on the second name with nothing failing to decrypt.
    # A large sealed message overtaken by a later one needs a big chat or a tampered peer
    # and is not staged; the reorder itself is covered outside the browser.
    RN_CODE = 'x' + os.urandom(3).hex()
    rn_first, rn_second = f'first-{RN_CODE}', f'second-{RN_CODE}'
    ROSTER_NAMES = "() => [...document.querySelectorAll('details.pgroup .peer .name')].map(x => x.textContent.trim())"
    nctx_a = browser.new_context()
    nctx_a.add_init_script(VISIBILITY)
    nctx_b = browser.new_context()
    nctx_b.add_init_script(VISIBILITY)
    rn_a, rn_b = nctx_a.new_page(), nctx_b.new_page()
    for _pg in (rn_a, rn_b):
        _pg.goto(f'{BASE}/#/join/{RN_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.evaluate(NEARBY_OFF)
    rn_paired = poll(lambda: 'Secure channel established' in feed_text(rn_a)
                     and 'Secure channel established' in feed_text(rn_b), 150)
    check('two contexts pair for the rename check', bool(rn_paired),
          f'A: {feed_text(rn_a)[-120:]!r} B: {feed_text(rn_b)[-120:]!r}')
    if rn_paired:
        rn_b.locator('.topbar button.roster-toggle').click()
        rn_field = rn_b.locator('input[aria-label="This device name"]').first
        for _name in (rn_first, rn_second):
            rn_field.fill(_name)
            rn_field.press('Enter')
        rn_seen = poll(lambda: rn_second in rn_a.evaluate(ROSTER_NAMES), 30)
        check('two renames in a row reach the peer, ending on the second name', bool(rn_seen),
              f'A roster: {rn_a.evaluate(ROSTER_NAMES)}')
        check('no sealed message failed to open on the way', 'Failed to decrypt' not in feed_text(rn_a),
              feed_text(rn_a)[-160:])
    nctx_a.close()
    nctx_b.close()

    # One identity per device from the first boot: the personal and code tiers create the
    # identity in parallel on a fresh install, and two creations stored two keypairs, so the
    # one a code-room peer met could be replaced by the other after a reload. B reads A's
    # safety number from the Verify dialog, A reloads, and B must read the same number.
    ID_CODE = 'x' + os.urandom(3).hex()
    ictx_a = browser.new_context()
    ictx_a.add_init_script(VISIBILITY)
    ictx_b = browser.new_context()
    ictx_b.add_init_script(VISIBILITY)
    id_a, id_b = ictx_a.new_page(), ictx_b.new_page()
    id_b.goto(f'{BASE}/#/join/{ID_CODE}')
    id_b.wait_for_selector('.composer', timeout=30000)
    id_b.evaluate(NEARBY_OFF)
    id_b.locator('.topbar button.roster-toggle').click()
    id_a.goto(f'{BASE}/#/join/{ID_CODE}')  # a fresh install: nothing in IndexedDB yet
    id_a.wait_for_selector('.composer', timeout=30000)
    id_a.evaluate(NEARBY_OFF)

    def safety_seen_by_b():
        """The safety number B's Verify dialog shows for its one peer, dismissed unanswered."""
        btn = id_b.locator('.peer button[title^="Verify "]')
        if btn.count() != 1:
            return None
        seen = []
        id_b.once('dialog', lambda d: (seen.append(d.message), d.dismiss()))
        btn.click()
        m = re.search(r'Safety number with .*?:\s+(.+?)\s+Compare', seen[0], re.S) if seen else None
        return m.group(1).strip() if m else None

    id_first = poll(safety_seen_by_b, 150)
    check('a peer can read the safety number of a freshly installed device', bool(id_first), feed_text(id_b)[-120:])
    if id_first:
        # The reload closes A's page, so B drops that peer before meeting the reloaded one.
        id_a.reload()
        id_a.wait_for_selector('.composer', timeout=30000)
        id_a.evaluate(NEARBY_OFF)
        id_again = poll(lambda: (id_b.locator('.peer button[title^="Verify "]').count() == 1
                                 and 'left' in feed_text(id_b) and safety_seen_by_b()), 150)
        check('the device keeps the same safety number across its first reload', id_again == id_first,
              f'before={id_first!r} after={id_again!r}')
    ictx_a.close()
    ictx_b.close()

    # ============ screen sharing is one press, from the topbar or the composer ============
    # Both controls go straight to the browser's picker and publish what it returns. The
    # topbar button doubles as the stop control while a screen is live.
    sctx = browser.new_context()
    sctx.add_init_script(FAKE_SCREEN)
    # Records what the page asks getDisplayMedia for; the fake above ignores it.
    sctx.add_init_script("""
      const dmInner = navigator.mediaDevices.getDisplayMedia
      navigator.mediaDevices.getDisplayMedia = (opts) => { window.__dmOpts = JSON.stringify(opts); return dmInner(opts) }
    """)
    spg = sctx.new_page()
    serrs = []
    spg.on('pageerror', lambda e: serrs.append(str(e)))
    spg.goto(BASE)
    spg.wait_for_selector('.composer', timeout=30000)
    TOP_SCREEN = spg.locator('.topbar button.screen-share')
    check('the topbar offers screen sharing by name',
          TOP_SCREEN.count() == 1 and TOP_SCREEN.inner_text() == 'Share screen',
          '%d buttons' % TOP_SCREEN.count())
    check('a fresh profile has Share screen on the bar and no Studio pin',
          spg.eval_on_selector_all('.topbar button.tool-pin', 'els => els.map(e => e.dataset.tool)') == ['screen', 'connect'])
    TOP_SCREEN.click()
    check('one press on it shares the screen',
          bool(poll(lambda: spg.locator('.tiles .stage-tile.kind-screen').count() == 1, 10)),
          '%d screen tiles' % spg.locator('.tiles .stage-tile.kind-screen').count())
    dm_opts = json.loads(spg.evaluate('window.__dmOpts || "{}"'))
    # A shared window offers its own sound (a game without the call beside it), and the
    # system sound of an entire screen leaves out this tab's playback, the room's voices.
    check('screen share asks for a window its own sound and leaves the room out of system sound',
          dm_opts.get('windowAudio') == 'window' and dm_opts.get('systemAudio') == 'include'
          and (dm_opts.get('audio') or {}).get('restrictOwnAudio') is True, str(dm_opts))
    check('and asks for the sound as it is played, in stereo, with nothing a microphone needs done to it',
          all(dm_opts['audio'].get(k) is False for k in ('echoCancellation', 'noiseSuppression', 'autoGainControl'))
          and dm_opts['audio'].get('channelCount') == {'ideal': 2}, str(dm_opts))
    check('the same button then stops it',
          TOP_SCREEN.inner_text() == 'Stop sharing' and TOP_SCREEN.get_attribute('aria-pressed') == 'true',
          '%r pressed=%r' % (TOP_SCREEN.inner_text(), TOP_SCREEN.get_attribute('aria-pressed')))
    check('sharing opens no note over the composer',
          spg.locator('.composer-wrap details.note').count() == 0)
    TOP_SCREEN.click()
    check('pressing it again stops the share',
          bool(poll(lambda: spg.locator('.tiles .stage-tile').count() == 0, 10))
          and TOP_SCREEN.inner_text() == 'Share screen',
          '%d tiles, %r' % (spg.locator('.tiles .stage-tile').count(), TOP_SCREEN.inner_text()))
    spg.locator('.composer .bar button[title^="Share your screen"]').click()
    check('the composer screen control shares in one press too',
          bool(poll(lambda: spg.locator('.tiles .stage-tile.kind-screen').count() == 1, 10))
          and TOP_SCREEN.inner_text() == 'Stop sharing')
    TOP_SCREEN.click()
    poll(lambda: spg.locator('.tiles .stage-tile').count() == 0, 10)

    # Two screens at once, the way a game master shares the table and a music tab. The
    # second share used to be reachable only through an unlabelled composer button that the
    # expanded stage hides, both tiles carried one name, the second landed below the fold,
    # and the one stop control ended both.
    spg.evaluate('''() => {
      const inner = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices)
      let calls = 0
      navigator.mediaDevices.getDisplayMedia = async (o) => {
        const s = await inner(o)
        if (calls++ === 1) {
          const ac = new AudioContext(), osc = ac.createOscillator(), dst = ac.createMediaStreamDestination()
          osc.connect(dst); osc.start(); s.addTrack(dst.stream.getAudioTracks()[0])
        }
        return s
      }
    }''')
    TOP_SCREEN.click()
    poll(lambda: spg.locator('.tiles .stage-tile.kind-screen').count() == 1, 10)
    TOP_CHANGE, TOP_ADD, LAYOUTS = (spg.locator(f'.tiles-head {x}') for x in ('button.stage-change', 'button.stage-add', '.stage-layouts'))
    check('while a screen is shared the stage head offers another one in its place, and one beside it',
          TOP_CHANGE.is_visible() and TOP_CHANGE.inner_text() == 'Change screen' and TOP_ADD.is_visible(), '%d visible=%s' % (TOP_CHANGE.count(), TOP_CHANGE.count() and TOP_CHANGE.is_visible()))
    check('and nothing else on the page does', all(spg.locator('button:visible').filter(has_text=x).count() == 1 for x in ('Change screen', 'Add screen'))
          and spg.locator('button:visible').filter(has_text='Share my screen').count() == 0, str(spg.locator('button:visible').all_inner_texts()))
    check('alone it has no layouts to choose', not LAYOUTS.is_visible())
    own_bar = spg.locator('.stage-tile.own-screen .tile-bar').first
    check('your own screen has its controls in a bar under the picture, visible without hover',
          own_bar.is_visible() and own_bar.locator('button.share-stop').is_visible() and own_bar.locator('select.share-mode').is_visible())
    TOP_ADD.click()
    two = poll(lambda: spg.locator('.tiles .stage-tile.kind-screen').count() == 2, 10)
    check('Add screen starts a second share beside the first', bool(two),
          '%d screen tiles' % spg.locator('.tiles .stage-tile.kind-screen').count())
    check('the top bar says how many screens are shared and that it opens a choice',
          TOP_SCREEN.inner_text() == 'Sharing 2 screens' and TOP_SCREEN.get_attribute('aria-haspopup') == 'menu'
          and TOP_SCREEN.locator('svg.ico').count() == 2,
          f"{TOP_SCREEN.inner_text()!r} haspopup={TOP_SCREEN.get_attribute('aria-haspopup')!r}")
    stops = spg.eval_on_selector_all('.stage-tile.own-screen button.share-stop', 'els => els.map(e => e.title)')
    # Numbered from 1 once there are two: a lone "screen" beside "screen 2" read as the only one.
    check('with two there are layouts to choose', LAYOUTS.is_visible() and '2 sources' in spg.locator('.tiles-head .stage-count').inner_text())
    if two:
        TOP_CHANGE.click()
        which = spg.locator('.menu.stop-menu')
        check('and Change screen asks which of them', bool(poll(lambda: which.is_visible(), 3)) and [x.split(' ·')[0] for x in which.locator('button').all_inner_texts()] == ['Screen 1', 'Screen 2'],
              ' | '.join(which.locator('button').all_inner_texts()))
        pictures = "() => [...document.querySelectorAll('.stage-tile.own-screen video')].map((v) => v.srcObject.getVideoTracks()[0].id)"
        shown = spg.evaluate(pictures)
        which.locator('button').first.click()
        check('and changes that one alone', bool(poll(lambda: [a == b for a, b in zip(shown, spg.evaluate(pictures))] == [False, True], 10)), str((shown, spg.evaluate(pictures))))
    check('two screens from one person carry two numbered names',
          len(set(stops)) == 2 and any(t.endswith(' 1') for t in stops) and any(t.endswith(' 2') for t in stops), str(stops))
    if two:
        vh = spg.evaluate('innerHeight')
        boxes = spg.eval_on_selector_all('.tiles .stage-tile.kind-screen', 'els => els.map(e => { const r = e.getBoundingClientRect(); return [r.top, r.bottom] })')
        check('with the stage expanded the second screen is on screen, not below the fold',
              theater(spg) and all(b[0] < vh and b[1] > 0 for b in boxes), '%s vh=%d max=%s' % (boxes, vh, theater(spg)))
        snd = spg.locator('.stage-tile.own-screen button.share-sound')
        check('a screen without sound says so, one with sound gets a switch',
              spg.locator('.stage-tile.own-screen .share-nosound').count() == 1 and snd.count() == 1 and snd.inner_text() == 'Viewers hear it')
        snd.click()
        check('the sound switch sends silence on the same track',
              spg.evaluate("() => [...document.querySelectorAll('.stage-tile.own-screen video')].flatMap(v => v.srcObject.getAudioTracks()).every(t => !t.enabled && t.readyState === 'live')")
              and snd.inner_text() == 'Muted for viewers' and snd.get_attribute('aria-pressed') == 'true')
        mode = spg.locator('.stage-tile.own-screen.spot select.share-mode')
        mode.select_option('motion')
        check('optimizing a screen for motion marks its track',
              spg.evaluate("() => document.querySelector('.stage-tile.own-screen.spot video').srcObject.getVideoTracks()[0].contentHint") == 'motion')
        TOP_SCREEN.click()
        menu = spg.locator('.menu.stop-menu')
        check('with two screens the stop button asks which', bool(poll(lambda: menu.is_visible(), 3)) and menu.locator('button').count() == 3,
              '%d items' % menu.locator('button').count())
        check('each stop entry names the screen by number and says which one carries sound',
              menu.locator('button').nth(0).inner_text().startswith('Stop Screen 1')
              and menu.locator('button').nth(1).inner_text().startswith('Stop Screen 2')
              and menu.locator('button').nth(1).inner_text().endswith('· sound')
              and not menu.locator('button').nth(0).inner_text().endswith('· sound'),
              ' | '.join(menu.locator('button').all_inner_texts()))
        menu.locator('button').first.click()
        one = poll(lambda: spg.locator('.tiles .stage-tile.kind-screen').count() == 1, 10)
        check('stopping one screen leaves the other running', bool(one) and TOP_SCREEN.inner_text() == 'Stop sharing',
              '%d tiles %r' % (spg.locator('.tiles .stage-tile.kind-screen').count(), TOP_SCREEN.inner_text()))
        check('the remaining screen takes the plain name again',
              not re.search(r' \d$', spg.locator('.stage-tile.own-screen button.share-stop').first.get_attribute('title') or ''))
    TOP_SCREEN.click()
    poll(lambda: spg.locator('.tiles .stage-tile').count() == 0, 10)
    check('and nothing is offered in its place once nothing is shared', not TOP_CHANGE.is_visible() and not TOP_ADD.is_visible())
    check('no page error on the screen share path', not serrs, ' | '.join(serrs)[:200])
    sctx.close()

    # ============ the Studio screen note follows the browser, not the app ============
    # Whether the picker offers tab audio is the browser's call. The Studio panel explains
    # it, derived from getSupportedConstraints().suppressLocalAudioPlayback, the Screen
    # Capture constraint that exists only where display audio is implemented. Headless
    # Chromium reports it, so both branches are driven by replacing what it reports.
    def constraint_report(audio):
        return """
          const orig = navigator.mediaDevices.getSupportedConstraints.bind(navigator.mediaDevices)
          navigator.mediaDevices.getSupportedConstraints = () => {
            const c = orig()
            %s
            return c
          }
        """ % ('c.suppressLocalAudioPlayback = true' if audio
               else 'delete c.suppressLocalAudioPlayback')

    _studio_id = tool_id_for('studio')

    def note_ctx(audio):
        ctx = browser.new_context()
        ctx.add_init_script(constraint_report(audio))
        pg = ctx.new_page()
        pg.goto(BASE)
        pg.wait_for_selector('.composer', timeout=30000)
        pg.evaluate("location.hash = '#/t/%s'" % _studio_id)
        pg.wait_for_selector('details.card[data-tool="%s"] details.note' % _studio_id, timeout=15000)
        return ctx, pg

    REPORTS = '() => !!navigator.mediaDevices.getSupportedConstraints().suppressLocalAudioPlayback'
    nctx_on, npg_on = note_ctx(True)
    nctx_off, npg_off = note_ctx(False)
    check('the two contexts really report different display-audio support',
          npg_on.evaluate(REPORTS) and not npg_off.evaluate(REPORTS),
          'on=%s off=%s' % (npg_on.evaluate(REPORTS), npg_off.evaluate(REPORTS)))

    NOTE = 'details.card[data-tool="%s"] details.note' % _studio_id
    BODY = NOTE + ' .note-body'

    # Read through a presence check rather than straight off the locator: a regression that
    # drops the note has to report these as failures, not time out and abort every section
    # after this one.
    def text_of(pg, sel):
        return pg.locator(sel).inner_text() if pg.locator(sel).count() else ''

    sum_on = text_of(npg_on, NOTE + ' > summary')
    sum_off = text_of(npg_off, NOTE + ' > summary')
    check('the note reports audio capture where the browser reports the constraint',
          'can capture audio' in sum_on, repr(sum_on))
    check('the note reports none where the browser does not report it',
          'no audio capture' in sum_off, repr(sum_off))
    check('the note is a capability read rather than one fixed string', sum_on != sum_off,
          '%r == %r' % (sum_on, sum_off))
    check('the note shows one line until the detail is asked for',
          npg_on.locator(BODY).count() == 1 and not npg_on.locator(BODY).is_visible(),
          '%d bodies' % npg_on.locator(BODY).count())
    for _pg in (npg_on, npg_off):
        if _pg.locator(NOTE + ' > summary').count():
            _pg.locator(NOTE + ' > summary').click()
            _pg.wait_for_timeout(200)
    check('opening the note reveals the detail',
          npg_on.locator(BODY).count() == 1 and npg_on.locator(BODY).is_visible())
    det_on = text_of(npg_on, BODY)
    det_off = text_of(npg_off, BODY)
    check('the detail hands the picker, its audio box and the prompt to the browser',
          'belong to the browser' in det_on and 'Nothing in this app changes' in det_on,
          repr(det_on[:180]))
    check('the detail says the per-surface audio box is only known inside the picker',
          'decided inside the picker' in det_on and 'decided inside the picker' not in det_off,
          repr(det_on))
    check('the detail states what each browser supports without ranking them',
          'Firefox and LibreWolf capture picture only' in det_off, repr(det_off[-160:]))
    nctx_on.close()
    nctx_off.close()

    # ============ stage, tiers and feed: regressions ============

    def nearby_group(pg):
        return pg.evaluate("() => [...document.querySelectorAll('.sidebar .pgroup > summary')]"
                           ".some(s => s.textContent.startsWith('Nearby'))")

    def nearby_off(pg):
        """Leave the nearby tier, which every headless context in this run shares, so a
        message typed here reaches only this block's own room. Waits for the tier to open
        first: the boot pass reads the stored switch after an await and would turn a
        switch flipped earlier back on."""
        poll(lambda: nearby_group(pg), 30)
        pg.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
        return bool(poll(lambda: not nearby_group(pg), 15))

    CODE_PEERS = ("() => { const g = [...document.querySelectorAll('.sidebar .pgroup')]"
                  ".find(x => x.querySelector('summary').textContent.startsWith('Code '));"
                  " return g ? g.querySelectorAll('.peer').length : 0 }")

    # --- a share the browser ends is unpublished ---
    # Chrome's "Stop sharing" bar ends the track without touching any control on the page.
    # The page is told the way the browser tells it: the track stops and fires `ended`,
    # which track.stop() alone never does. A dead source left published stayed tiled,
    # expanded and guarded, and was re-offered to every later peer as a black tile.
    BROWSER_STOP = """() => {
      for (const v of document.querySelectorAll('.stage-tile.kind-screen video')) {
        for (const t of v.srcObject.getTracks()) { t.stop(); t.dispatchEvent(new Event('ended')) }
      }
    }"""
    END_CODE = 'x' + os.urandom(3).hex()
    ectx_a = browser.new_context()
    ectx_a.add_init_script(FAKE_SCREEN)
    en_a = ectx_a.new_page()
    en_a.goto(f'{BASE}/#/join/{END_CODE}')
    en_a.wait_for_selector('.composer', timeout=30000)
    en_share = en_a.locator('.composer .bar button[title^="Share your screen"]')
    en_share.click()
    en_live = poll(lambda: en_a.locator('.tiles .stage-tile.kind-screen').count() == 1, 15)
    check('a screen share is live before the browser ends it',
          bool(en_live) and theater(en_a) and en_a.evaluate("document.documentElement.dataset.closeGuard") == 'on',
          'tiles=%d max=%s' % (en_a.locator('.tiles .stage-tile').count(), theater(en_a)))
    en_a.evaluate(BROWSER_STOP)
    check('a share the browser ends leaves the stage',
          bool(poll(lambda: en_a.locator('.tiles .stage-tile').count() == 0, 10)),
          '%d tiles' % en_a.locator('.tiles .stage-tile').count())
    check('the stage it expanded shrinks back', not theater(en_a))
    check('closing the tab no longer asks once nothing is live',
          en_a.evaluate("document.documentElement.dataset.closeGuard") == 'off')
    en_top = en_a.locator('.topbar button.screen-share')
    check('the topbar offers to share again',
          en_top.count() == 0 or en_top.inner_text() == 'Share screen',
          en_top.inner_text() if en_top.count() else '')
    # A peer joining after a second share must be offered only the live one. With the dead
    # stream still published it arrived first, as a black tile that took the spotlight.
    en_share.click()
    poll(lambda: en_a.locator('.tiles .stage-tile.kind-screen').count() == 1, 15)
    ectx_b = browser.new_context()
    ectx_b.add_init_script(COVER_OFF)  # about which stream takes the spotlight, not covering
    en_b = ectx_b.new_page()
    en_b.goto(f'{BASE}/#/join/{END_CODE}')
    en_b.wait_for_selector('.composer', timeout=30000)
    en_got = poll(lambda: en_b.locator('.tiles .stage-tile').count() >= 1, 150)
    check('a late joiner receives the live share', bool(en_got), en_b.locator('.feed').inner_text()[-160:])
    check('and no tile for the share the browser ended',
          bool(en_got) and not poll(lambda: en_b.locator('.tiles .stage-tile').count() >= 2, 5),
          '%d tiles' % en_b.locator('.tiles .stage-tile').count())
    check('the spotlight lands on a tile that is playing',
          bool(en_got) and bool(poll(lambda: en_b.evaluate(
              "() => { const v = document.querySelector('.stage-tile.spot video'); return !!v && v.currentTime > 0 }"), 20)))
    ectx_a.close()
    ectx_b.close()

    # --- a remote source is named after its sender ---
    # The sender's label is self-asserted and read "Your screen" on every viewer's stage, so
    # a stranger's feed was presented as the viewer's own. The viewer names it from its own
    # roster instead, and keeps the name current.
    LBL_CODE = 'x' + os.urandom(3).hex()
    lctx_a = browser.new_context()
    lctx_a.add_init_script(FAKE_SCREEN)
    lctx_b = browser.new_context()
    lb_a, lb_b = lctx_a.new_page(), lctx_b.new_page()
    for _pg in (lb_a, lb_b):
        _pg.goto(f'{BASE}/#/join/{LBL_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
    lb_name = lb_a.locator('.sidebar input[aria-label="This device name"]').input_value()
    lb_reach = poll(lambda: 'connected' in (lb_a.locator('.topbar .badge').inner_text() or ''), 150)
    check('the labelling contexts reach each other', bool(lb_reach), lb_a.locator('.feed').inner_text()[-160:])
    lb_a.locator('.composer .bar button[title^="Share your screen"]').click()
    lb_got = poll(lambda: lb_b.locator('.tiles .stage-tile .tile-name').count() >= 1, 90)
    lb_plate = lb_b.locator('.tiles .stage-tile .tile-name').first.inner_text() if lb_got else ''
    check("a viewer's nameplate names the sender, not the viewer",
          f"{lb_name}'s screen" in lb_plate and 'Your' not in lb_plate, f'{lb_plate!r} sender={lb_name!r}')
    check("the viewer's tile controls carry the same name",
          lb_b.locator(f'.stage-tile button[title="Spotlight {lb_name}\'s screen"]').count() == 1)
    lb_own = lb_a.locator('.tiles .stage-tile .tile-name').first.inner_text()
    check("the sender's own tile carries its own name, marked as its own",
          f"{lb_name}'s screen (you)" in lb_own and 'Your' not in lb_own, repr(lb_own))
    # A name can change after the tile is built. The nameplate and the control names are
    # drawn from the roster on every change, so a rename reaches a share already running.
    lb_new = 'renamed-' + os.urandom(2).hex()
    lb_field = lb_a.locator('.sidebar input[aria-label="This device name"]')
    if not lb_field.is_visible():
        lb_a.locator('.topbar button[title*="devices & people"]').click()
    lb_field.fill(lb_new)
    lb_field.press('Enter')
    lb_field.blur()
    check("a rename reaches the viewer's nameplate on a running share",
          bool(poll(lambda: f"{lb_new}'s screen" in lb_b.locator('.tiles .stage-tile .tile-name').first.inner_text(), 30)),
          repr(lb_b.locator('.tiles .stage-tile .tile-name').first.inner_text()))
    check("and the viewer's tile controls follow it",
          lb_b.locator(f'.stage-tile button[title="Spotlight {lb_new}\'s screen"]').count() == 1)
    check("and the sender's own nameplate follows it",
          f"{lb_new}'s screen (you)" in lb_a.locator('.tiles .stage-tile .tile-name').first.inner_text(),
          repr(lb_a.locator('.tiles .stage-tile .tile-name').first.inner_text()))
    lctx_a.close()
    lctx_b.close()

    # --- an ordinary reply is never taken for a join code ---
    # "10min" carries a digit, which was enough to auto-join it: the reply never reached the
    # room and the sender's camera moved to a room anyone could guess. Only the generated
    # shape auto-joins, and not while the current room has people in it.
    TOK_CODE = 'x' + os.urandom(3).hex()
    kctx_a = browser.new_context()
    kctx_b = browser.new_context()
    tk_a = kctx_a.new_page()
    tk_a.goto(f'{BASE}/#/join/{TOK_CODE}')
    tk_a.wait_for_selector('.composer', timeout=30000)
    check('the typing context leaves the shared nearby tier first', nearby_off(tk_a))
    tk_chip = lambda: tk_a.locator('button.code-chip').inner_text().strip()
    poll(lambda: tk_chip() == TOK_CODE.upper(), 20)
    tk_a.locator('.composer textarea').fill('10min')
    tk_a.locator('.composer textarea').press('Enter')
    check('a reply like 10min stays in the room it was typed in',
          not poll(lambda: tk_chip() != TOK_CODE.upper(), 3) and tk_a.locator('.sys', has_text='is a join code').count() == 0,
          tk_chip())
    check('and offers joining it as an explicit button instead',
          tk_a.locator('.msg.me button', has_text='Join code 10MIN').count() == 1)
    tk_b = kctx_b.new_page()
    tk_b.goto(f'{BASE}/#/join/{TOK_CODE}')
    tk_b.wait_for_selector('.composer', timeout=30000)
    tk_reach = poll(lambda: tk_a.evaluate(CODE_PEERS) >= 1, 150)
    check('a second device joins the typing room', bool(tk_reach), tk_a.locator('.feed').inner_text()[-160:])
    check('the queued reply reaches it', bool(poll(lambda: '10min' in tk_b.locator('.feed').inner_text(), 60)))
    tk_gen = 'k7' + ''.join(CODE_ALPHABET[b % len(CODE_ALPHABET)] for b in os.urandom(4))
    tk_a.locator('.composer textarea').fill(tk_gen)
    tk_a.locator('.composer textarea').press('Enter')
    check('a generated-shape code typed with people in the room does not switch rooms',
          not poll(lambda: tk_chip() != TOK_CODE.upper(), 3), tk_chip())
    check('it is offered as a Join button',
          tk_a.locator('.msg.me button', has_text=f'Join code {tk_gen.upper()}').count() == 1)
    check('and reaches the people in the room', bool(poll(lambda: tk_gen in tk_b.locator('.feed').inner_text(), 60)))
    kctx_a.close()
    kctx_b.close()

    # --- a stranger on the nearby tier cannot take over the stage ---
    # No stock client publishes into nearby, so the sender here is a modified client: the
    # stock page with its nearby session captured as it is stored and handed a screen
    # directly. The viewer counts the tracks its peer connections receive, which shows the
    # stream really arrives, and has to refuse to put it on the stage.
    GRAB_NEARBY = """
      const realSet = Map.prototype.set
      Map.prototype.set = function (k, v) {
        if (k === 'nearby' && v && typeof v.addMedia === 'function') window.__nearby = v
        return realSet.call(this, k, v)
      }
    """
    COUNT_TRACKS = """
      window.__tracks = 0
      const RealPC = window.RTCPeerConnection
      window.RTCPeerConnection = new Proxy(RealPC, {
        construct(target, args) {
          const pc = new target(...args)
          pc.addEventListener('track', () => { window.__tracks++ })
          return pc
        },
      })
    """
    nctx_x = browser.new_context()
    nctx_x.add_init_script(FAKE_SCREEN)
    nctx_x.add_init_script(GRAB_NEARBY)
    nctx_v = browser.new_context()
    nctx_v.add_init_script(COUNT_TRACKS)
    nb_x, nb_v = nctx_x.new_page(), nctx_v.new_page()
    for _pg in (nb_x, nb_v):
        _pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
        _pg.wait_for_selector('.composer', timeout=30000)
    nb_open = poll(lambda: nb_x.evaluate('!!window.__nearby'), 30)
    check('the sending context has a nearby session to abuse', bool(nb_open))
    if nb_open:
        nb_x.evaluate("async () => window.__nearby.addMedia(await navigator.mediaDevices.getDisplayMedia(),"
                      " { kind: 'screen', label: 'Your screen' })")
        nb_arrived = poll(lambda: nb_v.evaluate('window.__tracks') > 0, 150)
        check("a nearby stranger's stream reaches the viewer's peer connection", bool(nb_arrived))
        check('and is never put on the stage',
              bool(nb_arrived) and not poll(lambda: nb_v.locator('.tiles .stage-tile').count() > 0, 5),
              '%d tiles' % nb_v.locator('.tiles .stage-tile').count())
        check('nor expands it over the feed', not theater(nb_v))
    nctx_x.close()
    nctx_v.close()

    # --- leaving a room takes its peers' media off the stage ---
    # Leaving emits no peer-leave, so the tile of a peer reachable only through that room
    # stayed expanded on its last frame. Both contexts leave the shared nearby tier first:
    # with a second room in common, the sender's renegotiation still reaches the viewer and
    # removes the track, which hides the missing teardown.
    LV_CODE = 'x' + os.urandom(3).hex()
    vctx_a = browser.new_context()
    vctx_a.add_init_script(FAKE_SCREEN)
    vctx_b = browser.new_context()
    vctx_b.add_init_script(COVER_OFF)  # an uncovered share expands the stage this checks
    lv_a, lv_b = vctx_a.new_page(), vctx_b.new_page()
    for _pg in (lv_a, lv_b):
        _pg.goto(f'{BASE}/#/join/{LV_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
    check('both leaving contexts drop the shared nearby tier', nearby_off(lv_a) and nearby_off(lv_b))
    lv_reach = poll(lambda: lv_b.evaluate(CODE_PEERS) >= 1, 150)
    check('the leaving contexts share only a code room', bool(lv_reach), lv_b.locator('.feed').inner_text()[-160:])
    lv_a.locator('.composer .bar button[title^="Share your screen"]').click()
    lv_got = poll(lambda: lv_b.locator('.tiles .stage-tile.kind-screen').count() == 1, 90)
    check("the viewer's stage expands to the share", bool(lv_got) and theater(lv_b))
    check('and neither side reads that nobody is there', not lv_a.locator('.stage-invite').is_visible() and not lv_b.locator('.stage-invite').is_visible())
    lv_b.locator('.topbar button[data-tool="connect"]').click()
    lv_b.locator('.modal button', has_text='Leave room').click()
    lv_b.keyboard.press('Escape')
    check('leaving the room takes its tile off the stage',
          bool(poll(lambda: lv_b.locator('.tiles .stage-tile').count() == 0, 10)),
          '%d tiles' % lv_b.locator('.tiles .stage-tile').count())
    check('and gives the window back to the feed', not theater(lv_b))
    check('and the sharer then reads that nobody is there, with a link to send',
          bool(poll(lambda: lv_a.locator('.stage-invite').is_visible() and lv_a.locator('.stage-invite button').count() == 1, 45)))
    vctx_a.close()
    vctx_b.close()

    # --- a paired device in the same code room shows each source once ---
    # A paired device is reached on both media tiers and publishes to both, and the one
    # peer connection it shares with the viewer delivers the stream to both rooms. Each
    # arrival made a tile, so a screen showed twice and a mic played twice.
    DUP_CODE = 'x' + os.urandom(3).hex()
    dctx_a = browser.new_context()
    dctx_a.add_init_script(FAKE_SCREEN)
    dctx_b = browser.new_context()
    dp_a, dp_b = dctx_a.new_page(), dctx_b.new_page()
    dp_a.goto(f'{BASE}/#/join/{DUP_CODE}')
    dp_a.wait_for_selector('.composer', timeout=30000)
    dp_a.locator('.topbar button[data-tool="connect"]').click()
    dp_a.wait_for_selector('.modal input[readonly]', timeout=10000)
    dp_link = dp_a.locator('.modal input[readonly]').input_value()
    dp_a.keyboard.press('Escape')
    dp_b.goto(dp_link)
    dp_b.wait_for_selector('.composer', timeout=30000)
    dp_b.goto(f'{BASE}/#/join/{DUP_CODE}')
    dp_b.wait_for_selector('.composer', timeout=30000)
    DP_MINE = ("() => { const g = [...document.querySelectorAll('.sidebar .pgroup')]"
               ".find(x => x.querySelector('summary').textContent.startsWith('My devices'));"
               " return g ? g.querySelectorAll('.peer').length : 0 }")
    dp_paired = poll(lambda: dp_b.evaluate(DP_MINE) >= 1, 150)
    check('the pair link puts the second context on My devices', bool(dp_paired),
          dp_b.locator('.sidebar').inner_text()[:200])
    dp_chip = poll(lambda: dp_b.locator('button.code-chip').inner_text().strip() == DUP_CODE.upper(), 30)
    check('while it also holds the shared code room', bool(dp_chip), dp_b.locator('button.code-chip').inner_text())
    dp_a.locator('.composer .bar button[title^="Share your screen"]').click()
    dp_got = poll(lambda: dp_b.locator('.tiles .stage-tile').count() >= 1, 90)
    check('the paired viewer receives the share', bool(dp_got))
    check('as a single tile', bool(dp_got) and not poll(lambda: dp_b.locator('.tiles .stage-tile').count() >= 2, 10),
          '%d tiles' % dp_b.locator('.tiles .stage-tile').count())
    check('with a single spotlight', dp_b.locator('.tiles .stage-tile.spot').count() == 1)
    dctx_a.close()
    dctx_b.close()

    # --- a stage expanded by hand ends with its last video ---
    # Only an expansion a screen share opened was released, and the stage-max rule keeps
    # the tiles region displayed, so stopping the last source left an expanded stage holding
    # nothing but its head, with the feed hidden behind it.
    xctx = browser.new_context()
    xp = xctx.new_page()
    xp.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    xp.wait_for_selector('.composer', timeout=30000)
    xp.locator('.composer .bar button[title^="Share your camera"]').click()
    x_cam = poll(lambda: xp.locator('.tiles .stage-tile.kind-cam').count() == 1, 15)
    check('a camera share does not expand the stage on its own', bool(x_cam) and not theater(xp))
    xp.locator('.tiles-head button[title*="Expand the stage"]').click()
    check('the expand control expands it', theater(xp))
    xp.locator('.stage-tile.kind-cam button[title^="Stop sharing "]').click()
    check('stopping the last video releases a hand-made expansion',
          bool(poll(lambda: not theater(xp), 5)), '%d tiles' % xp.locator('.tiles .stage-tile').count())
    check('and the empty stage goes with it', not xp.locator('.tiles-region').is_visible())
    xctx.close()

    # --- accepting an invite does not carry live media into the inviter's room ---
    # The prompt promised the camera, mic and screen stay off, yet joining the inviter's
    # room republished every live source into it. Both contexts leave nearby first: a peer
    # also reached there is listed under Nearby, where there is nothing to invite.
    IV_A, IV_B = 'x' + os.urandom(3).hex(), 'x' + os.urandom(3).hex()
    ictx_a = browser.new_context()
    ictx_b = browser.new_context()
    iv_a, iv_b = ictx_a.new_page(), ictx_b.new_page()
    for _pg, _code in ((iv_a, IV_A), (iv_b, IV_B)):
        _pg.goto(f'{BASE}/#/join/{_code}')
        _pg.wait_for_selector('.composer', timeout=30000)
    check('both invite contexts drop the shared nearby tier', nearby_off(iv_a) and nearby_off(iv_b))
    for _pg in (iv_a, iv_b):
        _pg.locator('.topbar button[title*="devices & people"]').click()
        presence_box(_pg).check()
    iv_b.locator('.composer .bar button[title^="Share your camera"]').click()
    check('the invitee is sharing its camera',
          bool(poll(lambda: iv_b.locator('.tiles .stage-tile.kind-cam').count() == 1, 15)))
    iv_name_b = iv_b.locator('.sidebar input[aria-label="This device name"]').input_value()
    iv_row = iv_a.locator('.sidebar .peer', has_text=iv_name_b).locator('button.connect[title^="Invite "]')
    check('the inviter finds the invitee in the public list', bool(poll(lambda: iv_row.count() == 1, 150)),
          iv_a.locator('.sidebar').inner_text()[:240])
    iv_peer = iv_a.locator('.sidebar .pgroup.presence .peer', has_text=iv_name_b)
    iv_said = ' '.join(iv_peer.locator('.name').inner_text().split()) if iv_peer.count() == 1 else ''
    check('public list: a row shows the initial and the name they chose, its fingerprint under it, and Connect',
          iv_peer.count() == 1 and iv_peer.locator('.avatar').inner_text().strip() == iv_name_b.strip()[0].upper()
          and iv_said.startswith(iv_name_b.strip()[:24]) and re.search(r' [0-9a-f]{6}$', iv_said) is not None and iv_row.inner_text().strip() == 'Connect',
          iv_said)
    if iv_row.count() == 1:
        # Live, an invitation would bring a stranger to what is shown: it takes a second press.
        iv_a.locator('.composer .bar button[title^="Share your camera"]').click()
        poll(lambda: iv_a.locator('.tiles .stage-tile.kind-cam').count() == 1, 15)
        iv_row.click()
        iv_warn = poll(lambda: iv_a.locator('.toast', has_text='Press again to invite').count() == 1, 5)
        check('public list: with the camera on, Connect first says they would get it, and sends nothing',
              bool(iv_warn) and 'your camera' in iv_a.locator('.toast', has_text='Press again to invite').inner_text() and iv_row.inner_text().strip() == 'Press again'
              and not poll(lambda: iv_b.locator('.sys button', has_text='Connect to ').count() > 0, 3),
              str(iv_a.locator('.toast').all_inner_texts()))
        iv_a.locator('.stage-tile.kind-cam button[title^="Stop sharing "]').click()
        poll(lambda: iv_a.locator('.tiles .stage-tile').count() == 0, 10)
        iv_row.click()
        iv_join = iv_b.locator('.sys button', has_text=f'Connect to {IV_A.upper()}')
        check('the invitee is asked to join', bool(poll(lambda: iv_join.count() == 1, 60)))
        iv_title = iv_join.get_attribute('title') or '' if iv_join.count() else ''
        check('the prompt says sharing stops and the current code room is left',
              'stops first' in iv_title and 'leaving any code room' in iv_title, iv_title)
        if iv_join.count():
            iv_join.click()
            check('accepting moves the invitee into the inviter room',
                  bool(poll(lambda: iv_b.locator('button.code-chip').inner_text().strip() == IV_A.upper(), 20)))
            check('and stops its camera before it gets there',
                  bool(poll(lambda: iv_b.locator('.tiles .stage-tile').count() == 0, 10)),
                  '%d tiles' % iv_b.locator('.tiles .stage-tile').count())
            iv_met = poll(lambda: 'accepted' in iv_a.locator('.feed').inner_text(), 90)
            check('the inviter sees the invitee arrive', bool(iv_met), iv_a.locator('.feed').inner_text()[-160:])
            check('and never receives its camera',
                  bool(iv_met) and not poll(lambda: iv_a.locator('.tiles .stage-tile').count() > 0, 8),
                  '%d tiles' % iv_a.locator('.tiles .stage-tile').count())
    ictx_a.close()
    ictx_b.close()

    # --- captions end with the share they transcribe, and follow its mute ---
    # Captions record a clone of the mic track, and stopping or muting the original leaves
    # a clone untouched: after the tile's stop the mic stayed captured with no control left
    # to release it, and a muted mic kept being transcribed. The page's clones are counted
    # through the prototype. Model downloads are refused: the clone's state is the output
    # here, and a download would only load the machine.
    TRACK_CLONES = """
      window.__clones = []
      const realClone = MediaStreamTrack.prototype.clone
      MediaStreamTrack.prototype.clone = function () {
        const c = realClone.call(this)
        window.__clones.push(c)
        return c
      }
    """
    cctx = browser.new_context()
    cctx.add_init_script(TRACK_CLONES)
    cctx.route(re.compile(r'huggingface\.co|hf\.co|cdn\.jsdelivr\.net'), lambda r: r.abort())
    cp = cctx.new_page()
    cp.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    cp.wait_for_selector('.composer', timeout=30000)
    cp.locator('.composer .bar button[title^="Share your camera"]').click()
    c_offer = cp.locator('.sys button', has_text='As live captions')
    check('a camera share with sound offers captions', bool(poll(lambda: c_offer.count() == 1, 15)))
    c_offer.click()
    C_LIVE = "() => window.__clones.filter(t => t.kind === 'audio' && t.readyState === 'live')"
    check('captions start recording a clone of the mic', bool(poll(lambda: len(cp.evaluate(C_LIVE)) == 1, 15)))
    cp.locator('.composer .bar button[title="Mute your microphone"]').click()
    check('muting the mic mutes what captions record',
          cp.evaluate("() => window.__clones.filter(t => t.kind === 'audio').every(t => !t.enabled)"))
    cp.locator('.composer .bar button[title="Unmute your microphone"]').click()
    check('and unmuting resumes it',
          cp.evaluate("() => window.__clones.some(t => t.kind === 'audio' && t.readyState === 'live' && t.enabled)"))
    cp.locator('.stage-tile.kind-cam button[title^="Stop sharing "]').click()
    check("stopping the camera from its tile releases the captions' mic",
          bool(poll(lambda: len(cp.evaluate(C_LIVE)) == 0, 5)), '%d live clones' % len(cp.evaluate(C_LIVE)))
    check('and takes the captions strip down', not cp.locator('.captions').is_visible())
    cctx.close()

    # --- a received file still downloads after its room is left ---
    # The session revoked every blob URL it had handed out when it left, while the file
    # card stayed in the feed, so switching rooms broke each earlier Download link without
    # a word. Both contexts leave nearby, so the file reaches only this block's room.
    FL_CODE = 'x' + os.urandom(3).hex()
    FL_PNG = os.path.join(SNAP, f'wt-keep-{FL_CODE}.png')
    fl_bytes = make_png(FL_PNG, 64, 48)
    fctx_a = browser.new_context()
    fctx_b = browser.new_context(accept_downloads=True)
    fl_a, fl_b = fctx_a.new_page(), fctx_b.new_page()
    for _pg in (fl_a, fl_b):
        _pg.goto(f'{BASE}/#/join/{FL_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
    check('both file contexts drop the shared nearby tier', nearby_off(fl_a) and nearby_off(fl_b))
    fl_reach = poll(lambda: fl_a.evaluate(CODE_PEERS) >= 1
                    and 'connected' in (fl_a.locator('.topbar .badge').inner_text() or ''), 150)
    check('the file contexts share a code room', bool(fl_reach), fl_a.locator('.feed').inner_text()[-160:])
    send_picture(fl_a, FL_PNG)
    fl_card = fl_b.locator('.feed-item', has=fl_b.locator('.pic-cover'))
    check('the file arrives', bool(poll(lambda: fl_card.count() == 1, 90)), fl_b.locator('.feed').inner_text()[-160:])
    fl_b.locator('.topbar button[data-tool="connect"]').click()
    fl_b.locator('.modal button', has_text='Leave room').click()
    fl_b.keyboard.press('Escape')
    poll(lambda: fl_b.locator('button.code-chip').is_hidden(), 10)
    fl_href = fl_card.locator('a[download]').get_attribute('href') if fl_card.count() else ''
    fl_fail, fl_size = 'no card', -1
    if fl_card.count():
        with fl_b.expect_download(timeout=15000) as fl_dl:
            fl_card.locator('a[download]').click()
        fl_fail = fl_dl.value.failure()
        fl_size = os.path.getsize(fl_dl.value.path()) if not fl_fail else -1
    check('its Download link still works after the room is left', not fl_fail and fl_size == fl_bytes,
          f'failure={fl_fail!r} size={fl_size} expected {fl_bytes}')
    FL_LOADS = "h => new Promise(r => { const i = new Image(); i.onload = () => r(true); i.onerror = () => r(false); i.src = h })"
    fl_del = fl_card.locator('button.del')
    fl_had = fl_card.count() == 1
    if fl_had:
        fl_card.hover()
        fl_del.click()
        fl_del.click()
    check('removing the card frees the file', fl_had and fl_card.count() == 0 and not fl_b.evaluate(FL_LOADS, fl_href))
    fctx_a.close()
    fctx_b.close()

    # --- files over nearby wait for a yes, and Send sends what is attached ---
    # Nearby is whoever shares the public IP, so a file from there lands only once someone
    # accepts it. Each context keeps a code room of its own: nearby is all they share.
    NB_TAG = os.urandom(3).hex()
    nbctx_a, nbctx_b = browser.new_context(), browser.new_context()
    nb_a, nb_b = nbctx_a.new_page(), nbctx_b.new_page()
    for _pg in (nb_a, nb_b):
        _pg.goto(BASE)
        _pg.wait_for_selector('.composer', timeout=30000)
    nb_met = poll(lambda: nearby_group(nb_a) and nearby_group(nb_b) and 'connected' in (nb_a.locator('.topbar .badge').inner_text() or ''), 90)
    check('the nearby contexts meet', bool(nb_met), nb_a.locator('.topbar .badge').inner_text())
    nb_in = nb_a.locator('.composer-wrap > input[type=file]:not([accept])')
    nb_files = [{'name': f'one-{NB_TAG}.txt', 'mimeType': 'text/plain', 'buffer': b'first ' * 300},
                {'name': f'two-{NB_TAG}\u202egpj.exe', 'mimeType': 'application/octet-stream', 'buffer': b'MZ' * 60}]
    nb_in.set_input_files(files=nb_files)
    nb_cards = nb_a.locator('.feed-item', has_text=NB_TAG)
    check('files: two picked at once become two cards', bool(poll(lambda: nb_cards.count() == 2, 10)), f'{nb_cards.count()} cards')
    nb_offer = lambda t: nb_b.locator('.file-offer', has_text=f'{t}-{NB_TAG}')
    nb_tray = nb_a.locator('.composer .tray-item')
    check('files: both wait in the message box until they are sent', nb_tray.count() == 2 and nb_offer('one').count() + nb_offer('two').count() == 0, str(nb_tray.all_inner_texts()))
    nb_a.locator('.composer textarea').press('Enter')
    check('files: Enter sends what waits there, and nearby each one asks first',
          bool(poll(lambda: nb_offer('one').count() == 1 and nb_offer('two').count() == 1, 60)), nb_b.locator('.feed').inner_text()[-300:])
    nb_line = nb_a.locator('.send-file .sent-to').first
    check('files: the sender reads that it waits for a yes', bool(poll(lambda: 'accept' in nb_line.inner_text(), 10)), nb_line.inner_text())
    check('files: a name that would read backwards is shown as it is, on both sides',
          '\u202e' not in nb_offer('two').inner_text() and '\u202e' not in nb_cards.nth(1).inner_text(), ascii(nb_offer('two').inner_text()))
    nb_b.wait_for_timeout(1500)
    nb_got = nb_b.locator('.feed a[download]')
    check('files: nothing is taken before the yes', nb_got.count() == 0)
    nb_offer('two').locator('button', has_text='Decline').click()
    check('files: the sender hears of a no', bool(poll(lambda: nb_a.locator('.feed .sys', has_text='declined').count() == 1, 20)), nb_a.locator('.feed').inner_text()[-300:])
    nb_offer('one').locator('button', has_text='Accept').click()
    check('files: the accepted one arrives', bool(poll(lambda: nb_got.count() == 1, 60)) and nb_got.first.get_attribute('download') == f'one-{NB_TAG}.txt',
          nb_b.locator('.feed').inner_text()[-300:])
    check('files: both questions are gone once answered', nb_b.locator('.file-offer', has_text=NB_TAG).count() == 0)
    check('files: once sent, they leave the message box', nb_tray.count() == 0)
    nb_a.locator('.composer button.primary').click()
    nb_b.wait_for_timeout(2500)
    check('files: Send again does not send them twice', nb_b.locator('.file-offer', has_text=NB_TAG).count() == 0 and nb_got.count() == 1)
    # Twenty is what one pick may hold. All of them are offered, and all that are accepted come.
    nb_in.set_input_files(files=[{'name': f'many{i}-{NB_TAG}.txt', 'mimeType': 'text/plain', 'buffer': b'%d ' % i * 40000} for i in range(20)])
    poll(lambda: nb_a.locator('.feed-item .send-file', has_text='Only on this device').count() == 20, 20)
    nb_a.locator('.composer button.primary').click()
    nb_many = nb_b.locator('.file-offer', has_text='many')
    check('files: twenty sent at once are twenty offers', bool(poll(lambda: nb_many.count() == 20, 60)), f'{nb_many.count()} offers')
    for _ in range(40):
        if not nb_many.count():
            break
        nb_many.first.locator('button', has_text='Accept').click()
        nb_b.wait_for_timeout(250)
    check('files: and the twenty arrive', bool(poll(lambda: nb_got.count() == 21, 90)), f'{nb_got.count()} files, {nb_many.count()} offers left')
    nb_in.set_input_files(files=[{'name': f'gone-{NB_TAG}.txt', 'mimeType': 'text/plain', 'buffer': b'x' * 2000}])
    poll(lambda: nb_a.locator('.feed-item .send-file', has_text='Only on this device').count() == 1, 10)
    nb_a.locator('.composer button.primary').click()
    check('files: one more is offered', bool(poll(lambda: nb_offer('gone').count() == 1, 60)))
    nbctx_a.close()
    check('files: the question goes when the sender leaves', bool(poll(lambda: nb_offer('gone').count() == 0, 90)))
    nbctx_b.close()

    # --- the feed cap counts what it may remove ---
    # A room history longer than the cap is never trimmed; counted in, it left no room and
    # each new message was taken off as it was added.
    fc_ctx = browser.new_context()
    fc_pg = fc_ctx.new_page()
    fc_pg.goto(BASE)
    fc_pg.wait_for_selector('.composer', timeout=30000)
    check('the feed cap context drops the shared nearby tier', nearby_off(fc_pg))
    FC_FILL = """([n, log]) => { const to = document.querySelector('.feed-inner')
      for (let i = 0; i < n; i++) { const w = document.createElement('div'); w.className = 'feed-item'; const m = document.createElement('div'); m.className = 'msg'
        m.textContent = (log ? 'log ' : 'plain ') + i; if (log) m.dataset.logOrder = String(i); w.append(m); to.append(w) } }"""

    def fc_say(text):
        fc_pg.locator('.composer textarea').fill(text)
        fc_pg.locator('.composer textarea').press('Enter')
        fc_pg.wait_for_timeout(500)
        return fc_pg.evaluate("() => { const m = [...document.querySelectorAll('.feed .msg')].map(e => e.textContent); return { log: m.filter(t => t.startsWith('log ')).length, plain: m.filter(t => t.startsWith('plain ')).length, all: m.join('|') } }")

    fc_pg.evaluate(FC_FILL, [340, True])
    fc_n = fc_say('after a long history')
    check('feed cap: a new message stays under a room history longer than the cap', 'after a long history' in fc_n['all'] and fc_n['log'] == 340, f"log={fc_n['log']}")
    fc_pg.evaluate(FC_FILL, [340, False])
    fc_n = fc_say('after many lines')
    check('feed cap: older plain lines leave, the newest and the room history stay',
          'after many lines' in fc_n['all'] and fc_n['log'] == 340 and 280 <= fc_n['plain'] <= 300 and 'plain 339' in fc_n['all'] and 'plain 0|' not in fc_n['all'],
          f"log={fc_n['log']} plain={fc_n['plain']}")
    fc_ctx.close()

    # --- a double click on New random code leaves the device in the room it shows ---
    # A second switch issued while the first was still leaving joined its own room, and
    # the first then adopted that session under its own code, so the chip named a room the
    # device was not in and whoever used it never arrived. Both contexts leave nearby, so
    # the joiner can only be met through the code room.
    RC_START = 'x' + os.urandom(3).hex()
    rctx_a = browser.new_context()
    rctx_b = browser.new_context()
    rc_a = rctx_a.new_page()
    rc_a.goto(f'{BASE}/#/join/{RC_START}')
    rc_a.wait_for_selector('.composer', timeout=30000)
    check('the switching context drops the shared nearby tier', nearby_off(rc_a))
    rc_chip = lambda: rc_a.locator('button.code-chip').inner_text().strip().lower()
    poll(lambda: rc_chip() == RC_START, 20)
    rc_a.locator('.topbar button[data-tool="connect"]').click()
    rc_a.locator('.modal button', has_text='New random code').dblclick()
    rc_settled = poll(lambda: rc_chip() not in ('', RC_START) and rc_a.locator('.modal input.code-big').input_value().strip().lower() == rc_chip(), 20)
    rc_a.keyboard.press('Escape')
    rc_code = rc_chip()
    check('the chip settles on a new code', bool(rc_settled), rc_code)
    rc_b = rctx_b.new_page()
    rc_b.goto(f'{BASE}/#/join/{rc_code}')
    rc_b.wait_for_selector('.composer', timeout=30000)
    check('the joiner drops the shared nearby tier', nearby_off(rc_b))
    check('someone who uses the code the chip shows reaches the device',
          bool(poll(lambda: rc_a.evaluate(CODE_PEERS) >= 1, 150)), rc_a.locator('.sidebar').inner_text()[:200])
    rctx_a.close()
    rctx_b.close()

    # --- a paired device's history request is answered for paired devices ---
    # With sending to paired devices switched off, a paired device's request raises the
    # prompt, whose "Always" button turned on replay to code rooms instead: the device
    # that asked got nothing and every forwarded code started receiving the room's past.
    # The message is typed alone, so it waits in the outbox, and the page is reloaded,
    # which drops the outbox and keeps the stored transcript: the pair then first meets
    # the message through the replay being tested.
    HAS_HISTORY = """() => new Promise(res => {
      const r = indexedDB.open('wt-data')
      r.onupgradeneeded = () => r.result.createObjectStore('kv')
      r.onerror = () => res(false)
      r.onsuccess = () => {
        const db = r.result
        if (!db.objectStoreNames.contains('kv')) { db.close(); return res(false) }
        const q = db.transaction('kv', 'readonly').objectStore('kv').getAllKeys()
        q.onsuccess = () => { db.close(); res(q.result.map(String).some(k => k.startsWith('history:'))) }
        q.onerror = () => { db.close(); res(false) }
      }
    })"""
    HP_CODE = 'x' + os.urandom(3).hex()
    hctx_a = browser.new_context()
    hctx_b = browser.new_context()
    hp_a = hctx_a.new_page()
    hp_a.goto(f'{BASE}/#/join/{HP_CODE}')
    hp_a.wait_for_selector('.composer', timeout=30000)
    check('the history context drops the shared nearby tier', nearby_off(hp_a))
    hp_text = 'hist' + os.urandom(3).hex()
    hp_a.locator('.composer textarea').fill(hp_text)
    hp_a.locator('.composer textarea').press('Enter')
    hp_a.locator('.topbar button[data-tool="connect"]').click()
    hp_a.wait_for_selector('.modal input[readonly]', timeout=10000)
    hp_a.locator('.modal label', has_text='Send them to my own paired devices').locator('input').uncheck()
    hp_link = hp_a.locator('.modal input[readonly]').input_value()
    hp_a.keyboard.press('Escape')
    check('the typed message is stored', bool(poll(lambda: hp_a.evaluate(HAS_HISTORY), 10)))
    hp_a.reload()
    hp_a.wait_for_selector('.composer', timeout=30000)
    hp_b = hctx_b.new_page()
    hp_b.goto(hp_link)
    hp_b.wait_for_selector('.composer', timeout=30000)
    hp_ask = hp_a.locator('.sys', has_text='asked for the')
    check("a paired device's request raises the prompt", bool(poll(lambda: hp_ask.count() == 1, 150)),
          hp_a.locator('.feed').inner_text()[-160:])
    hp_always = hp_ask.locator('button', has_text='Always for my devices')
    check('its Always button is for paired devices',
          hp_always.count() == 1 and hp_ask.locator('button', has_text='Always in code rooms').count() == 0,
          ' | '.join(hp_ask.locator('button').all_inner_texts()) if hp_ask.count() else '')
    if hp_always.count() == 1:
        hp_always.click()
        check('the device that asked receives the earlier messages',
              bool(poll(lambda: hp_b.locator('.sys', has_text='Replayed 1 earlier message').count() == 1
                        and hp_text in (hp_b.locator('.feed-item', has_text='replayed from').first.text_content() or ''), 60)),
              f"A={hp_a.locator('.feed').inner_text()[-200:]!r} B={hp_b.locator('.feed').inner_text()[-300:]!r}")
        hp_a.locator('.topbar button[data-tool="connect"]').click()
        hp_a.wait_for_selector('.modal input[readonly]', timeout=10000)
        check('sending to paired devices is now on',
              hp_a.locator('.modal label', has_text='Send them to my own paired devices').locator('input').is_checked())
        check('and code-room replay is still off',
              not hp_a.locator('.modal label', has_text='Send them to people who join by code').locator('input').is_checked())
        hp_a.keyboard.press('Escape')
    hctx_a.close()
    hctx_b.close()

    # --- a peer's roster controls keep their setting across a re-render ---
    # Every roster event rebuilds the rows, and the volume slider was rebuilt at full while
    # the peer stayed turned down. The sender's rename is the roster event here. What their screen
    # plays has a mute and a volume of its own, in the roster and on the picture.
    RM_CODE = 'x' + os.urandom(3).hex()
    mctx_a = browser.new_context()
    mctx_a.add_init_script(FAKE_SCREEN + """{
      const picture = navigator.mediaDevices.getDisplayMedia
      navigator.mediaDevices.getDisplayMedia = async () => {
        const ac = new AudioContext(), osc = ac.createOscillator(), dst = ac.createMediaStreamDestination()
        osc.connect(dst); osc.start()
        return new MediaStream([...(await picture()).getTracks(), ...dst.stream.getTracks()])
      }
    }""")
    mctx_b = browser.new_context(viewport={'width': 1280, 'height': 860})
    mctx_b.add_init_script(COVER_OFF)
    rm_a, rm_b = mctx_a.new_page(), mctx_b.new_page()
    for _pg in (rm_a, rm_b):
        _pg.goto(f'{BASE}/#/join/{RM_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.locator('.topbar button[title*="devices & people"]').click()
        # A short name of its own: which of the generated ones fit on a line depends on the system's font.
        _pg.locator('.sidebar input[aria-label="This device name"]').fill('calm-fern-27')
        _pg.locator('.sidebar input[aria-label="This device name"]').press('Enter')
    # A wrap meant for the row with a volume slider once moved the buttons of every row to a
    # line of their own. Each row as [buttons beside the name, lines the name takes].
    RM_ROWS = ("() => [...document.querySelectorAll('.sidebar .peer')].filter(r => r.querySelector('.ctl button')).map(r => {"
               " const n = r.querySelector('.name'), a = n.getBoundingClientRect(), c = r.querySelector('.ctl').getBoundingClientRect();"
               " return [c.top < a.bottom && c.left >= a.right, Math.round(a.height / parseFloat(getComputedStyle(n).lineHeight))] })")
    poll(lambda: 'connected' in row_states(rm_b, '.sidebar .peer'), 150)
    rm_plain = rm_b.evaluate(RM_ROWS)
    check('a device row keeps its buttons beside a one-line name', bool(rm_plain) and all(r == [True, 1] for r in rm_plain), str(rm_plain))
    rm_a.locator('.composer .bar button[title^="Share your microphone"]').click()
    rm_vol = rm_b.locator('.sidebar .peer input[type=range][aria-label^="Volume: "]')
    check("the viewer's roster offers the sender's volume", bool(poll(lambda: rm_vol.count() == 1, 150)),
          rm_b.locator('.sidebar').inner_text()[:200])
    if rm_vol.count() == 1:
        rm_fit = rm_b.evaluate("() => { const r = document.querySelector('.sidebar .peer:has(input[type=range])'), n = r.querySelector('.name');"
                               " return [r.scrollWidth <= r.clientWidth, Math.round(n.getBoundingClientRect().height / parseFloat(getComputedStyle(n).lineHeight))] }")
        check('a row with a volume control fits, its name still on one line', rm_fit == [True, 1], str(rm_fit))
        rm_vrow = rm_b.evaluate(RM_ROWS)
        check('and its buttons stay beside the name', bool(rm_vrow) and all(r == [True, 1] for r in rm_vrow), str(rm_vrow))
        rm_b.evaluate("document.documentElement.style.fontSize = '20px'")
        rm_vrow = rm_b.evaluate(RM_ROWS)
        rm_b.evaluate("document.documentElement.style.fontSize = ''")
        check('with larger text too', bool(rm_vrow) and all(r[0] for r in rm_vrow), str(rm_vrow))
        rm_line = rm_b.evaluate("() => { const r = document.querySelector('.sidebar .peer:has(input[type=range])'), box = (q) => r.querySelector(q).getBoundingClientRect();"
                                " const [n, c, m, v, a] = [box('.name'), box('.ctl'), box('.sound svg'), box('.sound input'), box('.avatar')], w = box('.sound span');"
                                " return [Math.round(w.left - n.left), Math.round(c.right - v.right), m.top >= n.bottom, Math.round(v.width), Math.round(m.left + m.width / 2 - a.left - a.width / 2)] }")
        check('its sound is a line of its own: the mute under the avatar, what it is under the name, the slider as far as the buttons',
              abs(rm_line[0]) <= 2 and 0 <= rm_line[1] <= 8 and rm_line[2] and rm_line[3] >= 90 and abs(rm_line[4]) <= 2, str(rm_line))
        rm_vol.fill('0.3')
        rm_b.locator('.sidebar .peer button[title^="Mute "]').click()
        rm_new = 'rn' + os.urandom(3).hex()
        rm_a.locator('.sidebar input[aria-label="This device name"]').fill(rm_new)
        rm_a.locator('.sidebar input[aria-label="This device name"]').press('Enter')
        check("the sender's rename rebuilds the viewer's roster",
              bool(poll(lambda: rm_b.locator('.sidebar .peer', has_text=rm_new).count() == 1, 30)))
        rm_row = rm_b.locator('.sidebar .peer', has_text=rm_new)
        check('the rebuilt volume slider still shows the lowered volume',
              rm_row.locator('input[type=range]').input_value() == '0.3'
              and rm_b.evaluate("() => [...document.querySelectorAll('audio')].every(a => Math.abs(a.volume - 0.3) < 1e-6)"),
              rm_row.locator('input[type=range]').input_value() if rm_row.count() else '')
        check('and the rebuilt mute button still offers to unmute',
              rm_row.locator('button[title^="Unmute "]').count() == 1)
        # The voice is at 0.3 and muted. Now a screen that plays something.
        rm_a.locator('.topbar button.screen-share').click()
        rm_line = lambda kind: rm_b.locator('.sidebar .peer .sound', has=rm_b.locator(f'input[aria-label$="{kind}"]'))
        rm_has = lambda: rm_b.evaluate("() => ['audio', '.stage-tile video'].map(q => { const m = document.querySelector(q); return m && [m.volume, m.muted] })")
        check("their screen's sound comes on a line of its own, at full and not muted",
              bool(poll(lambda: rm_line('screen').count() == 1, 150)) and rm_b.locator('.sidebar .peer .sound > span').all_inner_texts() == ['Voice', 'Screen']
              and rm_has() == [[0.3, True], [1, False]], str((rm_b.locator('.sidebar .peer .sound').all_inner_texts(), rm_has())))
        rm_line('screen').locator('input').fill('0.2')
        rm_tile = rm_b.locator('.stage-tile.kind-screen')
        check('turning the screen down leaves the voice, and shows on the picture', rm_has() == [[0.3, True], [0.2, False]] and rm_tile.locator('.tile-volume input').input_value() == '0.2',
              str((rm_has(), rm_tile.locator('.tile-volume input').input_value())))
        rm_line('mic').locator('button').click()
        check('the voice is heard again by itself', rm_has() == [[0.3, False], [0.2, False]], str(rm_has()))
        rm_line('screen').locator('button').click()
        rm_was = rm_has()
        rm_tile.hover()
        rm_tile.locator('.tile-volume input').fill('0.6')
        check('muted in the list, the screen is heard once its slider on the picture moves', rm_was == [[0.3, False], [0.2, True]] and rm_has() == [[0.3, False], [0.6, False]]
              and bool(poll(lambda: rm_line('screen').locator('input').input_value() == '0.6' and rm_line('screen').locator('button[title^="Mute "]').count() == 1, 5)), str((rm_was, rm_has())))
        rm_fits = rm_tile.evaluate("t => { const a = t.getBoundingClientRect(), b = t.querySelector('.tile-volume').getBoundingClientRect(), m = t.querySelector('.tile-mute').getBoundingClientRect();"
                                   " return [b.left >= a.left, b.right <= m.left, Math.abs(b.height - m.height) < 1, b.width > 80] }")
        check('the slider on the picture is beside its mute, as high', rm_fits == [True] * 4, str(rm_fits))
        rm_a.locator('.topbar button.screen-share').click()
        check('a screen that ends takes its line along', bool(poll(lambda: rm_line('screen').count() == 0, 30)) and rm_line('mic').count() == 1)
        rm_a.locator('.topbar button.screen-share').click()
        check('shared again, it is as loud as it was left', bool(poll(lambda: rm_line('screen').count() == 1, 60)) and rm_has() == [[0.3, False], [0.6, False]], str(rm_has()))
        rm_b.reload()
        rm_b.wait_for_selector('.composer', timeout=30000)
        check('and so are both after a reload', bool(poll(lambda: [m and m[0] for m in rm_has()] == [0.3, 0.6], 150)), str(rm_has()))
    mctx_a.close()
    mctx_b.close()

    # --- a coffee is asked for once a stream ends: one that somebody got for a minute, and only in English ---
    CF_CODE = 'x' + os.urandom(3).hex()
    cf_pages = []
    for _loc in ('en-US', 'pt-BR'):
        _cx = browser.new_context(locale=_loc, permissions=['microphone'])
        _cx.add_init_script(FAKE_SCREEN)
        _cx.add_init_script('{ const now = Date.now.bind(Date); window.__later = 0; Date.now = () => now() + window.__later }')
        cf_pages.append(_cx.new_page())
        cf_pages[-1].goto(f'{BASE}/#/join/{CF_CODE}')
        cf_pages[-1].wait_for_selector('.composer', timeout=30000)
    cf_a, cf_b = cf_pages

    def cf_share(pg):
        pg.locator('.topbar button.screen-share').click()
        return poll(lambda: pg.locator('.tile-audience').count() == 1 and pg.locator('.tile-audience').inner_text().strip() == '1', 30)

    def cf_stop(pg, later):
        pg.evaluate("(ms) => { window.__later = ms; document.querySelector('.topbar button.screen-share').click(); window.__later = 0 }", later)

    def cf_asked(pg, secs=5):
        return bool(poll(lambda: pg.locator('.toast.coffee').count() == 1, secs))
    cf_met = poll(lambda: all('Secure channel' in feed_text(cf_a) and q.locator('.peer').count() >= 1 for q in cf_pages), 150)
    cf_got = [bool(cf_share(cf_a))]
    cf_stop(cf_a, 0)
    cf_try = cf_asked(cf_a)
    check('coffee: a share of a few seconds asks nothing', bool(cf_met) and cf_got == [True] and not cf_try, str((bool(cf_met), cf_got, cf_try)))
    cf_got = [bool(cf_share(cf_b))]
    cf_stop(cf_b, 61_000)
    cf_other = cf_asked(cf_b)
    check('coffee: a browser in another language is not asked', cf_got == [True] and not cf_other, str((cf_got, cf_other)))
    cf_got = [bool(cf_share(cf_a))]
    cf_a.locator('.composer .bar button[title^="Share your microphone"]').click()
    poll(lambda: cf_a.locator('.composer .bar button.live-toggle:visible').count() == 1, 10)
    cf_stop(cf_a, 61_000)
    cf_call = cf_asked(cf_a)
    cf_a.locator('.composer .bar button[title="Stop sharing cam/mic/screen"]').click()
    cf_after = cf_asked(cf_a, 8)
    check('coffee: after a stream somebody got it is asked for, once the microphone is off too', cf_got == [True] and not cf_call and cf_after, str((cf_got, cf_call, cf_after)))
    cf_got = [bool(cf_share(cf_a))]
    cf_under = poll(lambda: cf_a.locator('.toast.coffee').count() == 0, 6)
    cf_stop(cf_a, 0)
    cf_back = cf_asked(cf_a, 6)
    check('coffee: it gives way to the next share, and is back after it', cf_got == [True] and bool(cf_under) and cf_back, str((cf_got, bool(cf_under), cf_back)))
    cf_a.locator('.toast.coffee button', has_text='No, thanks').click()
    cf_got = [bool(cf_share(cf_a))]
    cf_stop(cf_a, 61_000)
    cf_again = cf_asked(cf_a)
    check('coffee: and never again after the next one', cf_got == [True] and not cf_again, str((cf_got, cf_again)))
    for _pg in cf_pages:
        _pg.context.close()

    # --- who got it: a sent message, a live tile, and Disconnect with its way back ---
    # People took a message or a pasted image for one everyone got; each now says which
    # devices it reached, and an own tile which devices it goes to. A disconnected device
    # stays listed with a Connect button, also after Find everyone again rejoins every room.
    RV_CODE = 'x' + os.urandom(3).hex()
    rvctx_a, rvctx_b = browser.new_context(), browser.new_context()
    rv_a, rv_b = rvctx_a.new_page(), rvctx_b.new_page()
    rv_names = {}
    for _tag, _pg in (('a', rv_a), ('b', rv_b)):
        _pg.goto(f'{BASE}/#/join/{RV_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.locator('.topbar button[title*="devices & people"]').click()
        rv_names[_tag] = f'rv{_tag}' + os.urandom(3).hex()
        _pg.locator('.sidebar input[aria-label="This device name"]').fill(rv_names[_tag])
        _pg.locator('.sidebar input[aria-label="This device name"]').press('Enter')
    rv_row = rv_b.locator('.sidebar .peer', has_text=rv_names['a'])
    rv_ok = bool(poll(lambda: rv_row.count() == 1 and rv_a.locator('.sidebar .peer', has_text=rv_names['b']).count() == 1
                      and 'connected' in (rv_a.locator('.topbar .badge').inner_text() or ''), 150))
    check('who got it: two devices in one room list each other by name', rv_ok, rv_b.locator('.sidebar').inner_text()[:200])
    if rv_ok:
        rv_msg = 'rv hello ' + os.urandom(3).hex()
        rv_a.locator('.composer textarea').fill(rv_msg)
        rv_a.locator('.composer textarea').press('Enter')
        rv_line = rv_a.locator('.msg.me', has_text=rv_msg).locator('.sent-to')
        check('who got it: the sender sees the message went to the other device, by name',
              bool(poll(lambda: rv_line.count() == 1 and rv_line.inner_text() == f'Sent to {rv_names["b"]}', 30)),
              rv_line.inner_text() if rv_line.count() else 'no delivery line')
        check('who got it: and that device really has it', bool(poll(lambda: rv_msg in feed_text(rv_b), 30)))
        rv_a.locator('.composer .bar button[title^="Share your camera"]').click()
        rv_aud = rv_a.locator('.tile-audience')
        check('who got it: an own camera tile shows how many devices it goes to, and which',
              bool(poll(lambda: rv_aud.count() == 1 and rv_aud.inner_text().strip() == '1'
                        and (rv_aud.get_attribute('title') or '').startswith(f'Goes to {rv_names["b"]}.'), 60)),
              f'{rv_aud.count()} badges; {rv_aud.first.get_attribute("title") if rv_aud.count() else ""!r}')
        rv_tile = rv_b.locator('.stage-tile')
        rv_cut = rv_b.locator('.pgroup.cut .peer', has_text=rv_names['a'])
        bool(poll(lambda: rv_tile.count() == 1, 60))
        rv_row.locator('button.cut').click()
        check('disconnect: one press, and the device is listed among the disconnected',
              bool(poll(lambda: rv_cut.count() == 1 and rv_row.count() == 1, 10)) and rv_tile.count() == 0, rv_b.locator('.sidebar').inner_text()[:300])
        check('disconnect: the other device knows, and its camera goes to nobody',
              bool(poll(lambda: rv_a.locator('.pgroup.cut .peer', has_text=rv_names['b']).count() == 1 and rv_aud.inner_text().strip() == '0', 20)),
              rv_a.locator('.sidebar').inner_text()[:300])
        rv_refresh = rv_b.locator('.sidebar button.refresh-rooms')
        check('disconnect: the people panel has a Find everyone again button',
              rv_refresh.count() == 1 and (rv_refresh.get_attribute('title') or '').startswith('Find everyone again'))
        rv_refresh.click()
        poll(lambda: rv_row.count() == 0, 10)
        check('disconnect: finding everyone again finds it, still disconnected',
              bool(poll(lambda: rv_cut.count() == 1, 150)) and rv_tile.count() == 0, rv_b.locator('.sidebar').inner_text()[:300])
        rv_cut.locator('button.connect').click()
        check('disconnect: Connect brings the device and its camera back',
              bool(poll(lambda: rv_cut.count() == 0 and rv_row.count() == 1 and rv_tile.count() == 1, 60)), rv_b.locator('.sidebar').inner_text()[:300])
        rv_msg2 = 'rv again ' + os.urandom(3).hex()
        rv_a.locator('.composer textarea').fill(rv_msg2)
        rv_a.locator('.composer textarea').press('Enter')
        check('disconnect: and messages reach it again', bool(poll(lambda: rv_msg2 in feed_text(rv_b), 60)))
    rvctx_a.close()
    rvctx_b.close()

    # --- an answered history prompt leaves nothing behind in the feed ---
    # Answering removed the prompt's card but not the feed item around it, which kept a
    # gap and a focusable "Remove from feed" control with nothing left to remove. Both
    # answers that take the prompt away are driven, since they remove it by two paths. The
    # message is typed alone, so it goes only to the peers of this block's own room.
    EMPTY_ITEMS = ("() => [...document.querySelectorAll('.feed-item')]"
                   ".filter(w => [...w.children].every(c => c.matches('button.del'))).length")
    HQ_CODE = 'x' + os.urandom(3).hex()
    qctx_a = browser.new_context()
    hq_a = qctx_a.new_page()
    hq_a.goto(f'{BASE}/#/join/{HQ_CODE}')
    hq_a.wait_for_selector('.composer', timeout=30000)
    check('the prompting context drops the shared nearby tier', nearby_off(hq_a))
    hq_a.locator('.composer textarea').fill('prm' + os.urandom(3).hex())
    hq_a.locator('.composer textarea').press('Enter')
    hq_ask = hq_a.locator('.sys', has_text='asked for the')
    for hq_answer in ('No', 'Always in code rooms'):
        hq_ctx = browser.new_context()
        hq_peer = hq_ctx.new_page()
        hq_peer.goto(f'{BASE}/#/join/{HQ_CODE}')
        hq_peer.wait_for_selector('.composer', timeout=30000)
        hq_up = poll(lambda: hq_ask.count() == 1, 150)
        check(f'a joiner raises the history prompt ({hq_answer})', bool(hq_up), hq_a.locator('.feed').inner_text()[-160:])
        if hq_up:
            if hq_answer == 'No':
                _hq_cp = hq_a.locator('.feed-item', has=hq_ask).locator('button.copy')
                check('a status line that asks something has no copy control over its answers',
                      _hq_cp.count() == 1 and _hq_cp.evaluate('b => getComputedStyle(b).display') == 'none')
                # ...and no answer sits under its delete control, wherever the line wraps.
                _hq_over = hq_a.locator('.feed-item', has=hq_ask).evaluate('''(w) => {
                    const d = w.querySelector(':scope > button.del').getBoundingClientRect()
                    return [...w.querySelectorAll('.sys button')].filter((b) => {
                      const r = b.getBoundingClientRect()
                      return r.right > d.left && r.left < d.right && r.bottom > d.top && r.top < d.bottom
                    }).map((b) => b.textContent) }''')
                check('a status line that asks something keeps its answers clear of delete', not _hq_over, str(_hq_over))
            hq_ask.locator('button', has_text=hq_answer).click()
            check(f'answering {hq_answer} takes the prompt away', bool(poll(lambda: hq_ask.count() == 0, 5)))
            check(f'and leaves no empty feed item behind ({hq_answer})', hq_a.evaluate(EMPTY_ITEMS) == 0,
                  '%d empty' % hq_a.evaluate(EMPTY_ITEMS))
        hq_ctx.close()
    qctx_a.close()

    # --- the tool launcher fits a short viewport ---
    # On a landscape phone the grid is taller than the room above the composer's "/", and
    # it neither clamped nor scrolled, so the first rows sat above the screen edge. Each end
    # of the list has to be reachable by scrolling the panel and open its tool.
    lctx = browser.new_context(viewport={'width': 740, 'height': 360})
    lp = lctx.new_page()
    lp.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    lp.wait_for_selector('.composer', timeout=30000)
    lp.locator('.composer .bar button[title^="Tools (hover"]').hover()
    lp.wait_for_selector('.menu.tool-grid', timeout=5000)
    lp.locator('.menu.tool-grid .tool-more').click()
    l_box = lp.locator('.menu.tool-grid').bounding_box()
    check('the launcher stays inside a 360px-tall viewport',
          l_box['y'] >= 0 and l_box['y'] + l_box['height'] <= 360, str(l_box))
    # Tools only: Share screen and Connect lead the list and open no card.
    l_tools = lp.locator('.menu.tool-grid button.tool-open[draggable="true"]')
    l_seen = {}
    for l_end, l_btn in (('last', l_tools.last), ('first', l_tools.first)):
        l_btn.scroll_into_view_if_needed()
        b = l_btn.bounding_box()
        l_seen[l_end] = b['y'] >= 0 and b['y'] + b['height'] <= 360
        check(f'the {l_end} tool can be scrolled onto the screen', l_seen[l_end], str(b))
    if l_seen['first']:
        l_cards = lp.locator('.feed details.card').count()
        l_tools.first.click()
        check('and pressing it opens the tool', bool(poll(lambda: lp.locator('.menu.tool-grid').count() == 0
                                                          and lp.locator('.feed details.card').count() > l_cards, 10)))
    lctx.close()

    # --- touch: the per-card delete control, driven by real taps ---
    # Every assertion above drives a desktop viewport with a mouse, so a control that does
    # nothing on a phone passes them all. Revealing it wherever there is no hover is the
    # other failure: that puts a trash icon on every card at once. Both the quiet state and
    # the working gesture are asserted, since either alone is a regression. 344px is a
    # foldable cover screen.
    # Placed after the peer harness and closed immediately, because a live context on this
    # public IP is a nearby peer to every other one.
    tctx = browser.new_context(viewport={'width': 344, 'height': 882}, has_touch=True,
                               is_mobile=True, device_scale_factor=3)
    tp = tctx.new_page()
    terrs = []
    tp.on('pageerror', lambda e: terrs.append(str(e)))
    tp.goto(BASE)
    tp.wait_for_selector('.composer', timeout=30000)
    tmm = tp.evaluate("() => ({hover: matchMedia('(hover: none)').matches,"
                      " coarse: matchMedia('(pointer: coarse)').matches})")
    check('touch context really reports no hover and a coarse pointer',
          tmm['hover'] and tmm['coarse'], str(tmm))
    for _msg in ('touch delete one', 'touch delete two', 'touch delete three'):
        tp.locator('.composer textarea').fill(_msg)
        tp.locator('.composer textarea').press('Enter')
        tp.wait_for_timeout(250)
    # Cards are addressed by their text, never by position: a nearby peer's cards land in
    # this feed too, and one arriving mid-block moved `.last` off the card under test.
    MINE = tp.locator('.feed-item', has_text='touch delete')
    _tn = MINE.count()
    check('touch: the feed has items to delete', _tn >= 3, f'{_tn} items')
    # Both directions are asserted on computed opacity, never on the node existing: the
    # control is in the DOM either way, so presence cannot tell them apart.
    _vis = tp.evaluate("""() => [...document.querySelectorAll('.feed-item > button.del')]
        .filter(d => parseFloat(getComputedStyle(d).opacity) > 0.05).length""")
    check('touch: no card wears a delete control until it is asked for',
          _vis == 0, f'{_vis} of {_tn} showing one')
    # ...and it still has to work. Tapping the card reveals its controls without arming
    # delete: copy sits beside it, and a tap aimed at copy must not remove the card.
    _hidden_hit = tp.evaluate("""() => [...document.querySelectorAll('.feed-item:not(.revealed) > button.copy')]
        .filter(b => getComputedStyle(b).pointerEvents !== 'none').length""")
    check('touch: a hidden copy or delete control takes no tap',
          _hidden_hit == 0, f'{_hidden_hit} hidden controls hit-testable')
    tcard = tp.locator('.feed-item', has_text='touch delete three')
    tcard.tap(position={'x': 40, 'y': 8})
    tp.wait_for_timeout(250)
    tdel = tcard.locator('button.del')
    _op = tdel.evaluate('d => getComputedStyle(d).opacity') if tdel.count() else 'absent'
    check('touch: tapping a card reveals that card\'s control',
          _op != 'absent' and float(_op) > 0.9, f'opacity={_op}')
    check('touch: exactly one card is revealed at a time',
          tp.locator('.feed-item.revealed').count() == 1,
          f'{tp.locator(".feed-item.revealed").count()} revealed')
    check('touch: the revealing tap does not arm delete',
          'armed' not in (tdel.get_attribute('class') or '')
          and tdel.get_attribute('aria-pressed') == 'false',
          f'class={tdel.get_attribute("class")!r} pressed={tdel.get_attribute("aria-pressed")!r}')
    _tbefore = MINE.count()
    tdel.tap()
    tp.wait_for_timeout(150)
    check('touch: the first tap on delete arms it, announced and not only coloured',
          'armed' in (tdel.get_attribute('class') or '')
          and tdel.get_attribute('aria-pressed') == 'true' and MINE.count() == _tbefore,
          f'class={tdel.get_attribute("class")!r} pressed={tdel.get_attribute("aria-pressed")!r} items={MINE.count()}')
    tdel.tap()
    check('touch: the second tap on delete removes the card',
          bool(poll(lambda: MINE.count() == _tbefore - 1 and tcard.count() == 0, 3)),
          f'{MINE.count()} items, was {_tbefore}')
    # A tap that lands anywhere else has to put it away, or the quiet state only holds
    # until the first accidental tap and the icons come back one card at a time.
    MINE.first.tap(position={'x': 40, 'y': 8})
    tp.wait_for_timeout(200)
    check('touch: a card is revealed before the dismissing tap',
          tp.locator('.feed-item.revealed').count() == 1)
    tp.locator('.composer textarea').tap()
    tp.wait_for_timeout(250)
    check('touch: a tap outside puts the control away again',
          tp.locator('.feed-item.revealed').count() == 0,
          f'{tp.locator(".feed-item.revealed").count()} still revealed')
    # The devices & people drawer is the one topbar control with no second entry point, so
    # it has to survive the shedding order down to a foldable cover screen. The room link
    # sheds ahead of it because the address bar already carries the same invite.
    _rt = tp.locator('.topbar button.roster-toggle')
    check('touch: the devices & people button is on the bar at 344px',
          _rt.count() == 1 and _rt.is_visible(), f'count={_rt.count()}')
    _rt.tap()
    tp.wait_for_timeout(400)
    check('touch: it opens the drawer', tp.locator('.sidebar.open').count() == 1)
    # A flex row shrinks its children before it overflows, so "no overflow" alone passes
    # while a glyph is clipped inside its own button.
    for _w in (320, 344, 360, 380, 390):
        tp.set_viewport_size({'width': _w, 'height': 882})
        tp.wait_for_timeout(250)
        _bar = tp.evaluate("""() => { const t = document.querySelector('.topbar');
            const box = t.getBoundingClientRect();
            const kids = [...t.children].filter(k => getComputedStyle(k).display !== 'none');
            const rb = t.querySelector('button.roster-toggle');
            const pins = [...t.querySelectorAll('button.tool-pin:not([data-tool="connect"]), button.screen-share')];
            const cn = t.querySelector('button.tool-pin[data-tool="connect"]');
            return { over: t.scrollWidth - t.clientWidth,
                     clipped: kids.filter(k => k.scrollWidth > k.clientWidth + 1).map(k => k.className),
                     outside: kids.filter(k => k.getBoundingClientRect().right > box.right + 0.5).map(k => k.className),
                     roster: !!rb && getComputedStyle(rb).display !== 'none',
                     connect: !!cn && getComputedStyle(cn).display !== 'none',
                     pins: pins.length,
                     pinsShown: pins.filter(b => getComputedStyle(b).display !== 'none').length } }""")
        check(f'touch: topbar at {_w}px fits with nothing clipped or pushed off',
              _bar['over'] <= 0 and not _bar['clipped'] and not _bar['outside'],
              f"overflow={_bar['over']} clipped={_bar['clipped']} outside={_bar['outside']}")
        check(f'touch: the drawer toggle survives at {_w}px', _bar['roster'])
        check(f'touch: the Connect pin survives at {_w}px', _bar['connect'], str(_bar))
        # The fit above only means something while a text button is in the bar's DOM: the
        # screen button is built wherever getDisplayMedia exists, headless included, so it
        # is there and has to be shed, not absent.
        check(f'touch: the screen button is in the bar at {_w}px', _bar['pins'] >= 1, str(_bar))
        check(f'touch: pinned tools and the screen button are shed at {_w}px', _bar['pinsShown'] == 0, str(_bar))
    check('touch: no page error on the touch path', not terrs, ' | '.join(terrs)[:200])
    tctx.close()

    # --- pinned tools: launcher toggle, topbar button, persistence, the empty default ---
    # Its own context because the default is only observable on a profile that has never
    # written 'tool-pins'. Closed immediately: a live context on this public IP is a
    # nearby peer to every other one.
    pctx = browser.new_context(viewport={'width': 1280, 'height': 800})
    pp = pctx.new_page()
    perrs = []
    pp.on('pageerror', lambda e: perrs.append(str(e)))
    pp.goto(BASE)
    pp.wait_for_selector('.composer', timeout=30000)
    pp.wait_for_timeout(1200)

    def pin_ids():
        # Connect is seeded too and has its own checks below; these follow the rest.
        return pp.eval_on_selector_all('.topbar button.tool-pin:not([data-tool="connect"])',
                                       'els => els.map(e => e.dataset.tool)')

    def pin_toggle(name):
        # The pin control of one launcher item, addressed by the tool's visible name.
        return pp.locator('.menu.tool-grid .tool-item',
                          has=pp.locator('button.tool-open', has_text=name)).locator('button.pin-toggle')

    def open_launcher():
        pp.locator('.topbar button', has_text='Tools').hover()
        pp.wait_for_selector('.menu.tool-grid', timeout=3000)

    av_id = tool_id_for('studio')
    check('pin: a profile that never wrote the key starts with Share screen pinned and nothing else',
          pin_ids() == ['screen'], str(pin_ids()))
    open_launcher()
    # Share screen is a launcher entry like the tools: listed, pinned, and unpinnable.
    check('pin: the launcher lists Share screen as a pinned entry',
          pin_toggle('Share screen').count() == 1 and pin_toggle('Share screen').get_attribute('aria-pressed') == 'true',
          '%d entries' % pin_toggle('Share screen').count())
    pin_toggle('Share screen').click()
    pp.wait_for_timeout(400)
    check('pin: Share screen comes off the bar when unpinned', pin_ids() == [], str(pin_ids()))
    check('pin: Studio waits behind Show more tools', pin_toggle('Studio').count() == 0)
    pp.locator('.menu.tool-grid .tool-more').click()
    pin_toggle('Studio').click()
    pp.wait_for_timeout(500)
    pp.locator('.menu.tool-grid .tool-more').click()
    pp.keyboard.press('Escape')
    pp.wait_for_timeout(300)
    check('pin: pinning Studio from the launcher puts it on the bar', pin_ids() == [av_id], str(pin_ids()))
    sp = pp.locator('.topbar button.tool-pin[data-tool="%s"]' % av_id)
    check("pin: the button carries the tool's registered name and a title",
          sp.inner_text() == 'Studio' and 'screen' in (sp.get_attribute('title') or ''),
          '%r title=%r' % (sp.inner_text(), sp.get_attribute('title')))
    sp.click()
    try:
        pp.locator('details.card').last.locator('button', has_text='Publish camera').wait_for(timeout=10000)
    except Exception:
        pass
    check('pin: clicking the topbar button opens that tool',
          pp.locator('details.card').last.locator('button', has_text='Publish camera').count() == 1,
          pp.locator('details.card').last.inner_text()[:120])

    # Pinning a second tool has to reach the bar on the spot, not on the next load.
    open_launcher()
    check('pin: a tool for particular work is not listed before it is asked for', pin_toggle('Base64').count() == 0)
    pp.keyboard.press('Escape')
    pp.locator('.composer textarea').fill('/base')
    pp.wait_for_selector('.menu.tool-grid', timeout=3000)
    check('pin: typing its name after "/" finds it', pin_toggle('Base64').count() == 1 and pp.locator('.menu.tool-grid .tool-more').count() == 0)
    check('pin: an unpinned tool offers to be pinned',
          pin_toggle('Base64').get_attribute('title') == 'Put Base64 on the topbar'
          and pin_toggle('Base64').get_attribute('aria-label') == 'Pin Base64'
          and pin_toggle('Base64').get_attribute('aria-pressed') == 'false'
          and pin_toggle('Base64').inner_text().strip() == '' and pin_toggle('Base64').locator('svg.ico').count() == 1,
          '%r' % pin_toggle('Base64').get_attribute('title'))
    pin_toggle('Base64').click()
    pp.wait_for_timeout(500)
    check('pin: pinning from the launcher adds the button with no reload',
          pin_ids() == [av_id, 'base64'], str(pin_ids()))
    check('pin: the launcher item flips to the pinned state',
          pin_toggle('Base64').get_attribute('title') == 'Take Base64 off the topbar'
          and pin_toggle('Base64').get_attribute('aria-pressed') == 'true'
          and pin_toggle('Base64').locator('svg.ico.filled').count() == 1,
          '%r' % pin_toggle('Base64').get_attribute('title'))
    check('pin: and keeps the focus', pp.evaluate("document.activeElement.getAttribute('aria-label')") == 'Pin Base64')
    pp.keyboard.press('Escape')
    pp.wait_for_timeout(300)
    pp.locator('.topbar button.tool-pin[data-tool="base64"]').click()
    pp.wait_for_timeout(800)
    check('pin: the newly pinned button opens its own tool',
          pp.locator('details.card summary', has_text='Base64').count() >= 1)

    pp.reload()
    pp.wait_for_selector('.composer', timeout=30000)
    pp.wait_for_timeout(1200)
    check('pin: both pins survive a reload', pin_ids() == [av_id, 'base64'], str(pin_ids()))

    open_launcher()
    check('pin: while pinned it is listed, and it alone of those', pin_toggle('Base64').count() == 1 and pin_toggle('Hash').count() == 0)
    pin_toggle('Base64').click()
    pp.wait_for_timeout(500)
    check('pin: unpinning takes the button off the bar', pin_ids() == [av_id], str(pin_ids()))
    check('pin: and leaves its row where it was until the list is opened again', pin_toggle('Base64').count() == 1)
    pin_toggle('Studio').click()
    pp.wait_for_timeout(500)
    check('pin: the last pin comes off like any other', pin_ids() == [], str(pin_ids()))
    pp.keyboard.press('Escape')
    pp.reload()
    pp.wait_for_selector('.composer', timeout=30000)
    pp.wait_for_timeout(1200)
    check('pin: an unpinned tool stays unpinned across a reload', pin_ids() == [], str(pin_ids()))
    check('pin: Studio does not come back once unpinned',
          pp.locator('.topbar button.tool-pin[data-tool="%s"]' % av_id).count() == 0)
    # The seed is offered once. An unpinned Share screen must not be put back by the next
    # load, or unpinning it would only last until a reload.
    check('pin: an unpinned Share screen stays off the bar across reloads',
          pp.locator('.topbar button.screen-share').count() == 0)
    open_launcher()
    pin_toggle('Share screen').click()
    pp.wait_for_timeout(400)
    check('pin: Share screen can be pinned back', pin_ids() == ['screen'], str(pin_ids()))
    # A profile that saved its pins before Share screen existed gets it once. Simulated by
    # unpinning it and deleting the record of seeds already offered.
    pin_toggle('Share screen').click()
    pp.wait_for_timeout(400)
    pp.keyboard.press('Escape')
    pp.evaluate("""() => new Promise((res, rej) => {
      const r = indexedDB.open('wt-data')
      r.onerror = () => rej(r.error)
      r.onsuccess = () => { const tx = r.result.transaction('kv', 'readwrite')
        tx.objectStore('kv').delete('pin-seeds'); tx.oncomplete = () => { r.result.close(); res() } }
    })""")
    pp.reload()
    pp.wait_for_selector('.composer', timeout=30000)
    check('pin: saved pins from before the seed get Share screen once',
          bool(poll(lambda: pin_ids() == ['screen'], 5)), str(pin_ids()))
    # The launcher entry itself shares, with no card in between.
    pp.add_init_script(FAKE_SCREEN)
    pp.reload()
    pp.wait_for_selector('.composer', timeout=30000)
    open_launcher()
    pp.locator('.menu.tool-grid button.tool-open[data-tool="screen"]').click()
    check('pin: the launcher entry shares the screen in one press',
          bool(poll(lambda: pp.locator('.tiles .stage-tile.kind-screen').count() == 1, 10)))
    open_launcher()
    check('pin: the launcher entry reads Stop sharing while the screen is shared',
          'Stop sharing' in pp.locator('.menu.tool-grid button.tool-open[data-tool="screen"]').inner_text())
    pp.locator('.menu.tool-grid button.tool-open[data-tool="screen"]').click()
    check('pin: and one more press stops it',
          bool(poll(lambda: pp.locator('.tiles .stage-tile').count() == 0, 10)))
    check('pin: no page error on the pin path', not perrs, ' | '.join(perrs)[:200])
    pctx.close()

    # --- pins and launcher order saved under a tool's former id (FORMER_IDS, shell/registry.ts) ---
    # Both are stored by tool id, and profiles saved them before a tool was renamed or merged.
    # Each such entry reaches the tool under its current id, once. Seeded by sealing the items
    # with the profile's own device key, as setItem does.
    former = re.findall(r"'([a-z0-9-]+)': '([a-z0-9-]+)'", re.search(r'FORMER_IDS\b[^=]*=\s*\{([^}]*)\}', repo_text('src', 'shell', 'registry.ts')).group(1))
    check('former ids: FORMER_IDS parses, and every id it leads to is a registered tool',
          bool(former) and all(new in tool_ids() and old not in tool_ids() for old, new in former), str(former))
    SEAL_DEVICE = r"""async (items) => {
      const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
      const keys = await open('wt-keys')
      const key = await new Promise((res, rej) => {
        const q = keys.transaction('kv').objectStore('kv').get('wrap-key:v1')
        q.onsuccess = () => res(q.result)
        q.onerror = () => rej(q.error)
      })
      keys.close()
      if (!key) return false
      const sealed = []
      for (const [k, v] of items) {
        const iv = crypto.getRandomValues(new Uint8Array(12))
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(v))))
        sealed.push([k, { iv, ct }])
      }
      const data = await open('wt-data')
      await new Promise((res, rej) => {
        const tx = data.transaction('kv', 'readwrite')
        for (const [k, blob] of sealed) tx.objectStore('kv').put(blob, k)
        tx.oncomplete = () => res()
        tx.onerror = () => rej(tx.error)
      })
      data.close()
      return true
    }"""
    ENTRIES = ('screen', 'connect', 'offline')  # launcher entries that are not tools
    fctx = browser.new_context(viewport={'width': 1280, 'height': 800})
    fp = fctx.new_page()
    ferrs = []
    fp.on('pageerror', lambda e: ferrs.append(str(e)))
    fp.goto(BASE)
    fp.wait_for_selector('.composer', timeout=30000)
    fp.wait_for_timeout(1200)
    # Pins: every former id, then the last one's current id again, then a tool never renamed.
    # The launcher order: every former id, then that same tool.
    olds, news = [o for o, _ in former], [n for _, n in former]
    sealed = fp.evaluate(SEAL_DEVICE, [['tool-pins', olds + news[-1:] + ['base64']], ['tool-order', olds + ['base64']]])
    fp.reload()
    fp.wait_for_selector('.composer', timeout=30000)
    fp.wait_for_timeout(1200)

    def former_pins():
        return [t for t in fp.eval_on_selector_all('.topbar button.tool-pin[data-tool]', 'els => els.map(e => e.dataset.tool)') if t not in ENTRIES]

    check('former ids: pins saved under former ids are on the bar under the current ids, each once, in saved order',
          sealed and former_pins() == news + ['base64'], f'{sealed} {former_pins()}')
    fp.locator('.topbar button', has_text='Tools').hover()
    fp.wait_for_selector('.menu.tool-grid', timeout=3000)
    listed = [t for t in fp.eval_on_selector_all('.menu.tool-grid button.tool-open[data-tool]', 'els => els.map(e => e.dataset.tool)') if t not in ENTRIES]
    check('former ids: the launcher keeps the saved order of tools saved under former ids',
          listed[:len(news) + 1] == news + ['base64'], str(listed[:len(news) + 2]))
    # Unpinning writes the pins back under current ids only, so a former id cannot bring the
    # tool back on the next load.
    PINS_IV = """() => new Promise((res) => { const r = indexedDB.open('wt-data'); r.onsuccess = () => {
      const q = r.result.transaction('kv').objectStore('kv').get('tool-pins')
      q.onsuccess = () => { r.result.close(); res(q.result ? Array.from(q.result.iv).join(',') : null) } } })"""
    iv_before = fp.evaluate(PINS_IV)
    fp.locator('.menu.tool-grid .tool-item', has=fp.locator(f'button.tool-open[data-tool="{news[-1]}"]')).locator('button.pin-toggle').click()
    poll_page(fp, lambda: fp.evaluate(PINS_IV) != iv_before, 5)  # the write lands before the reload
    fp.keyboard.press('Escape')
    fp.reload()
    fp.wait_for_selector('.composer', timeout=30000)
    fp.wait_for_timeout(1200)
    check('former ids: a tool pinned under its former id and then unpinned stays off the bar across a reload',
          former_pins() == news[:-1] + ['base64'], str(former_pins()))
    check('former ids: no page error', not ferrs, ' | '.join(ferrs)[:200])
    fctx.close()

    # --- markets: card, pinned tickers, reorder, offline, stage view, phone rail, overflow ---
    # Every price host is stubbed (route_markets); the suite never calls the real APIs.
    mk_log = []
    mk_hold = new_hold()
    mkc = browser.new_context(viewport={'width': 1280, 'height': 800}, locale='en-US',
                              permissions=['clipboard-read', 'clipboard-write'])
    route_markets(mkc, mk_log, hold=mk_hold)
    route_weather(mkc, [])
    mkp = mkc.new_page()
    mk_errs = []
    mkp.on('pageerror', lambda e: mk_errs.append(str(e)))
    # The clock flows like the real one; the reconnect check below jumps it.
    mkp.clock.install()
    mkp.goto(f'{BASE}/#/t/markets')
    try:
        mkp.wait_for_selector('details.card[data-tool="markets"] .mk-sec[data-sec="fiat"] .mk-row', timeout=20000)
    except Exception:
        pass
    mk = mkp.locator('details.card[data-tool="markets"]')

    def mk_row(mid, sec=None):
        return mk.locator((f'.mk-sec[data-sec="{sec}"] ' if sec else '') + f'.mk-row[data-market="{mid}"]')

    def mk_bar():
        return mkp.eval_on_selector_all('.topbar .ticker[data-market]', 'els => els.map(e => e.dataset.market)')

    mk_text = mk.inner_text() if mk.count() else ''
    check('markets: every catalog coin renders a row',
          mk.locator('.mk-sec[data-sec="crypto"] .mk-row').count() == 15, str(mk.locator('.mk-sec[data-sec="crypto"] .mk-row').count()))
    check('markets: currencies omit the quote currency and any code the source did not return',
          mk.locator('.mk-sec[data-sec="fiat"] .mk-row').count() == 16 and mk_row('f:USD').count() == 0 and mk_row('f:TRY').count() == 0,
          str(mk.locator('.mk-sec[data-sec="fiat"] .mk-row').count()))
    check('markets: nothing renders as NaN, undefined or markup from the payload',
          'NaN' not in mk_text and 'undefined' not in mk_text and 'onerror' not in mk_text and mk.locator('img').count() == 0)
    mk_q = mk.locator('.mk-sec[data-sec="fiat"] .mk-qrow[data-quote="USD"]')
    check('markets: the quote currency has a muted row of its own saying prices are in it',
          mk_q.count() == 1 and 'prices are in USD' in mk_q.inner_text() and 'US Dollar' in mk_q.inner_text() and mk_q.locator('button').count() == 0,
          mk_q.inner_text() if mk_q.count() else 'no row')
    # A pair row is named from its own side, so the name agrees with the number: 1 US dollar
    # is 5.92 reais, the real "per US Dollar"; 1 euro is 1.08 dollars, "Euro in US Dollar".
    mk_brl, mk_eur, mk_mxn = mk_row('f:BRL', 'fiat'), mk_row('f:EUR', 'fiat'), mk_row('f:MXN', 'fiat')
    check('markets: a currency row names the pair from its own side',
          mk_brl.locator('.mk-label').inner_text() == 'Brazilian Real per US Dollar' and mk_eur.locator('.mk-label').inner_text() == 'Euro in US Dollar'
          and mk_brl.locator('.mk-pin').get_attribute('aria-label') == 'Pin USD/BRL',
          f"{mk_brl.locator('.mk-label').inner_text()!r} {mk_eur.locator('.mk-label').inner_text()!r} {mk_brl.locator('.mk-pin').get_attribute('aria-label')!r}")
    mk_mxn_price = mk_mxn.locator('.mk-price').inner_text().strip()
    check('markets: a pair is priced plain, with no currency sign to misread',
          mk_mxn.locator('.mk-sym').inner_text() == 'USD/MXN' and bool(re.fullmatch(r'\d+\.\d{4}', mk_mxn_price)), mk_mxn_price)
    mk_mxn.locator('.mk-price').click()
    mk_mxn_clip = clip_after(mkp, lambda t: t.startswith('1 USD'))
    check('markets: a pair copies as a sentence with both codes', bool(re.fullmatch(r'1 USD = \d+\.\d{4} MXN', mk_mxn_clip)), mk_mxn_clip)
    btc = mk_row('c:bitcoin', 'crypto')
    check('markets: a crypto row shows the symbol, price and 24h change',
          btc.locator('.mk-sym').inner_text() == 'BTC' and btc.locator('.mk-price').inner_text() == '$60,815.12'
          and btc.locator('.mk-chg').inner_text() == '▲ 1.23%' and 'up' in btc.locator('.mk-chg').get_attribute('class'),
          btc.inner_text().replace('\n', ' ') if btc.count() else 'no row')
    xrp = mk_row('c:ripple', 'crypto').locator('.mk-chg')
    check('markets: a fall carries the ▼ glyph as well as the colour',
          xrp.inner_text() == '▼ 1.94%' and 'down' in xrp.get_attribute('class'), xrp.inner_text())
    check('markets: a sub-cent price keeps its significant digits',
          mk_row('c:shiba-inu', 'crypto').locator('.mk-price').inner_text() == '$0.00001734',
          mk_row('c:shiba-inu', 'crypto').locator('.mk-price').inner_text())
    check('markets: stablecoins are tagged', mk_row('c:tether', 'crypto').locator('.mk-tag').inner_text().lower() == 'stable')
    check('markets: rows carry a 7-day or 30-day sparkline',
          btc.locator('svg.mk-spark polyline').count() == 1 and mk_row('f:EUR', 'fiat').locator('svg.mk-spark polyline').count() == 1)
    # The chart and the change cover different periods per section, so each says which.
    mk_fiat_label = mk.locator('.mk-sec[data-sec="fiat"] .group-label').inner_text().lower()
    mk_crypto_label = mk.locator('.mk-sec[data-sec="crypto"] .group-label').inner_text().lower()
    check('markets: each section names its chart period and its change period',
          mk_crypto_label == 'crypto · 7-day chart · 24h change'
          and mk_fiat_label.startswith('currencies · 30-day chart · change vs previous ecb day · as of '), f'{mk_crypto_label!r} {mk_fiat_label!r}')
    check('markets: the reference date is a short date in the reader\'s locale', mk_fiat_label.endswith('as of 11/22/26'), mk_fiat_label)
    btc.locator('.mk-price').click()
    check('markets: the price copies on click', clip_after(mkp, '$60,815.12') == '$60,815.12')
    mk_link = mk.locator('.mk-foot a[href="https://www.coingecko.com"]')
    check('markets: the footer names each source, its delay, and links CoinGecko as required',
          mk_link.count() == 1 and mk_link.get_attribute('rel') == 'noopener noreferrer' and mk_link.get_attribute('target') == '_blank'
          and 'about 1-2 min delay' in mk_text and 'ECB reference rates via Frankfurter, daily' in mk_text
          and 'Data provided by CoinGecko' in mk_text and 'Updated ' in mk_text, mk_text[-300:])

    mk.locator('input.mk-search').fill('doge')
    mkp.wait_for_timeout(200)
    check('markets: search narrows the list',
          mk.locator('.mk-row').count() == 1 and mk_row('c:dogecoin').count() == 1, str(mk.locator('.mk-row').count()))
    mk.locator('input.mk-search').fill('zzzz')
    mkp.wait_for_timeout(200)
    check('markets: an empty search says so', mk.locator('.mk-row').count() == 0 and 'Nothing matches' in mk.inner_text())
    mk.locator('input.mk-search').fill('')
    mk.locator('button[data-filter="crypto"]').click()
    check('markets: the Crypto filter hides currencies',
          mk.locator('.mk-sec[data-sec="fiat"]').count() == 0 and mk.locator('.mk-sec[data-sec="crypto"] .mk-row').count() == 15
          and mk.locator('button[data-filter="crypto"]').get_attribute('aria-pressed') == 'true')
    mk.locator('button[data-filter="fiat"]').click()
    check('markets: the Currencies filter hides crypto',
          mk.locator('.mk-sec[data-sec="crypto"]').count() == 0 and mk.locator('.mk-sec[data-sec="fiat"] .mk-row').count() == 16)
    mk.locator('button[data-filter="all"]').click()

    btc.locator('.mk-pin').click()
    check('markets: pinning puts a ticker on the bar with no reload', bool(poll_page(mkp, lambda: mk_bar() == ['c:bitcoin'], 5)), str(mk_bar()))
    tk = mkp.locator('.topbar .ticker[data-market="c:bitcoin"]')
    tk_label = tk.get_attribute('aria-label') or ''
    check('markets: the ticker reads its name, price and change aloud, and is not a live region',
          'Bitcoin' in tk_label and '60,815' in tk_label and 'up 1.2% in 24 hours' in tk_label
          and mkp.locator('.topbar .tickers [aria-live]').count() == 0 and tk.get_attribute('aria-live') is None, tk_label)
    check('markets: the ticker names its quote currency and shows price and a ▲ change',
          tk.inner_text().replace('\n', ' ').split() == ['BTC/USD', '60,815', '▲1.2%'], tk.inner_text())
    check('markets: the ticker title says what period the change covers', 'up 1.2% in 24 hours' in (tk.get_attribute('title') or ''),
          tk.get_attribute('title') or '')
    check('markets: tickers avoid the classes existing selectors key on',
          mkp.locator('.topbar .tickers .tool-pin, .topbar .tickers .badge, .topbar .tickers .icon').count() == 0)
    # The notice follows an encrypted-store read and write, so it lands a moment after the pin.
    check('markets: the first pin explains what pinning starts, once',
          bool(poll_page(mkp, lambda: 'CoinGecko' in mkp.locator('#toasts').inner_text() and 'visible' in mkp.locator('#toasts').inner_text(), 3)),
          mkp.locator('#toasts').inner_text())
    check('markets: the pin toggle reports its state', btc.locator('.mk-pin').get_attribute('aria-pressed') == 'true'
          and btc.locator('.mk-pin').get_attribute('title') == 'Unpin')
    mk_row('c:ethereum', 'crypto').locator('.mk-pin').click()
    mk_row('f:EUR', 'fiat').locator('.mk-pin').click()
    check('markets: pins line up in the order they were made',
          bool(poll_page(mkp, lambda: mk_bar() == ['c:bitcoin', 'c:ethereum', 'f:EUR'], 5)), str(mk_bar()))
    check('markets: a Pinned section lists them above the full list', mk.locator('.mk-sec[data-sec="pinned"] .mk-row').count() == 3)
    # A currency reads as a pair with the market's base first: 1 euro in dollars, and with
    # dollars as the quote, the real as USD/BRL 5.92 rather than 1 real priced in dollars
    # (BRL 0.1689), which nobody quotes.
    def tk_parts(mid):
        t = mkp.locator(f'.topbar .ticker[data-market="{mid}"]')
        return (t.locator('.tk-sym').inner_text().strip(), t.locator('.tk-price').inner_text().strip(), t.get_attribute('aria-label') or '')
    eur_sym, eur_val, _ = tk_parts('f:EUR')
    check('markets: a currency ticker reads as a pair, EUR/USD', eur_sym == 'EUR/USD' and eur_val == '1.08', f'{eur_sym} {eur_val}')
    mk_row('f:BRL', 'fiat').locator('.mk-pin').click()
    poll_page(mkp, lambda: mkp.locator('.topbar .ticker[data-market="f:BRL"] .tk-price').count() == 1
              and mkp.locator('.topbar .ticker[data-market="f:BRL"] .tk-price').inner_text().strip() not in ('', '–'), 5)
    brl_sym, brl_val, brl_label = tk_parts('f:BRL')
    check('markets: with dollars as the quote the real reads USD/BRL, dollars first',
          brl_sym == 'USD/BRL' and bool(re.fullmatch(r'5\.9\d', brl_val)) and brl_label.startswith(f'1 USD = {brl_val} BRL'), f'{brl_sym} {brl_val} {brl_label!r}')
    brl_row = mk_row('f:BRL', 'fiat')
    check('markets: the currency row shows the same pair, priced in the second currency',
          brl_row.locator('.mk-sym').inner_text().strip() == 'USD/BRL' and bool(re.fullmatch(r'5\.9\d{3}', brl_row.locator('.mk-price').inner_text().strip()))
          and f"{float(brl_row.locator('.mk-price').inner_text().strip()):.2f}" == brl_val,
          brl_row.inner_text().replace('\n', ' '))
    mk_row('f:BRL', 'pinned').locator('.mk-pin').click()
    poll_page(mkp, lambda: mk_bar() == ['c:bitcoin', 'c:ethereum', 'f:EUR'], 5)
    check('markets: the Pinned section says it is the top bar order',
          mk.locator('.mk-sec[data-sec="pinned"] .group-label').inner_text().lower() == 'on the top bar, left to right')
    # A pin equal to the new quote currency has no price in itself: it leaves the bar with a
    # notice and stays in the list, muted, with a star that still unpins it.
    mk.locator('select.mk-quote').select_option('EUR')
    check('markets: a quote change that hides a pin says so',
          bool(poll_page(mkp, lambda: 'Euro is off the top bar while prices are in EUR.' in mkp.locator('#toasts').inner_text(), 4)),
          mkp.locator('#toasts').inner_text())
    mk_hid = mk_row('f:EUR', 'pinned')
    check('markets: the hidden pin stays listed, muted, with its star',
          bool(poll_page(mkp, lambda: mk_bar() == ['c:bitcoin', 'c:ethereum'] and mk_hid.count() == 1
                         and 'mk-off' in (mk_hid.get_attribute('class') or '') and 'hidden while prices are in EUR' in mk_hid.inner_text(), 6))
          and mk_hid.locator('.mk-pin').get_attribute('aria-pressed') == 'true', f'{mk_bar()} {mk_hid.inner_text() if mk_hid.count() else ""}')
    mk.locator('select.mk-quote').select_option('USD')
    poll_page(mkp, lambda: mk_bar() == ['c:bitcoin', 'c:ethereum', 'f:EUR']
              and mk_row('c:bitcoin', 'crypto').locator('.mk-price').inner_text() == '$60,815.12', 8)
    mk_row('c:bitcoin', 'pinned').locator('[data-part="right"]').click()
    check('markets: Move right moves a pin right in the bar',
          bool(poll_page(mkp, lambda: mk_bar() == ['c:ethereum', 'c:bitcoin', 'f:EUR'], 5)), str(mk_bar()))
    check('markets: focus stays on the moved row after the re-render',
          mkp.evaluate("() => document.activeElement?.closest('.mk-row')?.dataset.market") == 'c:bitcoin')
    mk_row('f:EUR', 'pinned').locator('[data-part="left"]').focus()
    mkp.keyboard.press('Enter')
    check('markets: Move left works from the keyboard',
          bool(poll_page(mkp, lambda: mk_bar() == ['c:ethereum', 'f:EUR', 'c:bitcoin'], 5)), str(mk_bar()))
    check('markets: the ends of the order disable the move that would leave the bar',
          mk_row('c:ethereum', 'pinned').locator('[data-part="left"]').is_disabled()
          and mk_row('c:bitcoin', 'pinned').locator('[data-part="right"]').is_disabled())
    check('markets: a disabled end arrow is hidden but keeps its place',
          mk_row('c:ethereum', 'pinned').locator('[data-part="left"]').evaluate("e => getComputedStyle(e).visibility") == 'hidden'
          and mk_row('c:ethereum', 'pinned').locator('[data-part="right"]').bounding_box()['x']
          == mk_row('f:EUR', 'pinned').locator('[data-part="right"]').bounding_box()['x'])

    check('markets: the new order is stored', persisted(mkc, lambda q: q.eval_on_selector_all(
        '.topbar .ticker[data-market]', 'els => els.map(e => e.dataset.market)') == ['c:ethereum', 'f:EUR', 'c:bitcoin']))
    mkp.goto(BASE)
    mkp.wait_for_selector('.composer', timeout=30000)
    check('markets: pins survive a reload in their order',
          bool(poll_page(mkp, lambda: mk_bar() == ['c:ethereum', 'f:EUR', 'c:bitcoin'], 8)), str(mk_bar()))
    poll_page(mkp, lambda: '2,371' in mkp.locator('.topbar .ticker[data-market="c:ethereum"]').inner_text()
              or '3,012' in mkp.locator('.topbar .ticker[data-market="c:ethereum"]').inner_text(), 8)
    mkp.locator('.topbar .ticker[data-market="f:EUR"]').click()
    check('markets: a ticker opens the Markets card at its own row',
          bool(poll_page(mkp, lambda: mkp.evaluate("() => document.activeElement?.closest('.mk-row')?.dataset.market") == 'f:EUR', 10)),
          str(mkp.evaluate("() => document.activeElement?.outerHTML?.slice(0, 80)")))
    # A collapsed card has to open first: a row inside a closed <details> can be neither
    # scrolled to nor focused. Focus lands on the price, not on the star before it, which
    # Enter would turn into an unpin.
    mk.locator('summary').first.click()
    poll_page(mkp, lambda: not mkp.evaluate("() => document.querySelector('details.card[data-tool=markets]').open"), 3)
    mkp.locator('.topbar .ticker[data-market="c:ethereum"]').click()
    mk_focus = poll_page(mkp, lambda: mkp.evaluate("""() => { const a = document.activeElement, r = a?.closest('.mk-row');
      if (!r) return null; const b = r.getBoundingClientRect();
      return {open: document.querySelector('details.card[data-tool=markets]').open, market: r.dataset.market, part: a.dataset.part,
        inView: b.top >= 0 && b.bottom <= innerHeight, flash: r.classList.contains('mk-flash')} }"""), 5) or {}
    check('markets: a ticker click on a collapsed card opens it, scrolls to the row and focuses its price',
          mk_focus.get('open') and mk_focus.get('market') == 'c:ethereum' and mk_focus.get('part') == 'price'
          and mk_focus.get('inView') and mk_focus.get('flash'), str(mk_focus))
    mk_row('c:bitcoin', 'crypto').locator('.mk-pin').click()
    check('markets: unpinning takes the ticker off the bar', bool(poll_page(mkp, lambda: mk_bar() == ['c:ethereum', 'f:EUR'], 5)), str(mk_bar()))

    mkc.set_offline(True)
    check('markets: going offline marks every ticker stale',
          bool(poll_page(mkp, lambda: mkp.locator('.topbar .ticker.stale').count() == 2, 5))
          and 'offline' in (mkp.locator('.topbar .ticker[data-market="c:ethereum"]').get_attribute('title') or ''),
          mkp.locator('.topbar .ticker[data-market="c:ethereum"]').get_attribute('title') or '')
    check('markets: the card says it is offline', 'Offline' in mk.locator('.mk-status').inner_text())
    mk_note = mkp.locator('.topbar .tk-note')
    check('markets: the bar says it is offline in words, with the time of its prices',
          mk_note.is_visible() and bool(re.fullmatch(r'offline · \d{1,2}:\d{2}( [AP]M)?', mk_note.inner_text().strip())), mk_note.inner_text() if mk_note.count() else 'no note')
    mkc.set_offline(False)
    # Reconnecting refreshes what fell due. With the tickers alone on the page, the quotes
    # are aged past two crypto intervals while offline, and the first request after the
    # reconnect is held: the ETH ticker has to stay stale until that request lands.
    mkp.goto(BASE)
    mkp.wait_for_selector('.composer', timeout=30000)
    poll_page(mkp, lambda: mkp.locator('.topbar .ticker').count() == 2 and mkp.locator('.topbar .ticker.stale').count() == 0, 10)
    mkc.set_offline(True)
    mkp.clock.fast_forward('05:00')
    mkp.wait_for_timeout(300)
    mk_n = len(mk_log)
    mk_hold['when'] = lambda u: '/simple/price' in u
    mkc.set_offline(False)
    mk_sent = poll_page(mkp, lambda: len(mk_hold['routes']) == 1, 8)
    check('markets: reconnecting sends a new price request for what fell due',
          bool(mk_sent) and any('/simple/price' in u for u in mk_log[mk_n:]), ' | '.join(u[:70] for u in mk_log[mk_n:]))
    check('markets: the ticker stays stale until that answer lands',
          'stale' in (mkp.locator('.topbar .ticker[data-market="c:ethereum"]').get_attribute('class') or ''))
    release_hold(mk_hold)
    check('markets: and is fresh once it has',
          bool(poll_page(mkp, lambda: mkp.locator('.topbar .ticker[data-market="c:ethereum"].stale').count() == 0, 5)))
    mkp.evaluate("location.hash = '#/t/markets'")
    try:
        mkp.wait_for_selector('details.card[data-tool="markets"] .mk-sec[data-sec="fiat"] .mk-row', timeout=15000)
    except Exception:
        pass

    # Stage view is an OBS source: no ticker and no price request, whatever is pinned.
    stg = mkc.new_page()
    stg_reqs = []
    stg.on('request', lambda r: stg_reqs.append(r.url) if any(h in r.url for h in MK_HOSTS + WX_HOSTS) else None)
    stg.goto(f'{BASE}/#/stage/mk{os.urandom(3).hex()}')
    stg.wait_for_selector('.app-shell', timeout=20000)
    stg.wait_for_timeout(3000)
    check('markets: stage view mounts no ticker and makes no price request',
          not stg_reqs and stg.locator('.ticker, .ticker-rail').count() == 0, ' | '.join(stg_reqs[:2]))
    stg.close()

    # Phone width: the tickers move to a rail under the bar, which keeps its own fit.
    rl = mkc.new_page()
    rl.set_viewport_size({'width': 390, 'height': 844})
    rl.goto(BASE)
    rl.wait_for_selector('.composer', timeout=30000)
    poll_page(rl, lambda: rl.locator('.ticker-rail .ticker').count() == 2, 8)
    rl_geo = rl.evaluate("""() => { const t = document.querySelector('.topbar'), r = document.querySelector('.ticker-rail');
      return {over: t.scrollWidth > t.clientWidth, inBar: t.querySelectorAll('.ticker').length,
        rail: r ? r.querySelectorAll('.ticker').length : 0, railTop: r ? Math.round(r.getBoundingClientRect().top) : -1,
        barBottom: Math.round(t.getBoundingClientRect().bottom), railH: getComputedStyle(document.documentElement).getPropertyValue('--rail-h').trim()} }""")
    check('markets: at 390px the tickers sit in a rail directly under the top bar',
          rl_geo['rail'] == 2 and rl_geo['inBar'] == 0 and rl_geo['railTop'] == rl_geo['barBottom'] and rl.locator('.ticker-rail').is_visible(), str(rl_geo))
    check('markets: the top bar still fits at 390px with pins', not rl_geo['over'], str(rl_geo))
    check('markets: the drawer offset follows the rail', rl_geo['railH'] == '38px', str(rl_geo))
    # On a phone a row keeps its name as a second line, 'stable' stays, and the list grows
    # with the feed instead of scrolling inside it.
    rl.goto(f'{BASE}/#/t/markets')
    poll_page(rl, lambda: rl.locator('details.card[data-tool="markets"] .mk-sec[data-sec="crypto"] .mk-row').count() == 15, 15)
    rl_btc = rl.locator('.mk-sec[data-sec="crypto"] .mk-row[data-market="c:bitcoin"]')
    rl_lb, rl_sy = rl_btc.locator('.mk-label').bounding_box() or {}, rl_btc.locator('.mk-sym').bounding_box() or {}
    check('markets: on a phone the name is a second line under the symbol',
          rl_btc.locator('.mk-label').inner_text() == 'Bitcoin' and rl_lb.get('width', 0) > 30 and rl_lb.get('y', 0) >= rl_sy.get('y', 0) + rl_sy.get('height', 0) - 1,
          f'{rl_lb} {rl_sy}')
    check('markets: on a phone stablecoins keep their tag',
          rl.locator('.mk-sec[data-sec="crypto"] .mk-row[data-market="c:tether"] .mk-tag').is_visible())
    check('markets: on a phone the list does not scroll inside the feed',
          rl.locator('.mk-lists').evaluate("e => getComputedStyle(e).overflowY + ' ' + getComputedStyle(e).maxHeight") == 'visible none')
    rl.close()

    # A pt-BR browser gets the interface in Portuguese: currency names in Portuguese, worded
    # by the catalog, comma decimals and a numeric day-first date.
    pt_cat = {}
    for _f in sorted(glob.glob(os.path.join(os.path.dirname(__file__), '..', 'src', 'locales', 'pt', '*.json'))):
        pt_cat.update(json.load(open(_f, encoding='utf-8')))
    pt_pair = pt_cat.get('{item} in {counter}', '{item} in {counter}').format(item='Dólar americano', counter='Real brasileiro')
    ptc = browser.new_context(locale='pt-BR', permissions=['clipboard-read', 'clipboard-write'])
    route_markets(ptc, [])
    route_weather(ptc, [])
    ptp = ptc.new_page()
    ptp.goto(f'{BASE}/#/t/markets')
    pt = ptp.locator('details.card[data-tool="markets"]')
    poll_page(ptp, lambda: pt.locator('.mk-sec[data-sec="fiat"] .mk-row').count() > 0, 15)
    pt_usd = pt.locator('.mk-sec[data-sec="fiat"] .mk-row[data-market="f:USD"]')
    pt_price = pt_usd.locator('.mk-price').inner_text().strip() if pt_usd.count() else ''
    check('markets: in pt-BR the names are Portuguese and the numbers are local',
          pt_usd.locator('.mk-sym').inner_text() == 'USD/BRL' and pt_usd.locator('.mk-label').inner_text() == pt_pair
          and bool(re.fullmatch(r'5,9\d{3}', pt_price)) and 'BRL · Real brasileiro' in pt.locator('select.mk-quote').inner_text(),
          f"{pt_usd.inner_text() if pt_usd.count() else 'no row'!r}")
    check('markets: in pt-BR the reference date is day first',
          pt.locator('.mk-sec[data-sec="fiat"] .group-label').inner_text().endswith(' 22/11/2026'),
          pt.locator('.mk-sec[data-sec="fiat"] .group-label').inner_text())
    pt_usd.locator('.mk-price').click()
    pt_clip = clip_after(ptp, lambda t: t.startswith('1 USD'))
    check('markets: in pt-BR a pair copies with codes and the local decimal', pt_clip == f'1 USD = {pt_price} BRL', f'{pt_clip!r} vs {pt_price!r}')
    ptc.close()

    # Eight pins, the cap: the bar never overflows, and "+N" lists what did not fit.
    for mid, sec in (('c:bitcoin', 'crypto'), ('c:solana', 'crypto'), ('c:dogecoin', 'crypto'), ('c:ripple', 'crypto'),
                     ('f:GBP', 'fiat'), ('f:JPY', 'fiat')):
        mk_row(mid, sec).locator('.mk-pin').click()
        mkp.wait_for_timeout(120)
    poll_page(mkp, lambda: len(mk_bar()) == 8, 5)
    mk_row('c:tether', 'crypto').locator('.mk-pin').click()
    mkp.wait_for_timeout(300)
    check('markets: pins stop at eight and say why', len(mk_bar()) == 8 and 'Up to 8' in mkp.locator('#toasts').inner_text(), str(len(mk_bar())))
    mk_fit = []
    for w in (600, 640, 720, 900, 1100, 1280, 1440):
        mkp.set_viewport_size({'width': w, 'height': 800})
        mkp.wait_for_timeout(350)
        g = mkp.evaluate("""() => { const t = document.querySelector('.topbar'), m = document.querySelector('.ticker-more');
          const shown = [...t.querySelectorAll('.ticker')].filter(b => getComputedStyle(b).display !== 'none').length;
          const more = m && getComputedStyle(m).display !== 'none' ? m.textContent : '';
          const last = [...t.children].filter(c => getComputedStyle(c).display !== 'none').pop();
          const edge = t.getBoundingClientRect().right - parseFloat(getComputedStyle(t).paddingRight);
          return {over: t.scrollWidth > t.clientWidth, shown, more, slack: Math.round((edge - last.getBoundingClientRect().right) * 10) / 10} }""")
        ok = not g['over'] and g['slack'] >= 0 and g['more'].startswith('+') and g['shown'] + int(g['more'][1:] or 0) == 8
        if not ok:
            mk_fit.append(f'{w}: {g}')
    check('markets: with eight pins the bar fits inside its padding from 600 to 1440px and "+N" counts the rest', not mk_fit, ' | '.join(mk_fit))
    mkp.set_viewport_size({'width': 1280, 'height': 800})
    mkp.wait_for_timeout(300)
    mkp.locator('.topbar .ticker-more').click()
    mk_menu = mkp.locator('.menu.ticker-menu .tk-menu-row')
    check('markets: "+N" opens a menu listing every pin with Open and Unpin',
          mk_menu.count() == 8 and mk_menu.last.locator('button', has_text='Open').count() == 1
          and mk_menu.last.locator('button', has_text='Unpin').count() == 1, str(mk_menu.count()))
    check('markets: the "+N" list names a currency by its pair',
          mk_menu.last.locator('button', has_text='Open').get_attribute('title') == 'Open USD/JPY',
          mk_menu.last.locator('button', has_text='Open').get_attribute('title') or '')
    mk_menu.last.locator('button', has_text='Unpin').click()
    check('markets: Unpin in that menu takes the pin off', bool(poll_page(mkp, lambda: len(mk_bar()) == 7, 5)), str(mk_bar()))
    # The list is rebuilt on every repaint, so focus has to be put back where it was.
    MK_FOCUS = "() => { const a = document.activeElement; return [a?.closest('.tk-menu-row')?.dataset.key || null, a?.dataset.part || null, a?.classList.contains('ticker') || false] }"
    mk_menu.nth(1).locator('[data-part="open"]').focus()
    mk_key = mk_menu.nth(1).get_attribute('data-key')
    mkp.evaluate("() => window.dispatchEvent(new Event('online'))")  # repaints the bar and the list, then refreshes
    mkp.wait_for_timeout(600)
    check('markets: a repaint leaves focus on the same button in the "+N" list', mkp.evaluate(MK_FOCUS)[:2] == [mk_key, 'open'], str(mkp.evaluate(MK_FOCUS)))
    mk_next = mk_menu.nth(2).get_attribute('data-key')
    mk_menu.nth(1).locator('[data-part="unpin"]').focus()
    mkp.keyboard.press('Enter')
    check('markets: a keyboard Unpin moves focus to the row that took its place',
          bool(poll_page(mkp, lambda: mkp.evaluate(MK_FOCUS)[:2] == [mk_next, 'unpin'], 5)), str(mkp.evaluate(MK_FOCUS)))
    # Read at once: the status chip grows and shrinks as rooms connect, and the bar is fitted again.
    MK_DONE = "() => [!document.querySelector('.menu.ticker-menu'), !!document.activeElement?.classList.contains('ticker'), !document.querySelector('.topbar .ticker-more')?.offsetParent]"
    mk_done = [False]
    for _ in range(8):
        mk_menu.first.locator('[data-part="unpin"]').focus()
        mkp.keyboard.press('Enter')
        for _ in range(8):
            mk_done = mkp.evaluate(MK_DONE)
            if mk_done[0]:
                break
            mkp.wait_for_timeout(50)
        if mk_done[0]:
            break
    check('markets: once everything fits the list closes and focus moves to the first ticker', mk_done == [True, True, True], str(mk_done))
    mkp.keyboard.press('Escape')
    check('markets: no page error on the markets path', not mk_errs, ' | '.join(mk_errs)[:200])
    mkc.close()

    # CoinGecko rate limited: Coinbase takes over, the card names it, and the 24h change
    # reads n/a instead of 0.
    fb_log = []
    fbc = browser.new_context(locale='en-US')
    route_markets(fbc, fb_log, gecko=lambda: 429)
    fbp = fbc.new_page()
    fbp.clock.install()
    fbp.goto(f'{BASE}/#/t/markets')
    fb = fbp.locator('details.card[data-tool="markets"]')
    poll_page(fbp, lambda: fb.locator('.mk-sec[data-sec="crypto"] .mk-row').count() > 0, 15)
    fb_status = fb.locator('.mk-status').inner_text() if fb.locator('.mk-status').count() else ''
    check('markets: a 429 from CoinGecko falls back to Coinbase and says so',
          any('api.coinbase.com' in u for u in fb_log) and 'CoinGecko is rate limiting' in fb_status and 'Coinbase' in fb_status, fb_status)
    fb_btc = fb.locator('.mk-sec[data-sec="crypto"] .mk-row[data-market="c:bitcoin"]')
    check('markets: on the fallback the change is n/a, not 0', fb_btc.locator('.mk-chg').inner_text() == 'n/a'
          and fb_btc.locator('.mk-price').inner_text() == '$60,815.12', fb_btc.inner_text().replace('\n', ' '))
    check('markets: a coin the fallback lacks is left out, and the footer names the fallback',
          fb.locator('.mk-row[data-market="c:tron"]').count() == 0 and 'Crypto prices from Coinbase' in fb.inner_text())
    # Under a constant 429 the primary is retried on a doubling backoff (2, 4, 8 min after
    # each failure), not on every 2-minute poll: at most three calls in ten minutes, against
    # a pool every tab on the IP shares. Each step is its own jump, so each poll runs.
    for _ in range(5):
        fbp.clock.fast_forward('02:05')
        fbp.wait_for_timeout(800)
    fb_gecko = [u for u in fb_log if 'api.coingecko.com' in u]
    check('markets: a rate-limited CoinGecko is retried on the backoff, at most 3 calls in 10 minutes',
          2 <= len(fb_gecko) <= 3, f'{len(fb_gecko)} calls')
    fbc.close()

    # Frankfurter down: currency-api on jsDelivr takes over, and both the status line and
    # the footer say so.
    fx_log = []
    fxc = browser.new_context(locale='en-US')
    route_markets(fxc, fx_log, frank=lambda: 503)
    fxp = fxc.new_page()
    fxp.goto(f'{BASE}/#/t/markets')
    fx = fxp.locator('details.card[data-tool="markets"]')
    poll_page(fxp, lambda: fx.locator('.mk-sec[data-sec="fiat"] .mk-row').count() > 0, 15)
    fx_status = fx.locator('.mk-status').inner_text() if fx.locator('.mk-status').count() else ''
    check('markets: a 503 from Frankfurter falls back to currency-api and says so',
          any('cdn.jsdelivr.net/npm/@fawazahmed0/currency-api' in u for u in fx_log)
          and 'currency-api' in fx_status and 'currency-api' in fx.locator('.mk-foot').inner_text(), fx_status)
    check('markets: the fallback fills every currency, with the change n/a',
          fx.locator('.mk-sec[data-sec="fiat"] .mk-row').count() == 17
          and fx.locator('.mk-sec[data-sec="fiat"] .mk-row[data-market="f:EUR"] .mk-chg').inner_text() == 'n/a',
          str(fx.locator('.mk-sec[data-sec="fiat"] .mk-row').count()))
    fxc.close()

    # Hostile values. A timestamp past the Date range used to throw out of the parser and
    # drop the whole answer without trying the fallback; a subnormal rate inverted into an
    # Infinity price. Both must cost only the value itself.
    def hostile(url, body):
        if '/simple/price' in url:
            for row in body.values():
                row['last_updated_at'] = 1e13
        if 'api.coinbase.com' in url:
            body['data']['rates']['BTC'] = '1e-320'
        if 'api.frankfurter.dev' in url:
            for row in body:
                if row['quote'] == 'GBP':
                    row['rate'] = 1e-320
        return body

    hx_errs = []
    hxc = browser.new_context(locale='en-US')
    route_markets(hxc, [], tweak=hostile)
    hxp = hxc.new_page()
    hxp.on('pageerror', lambda e: hx_errs.append(str(e)))
    hxp.goto(f'{BASE}/#/t/markets')
    hx = hxp.locator('details.card[data-tool="markets"]')
    poll_page(hxp, lambda: hx.locator('.mk-sec[data-sec="crypto"] .mk-row').count() > 0, 15)
    hx.locator('.mk-sec[data-sec="crypto"] .mk-row[data-market="c:bitcoin"] .mk-pin').click()
    check('markets: a currency whose inverted rate is out of range is left out',
          hx.locator('.mk-row[data-market="f:GBP"]').count() == 0 and hx.locator('.mk-row[data-market="f:EUR"]').count() == 1
          and not any(t in hx.inner_text() for t in ('∞', 'Infinity', 'NaN')))
    hxp.goto(BASE)  # the ticker alone, so the /simple/price answer is the one parsed
    hxp.wait_for_selector('.composer', timeout=30000)
    hx_tk = hxp.locator('.topbar .ticker[data-market="c:bitcoin"]')
    check('markets: a timestamp outside the Date range costs only the timestamp',
          bool(poll_page(hxp, lambda: hx_tk.count() == 1 and 'stale' not in (hx_tk.get_attribute('class') or '')
                         and '60,815' in hx_tk.inner_text(), 8)), hx_tk.inner_text() if hx_tk.count() else 'no ticker')
    hxc.close()
    hyc = browser.new_context(locale='en-US')
    route_markets(hyc, [], gecko=lambda: 429, tweak=hostile)
    hyp = hyc.new_page()
    hyp.on('pageerror', lambda e: hx_errs.append(str(e)))
    hyp.goto(f'{BASE}/#/t/markets')
    hy = hyp.locator('details.card[data-tool="markets"]')
    poll_page(hyp, lambda: hy.locator('.mk-sec[data-sec="crypto"] .mk-row').count() > 0, 15)
    check('markets: a coin whose inverted fallback rate is out of range is left out',
          hy.locator('.mk-row[data-market="c:bitcoin"]').count() == 0 and hy.locator('.mk-row[data-market="c:ethereum"]').count() == 1
          and not any(t in hy.inner_text() for t in ('∞', 'Infinity', 'NaN')), hy.inner_text()[:160])
    check('markets: no page error from hostile values', not hx_errs, ' | '.join(hx_errs)[:200])
    hyc.close()

    # A switch while the previous request is still in flight must still be fetched. The
    # first answer is held, the quote changes, and only then is it released.
    rq_log = []
    rq_hold = new_hold()
    rw_hold = new_hold()
    rqc = browser.new_context(locale='en-US')
    route_markets(rqc, rq_log, hold=rq_hold)
    route_weather(rqc, rq_log, hold=rw_hold)
    rqp = rqc.new_page()
    rq_hold['when'] = lambda u: '/coins/markets' in u and 'vs_currency=usd' in u
    rqp.goto(f'{BASE}/#/t/markets')
    rq = rqp.locator('details.card[data-tool="markets"]')
    poll_page(rqp, lambda: len(rq_hold['routes']) == 1, 15)
    rq.locator('select.mk-quote').select_option('EUR')
    rqp.wait_for_timeout(700)  # past the select's debounce
    release_hold(rq_hold)
    check('markets: a quote switched mid-request is fetched once the first answer lands',
          bool(poll_page(rqp, lambda: any('/coins/markets' in u and 'vs_currency=eur' in u for u in rq_log)
                         and rq.locator('.mk-sec[data-sec="crypto"] .mk-row').count() == 15, 8)),
          ' | '.join(u.split('?')[0][-20:] + '?' + u.split('?')[1][:24] for u in rq_log if 'coins/markets' in u))
    check('markets: and renders in the new currency',
          rq.locator('.mk-sec[data-sec="crypto"] .mk-row[data-market="c:bitcoin"] .mk-price').inner_text().startswith('€')
          and rq.locator('.mk-row[data-market="f:EUR"]').count() == 0 and rq.locator('.mk-row[data-market="f:USD"]').count() == 1,
          rq.locator('.mk-sec[data-sec="crypto"] .mk-row').first.inner_text().replace('\n', ' ') if rq.locator('.mk-row').count() else 'no rows')
    rqp.evaluate("location.hash = '#/t/weather'")
    rw = rqp.locator('details.card[data-tool="weather"]')
    rw.locator('input.wx-search').wait_for(timeout=15000)
    # The results of the previous search stay listed until the debounced one answers, so
    # each pick waits for a result naming the place it searched for.
    for q, place in (('lisb', 'Lisbon'), ('lond', 'London')):
        rw.locator('input.wx-search').fill(q)
        rw.locator('button.wx-result', has_text=place).first.wait_for(timeout=5000)
        rw.locator('button.wx-result', has_text=place).first.click()
        poll_page(rqp, lambda: rw.locator('.wx-day').count() == 7 and place in rw.locator('.wx-where').inner_text(), 8)
    rw_hold['when'] = lambda u: 'api.open-meteo.com' in u and 'latitude=38.72' in u
    rqp.reload()
    rw.locator('button.wx-place').first.wait_for(timeout=15000)
    poll_page(rqp, lambda: len(rw_hold['routes']) == 1, 10)
    rw_n = len(rq_log)
    rw.locator('button.wx-place', has_text='London').click()
    release_hold(rw_hold)
    check('weather: a place switched mid-request is fetched once the first answer lands',
          bool(poll_page(rqp, lambda: any('latitude=51.51' in u for u in rq_log[rw_n:])
                         and 'London' in rw.locator('.wx-where').inner_text() and rw.locator('.wx-day').count() == 7, 8)),
          rw.locator('.wx-status').inner_text() + ' | ' + ' | '.join(u[40:80] for u in rq_log[rw_n:]))
    check('weather: and the card is not left loading', 'Loading' not in rw.inner_text())
    # Removing the last place takes the pin and the stored conditions with it, so the next
    # place looked at is not pinned, and polled, without a click.
    KV_KEYS = """() => new Promise((res, rej) => { const r = indexedDB.open('wt-data'); r.onerror = () => rej(r.error);
      r.onsuccess = () => { const q = r.result.transaction('kv').objectStore('kv').getAllKeys();
        q.onsuccess = () => { r.result.close(); res(q.result.map(String)) } } })"""
    rw.locator('button.wx-place', has_text='Lisbon').click()
    rw.locator('button.wx-pin').click()
    poll_page(rqp, lambda: 'weather-snapshot' in rqp.evaluate(KV_KEYS), 8)
    check('weather: the pinned place writes its snapshot', 'weather-snapshot' in rqp.evaluate(KV_KEYS))
    for _ in range(2):
        rw.locator('.wx-actions button', has_text='Forget').click()
        rqp.wait_for_timeout(400)
    check('weather: removing the last place unpins it and deletes its snapshot',
          bool(poll_page(rqp, lambda: 'weather-snapshot' not in rqp.evaluate(KV_KEYS), 5))
          and rqp.locator('.topbar .ticker[data-weather]').count() == 0, str([k for k in rqp.evaluate(KV_KEYS) if 'weather' in k]))
    rw.locator('input.wx-search').fill('lond')
    rw.locator('button.wx-result', has_text='London').first.wait_for(timeout=5000)
    rw.locator('button.wx-result', has_text='London').first.click()
    poll_page(rqp, lambda: rw.locator('button.wx-pin').count() == 1, 8)
    check('weather: the next place saved is not pinned without a click',
          rqp.locator('.topbar .ticker[data-weather]').count() == 0 and rw.locator('button.wx-pin').get_attribute('aria-pressed') == 'false')
    rqc.close()

    # CoinGecko calls per event, with crypto pinned and the card open. The card's
    # /coins/markets answer fills the pins, so the bar adds nothing: one call for a reload,
    # one for a tab return after the data aged, one for four quote changes in a row.
    mq_log = []
    mqc = browser.new_context(locale='en-US', viewport={'width': 1280, 'height': 800})
    mqc.add_init_script(VISIBILITY)
    route_markets(mqc, mq_log)
    route_weather(mqc, [])
    mqp = mqc.new_page()
    mqp.clock.install()
    mqp.goto(f'{BASE}/#/t/markets')
    mq = mqp.locator('details.card[data-tool="markets"]')
    poll_page(mqp, lambda: mq.locator('.mk-sec[data-sec="crypto"] .mk-row').count() == 15, 15)
    for mid in ('c:bitcoin', 'c:ethereum'):
        mq.locator(f'.mk-sec[data-sec="crypto"] .mk-row[data-market="{mid}"] .mk-pin').click()
        mqp.wait_for_timeout(200)
    mqp.wait_for_timeout(1000)

    def mq_gecko(since):
        return [u.split('/api/v3/')[1].split('?')[0] for u in mq_log[since:] if 'api.coingecko.com' in u]

    mq_n = len(mq_log)
    mqp.reload()
    poll_page(mqp, lambda: mq.locator('.mk-sec[data-sec="crypto"] .mk-row').count() == 15, 15)
    mqp.wait_for_timeout(2500)
    check('markets: a reload with pins and the card open makes one CoinGecko call',
          mq_gecko(mq_n) == ['coins/markets'] and mqp.locator('.topbar .ticker.stale').count() == 0, str(mq_gecko(mq_n)))
    mqp.evaluate('window.__background(true)')
    mqp.clock.fast_forward('03:00')
    mqp.wait_for_timeout(500)
    mq_n = len(mq_log)
    mqp.evaluate('window.__background(false)')
    mqp.wait_for_timeout(2500)
    check('markets: a tab return after the data aged makes one CoinGecko call', mq_gecko(mq_n) == ['coins/markets'], str(mq_gecko(mq_n)))
    mq_n = len(mq_log)
    mq.locator('select.mk-quote').focus()
    for _ in range(4):
        mqp.keyboard.press('ArrowDown')
    mqp.wait_for_timeout(1500)
    mq_q = [u for u in mq_log[mq_n:] if 'api.coingecko.com' in u]
    check('markets: four quote changes in a row make one CoinGecko call',
          len(mq_q) == 1 and 'vs_currency=cny' in mq_q[0] and mq.locator('select.mk-quote').input_value() == 'CNY',
          ' | '.join(u[30:110] for u in mq_q) + ' select=' + mq.locator('select.mk-quote').input_value())
    for mid in ('c:bitcoin', 'c:ethereum'):
        mq.locator(f'.mk-sec[data-sec="crypto"] .mk-row[data-market="{mid}"] .mk-pin').click()
        mqp.wait_for_timeout(300)
    check('markets: unpinning the last price deletes the stored snapshot',
          bool(poll_page(mqp, lambda: 'market-snapshot' not in mqp.evaluate(KV_KEYS), 5)))
    mqc.close()

    # --- weather: search, units, click-only geolocation with rounded coordinates, pin ---
    wx_log = []
    wxc = browser.new_context(viewport={'width': 1280, 'height': 800}, locale='en-GB', permissions=['geolocation'],
                              geolocation={'latitude': 38.7223456, 'longitude': -9.1393456})
    wxc.add_init_script("""(() => { const g = navigator.geolocation; const real = g.getCurrentPosition.bind(g);
      window.__geoCalls = 0; g.getCurrentPosition = (...a) => { window.__geoCalls++; return real(...a) } })()""")
    route_weather(wxc, wx_log)
    route_markets(wxc, [])
    wp = wxc.new_page()
    wx_errs = []
    wp.on('pageerror', lambda e: wx_errs.append(str(e)))
    wp.goto(f'{BASE}/#/t/weather')
    wx = wp.locator('details.card[data-tool="weather"]')
    try:
        wx.locator('input.wx-search').wait_for(timeout=20000)
    except Exception:
        pass
    wp.wait_for_timeout(1000)
    check('weather: nothing is requested and no position is read before a choice',
          not wx_log and wp.evaluate('window.__geoCalls') == 0, ' | '.join(wx_log[:2]))
    check('weather: with no place it says what to do', 'Search for a place' in wx.inner_text())
    check('weather: the card says only the name with the interface language, or rounded coordinates, leave the device',
          'rounded to about 1 km' in wx.inner_text() and 'interface language' in wx.inner_text() and 'Open-Meteo' in wx.inner_text())
    wx.locator('input.wx-search').fill('lisb')
    try:
        wx.locator('button.wx-result').first.wait_for(timeout=5000)
    except Exception:
        pass
    check('weather: a search lists places with their area and country',
          'Lisbon' in wx.locator('button.wx-result').first.inner_text() and 'Portugal' in wx.locator('button.wx-result').first.inner_text()
          and any('name=lisb' in u and 'language=en' in u for u in wx_log), ' | '.join(wx_log[-2:]))
    wx.locator('button.wx-result').first.click()
    poll_page(wp, lambda: wx.locator('.wx-day').count() == 7, 8)
    check('weather: choosing a place renders current conditions',
          wx.locator('.wx-temp').inner_text() == '21°' and wx.locator('.wx-word').inner_text() == 'Partly cloudy'
          and 'Lisbon, Portugal' in wx.locator('.wx-where').inner_text(), wx.locator('.wx-now-wrap').inner_text()[:160])
    wx_facts = wx.locator('.wx-facts').inner_text().replace('\n', ' ')
    check('weather: feels-like, humidity, wind with direction and precipitation are listed',
          all(s in wx_facts for s in ('Feels like 23°', 'Humidity 64%', 'Wind 14 km/h SW', 'Precipitation 0.2 mm')), wx_facts)
    check('weather: a 24-hour strip starting now and a 7-day list',
          wx.locator('.wx-hour').count() == 24 and wx.locator('.wx-h-time').first.inner_text() == 'Now'
          and wx.locator('.wx-day').count() == 7 and wx.locator('.wx-d-name').first.inner_text() == 'Today',
          f"{wx.locator('.wx-hour').count()} hours, {wx.locator('.wx-day').count()} days")
    check('weather: the "Now" hour shows the same reading as the headline',
          wx.locator('.wx-h-temp').first.inner_text() == wx.locator('.wx-temp').inner_text() == '21°',
          f"{wx.locator('.wx-h-temp').first.inner_text()} vs {wx.locator('.wx-temp').inner_text()}")
    check('weather: the percentages are labelled as the chance of rain',
          wx.locator('.wx-sec .group-label').first.inner_text().lower() == 'next 24 hours · % chance of rain'
          and wx.locator('.wx-dhead').inner_text().lower().split() == ['rain', 'low', 'high'],
          f"{wx.locator('.wx-sec .group-label').first.inner_text()!r} {wx.locator('.wx-dhead').inner_text()!r}")
    check('weather: weekdays are English words', wx.locator('.wx-d-name').nth(1).inner_text() in ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'),
          wx.locator('.wx-d-name').nth(1).inner_text())
    wp.set_viewport_size({'width': 390, 'height': 844})
    wp.wait_for_timeout(300)
    wx_nm, wx_wd = wx.locator('.wx-d-name').first.bounding_box() or {}, wx.locator('.wx-d-word').first.bounding_box() or {}
    check('weather: on a phone the condition word sits under the day name',
          wx.locator('.wx-d-word').first.is_visible() and wx_wd.get('y', 0) >= wx_nm.get('y', 0) + wx_nm.get('height', 0) - 1, f'{wx_nm} {wx_wd}')
    wp.set_viewport_size({'width': 1280, 'height': 800})
    wp.wait_for_timeout(300)
    check('weather: each day draws its range inside the week',
          all(wp.evaluate("() => [...document.querySelectorAll('.wx-fill')].map(f => !!f.style.width && !!f.style.left)")))
    check('weather: the forecast request carries coordinates rounded to two decimals',
          any('api.open-meteo.com' in u and 'latitude=38.72&longitude=-9.13' in u for u in wx_log), ' | '.join(u for u in wx_log if 'forecast' in u)[:200])
    check('weather: Open-Meteo is credited with a link and the non-commercial terms',
          wx.locator('.wx-foot a[href="https://open-meteo.com/"]').count() == 1 and 'non-commercial' in wx.locator('.wx-foot').inner_text())
    wx.locator('button[data-units="imperial"]').click()
    wp.wait_for_timeout(200)
    check('weather: the unit toggle converts every figure',
          wx.locator('.wx-temp').inner_text() == '71°', wx.locator('.wx-temp').inner_text())
    wx_facts = wx.locator('.wx-facts').inner_text().replace('\n', ' ')
    check('weather: imperial wind and rain read mph and inches',
          'Wind 9 mph SW' in wx_facts and 'Precipitation 0.01 in' in wx_facts and wx.locator('.wx-d-max').first.inner_text() == '75°', wx_facts)
    check('weather: a place is saved, the first one as the default',
          wx.locator('button.wx-place').count() == 1 and wx.locator('button.wx-place').first.get_attribute('aria-label') == 'Lisbon, default place')

    wx_log.clear()
    wx.locator('button.wx-geo').click()
    poll_page(wp, lambda: any('api.open-meteo.com' in u for u in wx_log), 10)
    check('weather: Use my location asks the browser once, on the click',
          wp.evaluate('window.__geoCalls') == 1)
    coords = [re.search(r'latitude=([-\d.]+)&longitude=([-\d.]+)', u) for u in wx_log if 'api.open-meteo.com' in u]
    check('weather: the position is rounded to about 1 km before it is sent',
          bool(coords) and all(m and len(m.group(1).split('.')[-1]) <= 2 and len(m.group(2).split('.')[-1]) <= 2 for m in coords)
          and any(m and m.group(1) == '38.72' and m.group(2) == '-9.14' for m in coords), ' | '.join(wx_log)[:200])
    poll_page(wp, lambda: wx.locator('button.wx-place').count() == 2, 5)
    check('weather: the located place is saved and shown',
          wx.locator('button.wx-place[aria-pressed="true"]').inner_text().strip() == 'Near 38.72, -9.14',
          wx.locator('.wx-places').inner_text())
    wx.locator('button.wx-place', has_text='Lisbon').click()
    check('weather: switching places is one click', 'Lisbon, Portugal' in wx.locator('.wx-where').inner_text())
    wx.locator('button.wx-pin').click()
    wtk = wp.locator('.topbar .ticker[data-weather]')
    check('weather: pinning puts the default place on the bar', bool(poll_page(wp, lambda: wtk.count() == 1, 5)))
    wtk_label = wtk.get_attribute('aria-label') or ''
    check('weather: the weather ticker shows a condition icon and the temperature, and reads place and condition',
          '71°' in wtk.inner_text() and wtk.locator('.tk-sym svg.ico').count() == 1, wtk.inner_text())
    check('weather: its label names the place and the condition', 'Lisbon' in wtk_label and 'partly cloudy' in wtk_label, wtk_label)
    check('weather: the chip names the place and the unit',
          wtk.locator('.tk-sym').inner_text().startswith('Lisbon') and wtk.locator('.tk-price').inner_text() == '71°F', wtk.inner_text())
    check('weather: on the place it shows, the pin reads as on the top bar',
          wx.locator('button.wx-pin').inner_text() == 'On the top bar' and wx.locator('button.wx-pin').get_attribute('aria-pressed') == 'true'
          and wx.locator('button.wx-pin svg.ico.filled').count() == 1)
    # On any other place the card says which place the bar shows and offers to switch it,
    # rather than a filled star that described the default under another place's name.
    wx.locator('button.wx-place', has_text='Near').click()
    poll_page(wp, lambda: wx.locator('.wx-bar-note').count() == 1, 3)
    check('weather: on a place the bar does not show, the card names the one it does',
          wx.locator('.wx-bar-note').inner_text() == 'Top bar shows Lisbon' and wx.locator('button.wx-pin').count() == 0
          and wx.locator('button.wx-show').inner_text() == 'Show Near 38.72, -9.14 on the top bar'
          and wx.locator('button.wx-forget').inner_text() == 'Forget this location', wx.locator('.wx-actions').inner_text())
    wx.locator('button.wx-show').click()
    check('weather: a located place shows on the bar as Here',
          bool(poll_page(wp, lambda: wtk.locator('.tk-sym').inner_text().startswith('Here'), 5)), wtk.inner_text())
    wx.locator('button.wx-place', has_text='Lisbon').click()
    wp.wait_for_timeout(200)
    check('weather: a named place reads Forget <place>', wx.locator('button.wx-forget').inner_text() == 'Forget Lisbon')
    wx.locator('button.wx-show').click()
    poll_page(wp, lambda: wtk.locator('.tk-sym').inner_text().startswith('Lisbon'), 5)
    check('weather: the pin is stored', persisted(wxc, lambda q: q.locator('.topbar .ticker[data-weather]').count() == 1))
    wp.goto(BASE)
    wp.wait_for_selector('.composer', timeout=30000)
    check('weather: the pin survives a reload', bool(poll_page(wp, lambda: wtk.count() == 1, 8)))
    wtk.click()
    check('weather: the ticker opens the Weather card', bool(poll_page(wp, lambda: wx.locator('.wx-temp').count() == 1, 10)))
    check('weather: the unit choice survives a reload',
          wx.locator('button[data-units="imperial"]').get_attribute('aria-pressed') == 'true')
    stw = wxc.new_page()
    stw_reqs = []
    stw.on('request', lambda r: stw_reqs.append(r.url) if any(h in r.url for h in MK_HOSTS + WX_HOSTS) else None)
    stw.goto(f'{BASE}/#/stage/wx{os.urandom(3).hex()}')
    stw.wait_for_selector('.app-shell', timeout=20000)
    stw.wait_for_timeout(3000)
    check('weather: stage view requests no weather', not stw_reqs and stw.locator('.ticker').count() == 0, ' | '.join(stw_reqs[:2]))
    stw.close()
    check('weather: no page error on the weather path', not wx_errs, ' | '.join(wx_errs)[:200])
    wxc.close()

    # --- tickers: a hidden tab makes no request, however long it stays hidden ---
    # The page clock jumps 20 minutes, past every refresh interval (2 min crypto, 15 min
    # weather), while the VISIBILITY harness reports the tab hidden. Coming back has to
    # refresh what fell due.
    hv_log = []
    hvc = browser.new_context(locale='en-GB')
    hvc.add_init_script(VISIBILITY)
    route_markets(hvc, hv_log)
    route_weather(hvc, hv_log)
    hvp = hvc.new_page()
    hvp.clock.install()
    hvp.goto(f'{BASE}/#/t/markets')
    hvm = hvp.locator('details.card[data-tool="markets"]')
    poll_page(hvp, lambda: hvm.locator('.mk-row[data-market="c:bitcoin"]').count() > 0, 15)
    hvm.locator('.mk-sec[data-sec="crypto"] .mk-row[data-market="c:bitcoin"] .mk-pin').click()
    hvp.evaluate("location.hash = '#/t/weather'")
    hvw = hvp.locator('details.card[data-tool="weather"]')
    hvw.locator('input.wx-search').wait_for(timeout=15000)
    hvw.locator('input.wx-search').fill('lisb')
    hvw.locator('button.wx-result').first.wait_for(timeout=5000)
    hvw.locator('button.wx-result').first.click()
    poll_page(hvp, lambda: hvw.locator('button.wx-pin').count() == 1, 8)
    hvw.locator('button.wx-pin').click()
    poll_page(hvp, lambda: hvp.locator('.topbar .ticker').count() == 2, 8)
    hvp.wait_for_timeout(1000)
    hvp.evaluate('window.__background(true)')
    hv_log.clear()
    hvp.clock.fast_forward('20:00')
    hvp.wait_for_timeout(2000)
    check('tickers: a hidden tab makes no request across 20 minutes', not hv_log, ' | '.join(hv_log[:3]))
    hvp.evaluate('window.__background(false)')
    check('tickers: returning to the tab refreshes what fell due',
          bool(poll_page(hvp, lambda: any('coingecko' in u for u in hv_log) and any('api.open-meteo.com' in u for u in hv_log), 8)),
          ' | '.join(u[:60] for u in hv_log[:4]))
    hvc.close()

    # --- room log: persistent rooms (#/r member, #/v read) on fake relays ---
    # Every log relay is faked with route_web_socket (scripts/e2e_fake_relays.py), so no frame
    # reaches a real one. A log relay that is also in NOSTR_RELAYS (purplerelay.com) carries the
    # contexts' ephemeral Trystero signaling as well, next to the real signaling relays.
    LOG_URLS = log_relay_urls()
    LOG_ONLY = [u for u in LOG_URLS if u.replace('wss://', '') not in relay_hosts()]
    lg = FakeLogRelays(LOG_URLS)
    lg_errs = []
    lg_S = base64.urlsafe_b64encode(os.urandom(16)).decode().rstrip('=')
    while re.fullmatch(r'[2-9a-hj-km-np-z]+', lg_S):  # code-shaped secrets are refused by design
        lg_S = base64.urlsafe_b64encode(os.urandom(16)).decode().rstrip('=')
    lg_ctxs = []

    def lg_ctx(label, **kw):
        c = browser.new_context(viewport={'width': 1280, 'height': 800}, **kw)
        lg.attach(c, label)
        lg_ctxs.append(c)
        return c

    def lg_page(c, url):
        pg = c.new_page()
        pg.on('pageerror', lambda e: lg_errs.append(f'pageerror: {e}'))
        pg.on('console', lambda m: lg_errs.append(m.text) if m.type == 'error' and any(
            w in m.text.lower() for w in ('content security policy', 'trustedhtml', 'trusted type', 'refused to')) else None)
        pg.on('dialog', lambda d: d.accept())
        pg.goto(url)
        pg.wait_for_selector('.composer', timeout=30000)
        return pg

    def lg_texts(pg):
        return pg.locator('.feed .msg[data-msg-id] .bubble').all_inner_texts()

    def lg_say(pg, text):
        ta = pg.locator('.composer textarea')
        ta.fill(text)
        ta.press('Enter')

    def lg_msg(pg, text):
        return pg.locator('.feed .msg[data-msg-id]', has=pg.locator('.bubble', has_text=re.compile('^' + re.escape(text) + '$')))

    def lg_saved(pg, text):
        m = lg_msg(pg, text).locator('.log-saved')
        return m.first.inner_text() if m.count() else ''

    lga = lg_ctx('a')
    pa = lg_page(lga, f'{BASE}/#/r/{lg_S}')
    poll_page(pa, lambda: pa.locator('.sys', has_text='No saved messages').count() > 0, 15)
    check('room log: a member link opens a persistent room, kept at its own address',
          bool(poll_page(pa, lambda: pa.locator('.code-chip').inner_text().strip() == 'saved room', 15)) and pa.evaluate('location.hash') == f'#/r/{lg_S}',
          f"{pa.evaluate('location.hash')} chip={pa.locator('.code-chip').inner_text()!r}")
    A_TEXTS = ['ana 1', 'ana 2', 'ana 3']
    for t in A_TEXTS:
        lg_say(pa, t)
        pa.wait_for_timeout(150)
    check('room log: each own message says it is saved on 5/5',
          bool(poll_page(pa, lambda: all(lg_saved(pa, t) == 'saved 5/5' for t in A_TEXTS), 10)), str([lg_saved(pa, t) for t in A_TEXTS]))
    lg_keys_a = {e['pubkey'] for e in lg.kind_events(LOG_URLS[0])}
    lgb = lg_ctx('b')
    pb = lg_page(lgb, f'{BASE}/#/r/{lg_S}')
    check('room log: a second device reads the history from the log before anyone speaks',
          bool(poll_page(pb, lambda: lg_texts(pb)[:3] == A_TEXTS, 15)), str(lg_texts(pb)))
    for t in ('bob 1', 'bob 2'):
        lg_say(pb, t)
        pb.wait_for_timeout(150)
    poll_page(pb, lambda: all(lg_saved(pb, t) == 'saved 5/5' for t in ('bob 1', 'bob 2')), 10)
    lg_keys_b = {e['pubkey'] for e in lg.kind_events(LOG_URLS[0])} - lg_keys_a
    check('room log: each device writes under its own outer key', len(lg_keys_a) == 1 and len(lg_keys_b) == 1, f'{lg_keys_a} {lg_keys_b}')
    ALL_TEXTS = A_TEXTS + ['bob 1', 'bob 2']
    check('room log: a message reaching a device by the log and by live chat shows once',
          bool(poll_page(pa, lambda: lg_texts(pa) == ALL_TEXTS, 10)), str(lg_texts(pa)))

    pa.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    pa.wait_for_selector('.modal input.log-link-input', timeout=5000)
    lg_links = pa.locator('.modal input.log-link-input').evaluate_all('els => els.map(e => e.value)')
    lg_modal = pa.locator('.modal').inner_text()
    LOG_WARNINGS = ['Anyone with this link can read the whole history, now and later, without asking. Treat it like a password.',
                    "Stored encrypted on 5 public relays we don't run. Deleting is a request; copies may remain.",
                    'Pasting the link into an AI tool gives that company the key.', 'History expires after 90 days.']
    check('room log: Connect shows the member link, the read link and the four warnings',
          len(lg_links) == 2 and lg_links[0].endswith(f'#/r/{lg_S}') and '#/v/' in lg_links[1]
          and 'Member link (read and post)' in lg_modal and 'Read link (read only)' in lg_modal
          and all(w in lg_modal for w in LOG_WARNINGS), str(lg_links))
    pa.keyboard.press('Escape')
    lg_R = lg_links[1].split('#/v/')[1] if len(lg_links) == 2 else ''

    # Cold read in a fresh profile from the read link alone.
    # The relays answer twice and out of order, as some were seen to.
    lg.dupes, lg.shuffle = set(LOG_URLS), set(LOG_URLS)
    lgc = lg_ctx('c')
    pc = lg_page(lgc, f'{BASE}/#/v/{lg_R}')
    check('room log: a fresh context reads every message in order from the read link, through duplicating and reordering relays',
          bool(poll_page(pc, lambda: lg_texts(pc) == ALL_TEXTS, 15)), str(lg_texts(pc)))
    lg.dupes, lg.shuffle = set(), set()
    lg_who = pc.locator('.feed .msg[data-msg-id] .who').all_inner_texts()
    check('room log: a log message names its device unless its safety number was checked',
          len(lg_who) == len(ALL_TEXTS) and all(re.search(r' · device [0-9a-f]{6}$', w) for w in lg_who), str(lg_who))
    check('room log: the read link shows the read-only banner and cannot post',
          pc.locator('.log-banner [role=status]').inner_text() == 'Read-only link: you can read this room, not post in it.'
          and pc.locator('.composer textarea').is_disabled() and pc.locator('.composer button', has_text='Send').is_disabled())
    pc.wait_for_timeout(1500)
    c_frames = [t for (lab, _u, t) in lg.frames if lab == 'c']
    check('room log: the read link joins no room: every frame it sends is about the log',
          bool(c_frames) and all('7421' in t or t.startswith('["CLOSE"') for t in c_frames)
          and not pc.locator('.code-chip:not(.hidden)').count(), str([t[:60] for t in c_frames if '7421' not in t][:3]))

    # Junk under the room's tag, and a delete of ana's message by another device.
    lg_dump = os.path.join(tempfile.gettempdir(), f'urletc-log-{os.getpid()}.json')
    with open(lg_dump, 'w') as fh:
        json.dump(lg.dump(), fh)
    # Forged by another member, who holds the write key: a record reusing ana's id, that
    # member's delete of the id, a kind 5 for ana's event, and a Lamport-poison record.
    lg_forged = json.loads(subprocess.run(['node', 'scripts/room-log-check.mjs', 'forge', lg_S, lg_dump, 'ana 1'],
                                          cwd=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'),
                                          capture_output=True, text=True, timeout=60).stdout or '{}')
    lg.publish(lg_forged.get('events', []))
    lgd = lg_ctx('d')
    pd = lg_page(lgd, f'{BASE}/#/v/{lg_R}')
    poll_page(pd, lambda: len(lg_texts(pd)) >= len(ALL_TEXTS), 15)
    pd.wait_for_timeout(500)
    check('room log: junk under the tag (bad write signature, garbage content) is not displayed',
          len(lg_forged.get('events', [])) == 6 and not any('JUNK' in t for t in lg_texts(pd)), str(lg_texts(pd)))
    check("room log: another member reusing a message's id and deleting it removes only its own copy",
          lg_texts(pd) == ALL_TEXTS, str(lg_texts(pd)))
    check('room log: an open member device keeps the message the forged delete targeted',
          'ana 1' in lg_texts(pa) and 'ana 1' in lg_texts(pb) and not any('SHADOW' in t for t in lg_texts(pa)), f'{lg_texts(pa)} {lg_texts(pb)}')
    check("room log: another member's kind 5 leaves the event on every relay",
          bool(lg_forged.get('target')) and all(lg.has_event(u, lg_forged['target']) for u in LOG_URLS))
    check('room log: a record with an out-of-range Lamport clock is not displayed', not any('POISON' in t for t in lg_texts(pd) + lg_texts(pa)))

    # Own delete: kind 5 by the device's outer key plus a del record.
    lg_forged_k5 = lg_forged.get('kind5', '')

    def lg_own_k5(u):
        return [e for e in lg.kind_events(u, 5) if e['id'] != lg_forged_k5]

    lg_msg(pa, 'ana 2').locator('button.log-del').click()
    check('room log: an own delete takes the message off this device',
          bool(poll_page(pa, lambda: 'ana 2' not in lg_texts(pa), 5)), str(lg_texts(pa)))
    check('room log: an open member device hides it live', bool(poll_page(pb, lambda: 'ana 2' not in lg_texts(pb), 10)), str(lg_texts(pb)))
    check('room log: the relays drop the deleted event (kind 5 by the same outer key)',
          bool(poll_page(pa, lambda: all(lg_own_k5(u) for u in LOG_URLS), 8))
          and all(not lg.has_event(u, t[1]) for u in LOG_URLS for k5 in lg_own_k5(u) for t in k5['tags'] if t[0] == 'e'))
    lge = lg_ctx('e')
    pe = lg_page(lge, f'{BASE}/#/v/{lg_R}')
    LEFT = ['ana 1', 'ana 3', 'bob 1', 'bob 2']
    check('room log: a reader opening later does not see the deleted message',
          bool(poll_page(pe, lambda: lg_texts(pe) == LEFT, 15)), str(lg_texts(pe)))

    # Whoever is disconnected reads the log too, also after leaving, so nothing goes there until
    # they are connected again.
    lg_pb = pa.locator('.sidebar .pgroup', has_text='Persistent room').locator('.peer', has=pa.locator('button.cut'))
    if poll_page(pa, lambda: lg_pb.count() == 1, 60):
        if not pa.locator('.sidebar').is_visible():
            pa.locator('.topbar button.roster-toggle').click()
        lg_pb.locator('button.cut').click()
        lg_say(pa, 'about bob')
        lg_url = pb.url
        pb.goto(f'{BASE}/llms.txt')
        lg_back = pa.locator('.sidebar .pgroup.cut .peer', has_text='not here now').locator('button.connect')
        lg_gone = poll_page(pa, lambda: lg_back.count() == 1, 60)
        lg_say(pa, 'about bob, gone')
        lg_told = [lg_saved(pa, t) for t in ('about bob', 'about bob, gone')]
        pb.goto(lg_url)
        pb.wait_for_selector('.composer', timeout=30000)
        poll_page(pb, lambda: 'bob 2' in lg_texts(pb), 15)
        check('room log: with somebody disconnected nothing is saved, nor once they left',
              lg_gone and lg_told == ['not saved: you disconnected somebody here'] * 2 and not any('about bob' in t for t in lg_texts(pb)), f'{lg_told} {lg_texts(pb)}')
        pa.locator('.sidebar .pgroup.cut button.connect').first.click()
        for t in ('about bob', 'about bob, gone'):
            lg_msg(pa, t).hover()
            for _ in range(2):
                lg_msg(pa, t).locator('xpath=..').locator('button.del').click()
    else:
        check('room log: the two devices meet over the room too', False, pa.locator('.sidebar').inner_text()[-300:])

    # Two relays refuse a write; the next open republishes it to them.
    lg.refuse = set(LOG_URLS[3:])
    lg_say(pa, 'two relays refuse')
    check('room log: with 2 of 5 relays refusing, a write still reports saved 3/5',
          bool(poll_page(pa, lambda: lg_saved(pa, 'two relays refuse') == 'saved 3/5', 10)), lg_saved(pa, 'two relays refuse'))
    lg.refuse = set()
    lgf = lg_ctx('f')
    pf = lg_page(lgf, f'{BASE}/#/v/{lg_R}')
    check('room log: a message sent after a Lamport-poison record is still read back',
          bool(poll_page(pf, lambda: 'two relays refuse' in lg_texts(pf), 15)), str(lg_texts(pf)))
    check('room log: the next open syncs the missing event to both relays',
          bool(poll_page(pf, lambda: all({e['id'] for e in lg.kind_events(u)} >= {e['id'] for e in lg.kind_events(LOG_URLS[0])} for u in LOG_URLS[3:]), 15)),
          str([len(lg.kind_events(u)) for u in LOG_URLS]))

    # The agent CLI reads the same transcript from the same relays.
    with open(lg_dump, 'w') as fh:
        json.dump(lg.dump(), fh)
    lg_cli = subprocess.run(['node', 'scripts/room-log-check.mjs', 'parity', lg_dump, f'https://urletc.vercel.app/#/v/{lg_R}'],
                            cwd=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'), capture_output=True, text=True, timeout=60)
    try:
        lg_cli_texts = [m['text'] for m in json.loads(lg_cli.stdout)['messages']]
    except (ValueError, KeyError):
        lg_cli_texts = None
    check('room log: the CLI reads the same messages as the app, in the same order',
          lg_cli_texts == lg_texts(pf), f'cli={lg_cli_texts} app={lg_texts(pf)} err={lg_cli.stderr[-200:]}')
    os.remove(lg_dump)

    # A code session never touches the log: no socket to a log-only relay, no log frame on the
    # relay it shares with signaling.
    lgg = lg_ctx('g')
    lg_page(lgg, f'{BASE}/#/join/lg{os.urandom(3).hex()}')
    lgg.pages[0].wait_for_timeout(4000)
    check('room log: a #/join/<code> session opens no socket to a log-only relay',
          not [u for (lab, u) in lg.opened if lab == 'g' and u in LOG_ONLY], str([u for (lab, u) in lg.opened if lab == 'g']))
    # Matched on the frame's structure: signaling frames carry random payloads in which the
    # digits 7421 turn up by chance.
    def lg_is_log_frame(t):
        try:
            f = json.loads(t)
        except ValueError:
            return False
        if not isinstance(f, list) or not f:
            return False
        if f[0] == 'EVENT' and len(f) > 1 and isinstance(f[-1], dict):
            return f[-1].get('kind') in (7421, 37421)
        if f[0] == 'REQ':
            return any(isinstance(flt, dict) and set(flt.get('kinds') or []) & {7421, 37421} for flt in f[2:])
        return False
    lg_g_log = [t[:160] for (lab, _u, t) in lg.frames if lab == 'g' and lg_is_log_frame(t)]
    check('room log: and sends no log frame to the relay it shares with signaling', not lg_g_log, str(lg_g_log[:2]))

    # Make this room persistent: S from one 16-byte CSPRNG draw; a code in a #/r/ link is refused.
    lgh = lg_ctx('h')
    lgh.add_init_script("""(() => { const real = crypto.getRandomValues.bind(crypto); window.__rnd16 = []
      crypto.getRandomValues = (a) => { const r = real(a); if (a && a.length === 16) window.__rnd16.push(btoa(String.fromCharCode(...a)).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '')); return r } })()""")
    lg_old = f'lh{os.urandom(3).hex()}'
    ph = lg_page(lgh, f'{BASE}/#/join/{lg_old}')
    # A second device in the same code room, which would replay the room's history.
    lgj = lg_ctx('j')
    pj = lg_page(lgj, f'{BASE}/#/join/{lg_old}')
    pj.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    pj.wait_for_selector('.modal', timeout=5000)
    pj.locator('.modal label', has_text='Send them to people who join by code').locator('input').check()
    pj.keyboard.press('Escape')
    # A code-tier peer specifically: every context here also shares the nearby tier, which
    # carries chat but never the member link (makePersistent sends on code and personal).
    LG_CODE_PEERS = ("() => { const g = [...document.querySelectorAll('.sidebar .pgroup')]"
                     ".find(x => x.querySelector('summary').textContent.startsWith('Code '));"
                     " return g ? g.querySelectorAll('.peer').length : 0 }")
    poll_page(ph, lambda: ph.evaluate(LG_CODE_PEERS) > 0 and pj.evaluate(LG_CODE_PEERS) > 0, 40)
    # Said by pj itself: only a device's own words are replayed, and a message from ph could
    # reach pj over the shared nearby tier first, whose messages never are.
    lg_say(pj, 'before persistence')
    poll_page(ph, lambda: 'before persistence' in lg_texts(ph), 15)
    lg_say(pj, f'read it at {BASE}/#/v/{"Rk9vYmFy" * 8}')
    lg_say(pj, f'pair with {BASE}/#/pair?s=QUJDREVGR0hJSktMTU5PUA%3D%3D')
    poll_page(ph, lambda: any('#/pair?s=' in t for t in lg_texts(ph)), 15)
    ph.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    ph.wait_for_selector('.modal button.log-make', timeout=5000)
    check('room log: Connect offers to make the room persistent, with the warnings shown first',
          all(w in ph.locator('.modal').inner_text() for w in LOG_WARNINGS))
    ph.locator('.modal button.log-make').click()
    poll_page(ph, lambda: ph.locator('.modal input.log-link-input').count() == 2, 10)
    lg_links_h = ph.locator('.modal input.log-link-input').evaluate_all('els => els.map(e => e.value)')
    lg_new = lg_links_h[0].split('#/r/')[1] if lg_links_h else ''
    check('room log: a new persistent room takes its secret from a 16-byte CSPRNG draw',
          bool(re.fullmatch(r'[A-Za-z0-9_-]{22}', lg_new)) and lg_new in ph.evaluate('window.__rnd16'), lg_new)
    check('room log: the dialog then shows both links', len(lg_links_h) == 2)
    check('room log: the member link is not written into the address bar', '#/r/' not in ph.evaluate('location.href'), ph.evaluate('location.href'))
    ph.keyboard.press('Escape')
    # The device left behind is offered the link with a Join button, and stays where it is.
    lg_offer = pj.locator('.feed .msg', has_text='#/r/').locator('button', has_text='Join persistent room')
    check('room log: a device in the old room gets the member link as a Join button, never an automatic join',
          bool(poll_page(pj, lambda: lg_offer.count() == 1, 15)) and pj.evaluate('location.hash') == f'#/join/{lg_old}', pj.evaluate('location.hash'))
    # A later joiner of the old room is replayed its history, without the member link.
    lgk = lg_ctx('k')
    pk = lg_page(lgk, f'{BASE}/#/join/{lg_old}')
    poll_page(pk, lambda: pk.locator('.history-card').count() > 0, 120)
    pk.wait_for_timeout(1000)
    lg_hist_k = pk.locator('.history-card').evaluate_all('els => els.map(e => e.textContent)')
    check("room log: the old room's replayed history leaves the member link out",
          any('before persistence' in h for h in lg_hist_k) and not any('#/r/' in h for h in lg_hist_k), str([h[:120] for h in lg_hist_k]))
    check("room log: the replayed history leaves read and pairing links out too",
          not any('#/v/' in h or '#/pair' in h for h in lg_hist_k), str([h[:120] for h in lg_hist_k]))
    ph.evaluate("location.hash = '#/r/k4mn2x7q'")
    check('room log: a join code in a #/r/ link is refused as a log secret',
          bool(poll_page(ph, lambda: ph.locator('.sys', has_text='not a persistent room link').count() > 0, 5)))

    # P2P replay and the log together: a message this device sent while every log relay
    # refused is replayed over P2P; everything the log holds is not repeated.
    pa.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    pa.wait_for_selector('.modal', timeout=5000)
    lg_share = pa.locator('.modal label', has_text='Send them to people who join by code').locator('input')
    if not lg_share.is_checked():
        lg_share.check()
    pa.keyboard.press('Escape')
    lg.refuse = set(LOG_URLS)
    lg_say(pa, 'only over p2p')
    poll_page(pa, lambda: lg_saved(pa, 'only over p2p').startswith('not saved'), 10)
    lg.refuse = set()
    lg_p2p = bool(poll_page(pb, lambda: 'only over p2p' in lg_texts(pb), 25))
    # A device that never saw it: the log gives it everything else, ana's replay the rest.
    lgi = lg_ctx('i')
    pi = lg_page(lgi, f'{BASE}/#/r/{lg_S}')
    poll_page(pi, lambda: pi.locator('.history-card').count() > 0, 40)
    pi.wait_for_timeout(1500)
    lg_hist = pi.locator('.history-card').evaluate_all('els => els.map(e => e.textContent)')  # collapsed: innerText is the summary only
    check('room log: with a message missing from the log, P2P replay still delivers it',
          lg_p2p and any('only over p2p' in h for h in lg_hist), f'p2p={lg_p2p} history={[h[:80] for h in lg_hist]}')
    check('room log: replayed and logged copies of a message collapse by id',
          all(lg_texts(pi).count(t) == 1 for t in LEFT + ['two relays refuse'])
          and not any(w in h for h in lg_hist for w in ('ana 1', 'ana 3', 'bob 1', 'two relays refuse', 'ana 2')),
          f'feed={lg_texts(pi)} history={[h[:120] for h in lg_hist]}')
    # Relays that cut a query short are not counted as read, and history does not wait for
    # the slowest: one log-only relay answers CLOSED, another never sends EOSE.
    lg.closed, lg.stall = {LOG_ONLY[0]}, {LOG_ONLY[1]}
    lgl = lg_ctx('l')
    pl = lg_page(lgl, f'{BASE}/#/v/{lg_R}')
    lg_t0 = pl.evaluate('Date.now()')
    lg_early = poll_page(pl, lambda: len(lg_texts(pl)) >= len(LEFT), 6, 0.1)
    lg_early_ms = pl.evaluate('Date.now()') - lg_t0
    check('room log: history renders once 3 relays answered, not after the slowest', bool(lg_early) and lg_early_ms < 4000, f'{lg_early_ms} ms')
    check('room log: a relay that answers CLOSED or never ends is not counted as read',
          bool(poll_page(pl, lambda: pl.locator('.sys', has_text='read from 3 of 5 relays').count() > 0, 20)),
          str(pl.locator('.sys').all_inner_texts()[-2:]))
    lg.closed, lg.stall = set(), set()

    # A read-link tab follows Rooms off from another tab and closes its log sockets.
    lgv = lg_ctx('v')
    pv = lg_page(lgv, f'{BASE}/#/v/{lg_R}')
    poll_page(pv, lambda: len(lg_texts(pv)) >= len(LEFT), 15)
    check('room log: a read-link tab holds open log sockets while rooms are on', lg.open_sockets('v') > 0)
    pn = lg_page(lgv, f'{BASE}/#/join/lv{os.urandom(3).hex()}')
    pn.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    pn.wait_for_selector('.modal input.offline-chk', timeout=5000)
    pn.locator('.modal input.offline-chk').check()
    check('room log: Rooms off in another tab closes the read-link tab\'s log sockets',
          bool(poll_page(pv, lambda: lg.open_sockets('v') == 0, 10)), f'{lg.open_sockets("v")} open')
    pn.locator('.modal input.offline-chk').uncheck()
    check('room log: and Rooms on reopens them', bool(poll_page(pv, lambda: lg.open_sockets('v') > 0, 10)))
    pn.close()

    # A persistent room survives a load with Rooms off: turning rooms on reopens it.
    lgr = lg_ctx('r')
    pr = lg_page(lgr, f'{BASE}/#/r/{lg_S}')
    poll_page(pr, lambda: pr.locator('.code-chip').inner_text().strip() == 'saved room', 20)
    pr.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    pr.wait_for_selector('.modal input.offline-chk', timeout=5000)
    pr.locator('.modal input.offline-chk').check()
    pr.wait_for_timeout(800)
    pr.goto(BASE)
    pr.wait_for_selector('.composer', timeout=30000)
    pr.wait_for_timeout(1500)
    pr.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    pr.wait_for_selector('.modal input.offline-chk', timeout=5000)
    pr.locator('.modal input.offline-chk').uncheck()
    pr.keyboard.press('Escape')
    check('room log: after a load with Rooms off, turning them on reopens the persistent room',
          bool(poll_page(pr, lambda: pr.locator('.code-chip').inner_text().strip() == 'saved room' and 'ana 1' in lg_texts(pr), 20)),
          f"chip={pr.locator('.code-chip').inner_text()!r} texts={lg_texts(pr)}")

    # With no log relay answering, the room says it is not saving.
    lg.down = set(LOG_URLS)
    lgu = lg_ctx('u')
    pu = lg_page(lgu, f'{BASE}/#/r/{lg_S}')
    lg_unsaved = poll_page(pu, lambda: pu.locator('.code-chip').inner_text().strip() == 'room, not saving', 20)
    lg.down = set()
    check('room log: a persistent room whose relays all fail says it is not saving',
          bool(lg_unsaved) and pu.locator('.sys', has_text='None of the 5 history relays answered').count() > 0,
          f"chip={pu.locator('.code-chip').inner_text()!r}")

    # A persistent room never sends its live code to the public list. Control: a code room
    # offers the invite for the same peer.
    lgp, lgq = lg_ctx('p'), lg_ctx('q')
    pp = lg_page(lgp, f'{BASE}/#/r/{lg_S}')
    pq = lg_page(lgq, f'{BASE}/#/join/lq{os.urandom(3).hex()}')
    poll_page(pp, lambda: pp.locator('.code-chip').inner_text().strip() == 'saved room', 20)
    lg_online = nearby_off(pp) and nearby_off(pq)
    for _pg in (pp, pq):
        _pg.locator('.topbar button[title*="devices & people"]').click()
        presence_box(_pg).check()
    lg_name_p = pp.locator('.sidebar input[aria-label="This device name"]').input_value()
    lg_name_q = pq.locator('.sidebar input[aria-label="This device name"]').input_value()
    lg_ctrl = poll(lambda: pq.locator('.sidebar .peer', has_text=lg_name_p).locator('button.connect[title^="Invite "]').count() == 1, 150)
    lg_seen = poll(lambda: pp.locator('.sidebar .peer', has_text=lg_name_q).count() >= 1, 30)
    check('room log: the public list offers no room-code invite from a persistent room',
          lg_online and bool(lg_ctrl) and bool(lg_seen) and pp.locator('.sidebar .peer', has_text=lg_name_q).locator('button.connect[title^="Invite "]').count() == 0,
          f'control={bool(lg_ctrl)} seen={bool(lg_seen)}')

    # Copy as text: the open room as plain text on the clipboard, with key links inside
    # messages replaced by a note.
    lg_origin = re.match(r'https?://[^/]+', BASE).group(0)
    lg_keymsg = f'see {BASE}/#/r/{lg_S} and #/v/{lg_R} and {BASE}/#/pair?s=abc%2Bdef and https://www.google.com/url?q={BASE}/%23/r/{lg_S} ok'
    lg_masked = ('see [urletc room link removed: it holds the room key] and [urletc room link removed: it holds the room key] and '
                 '[urletc pairing link removed: it holds the key shared by paired devices] and [urletc room link removed: it holds the room key] ok')
    lg_say(pa, lg_keymsg)
    lg_unsaved = poll_page(pa, lambda: lg_saved(pa, lg_keymsg) == 'not saved: holds a room or pairing link', 10)
    pc.wait_for_timeout(1000)
    check('room log: a message holding a member, read or pairing link stays out of the log, and says so',
          bool(lg_unsaved) and lg_keymsg not in lg_texts(pc), f'{lg_saved(pa, lg_keymsg)!r} {lg_texts(pc)}')
    # A client from before that gate still writes such a record; what a tab shows is masked
    # on the way out all the same.
    with open(lg_dump, 'w') as fh:
        json.dump(lg.dump(), fh)
    lg_older = json.loads(subprocess.run(['node', 'scripts/room-log-check.mjs', 'say', lg_S, lg_dump, lg_keymsg],
                                         cwd=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'),
                                         capture_output=True, text=True, timeout=60).stdout or '{}')
    lg.publish(lg_older.get('events', []))
    poll_page(pc, lambda: lg_keymsg in lg_texts(pc), 15)

    def lg_bodies(t):
        """Message texts of a Copy as text transcript: blocks after the header line, each an
        author line and then the message indented by two spaces."""
        return ['\n'.join(ln[2:] for ln in b.split('\n')[1:]) for b in t.strip('\n').split('\n\n')[1:]]

    lgc.grant_permissions(['clipboard-read', 'clipboard-write'], origin=lg_origin)
    pc.evaluate("() => navigator.clipboard.writeText(' ')")
    pc.locator('.log-banner button', has_text='Copy as text').click()
    lg_tx = clip_after(pc, lambda t: 'from a urletc room' in t)
    lg_tx_want = sorted(lg_masked if t == lg_keymsg else t for t in lg_texts(pc))
    check('room log: Copy as text on a read link copies every shown message under its author line',
          lg_tx.startswith(f'{len(lg_tx_want)} messages from a urletc room, times in UTC\n\n') and sorted(lg_bodies(lg_tx)) == lg_tx_want
          and re.search(r'\n\d{4}-\d\d-\d\d \d\d:\d\d [^\n]+ \(device [0-9a-f]{6}\)\n  ana 1\n', lg_tx) is not None
          and pc.locator('.toast', has_text=f'Copied {len(lg_tx_want)} messages as text').count() > 0, lg_tx[:300])
    check('room log: Copy as text replaces member, read and pairing links with a note and keeps the rest of the message',
          lg_S not in lg_tx and (lg_R and lg_R not in lg_tx) and 'abc%2Bdef' not in lg_tx and f'  {lg_masked}\n' in lg_tx, lg_tx[-400:])
    lga.grant_permissions(['clipboard-read', 'clipboard-write'], origin=lg_origin)
    pa.evaluate("() => navigator.clipboard.writeText(' ')")
    pa.locator('.topbar button.tool-pin[data-tool="connect"]').click()
    pa.wait_for_selector('.modal .log-share button', timeout=5000)
    pa.locator('.modal .log-share button', has_text='Copy as text').click()
    lg_tx_a = clip_after(pa, lambda t: 'from a urletc room' in t)
    check('room log: a member copies the room as text from Connect, with every message the read link copied',
          set(lg_bodies(lg_tx)) <= set(lg_bodies(lg_tx_a)) and lg_S not in lg_tx_a,
          f'missing={set(lg_bodies(lg_tx)) - set(lg_bodies(lg_tx_a))}')
    pa.locator('.modal .log-share button', has_text='Page link').click()
    pa.wait_for_selector('.modal.page-link', timeout=10000)
    check('page link: Connect hands over to the page link dialog instead of stacking on it',
          pa.locator('.modal[aria-label="Connect"]').count() == 0 and pa.locator('.modal.page-link').count() == 1)
    pa.keyboard.press('Escape')

    # The AI chat there, answered by a fake model: what is said is saved with the rest, and the
    # conversation is that room's alone.
    lg_T = base64.urlsafe_b64encode(os.urandom(15)).decode() + '-A'
    lg_long = '\n\n'.join(f'Point {i}. ' + 'It goes on for a while. ' * 9 for i in range(40))
    lg_asked = []

    def lg_model(route):
        if route.request.method != 'POST':
            return route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET'})
        lg_asked.append(route.request.post_data or '')
        said = lg_long if 'at length' in json.loads(lg_asked[-1])['messages'][-1]['content'] else 'In short.'
        route.fulfill(status=200, headers={'content-type': 'text/event-stream', 'access-control-allow-origin': '*'},
                      body='data: ' + json.dumps({'choices': [{'delta': {'content': said}}]}) + '\n\ndata: [DONE]\n\n')

    def lg_ask(pg, text, answers):
        lg_say(pg, text)
        return poll_page(pg, lambda: pg.locator('.ai-assistant').count() == answers and pg.locator('.composer .bar button.primary').inner_text().strip() == 'Send', 20)
    lgw, lgx = lg_ctx('w'), lg_ctx('x')
    lgw.route('https://generativelanguage.googleapis.com/**', lg_model)
    lg_plain = f'lw{os.urandom(3).hex()}'
    pw = lg_page(lgw, f'{BASE}/#/join/{lg_plain}')
    pw.evaluate("location.hash = '#/t/ask-ai'")
    pw.wait_for_selector('.composer .ai-bar', timeout=15000)
    pw.locator('.ai-provider').click()
    pw.locator('.ai-keys > summary').click()
    pw.locator('.ai-settings input[name=ai-provider][value=gemini]').check()
    pw.fill('.ai-settings input[type=password]', 'AIzaSyE2EKEY-0123456789abcdefghijklmn')
    pw.locator('.ai-settings button.primary', has_text='Use it').click()
    lg_first = lg_ask(pw, 'Asked before it', 1)
    pw.evaluate(f"location.hash = '#/r/{lg_T}'")
    poll_page(pw, lambda: pw.locator('.code-chip').inner_text().strip() == 'saved room', 20)
    lg_clean = poll_page(pw, lambda: pw.locator('.ai-turn').count() == 0, 5)
    lg_told = lg_ask(pw, 'Tell me at length', 1)
    check('ai in a persistent room: it has a conversation of its own, and the model is told that others read it',
          bool(lg_first and lg_clean and lg_told) and 'Asked before it' not in lg_asked[-1] and 'Other people read this conversation too' in lg_asked[-1],
          f'{lg_first} {lg_clean} {lg_told} {len(lg_asked)}')
    lg_row = pw.locator('.ai-assistant .log-meta')
    check('ai in a persistent room: a long answer is saved in parts, and says so once',
          bool(poll_page(pw, lambda: lg_row.count() == 1 and lg_row.locator('.log-saved').inner_text() == 'saved 5/5', 10)), str(lg_row.all_inner_texts()))
    px = lg_page(lgx, f'{BASE}/#/r/{lg_T}')
    lg_parts = poll_page(px, lambda: [t for t in lg_texts(px) if t.startswith('Google Gemini: ')], 15) or []
    check('ai in a persistent room: whoever opens it later reads the question and the answer, all of it, under whose words it is',
          'Tell me at length' in lg_texts(px) and len(lg_parts) == 3 and all(f'Point {i}.' in ' '.join(lg_parts) for i in range(40)), f'{len(lg_parts)} {[t[:40] for t in lg_texts(px)]}')
    pw.reload()
    lg_back = poll_page(pw, lambda: pw.locator('.ai-assistant').count() == 1 and lg_row.count() == 1 and lg_row.locator('.log-saved').inner_text() == 'saved 5/5', 25)
    check('ai in a persistent room: after a reload it is there once, with what was saved of it', bool(lg_back) and not any('Point 0.' in t for t in lg_texts(pw)),
          f"{pw.locator('.ai-assistant').count()} {lg_row.all_inner_texts()} {[t[:40] for t in lg_texts(pw)]}")
    lg_row.locator('button.log-del').click()
    check('ai in a persistent room: Delete takes all of a long answer out of the history', bool(poll_page(px, lambda: lg_texts(px) == ['Tell me at length'], 15)), str([t[:40] for t in lg_texts(px)]))
    pw.evaluate(f"location.hash = '#/join/{lg_plain}'")
    check('ai in a persistent room: back in the other room, its conversation is back',
          bool(poll_page(pw, lambda: 'Asked before it' in ' '.join(pw.locator('.ai-turn').all_inner_texts()), 20)) and pw.locator('.ai-turn').count() == 2, str(pw.locator('.ai-turn').all_inner_texts())[:200])

    # Page link from the read-link tab: sealed onto the fake relays, then opened by the page
    # function (api/page.mjs, through page-check.mjs open) from a dump of what they hold.
    lg_repo = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')

    def lg_page_open(tok):
        with open(lg_dump, 'w') as fh:
            json.dump(lg.dump(), fh)
        out = subprocess.run(['node', 'scripts/page-check.mjs', 'open', lg_dump, tok], cwd=lg_repo, capture_output=True, text=True, timeout=60)
        return json.loads(out.stdout or '{}')

    pc.locator('.log-banner button', has_text='Page link').click()
    pc.wait_for_selector('.modal.page-link', timeout=10000)
    pc.locator('.modal.page-link select').select_option('3600')
    pc.locator('.modal.page-link button', has_text='Create page link').click()
    poll_page(pc, lambda: 'Page ready' in pc.locator('.modal.page-link .page-link-status').inner_text(), 20)
    lg_pg_in = pc.locator('.modal.page-link .page-link-result input')
    lg_pg_url = lg_pg_in.input_value() if lg_pg_in.count() else ''
    lg_pg_tok = lg_pg_url.rsplit('/s/', 1)[-1]
    check('page link: the read-link tab makes a page at /s/<64-character token>',
          re.fullmatch(re.escape(lg_origin) + r'/s/[A-Za-z0-9_-]{64}', lg_pg_url) is not None, pc.locator('.modal.page-link').inner_text()[:200])
    lg_pg_pub = base64.urlsafe_b64decode(lg_pg_tok + '=' * (-len(lg_pg_tok) % 4))[16:].hex() if len(lg_pg_tok) == 64 else ''
    lg_pg_evs = {u: [e for e in lg.kind_events(u) if e['pubkey'] == lg_pg_pub] for u in LOG_URLS}
    lg_pg_n = {len(v) for v in lg_pg_evs.values()}
    check('page link: every part is on all 5 relays, signed by the key in the token, sealed and short enough for every relay',
          len(lg_pg_n) == 1 and min(lg_pg_n) >= 2 and all(e['content'].startswith('pg1.') and len(e['content']) < 4000 and lg_S not in e['content']
                                                          and any(t[0] == 'expiration' for t in e['tags']) for v in lg_pg_evs.values() for e in v), str(lg_pg_n))
    lg_pg = lg_page_open(lg_pg_tok)
    lg_pg_html = lg_pg.get('html', '')
    check('page link: the function opens it with every message the tab shows, key links replaced',
          lg_pg.get('status') == 200 and all(t in lg_pg_html for t in lg_texts(pc) if t != lg_keymsg)
          and lg_masked in lg_pg_html and lg_S not in lg_pg_html and lg_R not in lg_pg_html and '<script' not in lg_pg_html,
          f"{lg_pg.get('status')} {lg_pg_html[:200]}")
    check('page link: a new page is listed once, and focus moves to its link',
          pc.locator('.modal.page-link .page-link-item').count() == 1
          and pc.evaluate("() => document.activeElement?.matches('.modal.page-link .page-link-result input') ?? false"))
    pc.locator('.modal.page-link .page-link-result button', has_text='Stop').click()
    poll_page(pc, lambda: 'Stopped' in pc.locator('.modal.page-link .page-link-status').inner_text(), 20)
    check('page link: after Stop its row is gone and focus stays in the dialog',
          pc.locator('.modal.page-link .page-link-item').count() == 0
          and pc.evaluate("() => !!document.activeElement?.closest('.modal.page-link')"))
    check('page link: Stop ends the page: the function answers 410', lg_page_open(lg_pg_tok).get('status') == 410)
    pc.keyboard.press('Escape')
    pc.locator('.log-banner button', has_text='Page link').click()
    pc.wait_for_selector('.modal.page-link', timeout=10000)
    pc.wait_for_timeout(500)
    check('page link: a stopped page is no longer listed', pc.locator('.modal.page-link .page-link-list .page-link-item').count() == 0)
    pc.keyboard.press('Escape')

    check('room log: no CSP, Trusted Types or page error on the room log paths', not lg_errs, ' | '.join(lg_errs)[:300])
    for c in lg_ctxs:
        c.close()

    # --- connect launcher entry: pinned by default, right after Tools, unpinnable ---
    cnctx = browser.new_context()
    cnp = cnctx.new_page()
    cnp.goto(BASE)
    cnp.wait_for_selector('.composer', timeout=30000)
    cnp.wait_for_timeout(2000)
    cnp.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")

    def cn_launcher():
        tb = cnp.locator('.topbar button', has_text='Tools')
        if tb.count():
            tb.first.hover()
        try:
            cnp.wait_for_selector('.menu.tool-grid', timeout=3000)
        except Exception:
            pass
        return cnp.locator('.menu.tool-grid').count() == 1

    def cn_open_connect():
        pin = cnp.locator('.topbar button.tool-pin[data-tool="connect"]')
        if pin.count():
            pin.first.click()
        else:
            cn_launcher()
            le = cnp.locator('.menu.tool-grid button.tool-open[data-tool="connect"]')
            if le.count():
                le.first.click()
        try:
            cnp.wait_for_selector('.modal[aria-label="Connect"]', timeout=5000)
            # The dialog is drawn in steps, and the room list after a store read: wait for it,
            # or a row read straight after opening comes back missing or empty.
            cnp.wait_for_selector('.modal .recent-rooms', timeout=5000)
        except Exception:
            pass
        return cnp.locator('.modal[aria-label="Connect"]').count() == 1

    def cn_chip():
        ch = cnp.locator('button.code-chip')
        return ch.inner_text().strip().upper() if ch.count() else ''

    def cn_join(code):
        dlg = cnp.locator('.modal[aria-label="Connect"]')
        if dlg.count() == 0:  # joining closed it
            cn_open_connect()
        inp = dlg.locator('input[aria-label="Join code"]')
        if inp.count() == 0:
            return False
        inp.first.fill(code)
        inp.first.press('Enter')
        return True

    def cn_close():
        cnp.keyboard.press('Escape')
        return bool(poll(lambda: cnp.locator('.modal[aria-label="Connect"]').count() == 0, 5))

    def cn_toggle():
        return cnp.locator('.menu.tool-grid div.tool-item', has=cnp.locator('button.tool-open[data-tool="connect"]')).locator('button.pin-toggle')

    cn_pin = cnp.locator('.topbar button.tool-pin[data-tool="connect"]')
    check('connect: pinned to the topbar by default', cn_pin.count() == 1, '%d pins' % cn_pin.count())
    check('connect: pin reads Connect', (cn_pin.inner_text().strip() if cn_pin.count() else '') == 'Connect',
          repr(cn_pin.inner_text()[:40] if cn_pin.count() else 'no pin'))
    cn_prev = cnp.evaluate("() => { const b = document.querySelector('.topbar button.tool-pin[data-tool=\"connect\"]'); const q = b ? b.previousElementSibling : null; return q ? q.textContent.trim() : null }")
    check('connect: pin sits right after Tools', cn_prev == 'Tools', repr(cn_prev))
    check('connect: launcher opens on hover', cn_launcher())
    cn_entry = cnp.locator('.menu.tool-grid button.tool-open[data-tool="connect"]')
    check('connect: launcher holds a Connect entry', cn_entry.count() == 1, '%d entries' % cn_entry.count())
    check('connect: entry reads Connect beside its icon',
          (cn_entry.inner_text() if cn_entry.count() else '') == 'Connect' and cn_entry.locator('svg.ico').count() == 1,
          repr(cn_entry.inner_text()[:40] if cn_entry.count() else 'no entry'))
    check('connect: entry carries one pin toggle', cn_toggle().count() == 1, '%d toggles' % cn_toggle().count())
    check('connect: pinned entry toggle offers to take it off', (cn_toggle().get_attribute('title') if cn_toggle().count() else '') == 'Take Connect off the topbar',
          repr(cn_toggle().get_attribute('title') if cn_toggle().count() else 'no toggle'))
    check('connect: pinned entry toggle pressed', (cn_toggle().get_attribute('aria-pressed') if cn_toggle().count() else '') == 'true',
          repr(cn_toggle().get_attribute('aria-pressed') if cn_toggle().count() else 'no toggle'))
    if cn_entry.count():
        cn_entry.first.click()
    try:
        cnp.wait_for_selector('.modal[aria-label="Connect"]', timeout=5000)
    except Exception:
        pass
    check('connect: entry opens the Connect dialog', cnp.locator('.modal[aria-label="Connect"]').count() == 1,
          '%d dialogs' % cnp.locator('.modal[aria-label="Connect"]').count())
    check('connect: Escape closes the dialog', cn_close())
    # The stored ciphertext of one key, so a test can wait for a write to land: the encrypted
    # IndexedDB write runs after the click, and a reload issued first aborts it.
    STORED = """k => new Promise((res) => {
      const r = indexedDB.open('wt-data')
      r.onsuccess = () => {
        const q = r.result.transaction('kv').objectStore('kv').get(k)
        q.onsuccess = () => { const v = q.result; r.result.close(); res(v ? Array.from(v.iv).join(',') : null) }
      }
    })"""
    cn_pins_before = cnp.evaluate(STORED, 'tool-pins')
    cn_launcher()
    if cn_toggle().count():
        cn_toggle().first.click()
    check('connect: unpinning drops the topbar pin',
          bool(poll(lambda: cnp.locator('.topbar button.tool-pin[data-tool="connect"]').count() == 0, 5)),
          '%d pins' % cnp.locator('.topbar button.tool-pin[data-tool="connect"]').count())
    check('connect: the unpin is stored', bool(poll(lambda: cnp.evaluate(STORED, 'tool-pins') != cn_pins_before, 5)))
    cnp.reload()
    cnp.wait_for_selector('.composer', timeout=30000)
    cnp.wait_for_timeout(2000)
    cnp.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    check('connect: unpinned stays off the bar after reload',
          cnp.locator('.topbar button.tool-pin[data-tool="connect"]').count() == 0,
          '%d pins' % cnp.locator('.topbar button.tool-pin[data-tool="connect"]').count())
    cn_launcher()
    check('connect: unpinned entry toggle offers to pin it', (cn_toggle().get_attribute('title') if cn_toggle().count() else '') == 'Put Connect on the topbar',
          repr(cn_toggle().get_attribute('title') if cn_toggle().count() else 'no toggle'))
    if cn_toggle().count():
        cn_toggle().first.click()
    check('connect: re-pin restores the topbar pin',
          bool(poll(lambda: cnp.locator('.topbar button.tool-pin[data-tool="connect"]').count() == 1, 5)),
          '%d pins' % cnp.locator('.topbar button.tool-pin[data-tool="connect"]').count())
    cnp.mouse.click(400, 300)
    poll(lambda: cnp.locator('.menu.tool-grid').count() == 0, 5)
    cnctx.close()

    # --- recent rooms in Connect: listed newest first, named, rejoined in one press ---
    # The helpers above read `cnp` when called, so they drive this context's page.
    cnctx = browser.new_context()
    cnp = cnctx.new_page()
    cnp.goto(BASE)
    cnp.wait_for_selector('.composer', timeout=30000)
    cnp.wait_for_timeout(2000)
    cnp.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    CODE_A = 'r' + os.urandom(3).hex()
    CODE_B = 'r' + os.urandom(3).hex()
    check('rooms: opening Connect for join A', cn_open_connect())
    check('rooms: join input taken for A', cn_join(CODE_A))
    check('rooms: chip shows A after join', bool(poll(lambda: cn_chip() == CODE_A.upper(), 20)), cn_chip())
    check('rooms: join input taken for B', cn_join(CODE_B))
    check('rooms: chip shows B after join', bool(poll(lambda: cn_chip() == CODE_B.upper(), 20)), cn_chip())
    check('rooms: joining closed the dialog', bool(poll(lambda: cnp.locator('.modal[aria-label="Connect"]').count() == 0, 5)))
    check('rooms: Connect reopens on the room list', cn_open_connect())
    cn_dlg = cnp.locator('.modal[aria-label="Connect"]')
    cn_groups = cn_dlg.locator('.group-label').all_inner_texts() if cn_dlg.locator('.group-label').count() else []
    check('rooms: recent group label shown', any('rooms you were in' in t.lower() for t in cn_groups), repr(cn_groups)[:160])
    cn_row_a = cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_A)
    cn_row_b = cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_B)
    check('rooms: row A listed', bool(poll(lambda: cn_row_a.count() == 1, 5)), '%d rows' % cn_row_a.count())
    check('rooms: row B listed', cn_row_b.count() == 1, '%d rows' % cn_row_b.count())
    cn_order = cnp.evaluate("() => [...document.querySelectorAll('.modal .recent-room')].map(e => e.dataset.code)")
    check('rooms: newest room sorts first', cn_order[:2] == [CODE_B, CODE_A], repr(cn_order[:4]))
    check('rooms: B row is current', 'current' in (cn_row_b.get_attribute('class') if cn_row_b.count() else '' or ''),
          repr(cn_row_b.get_attribute('class') if cn_row_b.count() else 'no row'))
    check('rooms: current row says You are here', 'You are here' in (cn_row_b.inner_text() if cn_row_b.count() else ''),
          repr((cn_row_b.inner_text() if cn_row_b.count() else 'no row')[:80]))
    check('rooms: current row has no Join button',
          (cn_row_b.locator('button[title="Join room %s"]' % CODE_B.upper()).count() if cn_row_b.count() else -1) == 0,
          'join=%d' % (cn_row_b.locator('button[title="Join room %s"]' % CODE_B.upper()).count() if cn_row_b.count() else -1))
    check('rooms: A row offers Join with room title',
          (cn_row_a.locator('button[title="Join room %s"]' % CODE_A.upper()).count() if cn_row_a.count() else 0) == 1,
          'join=%d' % (cn_row_a.locator('button[title="Join room %s"]' % CODE_A.upper()).count() if cn_row_a.count() else -1))
    for _code, _tag in ((CODE_A, 'A'), (CODE_B, 'B')):
        _row = cnp.locator('.modal .recent-room[data-code="%s"]' % _code)
        check('rooms: %s row offers an invite copy' % _tag,
              (_row.locator('button[title="Copy the invite link for room %s"]' % _code.upper()).count() if _row.count() else 0) == 1,
              'copy=%d' % (_row.locator('button[title="Copy the invite link for room %s"]' % _code.upper()).count() if _row.count() else -1))
        check('rooms: %s row offers Forget' % _tag,
              (_row.locator('button[title="Forget room %s"]' % _code.upper()).count() if _row.count() else 0) == 1,
              'forget=%d' % (_row.locator('button[title="Forget room %s"]' % _code.upper()).count() if _row.count() else -1))
        check('rooms: %s row has a name field' % _tag,
              (_row.locator('input[aria-label="Name for room %s"]' % _code.upper()).count() if _row.count() else 0) == 1,
              'name=%d' % (_row.locator('input[aria-label="Name for room %s"]' % _code.upper()).count() if _row.count() else -1))
    cn_first_nc = cnp.evaluate("() => { const r = document.querySelector('.modal .recent-room:not(.current)'); return r ? r.dataset.code : null }")
    check('rooms: A is the first non-current row', cn_first_nc == CODE_A, repr(cn_first_nc))
    cn_name_a = cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper())
    if cn_name_a.count():
        cn_name_a.first.fill('Team')
        cn_name_a.first.press('Tab')
    check('rooms: typed name stays in the field',
          bool(poll(lambda: (cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper()).input_value()
                              if cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper()).count() else '') == 'Team', 5)),
          repr(cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper()).input_value()
               if cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper()).count() else 'no field'))
    # A fresh render reads the list from the store, so seeing the name there means the write
    # landed; reloading before that tests the race against the reload instead.
    cn_close()
    cn_open_connect()
    check('rooms: the name is in the stored list',
          bool(poll(lambda: cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper()).count() == 1
                    and cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper()).input_value() == 'Team', 5)))
    check('rooms: dialog closed before reload', cn_close())
    cnp.reload()
    cnp.wait_for_selector('.composer', timeout=30000)
    cnp.wait_for_timeout(2000)
    cnp.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    check('rooms: chip still shows B after reload', bool(poll(lambda: cn_chip() == CODE_B.upper(), 20)), cn_chip())
    check('rooms: Connect reopens after reload', cn_open_connect())
    cn_name_a2 = cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper())
    check('rooms: A name survives reload', (cn_name_a2.input_value() if cn_name_a2.count() else '') == 'Team',
          repr(cn_name_a2.input_value() if cn_name_a2.count() else 'no field'))
    cn_row_a2 = cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_A)
    cn_join_a = cn_row_a2.locator('button[title="Join room %s"]' % CODE_A.upper())
    check('rooms: A row still offers Join after reload', cn_join_a.count() == 1, 'join=%d' % cn_join_a.count())
    if cn_join_a.count():
        cn_join_a.first.click()
    check('rooms: chip shows A after list Join', bool(poll(lambda: cn_chip() == CODE_A.upper(), 20)), cn_chip())
    check('rooms: A row becomes current',
          bool(poll(lambda: 'current' in (cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_A).get_attribute('class') or ''), 10)),
          repr(cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_A).get_attribute('class')
               if cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_A).count() else 'no row'))
    cn_row_b2 = cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_B)
    check('rooms: B row then offers Join',
          bool(poll(lambda: cn_row_b2.locator('button[title="Join room %s"]' % CODE_B.upper()).count() == 1, 10)),
          'join=%d' % cn_row_b2.locator('button[title="Join room %s"]' % CODE_B.upper()).count())
    cn_forget_b = cn_row_b2.locator('button[title="Forget room %s"]' % CODE_B.upper())
    check('rooms: B row has a Forget button', cn_forget_b.count() == 1, 'forget=%d' % cn_forget_b.count())
    if cn_forget_b.count():
        cn_forget_b.first.click()
    check('rooms: Forget removes the B row',
          bool(poll(lambda: cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_B).count() == 0, 10)),
          '%d rows' % cnp.locator('.modal .recent-room[data-code="%s"]' % CODE_B).count())
    # Edits to the list read it, change it and write it whole. A rename is committed by the
    # blur that a click elsewhere causes, so renaming one room and pressing Forget on another
    # starts two edits in the same moment; run side by side, the second write would drop the
    # first edit.
    CODE_C = 'r' + os.urandom(3).hex()
    if cn_join(CODE_C):
        poll(lambda: cn_chip() == CODE_C.upper(), 20)
    cn_close()
    cn_open_connect()
    cn_other = cnp.evaluate("a => { const r = [...document.querySelectorAll('.modal .recent-room:not(.current)')].find(x => x.dataset.code !== a); return r ? r.dataset.code : null }", CODE_A)
    cn_name_a3 = cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper())
    cn_forget_o = cnp.locator('.modal button[title="Forget room %s"]' % (cn_other or '').upper())
    if cn_other and cn_name_a3.count() and cn_forget_o.count():
        cn_name_a3.first.fill('Later')
        cn_forget_o.first.click()
    check('rooms: a third room is there to forget', bool(cn_other), repr(cn_other))
    poll(lambda: cnp.locator('.modal .recent-room[data-code="%s"]' % cn_other).count() == 0, 5)
    cn_close()
    cn_open_connect()
    cn_name_a4 = cnp.locator('.modal input[aria-label="Name for room %s"]' % CODE_A.upper())
    check('rooms: a rename and a Forget made together both land',
          bool(poll(lambda: cn_name_a4.count() == 1 and cn_name_a4.input_value() == 'Later', 5))
          and cnp.locator('.modal .recent-room[data-code="%s"]' % cn_other).count() == 0,
          'name=%r other rows=%d' % (cn_name_a4.input_value() if cn_name_a4.count() else 'no field',
                                     cnp.locator('.modal .recent-room[data-code="%s"]' % cn_other).count()))
    cn_close()
    cnp.reload()
    cnp.wait_for_selector('.composer', timeout=30000)
    cn_open_connect()
    check('rooms: and both survive a reload',
          bool(poll(lambda: cn_name_a4.count() == 1 and cn_name_a4.input_value() == 'Later', 5))
          and cnp.locator('.modal .recent-room[data-code="%s"]' % cn_other).count() == 0,
          repr(cn_name_a4.input_value() if cn_name_a4.count() else 'no field'))
    cn_close()
    cnctx.close()

    # --- feed images keep their aspect ratio and open at full size ---
    # The preview sits in a flex column whose default stretch widened an image narrower than
    # the column to its full width while max-height capped the height: a portrait image
    # came out stretched sideways.
    ictx = browser.new_context(viewport={'width': 1280, 'height': 900})
    ipg = ictx.new_page()
    ipg.goto(BASE)
    ipg.wait_for_selector('.composer', timeout=30000)
    PASTE_SIZE = """async ([w, h]) => {
      const c = document.createElement('canvas'); c.width = w; c.height = h
      const g = c.getContext('2d'); g.fillStyle = '#357'; g.fillRect(0, 0, w, h)
      const dt = new DataTransfer()
      dt.items.add(new File([await new Promise(r => c.toBlob(r, 'image/png'))], 'p.png', { type: 'image/png' }))
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) }"""
    IMG_RATIO = ("(w) => { const i = document.querySelector('.feed img.preview'); if (!i || !i.complete || i.naturalWidth !== w) return null;"
                 " const r = i.getBoundingClientRect(); return { nat: i.naturalWidth / i.naturalHeight, shown: r.width / r.height } }")
    i_ratios = []
    for _w, _h in ((300, 900), (1600, 400)):
        ipg.evaluate(PASTE_SIZE, [_w, _h])
        _r = poll(lambda: ipg.evaluate(IMG_RATIO, _w), 15)
        i_ratios += [_r] if _r else []
    check('feed images: both previews render', len(i_ratios) == 2, str(i_ratios))
    check('feed images: each preview keeps its aspect ratio',
          bool(i_ratios) and all(abs(r['shown'] / r['nat'] - 1) < 0.04 for r in i_ratios), str(i_ratios))
    ipg.locator('.feed img.preview').first.click()
    i_full = ipg.evaluate("() => { const c = document.querySelector('.lightbox canvas'); return c ? [c.width, c.height] : null }")
    check('feed images: pressing a preview shows the image at its full size', i_full == [1600, 400], str(i_full))
    ipg.keyboard.press('Escape')
    check('feed images: Escape puts the full-size view away', bool(poll(lambda: ipg.locator('.lightbox').count() == 0, 3)))
    # The same by keyboard: the preview takes focus, Enter opens it, Tab stays inside the
    # dialog, and closing hands focus back to the preview.
    ipg.locator('.feed img.preview').first.focus()
    ipg.keyboard.press('Enter')
    i_kb = poll(lambda: ipg.locator('.lightbox canvas').count() == 1, 3)
    ipg.keyboard.press('Tab')
    i_in = ipg.evaluate("() => !!document.activeElement && !!document.activeElement.closest('.lightbox')")
    ipg.keyboard.press('Escape')
    i_back = ipg.evaluate("() => document.activeElement && document.activeElement.matches('.feed img.preview')")
    check('feed images: a preview opens by keyboard, keeps focus inside and returns it on close',
          bool(i_kb) and i_in and i_back, f'opened={bool(i_kb)} inside={i_in} returned={i_back}')
    ictx.close()

    # --- an expanded stage hides the composer, apart from your own live mic and camera ---
    # While a screen has the expanded stage, nothing but the stream is on screen. The mute
    # and camera-off toggles of your own live sources are the controls kept.
    # In a narrow window (under 1000px or near square) an arriving screen stays in the feed's
    # column, since expanded it would hide the messages, and Expand gives it the window; a wide
    # one keeps the chat beside it, checked at the end of this block.
    TH_CODE = 'x' + os.urandom(3).hex()
    thctx_a = browser.new_context(viewport={'width': 900, 'height': 800})
    thctx_a.add_init_script(FAKE_SCREEN + '''
      window.__pcs = []
      window.RTCPeerConnection = class extends RTCPeerConnection { constructor(...a) { super(...a); window.__pcs.push(this) } }''')
    thctx_b = browser.new_context(viewport={'width': 900, 'height': 800}, permissions=['microphone', 'camera'])
    th_a, th_b = thctx_a.new_page(), thctx_b.new_page()
    for _pg in (th_a, th_b):
        _pg.goto(f'{BASE}/#/join/{TH_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
        _pg.evaluate("() => window.dispatchEvent(new CustomEvent('wt:cover-video', { detail: false }))")
    COMPOSER_VIS = ("() => { const vis = e => !!e && getComputedStyle(e).display !== 'none' && e.getClientRects().length > 0;"
                    " return { wrap: vis(document.querySelector('.composer-wrap')), ta: vis(document.querySelector('.composer textarea')),"
                    " shown: [...document.querySelectorAll('.composer .bar > *')].filter(vis).map(e => e.title) } }")
    TH_MAX = "document.documentElement.classList.contains('stage-max')"
    th_reach = poll(lambda: 'connected' in (th_b.locator('.topbar .badge').inner_text() or ''), 150)
    check('theater: the two contexts reach each other', bool(th_reach))
    th_b.locator('.composer .bar button[title^="Share your microphone"]').click()
    poll(lambda: th_b.locator('.composer .bar button[title="Mute your microphone"]').is_visible(), 10)
    th_a.locator('.topbar button.screen-share').click()
    th_got = poll(lambda: th_b.locator('.tiles .stage-tile.kind-screen').count() == 1, 60)
    th_b.wait_for_timeout(500)
    check('theater: in a narrow window an arriving screen leaves the messages in view',
          bool(th_got) and not th_b.evaluate(TH_MAX) and not th_a.evaluate(TH_MAX) and th_b.evaluate(COMPOSER_VIS)['ta'], str(th_b.evaluate(COMPOSER_VIS)))
    for _pg in (th_a, th_b):
        _pg.locator('.tiles-head button.stage-expand').click()
    check('theater: Expand gives it the window', bool(poll(lambda: th_b.evaluate(TH_MAX) and th_a.evaluate(TH_MAX), 5)))
    th_v = th_b.evaluate(COMPOSER_VIS)
    check("theater: the viewer's composer is gone apart from its live mic's mute",
          th_v['wrap'] and not th_v['ta'] and th_v['shown'] == ['Mute your microphone'], str(th_v))
    th_s = th_a.evaluate(COMPOSER_VIS)
    check('theater: the sharer sees no composer; the topbar button stops the share',
          not th_s['wrap'] and th_a.locator('.topbar button.screen-share').inner_text() == 'Stop sharing', str(th_s))
    th_b.locator('.tiles-head button[title*="Collapse"]').click()
    check('theater: collapsing the stage brings the composer back',
          bool(poll(lambda: th_b.evaluate(COMPOSER_VIS)['ta'], 5)), str(th_b.evaluate(COMPOSER_VIS)))
    # A wide window keeps a chat column beside the expanded stage: the feed and a one-line
    # message box with Send, so a viewer keeps talking to the room during a share.
    th_b.set_viewport_size({'width': 1440, 'height': 900})
    th_b.locator('.tiles-head button.stage-expand').click()
    poll(lambda: th_b.evaluate(TH_MAX), 5)
    th_w = th_b.evaluate(COMPOSER_VIS)
    th_feed = th_b.evaluate("() => { const f = document.querySelector('.feed'), s = document.querySelector('.tiles-region');"
                            " const a = f.getBoundingClientRect(), b = s.getBoundingClientRect();"
                            " return { feed: getComputedStyle(f).display !== 'none' && a.width > 200, beside: a.left >= b.right - 1 } }")
    check('theater: on a wide window the chat stays beside the expanded stage',
          th_b.evaluate(TH_MAX) and th_feed['feed'] and th_feed['beside'] and th_w['ta']
          and 'Send to every connected device (Enter)' in th_w['shown'] and 'Attach a file' in th_w['shown']
          and 'Attach an image' not in th_w['shown'], f'{th_feed} {th_w}')
    TH_CHAT = '.tiles-head button.stage-chat'
    TH_WIDE = "() => document.querySelector('.tiles-region').getBoundingClientRect().right"
    th_right = th_b.evaluate(TH_WIDE)
    th_b.locator(TH_CHAT).click()
    th_h = th_b.evaluate(COMPOSER_VIS)
    check('theater: Hide chat gives the stage its column, and leaves the live mic its mute',
          not th_b.locator('.feed').is_visible() and not th_h['ta'] and th_h['shown'] == ['Mute your microphone']
          and th_b.evaluate(TH_WIDE) > th_right + 250, f'{th_h} {th_right} {th_b.evaluate(TH_WIDE)}')
    th_a.locator('.tiles-head button.stage-expand').click()
    for _n in range(2):
        th_a.fill('.composer textarea', f'are you there {_n}')
        th_a.press('.composer textarea', 'Enter')
    check('theater: and what arrives meanwhile is counted on the button',
          bool(poll(lambda: th_b.locator(TH_CHAT).inner_text() == 'Show chat (2)', 10)), th_b.locator(TH_CHAT).inner_text())
    th_b.locator('.tiles-head button.stage-expand').click()
    check('theater: shrinking the stage brings the messages back, with no chat button',
          th_b.locator('.feed').is_visible() and not th_b.locator(TH_CHAT).is_visible())
    th_b.locator('.tiles-head button.stage-expand').click()
    check('theater: expanded again, the chat is still hidden', not th_b.locator('.feed').is_visible() and th_b.locator(TH_CHAT).inner_text() == 'Show chat')
    th_b.locator(TH_CHAT).click()
    check('theater: Show chat brings it back', th_b.locator('.feed').is_visible() and th_b.evaluate(COMPOSER_VIS)['ta'])

    # A closer look: the wheel over the picture, around the pointer.
    th_tile = th_b.locator('.stage-tile.kind-screen:not(.own-screen)').first
    th_box = th_tile.locator('video').bounding_box()
    TH_BTNS = "(t) => [...t.querySelectorAll('.tile-ctl button')].filter((b) => b.offsetWidth).map((b) => b.className.split(' ').find((c) => c.startsWith('tile-')) || '')"
    TH_ZOOM = "(v) => { const m = new DOMMatrix(getComputedStyle(v).transform); return Math.round(m.a * 100) }"
    th_b.mouse.move(th_box['x'] + th_box['width'] / 2, th_box['y'] + th_box['height'] / 2)
    th_row = th_tile.evaluate(TH_BTNS)
    check('zoom: the button that takes a source off the stage is the first of its row, and full screen the last', th_row[0] == 'tile-leave' and th_row[-1] == 'tile-fs', str(th_row))
    for _n in range(4):
        th_b.mouse.wheel(0, -120)
    th_in = poll(lambda: th_tile.locator('video').evaluate(TH_ZOOM) > 200, 5) and th_tile.locator('.tile-zoom').inner_text()
    th_at = th_tile.locator('video').bounding_box()
    check('zoom: the wheel makes the picture larger around the pointer, inside its tile, and says how much',
          th_in == f"{th_tile.locator('video').evaluate(TH_ZOOM)}%" and abs(th_at['x'] + th_at['width'] / 2 - th_box['x'] - th_box['width'] / 2) < 3
          and th_tile.evaluate("(t) => getComputedStyle(t).overflow") == 'hidden', f'{th_in} {th_at} {th_box}')
    th_b.mouse.down()
    th_b.mouse.move(th_box['x'] + th_box['width'] / 2 + 60, th_box['y'] + th_box['height'] / 2, steps=4)
    th_b.mouse.up()
    check('zoom: dragging moves it with the pointer', abs(th_tile.locator('video').bounding_box()['x'] - th_at['x'] - 60) < 3, str(th_tile.locator('video').bounding_box()))
    th_tile.locator('.tile-fs').click()
    poll(lambda: th_b.evaluate("!!document.fullscreenElement"), 5)
    th_row = th_tile.evaluate(TH_BTNS)
    check('zoom: in full screen the last button leaves it, and none takes the source away', th_row[-1] == 'tile-fs' and 'tile-leave' not in th_row and 'tile-zoom' in th_row, str(th_row))
    th_tile.locator('.tile-fs').click()
    poll(lambda: not th_b.evaluate("!!document.fullscreenElement"), 5)
    th_leave = th_tile.locator('.tile-leave').bounding_box()
    th_tile.locator('.tile-zoom').click()
    check('zoom: pressing the number shows the whole picture', th_tile.locator('video').evaluate(TH_ZOOM) == 100 and not th_tile.locator('.tile-zoom').is_visible())
    check('zoom: the other buttons stay where they were, and the tile has the focus',
          th_tile.locator('.tile-leave').bounding_box() == th_leave and th_tile.evaluate('(t) => document.activeElement === t'), f"{th_leave} {th_tile.locator('.tile-leave').bounding_box()}")

    # What the browser is asked to send. By itself it stops at 2.5 Mb/s, which no game survives.
    ASKED = """() => window.__pcs.filter((c) => c.connectionState === 'connected').flatMap((c) => c.getSenders())
      .filter((s) => s.track?.kind === 'video').map((s) => { const e = s.getParameters().encodings[0]; return { hint: s.track.contentHint, bits: e.maxBitrate, fps: e.maxFramerate } })"""
    TH_MODE = '.stage-tile.own-screen select.share-mode'
    th_rate = th_a.locator('.stage-tile.own-screen .share-rate')
    check('share quality: the line under the picture says what the viewer gets',
          bool(poll(lambda: re.fullmatch(r'\d+p · \d+ fps · \d+\.\d Mb/s', th_rate.inner_text()), 12)), th_rate.inner_text())
    check('share quality: and its title says who does the work', 'Encoded by the' in (th_rate.get_attribute('title') or ''), str(th_rate.get_attribute('title')))
    th_auto = th_a.evaluate(ASKED)
    check('share quality: it starts on Auto, with a limit of its own',
          th_a.locator(TH_MODE).input_value() == 'auto' and len(th_auto) == 1 and th_auto[0]['hint'] == '' and th_auto[0]['bits'] >= 1e6 and th_auto[0]['fps'] == 30, str(th_auto))
    th_a.locator(TH_MODE).select_option('max')
    th_max = poll(lambda: [e for e in th_a.evaluate(ASKED) if e['fps'] == 60], 6)
    check('share quality: Maximum quality asks for 60 frames and more bits',
          bool(th_max) and th_max[0]['hint'] == 'motion' and th_max[0]['bits'] > 1.5 * th_auto[0]['bits'], f'{th_auto} {th_a.evaluate(ASKED)}')
    th_kept = []
    for th_next in ('detail', None):
        for _n in range(2):
            th_a.locator('.topbar button.screen-share').click()
            poll(lambda: th_a.locator('.stage-tile.own-screen').count() == _n, 10)
        th_kept.append(th_a.locator(TH_MODE).input_value())
        if th_next:
            th_a.locator(TH_MODE).select_option(th_next)
    check('share quality: the next share starts with the same choice, unless that was Text and detail', th_kept == ['max', 'max'], str(th_kept))
    thctx_a.close()
    thctx_b.close()

    # --- the second share on a connection ---
    # A viewer that sent nothing itself stopped answering once a first share had ended, and the sender
    # then took the link for dead. It answers a dozen times a second, or once.
    AGAIN = 'x' + os.urandom(3).hex()
    ag_ctx = [browser.new_context(viewport={'width': 900, 'height': 800}) for _ in range(2)]
    ag = []
    for _c in ag_ctx:
        _c.add_init_script(FAKE_SCREEN + COVER_OFF + '''
          window.__pcs = []
          window.RTCPeerConnection = class extends RTCPeerConnection { constructor(...a) { super(...a); window.__pcs.push(this) } }''')
        ag.append(_c.new_page())
        ag[-1].goto(f'{BASE}/#/join/{AGAIN}')
        ag[-1].wait_for_selector('.composer', timeout=30000)
    check('second share: the two contexts reach each other', bool(poll(lambda: all('connected' in (q.locator('.topbar .badge').inner_text() or '') for q in ag), 150)))
    ag_answers = lambda: ag[0].evaluate("""async () => { let n = 0
      for (const c of window.__pcs) if (c.connectionState === 'connected') (await c.getStats()).forEach((r) => { if (r.type === 'transport') n += r.packetsReceived })
      return n }""")
    ag_rates, ag_tiles = [], []
    for _n in range(3):
        ag[0].locator('.topbar button.screen-share').click()
        ag_tiles.append(bool(poll(lambda: ag[1].locator('.stage-tile.kind-screen').count() == 1, 20)))
        ag[0].wait_for_timeout(2000)
        ag_was = ag_answers()
        ag[0].wait_for_timeout(4000)
        ag_rates.append((ag_answers() - ag_was) / 4)
        ag[0].locator('.topbar button.screen-share').click()
        ag_tiles.append(bool(poll(lambda: ag[1].locator('.stage-tile').count() == 0, 20)))
    ag_live = ag[0].evaluate("window.__pcs.filter((c) => c.connectionState === 'connected').map((c) => c.getTransceivers().filter((t) => t.receiver.track.kind === 'video').length)")
    check('second share: each arrives and goes, on the connection there was', all(ag_tiles) and max(ag_live) == 3, str((ag_tiles, ag_live)))
    check('second share: the viewer goes on answering', all(x > 5 for x in ag_rates), str(ag_rates))
    for _c in ag_ctx:
        _c.close()

    # --- two devices start a source at the same moment, over a slow link ---
    # Each offers its own before the other's arrives, and one of the two has to take its offer
    # back. Everything sent between them is held for as long as that takes to happen every time.
    AT_ONCE = 'x' + os.urandom(3).hex()
    LAG = """
      const send = RTCDataChannel.prototype.send
      RTCDataChannel.prototype.send = function (d) { window.__lag ? setTimeout(() => { try { send.call(this, d) } catch {} }, window.__lag) : send.call(this, d) }
      window.__pcs = []
      window.RTCPeerConnection = class extends RTCPeerConnection { constructor(...a) { super(...a); window.__pcs.push(this) } }
      const make = RTCPeerConnection.prototype.createOffer
      RTCPeerConnection.prototype.createOffer = async function (...a) { const d = await make.apply(this, a); if (window.__slow) await new Promise((r) => setTimeout(r, window.__slow)); return d }
    """
    GOT = """async (kind) => {
      let n = 0
      for (const c of window.__pcs) if (c.connectionState === 'connected') (await c.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === kind) n += r.packetsReceived })
      return n
    }"""
    # Each screen has a sound of its own on either side.
    SCREEN_SOUND = FAKE_SCREEN + """
      const bare = navigator.mediaDevices.getDisplayMedia
      navigator.mediaDevices.getDisplayMedia = async () => {
        const s = await bare(), a = new AudioContext(), both = a.createChannelMerger(2), out = new MediaStreamAudioDestinationNode(a, { channelCount: 2 })
        for (const [side, f] of [[0, 440], [1, 900]]) { const o = a.createOscillator(); o.frequency.value = f; o.connect(both, 0, side); o.start() }
        both.connect(out)
        s.addTrack(out.stream.getAudioTracks()[0])
        return s
      }
    """
    # [[left at 440 Hz, left at 900], [right at 440, right at 900]] of the screen on the stage, in dB.
    HEARD = """async () => {
      const t = document.querySelector('.tiles .stage-tile.kind-screen video')?.srcObject?.getAudioTracks()[0]
      if (!t) return null
      const x = new AudioContext(), split = x.createChannelSplitter(2)
      x.createMediaStreamSource(new MediaStream([t])).connect(split)
      const sides = [0, 1].map((n) => { const a = x.createAnalyser(); a.fftSize = 8192; a.smoothingTimeConstant = 0; split.connect(a, n); return a })
      await new Promise((r) => setTimeout(r, 1000))
      const got = sides.map((a) => { const d = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(d); return [440, 900].map((f) => { const i = Math.round(f / (x.sampleRate / 8192)); return Math.round(Math.max(...d.slice(i - 6, i + 7), -200)) }) })
      await x.close()
      return got
    }"""
    # What each sound sent goes out as: [its Opus parameters, bits a second].
    SOUNDS_OUT = """async () => {
      const out = []
      for (const c of window.__pcs) if (c.connectionState === 'connected') for (const from of c.getSenders()) if (from.track?.kind === 'audio') { const s = await from.getStats(); s.forEach((r) => { if (r.type === 'outbound-rtp') out.push([s.get(r.codecId)?.sdpFmtpLine, r.targetBitrate]) }) }
      return out
    }"""
    ao_ctx = [browser.new_context(viewport={'width': 900, 'height': 800}, permissions=['microphone', 'camera']) for _ in range(2)]
    ao = []
    for _c in ao_ctx:
        _c.add_init_script(LAG + SCREEN_SOUND + COVER_OFF)
        ao.append(_c.new_page())
        ao[-1].goto(f'{BASE}/#/join/{AT_ONCE}')
        ao[-1].wait_for_selector('.composer', timeout=30000)
    ao_meet = poll(lambda: all('connected' in (q.locator('.topbar .badge').inner_text() or '') for q in ao), 150)
    check('at once: the two contexts reach each other', bool(ao_meet))
    for q in ao:
        q.evaluate('window.__lag = 600')
    ao[0].locator('.topbar button.screen-share').click()
    ao[1].locator('.composer .bar button[title^="Share your microphone"]').click()
    ao_scr = poll(lambda: ao[1].locator('.tiles .stage-tile.kind-screen').count() == 1 and ao[1].evaluate(GOT, 'video') > 10, 20)
    ao_mic = poll(lambda: ao[0].evaluate(GOT, 'audio') > 10, 20)
    check('at once: a screen and a microphone started together both arrive', bool(ao_scr) and bool(ao_mic), str((ao_scr, ao_mic)))
    # The other way round, on the connection that has been through it once.
    for q in ao:
        q.locator('.composer .bar button[title*="Stop sharing"]').click()
    poll(lambda: all(q.locator('.stage-tile').count() == 0 for q in ao), 10)
    ao_was = ao[1].evaluate(GOT, 'audio')
    ao[1].locator('.topbar button.screen-share').click()
    ao[0].locator('.composer .bar button[title^="Share your microphone"]').click()
    ao_scr = poll(lambda: ao[0].locator('.tiles .stage-tile.kind-screen').count() == 1 and ao[0].evaluate(GOT, 'video') > 10, 20)
    ao_mic = poll(lambda: ao[1].evaluate(GOT, 'audio') > ao_was + 10, 20)
    check('at once: and so do the next two', bool(ao_scr) and bool(ao_mic), str((ao_scr, ao_mic)))

    # --- what the sound of a share and a microphone go out as ---
    # Chromium's own choice for both is one channel of 32 kbit/s, coded as speech. A microphone gets
    # twice that, for what else is heard beside the voice.
    ao_heard = poll(lambda: (lambda h: h if h and h[0][0] > -60 and h[1][1] > -60 else None)(ao[0].evaluate(HEARD)), 15) or ao[0].evaluate(HEARD)
    check('share sound: left and right arrive apart', bool(ao_heard) and ao_heard[0][0] - ao_heard[0][1] > 40 and ao_heard[1][1] - ao_heard[1][0] > 40, str(ao_heard))
    ao_out = poll(lambda: (lambda s: s if any(x[1] == 160000 for x in s) else None)(ao[1].evaluate(SOUNDS_OUT)), 15) or ao[1].evaluate(SOUNDS_OUT)
    check('share sound: 160 kbit/s of stereo, with no second copy taking from it',
          any(x[1] == 160000 and 'stereo=1' in (x[0] or '') and 'useinbandfec' not in x[0] for x in ao_out), str(ao_out))
    ao_mic_out = poll(lambda: (lambda s: s if s and all(x[1] == 64000 for x in s) else None)(ao[0].evaluate(SOUNDS_OUT)), 15) or ao[0].evaluate(SOUNDS_OUT)
    check('a microphone still goes out as speech, at 64 kbit/s',
          bool(ao_mic_out) and all('useinbandfec=1' in (x[0] or '') and 'stereo' not in x[0] and x[1] == 64000 for x in ao_mic_out), str(ao_mic_out))

    # --- a browser that asks for another offer while one is still being made ---
    # Sent both, the other device answers both, the first answer settles the two, and the refusal of
    # the second made this side drop a device that went on listing it.
    AGAIN = "() => { for (const c of window.__pcs) if (c.connectionState === 'connected') for (let n = 0; n < 2; n++) c.dispatchEvent(new Event('negotiationneeded')) }"
    for q in ao:
        q.evaluate('window.__slow = 200')
    ao_kept = []
    for n, (q, other) in enumerate((ao, ao[::-1])):
        q.evaluate(AGAIN)
        q.wait_for_timeout(4000)
        for k, (says, hears) in enumerate(((q, other), (other, q))):
            says.locator('.composer textarea').fill(f'asked twice {n}{k}')
            says.locator('.composer textarea').press('Enter')
            ao_kept.append(bool(poll(lambda: f'asked twice {n}{k}' in hears.locator('.feed').first.inner_text(), 10)))
    check('at once: two offers asked for in one moment leave both devices hearing each other',
          all(ao_kept) and not any('Lost the connection' in q.locator('.feed').first.inner_text() for q in ao), str(ao_kept))

    # --- a share started while the other side's offer of a microphone is on its way ---
    # Its sound then goes out in the section made for that microphone, and where the picture has a
    # section too, one answer settles all of it: nothing after it says that this is no microphone.
    # What one side sends is held back until its answer to one offer and its own next one arrive together.
    HELD = """() => {
      const send = RTCDataChannel.prototype.send, held = []
      RTCDataChannel.prototype.send = function (d) { held.push(() => { try { send.call(this, d) } catch {} }) }
      window.__free = () => { RTCDataChannel.prototype.send = send; held.forEach((f) => f()) }
    }"""
    AO_SCREEN, AO_MIC, AO_STOP = '.topbar button.screen-share', '.composer .bar button[title^="Share your microphone"]', '.composer .bar button[title*="Stop sharing"]'
    for q in ao:
        q.reload()
        q.wait_for_selector('.composer', timeout=30000)
    poll(lambda: all('connected' in (q.locator('.topbar .badge').inner_text() or '') for q in ao), 150)
    for q, press in ((ao[0], AO_SCREEN), (ao[1], AO_MIC), (ao[0], AO_STOP), (None, None), (ao[1], AO_STOP), (ao[0], AO_MIC), (ao[1], AO_SCREEN)):
        if q:
            q.locator(press).click()
        else:
            ao[0].evaluate(HELD)
        ao[0].wait_for_timeout(1500)
    ao[0].evaluate('window.__free()')
    ao_out = poll(lambda: (lambda s: s if any('stereo=1' in (x[0] or '') for x in s) else None)(ao[1].evaluate(SOUNDS_OUT)), 10) or ao[1].evaluate(SOUNDS_OUT)
    check("share sound: stereo too where it goes out in the section of the other side's microphone",
          len(ao_out) == 1 and 'stereo=1' in (ao_out[0][0] or '') and 'useinbandfec' not in ao_out[0][0], str(ao_out))
    for _c in ao_ctx:
        _c.close()

    # --- video from outside your own devices arrives covered ---
    # A room link shown on a stream lets anyone watching join and share onto the stage being
    # broadcast. Their video arrives blurred and silent until Show is pressed, and once shown,
    # that device's later video is not covered again.
    CV_CODE = 'x' + os.urandom(3).hex()
    cctx_a = browser.new_context(permissions=['microphone', 'camera'])
    cctx_a.add_init_script(FAKE_SCREEN)
    cctx_b = browser.new_context()
    cv_a, cv_b = cctx_a.new_page(), cctx_b.new_page()
    for _pg in (cv_a, cv_b):
        _pg.goto(f'{BASE}/#/join/{CV_CODE}')
        _pg.wait_for_selector('.composer', timeout=30000)
    cv_reach = poll(lambda: 'connected' in (cv_a.locator('.topbar .badge').inner_text() or '')
                    and 'connected' in (cv_b.locator('.topbar .badge').inner_text() or ''), 150)
    check('cover: the two contexts reach each other', bool(cv_reach), cv_b.locator('.feed').inner_text()[-160:])
    cv_name = cv_a.locator('.sidebar input[aria-label="This device name"]').input_value()
    cv_a.locator('.composer .bar button[title^="Share your camera"]').click()
    CV_TILE = '.tiles .stage-tile.kind-cam'
    cv_got = poll(lambda: cv_b.locator(CV_TILE).count() == 1, 90)
    check('cover: the camera reaches the viewer', bool(cv_got))
    CV_STATE = ("() => { const t = document.querySelector('.tiles .stage-tile.kind-cam'); if (!t) return null;"
                " const v = t.querySelector('video'); const vis = e => !!e && getComputedStyle(e).display !== 'none';"
                " return { covered: t.classList.contains('covered'), muted: v.muted, t: v.currentTime,"
                " blur: getComputedStyle(v).filter.includes('blur'), pip: vis(t.querySelector('.tile-pip')),"
                " mute: vis(t.querySelector('.tile-mute')), text: (t.querySelector('.tile-cover-text') || {}).textContent || '' } }")
    cv_s = cv_b.evaluate(CV_STATE) if cv_got else None
    check('cover: it arrives covered, blurred and silent',
          bool(cv_s) and cv_s['covered'] and cv_s['blur'] and cv_s['muted'], str(cv_s))
    check('cover: the cover names whose video it is', bool(cv_s) and cv_name in cv_s['text'], str(cv_s))
    check('cover: nothing on the tile plays it unblurred or with sound',
          bool(cv_s) and not cv_s['pip'] and not cv_s['mute'], str(cv_s))
    check('cover: the covered video still plays, so showing it is instant',
          bool(poll(lambda: (cv_b.evaluate(CV_STATE) or {}).get('t', 0) > 0.5, 15)), str(cv_b.evaluate(CV_STATE)))
    # A covered screen does not take the stage: a stranger sharing must not rearrange it, or
    # hide the feed, before anyone chose to see it.
    cv_a.locator('.topbar button.screen-share').click()
    cv_scr = poll(lambda: cv_b.locator('.tiles .stage-tile.kind-screen.covered').count() == 1, 60)
    check('cover: a covered screen arrives without taking the stage', bool(cv_scr) and not theater(cv_b),
          'screen tiles=%d stage-max=%s' % (cv_b.locator('.tiles .stage-tile.kind-screen').count(), theater(cv_b)))
    # A recording holds the untouched tracks, so Studio offers no recording of a covered source.
    cv_b.evaluate("location.hash = '#/t/studio'")
    cv_rec = cv_b.locator('details.card[data-tool="studio"] button[title^="Covered:"]')
    check('cover: Studio will not record a covered source',
          bool(poll(lambda: cv_rec.count() >= 1, 15)) and cv_rec.first.is_disabled(), '%d covered rec buttons' % cv_rec.count())
    cv_b.evaluate("location.hash = ''")
    cv_show = cv_b.locator(CV_TILE + ' .tile-cover button')
    check('cover: it offers one Show button', cv_show.count() == 1 and cv_show.inner_text().strip() == 'Show',
          cv_show.inner_text() if cv_show.count() else 'absent')
    cv_chk = cv_b.locator(CV_TILE + ' .tile-cover input.cover-off-chk')
    check('cover: Show carries a default-checked stop-covering checkbox',
          cv_chk.count() == 1 and cv_chk.first.is_checked()
          and "Don't cover screens again" in cv_b.locator(CV_TILE + ' .tile-cover').inner_text(),
          cv_b.locator(CV_TILE + ' .tile-cover').inner_text() if cv_chk.count() else 'absent')
    if cv_show.count():
        cv_show.click()
    cv_b.evaluate("location.hash = '#/t/settings'")
    cv_b.wait_for_selector('details.card input.cover-chk', timeout=20000)
    check('cover: Show with the box checked turns cover-video off in Settings',
          not cv_b.locator('details.card input.cover-chk').last.is_checked())
    cv_b.evaluate("location.hash = ''")
    cv_open = poll(lambda: (lambda st: st and not st['covered'] and not st['blur'] and not st['muted'])(cv_b.evaluate(CV_STATE)), 5)
    check('cover: one press shows it with its sound', bool(cv_open), str(cv_b.evaluate(CV_STATE)))
    check('cover: Studio offers recording once the source is shown',
          bool(poll(lambda: cv_b.locator('details.card[data-tool="studio"] button[title^="Covered:"]').count() == 0, 5)),
          '%d still covered' % cv_b.locator('details.card[data-tool="studio"] button[title^="Covered:"]').count())
    check("cover: showing one source shows the device's other one, and the screen then takes the stage",
          bool(poll(lambda: cv_b.locator('.tiles .stage-tile.covered').count() == 0 and theater(cv_b), 5)),
          'covered=%d stage-max=%s' % (cv_b.locator('.tiles .stage-tile.covered').count(), theater(cv_b)))
    cv_a.locator('.topbar button.screen-share').click()
    poll(lambda: cv_b.locator('.tiles .stage-tile.kind-screen').count() == 0, 30)
    cv_a.locator('.composer .bar button[title*="Stop sharing"]').click()
    poll(lambda: cv_b.locator(CV_TILE).count() == 0, 30)
    cv_a.locator('.composer .bar button[title^="Share your camera"]').click()
    cv_again = poll(lambda: cv_b.locator(CV_TILE).count() == 1, 90)
    check('cover: a device already shown is not covered again',
          bool(cv_again) and (cv_b.evaluate(CV_STATE) or {}).get('covered') is False, str(cv_b.evaluate(CV_STATE)))
    # A #/stage tab in the same profile, a second screen or an OBS source on this machine,
    # meets the main tab under this device's own key, so its own camera shows there uncovered.
    cv_st = cctx_a.new_page()
    cv_st.goto(f'{BASE}/#/stage/{CV_CODE}')
    cv_st.wait_for_selector('.app-shell', timeout=20000)
    cv_own = poll(lambda: cv_st.locator(CV_TILE).count() == 1, 90)
    check("cover: a stage tab in the same profile shows this device's own camera uncovered",
          bool(cv_own) and (cv_st.evaluate(CV_STATE) or {}).get('covered') is False, str(cv_st.evaluate(CV_STATE)))
    cv_st.close()
    cctx_a.close()
    cctx_b.close()

    # --- a private room link: that room's video arrives uncovered ---
    # "?private" on a #/join link says the room is private, so on the device that opened it,
    # video from that room shows without a cover. The flag stays in its address bar, a device
    # that opened the plain link keeps the cover, and dropping the flag brings the cover back.
    PV_CODE = 'x' + os.urandom(3).hex()
    pvctx_a = browser.new_context(permissions=['microphone', 'camera'])
    pvctx_b = browser.new_context()
    pvctx_b.add_init_script(FAKE_SCREEN)
    pv_a, pv_b = pvctx_a.new_page(), pvctx_b.new_page()
    pv_a.goto(f'{BASE}/#/join/{PV_CODE}')
    pv_b.goto(f'{BASE}/#/join/{PV_CODE}?private')
    for _pg in (pv_a, pv_b):
        _pg.wait_for_selector('.composer', timeout=30000)
    pv_reach = poll(lambda: 'connected' in (pv_a.locator('.topbar .badge').inner_text() or '')
                    and 'connected' in (pv_b.locator('.topbar .badge').inner_text() or ''), 150)
    check('private: the two contexts reach each other', bool(pv_reach), pv_b.locator('.feed').inner_text()[-160:])
    check('private: the address bar keeps the flag and the code chip says the room is private',
          bool(poll(lambda: pv_b.evaluate('location.hash') == f'#/join/{PV_CODE}?private'
                    and pv_b.locator('.code-chip').inner_text().strip() == f'{PV_CODE.upper()} · private', 20)),
          f"{pv_b.evaluate('location.hash')} {pv_b.locator('.code-chip').inner_text()!r}")
    pv_a.locator('.composer .bar button[title^="Share your camera"]').click()
    pv_cam = poll(lambda: pv_b.locator(CV_TILE).count() == 1, 90)
    check('private: video from that room shows uncovered and with its sound',
          bool(pv_cam) and bool(poll(lambda: (lambda st: st and not st['covered'] and not st['blur'] and not st['muted'])(pv_b.evaluate(CV_STATE)), 10)),
          str(pv_b.evaluate(CV_STATE)))
    pv_b.locator('.topbar button.screen-share').click()
    PV_SCREEN = ("() => { const t = document.querySelector('.tiles .stage-tile.kind-screen'); return t ? t.classList.contains('covered') : null }")
    check('private: the device that opened the plain link still covers what the other shares',
          bool(poll(lambda: pv_a.evaluate(PV_SCREEN) is True, 60)), str(pv_a.evaluate(PV_SCREEN)))
    pv_b.evaluate(f"location.hash = '#/join/{PV_CODE}'")
    check('private: dropping the flag covers that room\'s video again',
          bool(poll(lambda: (pv_b.evaluate(CV_STATE) or {}).get('covered') is True
                    and pv_b.locator('.code-chip').inner_text().strip() == PV_CODE.upper(), 15)),
          f"{pv_b.evaluate(CV_STATE)} {pv_b.locator('.code-chip').inner_text()!r}")
    pvctx_a.close()
    pvctx_b.close()
    # --- whiteboard: a board every connected device shares ---
    berrs_a, berrs_b = [], []
    bctx_a = browser.new_context()
    bctx_b = browser.new_context()
    bcode = 'w' + os.urandom(3).hex()
    pa = bctx_a.new_page()
    pb = bctx_b.new_page()
    pa.on('pageerror', lambda e: berrs_a.append(str(e)))
    pb.on('pageerror', lambda e: berrs_b.append(str(e)))
    for _pg in (pa, pb):
        _pg.goto(f'{BASE}/#/join/{bcode}')
        _pg.wait_for_selector('.composer', timeout=30000)
    pa.wait_for_timeout(2000)
    pb.wait_for_timeout(2000)
    pa.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    pb.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")

    def bfeed(pg):
        return pg.locator('.feed').inner_text()

    def bops(pg):
        c = pg.locator('canvas.board')
        return c.get_attribute('data-ops') if c.count() == 1 else None

    def bcard(pg):
        return pg.locator('details.card[data-tool="board"]').last

    def bpainted(pg):
        try:
            return pg.evaluate("""() => {
              const c = document.querySelector('canvas.board')
              if (!c) return 0
              const g = c.getContext('2d')
              const d = g.getImageData(0, 0, c.width, c.height).data
              let n = 0
              for (let i = 0; i < d.length; i += 16) if (d[i] + d[i + 1] + d[i + 2] > 60) n++
              return n
            }""")
        except Exception:
            return 0

    def bdraw(pg):
        """A mouse stroke across the board canvas. False when there is no canvas."""
        if pg.locator('canvas.board').count() != 1:
            return False
        pg.locator('canvas.board').scroll_into_view_if_needed()
        box = pg.locator('canvas.board').bounding_box()
        if not box:
            return False
        x0, y0 = box['x'] + box['width'] * 0.2, box['y'] + box['height'] * 0.3
        pg.mouse.move(x0, y0)
        pg.mouse.down()
        for i in range(1, 8):
            pg.mouse.move(x0 + box['width'] * 0.07 * i, y0 + box['height'] * 0.05 * (i % 3), steps=4)
        pg.mouse.up()
        return True

    bpaired = poll(lambda: 'Secure channel established' in bfeed(pa) and 'Secure channel established' in bfeed(pb), 150)
    check('board: two contexts reach a secure channel', bool(bpaired),
          f'A: {bfeed(pa)[-120:]!r} B: {bfeed(pb)[-120:]!r}')
    pa.evaluate("location.hash = '#/t/board'")
    check('board: A opens the board', bool(poll(lambda: pa.locator('canvas.board').count() == 1, 15)),
          f'{pa.locator("canvas.board").count()} canvases')
    check('board: A draws a stroke', bdraw(pa), 'no canvas to draw on')
    check('board: A sees its own stroke', bool(poll(lambda: bops(pa) == '1', 10)), f'A data-ops={bops(pa)!r}')
    pb.evaluate("location.hash = '#/t/board'")
    check('board: B opens the board', bool(poll(lambda: pb.locator('canvas.board').count() == 1, 15)),
          f'{pb.locator("canvas.board").count()} canvases')
    check('board: B receives the stroke drawn before it opened', bool(poll(lambda: bops(pb) == '1', 30)),
          f'B data-ops={bops(pb)!r}')
    check('board: B canvas is not blank', bool(poll(lambda: (bpainted(pb) or 0) > 0, 15)),
          f'painted={bpainted(pb)}')
    check('board: B draws a stroke', bdraw(pb), 'no canvas to draw on')
    check('board: A sees the second stroke live', bool(poll(lambda: bops(pa) == '2', 30)),
          f'A data-ops={bops(pa)!r}')
    atext = bcard(pa).locator('button', has_text='Text') if bcard(pa).count() else None
    check('board: A offers Text mode', atext is not None and atext.count() == 1,
          f'{atext.count() if atext is not None else "no card"} matches')
    if atext is not None and atext.count() == 1:
        atext.click()
        # Upper left, and scrolled into view first: the feed's "Jump to latest" dock floats
        # over the lower middle of whatever card sits there.
        if pa.locator('canvas.board').count() == 1:
            pa.locator('canvas.board').scroll_into_view_if_needed()
        tbox = pa.locator('canvas.board').bounding_box() if pa.locator('canvas.board').count() == 1 else None
        if tbox:
            pa.mouse.click(tbox['x'] + tbox['width'] * 0.25, tbox['y'] + tbox['height'] * 0.3)
    tinput = bcard(pa).locator('input.board-text-input') if bcard(pa).count() else pa.locator('no-such-element')
    check('board: clicking the board in Text mode opens an input', bool(poll(lambda: tinput.count() == 1, 10)),
          f'{tinput.count()} inputs')
    if tinput.count() == 1:
        tinput.fill('hello board')
        tinput.press('Enter')
    check('board: B sees the text op', bool(poll(lambda: bops(pb) == '3', 30)), f'B data-ops={bops(pb)!r}')
    bundo = bcard(pb).locator('button', has_text='Undo') if bcard(pb).count() else pb.locator('no-such-element')
    check('board: B offers Undo', bundo.count() == 1, f'{bundo.count()} matches')
    if bundo.count() == 1:
        bundo.click()
    check('board: undo removes only the peer own stroke', bool(poll(lambda: bops(pa) == '2', 30)),
          f'A data-ops={bops(pa)!r} B data-ops={bops(pb)!r}')
    if bundo.count() == 1:
        bundo.click()
    check('board: a second undo with no own ops removes nothing',
          bool(poll(lambda: bops(pa) == '2' and bops(pb) == '2', 5)) and bops(pa) == '2',
          f'A data-ops={bops(pa)!r} B data-ops={bops(pb)!r}')
    aclear = bcard(pa).locator('button', has_text='Clear board') if bcard(pa).count() else pa.locator('no-such-element')
    check('board: A offers Clear board', aclear.count() == 1, f'{aclear.count()} matches')
    if aclear.count() == 1:
        aclear.click()
    aconfirm = bcard(pa).locator('button', has_text='Click again to clear') if bcard(pa).count() else pa.locator('no-such-element')
    check('board: the first Clear press only arms', bops(pa) == '2' and aconfirm.count() == 1,
          f'A data-ops={bops(pa)!r} armed={aconfirm.count()}')
    if aconfirm.count() == 1:
        aconfirm.first.click()
    check('board: confirming clears both boards', bool(poll(lambda: bops(pa) == '0' and bops(pb) == '0', 30)),
          f'A data-ops={bops(pa)!r} B data-ops={bops(pb)!r}')
    # The count is the board's own bookkeeping; the pixels are what a person sees.
    check('board: both canvases are blank after the clear', bool(poll(lambda: bpainted(pa) == 0 and bpainted(pb) == 0, 10)),
          f'painted A={bpainted(pa)} B={bpainted(pb)}')
    # Two cards on one page share one subscription per room. Each card used to subscribe
    # the same handler, which the fan-out holds once, so closing one card deafened the other.
    pb.evaluate("location.hash = ''")
    pb.evaluate("location.hash = '#/t/board'")
    two_cards = poll(lambda: pb.locator('canvas.board').count() == 2, 15)
    if two_cards:
        bfirst = pb.locator('.feed-item', has=pb.locator('canvas.board')).first
        bfirst.hover()
        bfirst.locator('button.del').click()
        bfirst.locator('button.del').click()
    check('board: closing one of two cards leaves one open', bool(two_cards) and bool(poll(lambda: pb.locator('canvas.board').count() == 1, 5)),
          f'{pb.locator("canvas.board").count()} cards')
    if bcard(pa).count():
        bcard(pa).locator('button', has_text='Pen').click()  # A was left in Text mode above
    bdraw(pa)
    check('board: the card left open still receives marks', bool(poll(lambda: bops(pb) == '1', 30)), f'B data-ops={bops(pb)!r}')

    def bclose(pg):
        it = pg.locator('.feed-item', has=pg.locator('canvas.board')).first
        it.hover()
        it.locator('button.del').click()
        it.locator('button.del').click()
        return poll(lambda: pg.locator('canvas.board').count() == 0, 5)

    def bopen(pg):
        pg.evaluate("location.hash = ''")
        pg.evaluate("location.hash = '#/t/board'")
        return poll(lambda: pg.locator('canvas.board').count() == 1, 15)

    # The document outlives its cards. A device that drew while the peer's card was closed
    # pushes those marks when it reopens: the peer that opened in between already counts it
    # as seen, and its hello went nowhere while no card was open here.
    bclose(pb)
    bdraw(pa)
    poll(lambda: bops(pa) == '2', 10)
    bclose(pa)
    bopen(pb)
    pb.wait_for_timeout(2000)
    bopen(pa)
    check('board: reopening pushes the marks kept while closed', bool(poll(lambda: bops(pb) == '2', 30)),
          f'A data-ops={bops(pa)!r} B data-ops={bops(pb)!r}')
    # An undo the peer missed while its card was closed stays undone when the peer reopens
    # and sends its copy back: the author repeats the delete instead of taking the mark in
    # as one nobody may remove.
    bclose(pb)
    if bcard(pa).count():
        bcard(pa).locator('button', has_text='Undo').click()
    poll(lambda: bops(pa) == '1', 10)
    bopen(pb)
    check('board: a missed undo is repeated, not resurrected',
          bool(poll(lambda: bops(pb) == '1', 30)) and not poll(lambda: bops(pa) != '1', 5),
          f'A data-ops={bops(pa)!r} B data-ops={bops(pb)!r}')
    check('board: no page errors on A', not berrs_a, ' | '.join(berrs_a)[:200])
    check('board: no page errors on B', not berrs_b, ' | '.join(berrs_b)[:200])
    bctx_a.close()
    bctx_b.close()

    # Nearby peers are anyone behind the same public IP. The board hands its document to
    # whoever opens it, so it runs on history tiers only: two contexts that meet on nearby
    # alone, each in a code room of its own, do not share it.
    #
    # LOOKUPS counts the page's lookups of its public address (probeOnce in discovery.ts, the
    # one connection whose first server lists its URLs in an array) and notes what each found.
    # With `answers`, none asks a server: they get these one after the other, the last one from
    # then on, and null is no answer. Without, they ask a server here in place of the public ones:
    # on a CI runner eight lookups in a row, over 150 s, got no answer from those.
    LOOKUPS = '''
      ((answers, server) => {
        const real = window.RTCPeerConnection
        window.__lookups = []
        window.RTCPeerConnection = class extends real {
          constructor(c) {
            const lookup = Array.isArray(c?.iceServers?.[0]?.urls)
            const given = lookup && answers.length > 0
            super(given ? { iceServers: [] } : lookup ? { iceServers: [{ urls: [server] }] } : c)
            if (!lookup) return
            const address = given ? answers[Math.min(window.__lookups.length, answers.length - 1)] : null
            const found = given ? [address ? 'given' : 'lost'] : []
            window.__lookups.push(found)
            this.addEventListener('icecandidate', (e) => e.candidate?.type === 'srflx' && found.push(e.candidate.address.includes(':') ? 'IPv6' : 'IPv4'))
            if (address) queueMicrotask(() => this.onicecandidate?.({ candidate: { type: 'srflx', address, candidate: '' } }))
          }
        }
      })(%s, %s)
    '''

    def stun_server(address):
        '''Answers every STUN binding request with this IPv4 address; returns its socket and URL.'''
        cookie = b'\x21\x12\xa4\x42'
        route = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        route.connect(('192.0.2.1', 9))  # sends nothing: it tells which address of this computer is in use
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.bind((route.getsockname()[0], 0))
        route.close()
        mapped = bytes(a ^ b for a, b in zip(socket.inet_aton(address), cookie))

        def answer():
            while True:
                try:
                    asked, sender = sock.recvfrom(2048)
                except OSError:
                    return
                if asked[:2] != b'\x00\x01' or asked[4:8] != cookie:
                    continue
                port = (sender[1] ^ 0x2112).to_bytes(2, 'big')
                sock.sendto(b'\x01\x01\x00\x0c' + asked[4:20] + b'\x00\x20\x00\x08\x00\x01' + port + mapped, sender)

        threading.Thread(target=answer, daemon=True).start()
        return sock, 'stun:%s:%d' % sock.getsockname()

    _stun, _stun_url = stun_server('203.0.113.40')

    def nearby_page(*answers):
        ctx = browser.new_context()
        ctx.add_init_script(LOOKUPS % (json.dumps(answers), json.dumps(_stun_url)))
        pg = ctx.new_page()
        pg.goto(f'{BASE}/#/join/n{os.urandom(3).hex()}')
        pg.wait_for_selector('.composer', timeout=30000)
        return pg

    met_nearby = lambda pg: 'Secure channel established' in bfeed(pg)
    lookups = lambda pg: pg.evaluate('() => window.__lookups')
    na, nb = nearby_page(), nearby_page()
    _nmet = poll(lambda: met_nearby(na) and met_nearby(nb), 150)
    check('board nearby: two contexts meet on nearby only', bool(_nmet), f'A {lookups(na)} {bfeed(na)[-120:]!r} B {lookups(nb)} {bfeed(nb)[-120:]!r}')
    bopen(na)
    bdraw(na)
    poll(lambda: bops(na) == '1', 10)
    bopen(nb)
    nb.wait_for_timeout(5000)
    _nst = bcard(nb).locator('.muted.small').last.inner_text() if bcard(nb).count() else ''
    check('board nearby: the document is not replayed to a nearby peer', bops(nb) == '0' and 'Not connected' in _nst,
          f'B data-ops={bops(nb)!r} status={_nst!r}')
    nb.context.close()

    # --- nearby: a lookup of the public address that comes back empty is made again ---
    # On a busy network two in a row can lose their answers. The page then had no nearby room
    # until a reload, or sat alone in the one named after its IPv6 address. The answers are given,
    # and `nw` is there for each of them to find.
    _here, _v6, _elsewhere = '198.51.100.7', '2001:db8::5', '203.0.113.7'
    nw = nearby_page(_here)
    nl, ns, nn = nearby_page(None, None, _here), nearby_page(_v6, _v6, _here), nearby_page(_elsewhere, _here)
    check('nearby: with no answer to its first two lookups, a page looks again and meets the others', bool(poll(lambda: met_nearby(nl), 90)),
          f'{lookups(nl)} {bfeed(nl)[-120:]!r}')
    check('nearby: from the room of its IPv6 address it moves to the one the network shares', bool(poll(lambda: met_nearby(ns), 90)),
          f'{lookups(ns)} {bfeed(ns)[-120:]!r}')
    _nn_before = met_nearby(nn), lookups(nn)
    nn.evaluate("() => window.dispatchEvent(new Event('online'))")
    check("nearby: on another network a page is in that one's room, and moves here once the connection changes",
          _nn_before == (False, [['given']]) and bool(poll(lambda: met_nearby(nn), 90)), f'{_nn_before} {lookups(nn)} {bfeed(nn)[-120:]!r}')
    # Switched off, it stops looking.
    no = nearby_page(None)
    _no_looked = poll(lambda: len(lookups(no)) == 2, 20)
    no.wait_for_timeout(500)
    no.evaluate(NEARBY_OFF)
    no.wait_for_timeout(7000)
    check('nearby: switched off while it had no answer, it does not look again', bool(_no_looked) and len(lookups(no)) == 2, str(lookups(no)))
    for _pg in (na, nw, nl, ns, nn, no):
        _pg.context.close()
    _stun.close()

    # --- a relay socket that never opens is given up ---
    # A handshake that loses its packets leaves the socket in CONNECTING for a minute and more,
    # and other tabs' sockets to that server wait behind it. Here the first socket to every
    # relay stays there for good.
    HUNG = '''
      ((hosts) => {
        const real = window.WebSocket
        window.__hung = []
        window.WebSocket = class extends real {
          constructor(u, p) {
            const host = new URL(u).host
            if (!hosts.includes(host) || window.__hung.includes(host)) return void super(u, p)
            window.__hung.push(host)
            return Object.assign(new EventTarget(), { url: `${u}/`, readyState: 0, send() {}, close() { this.readyState = 3; this.onclose?.(new CloseEvent('close')) } })
          }
        }
      })(%s)
    '''
    _hroom = 'w' + os.urandom(3).hex()
    hpages = []
    for _hosts in (relay_hosts(), []):
        _hc = browser.new_context()
        _hc.add_init_script(HUNG % json.dumps(_hosts))
        _pg = _hc.new_page()
        _pg.goto(f'{BASE}/#/join/{_hroom}')
        _pg.wait_for_selector('.composer', timeout=30000)
        nearby_off(_pg)
        hpages.append(_pg)
    _ht = time.time()
    _hmet = poll(lambda: all(met_nearby(_pg) for _pg in hpages), 60)
    check('relays: sockets that never open are closed after 15 s and made again, so the device still connects',
          bool(_hmet) and len(hpages[0].evaluate('() => window.__hung')) == len(relay_hosts()), f'{time.time() - _ht:.0f} s, {bfeed(hpages[0])[-160:]!r}')
    for _pg in hpages:
        _pg.context.close()

    # --- an answer that a relay refuses goes over the others ---
    # Trystero answers an offer over the one relay whose copy of it came first, and waits 23 s for a
    # connection before it tries again. Here the first relay to be handed an answer refuses all of them.
    REFUSES = '''
      (() => {
        const real = window.WebSocket
        window.WebSocket = class extends real {
          send(data) {
            if (!/"content":"[^}]*"answer/.test(data)) return super.send(data)
            window.__refusing ??= { by: this.url, at: performance.now() }
            if (window.__refusing.by !== this.url) super.send(data)
          }
        }
        window.__met = 0
        const seen = setInterval(() => {
          if (!document.querySelector('.feed')?.textContent.includes('Secure channel established')) return
          window.__met = performance.now()
          clearInterval(seen)
        }, 50)
      })()
    '''
    _rroom = 'w' + os.urandom(3).hex()
    rpages = []
    for _ in range(2):
        _rc = browser.new_context()
        _rc.add_init_script(REFUSES)
        _pg = _rc.new_page()
        _pg.goto(f'{BASE}/#/join/{_rroom}')
        _pg.wait_for_selector('.composer', timeout=30000)
        nearby_off(_pg)
        rpages.append(_pg)
    poll(lambda: all(_pg.evaluate('window.__met') for _pg in rpages), 90)
    _rtook = [_pg.evaluate('window.__refusing ? (window.__met || Infinity) - window.__refusing.at : null') for _pg in rpages]
    check('relays: a refused answer reaches the other device over another relay, with no wait for the next try',
          any(x is not None for x in _rtook) and all(x is None or x < 15000 for x in _rtook), f'{_rtook} {bfeed(rpages[0])[-160:]!r}')
    for _pg in rpages:
        _pg.context.close()

    # --- stage view: a #/stage tab only watches ---
    # Often opened as an OBS browser source in the same profile. Joining its room used to
    # store it as the room this device rejoins and add it to the recent rooms.
    def sv_chip(pg):
        c = pg.locator('.code-chip')
        return c.inner_text().strip() if c.count() else ''

    svc = browser.new_context()
    sv_home = 'sh' + os.urandom(3).hex()
    sv_a = svc.new_page()
    sv_a.goto(f'{BASE}/#/join/{sv_home}')
    sv_a.wait_for_selector('.composer', timeout=20000)
    poll(lambda: sv_chip(sv_a) == sv_home.upper(), 15)
    sv_a.wait_for_timeout(1000)
    sv_a.close()
    sv_s = svc.new_page()
    sv_s.goto(f'{BASE}/#/stage/sv{os.urandom(3).hex()}')
    sv_s.wait_for_selector('.app-shell', timeout=20000)
    sv_s.wait_for_timeout(4000)
    sv_s.close()
    sv_b = svc.new_page()
    sv_b.goto(f'{BASE}/')
    sv_b.wait_for_selector('.composer', timeout=20000)
    _sv_got = poll(lambda: sv_chip(sv_b) or None, 15)
    check('stage view: the room this device rejoins is left as it was', _sv_got == sv_home.upper(), repr(_sv_got))
    svc.close()

    # --- handshake replay: an hs is valid only on the connection it was signed for ---
    # M, a room member, keeps the hs A sent it and replays it from a second context M2. The
    # signature used to cover only A's ephemeral key and the room, so it verified on any
    # connection in the room and B marked M2 ready, verified and named as A, uncovering its
    # video. It covers the connection's DTLS certificates now. Captured and substituted at
    # the JSON layer, below Trystero's framing: M records hs payloads it parses, and M2
    # serialises A's in place of its own.
    HS_HOOK = r"""(() => {
      window.__hsIn = []
      const isHs = (v) => v && typeof v === 'object' && typeof v.eph === 'string' && typeof v.idPub === 'string' && typeof v.sig === 'string'
      const parse = JSON.parse
      JSON.parse = function (...a) { const v = parse.apply(this, a); try { if (isHs(v)) window.__hsIn.push(v) } catch {} return v }
      const str = JSON.stringify
      JSON.stringify = function (v, ...r) { return str.call(this, window.__replayHs && isHs(v) ? window.__replayHs : v, ...r) }
    })()"""
    hroom = 'h' + os.urandom(3).hex()
    hctxs = []

    def hs_boot(init=''):
        c = browser.new_context()
        c.add_init_script(init + HS_HOOK)
        pg = c.new_page()
        hctxs.append(c)
        # Each starts alone and drops nearby before entering the room, so the only hs M
        # records is A's for this room, and B meets the others on this room alone.
        pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
        pg.wait_for_selector('.composer', timeout=30000)
        pg.wait_for_timeout(1500)
        pg.evaluate("() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
        pg.wait_for_timeout(1500)
        pg.evaluate('window.__hsIn = []')
        return pg

    hpa, hpm = hs_boot(), hs_boot()
    hpa.evaluate(f"location.hash = '#/join/{hroom}'")
    hpm.evaluate(f"location.hash = '#/join/{hroom}'")
    _hcap = poll(lambda: hpm.evaluate('window.__hsIn.length') >= 1, 120)
    check('hs replay: M records the hs A sent it', bool(_hcap))
    if _hcap:
        _hsa = hpm.evaluate('window.__hsIn[0]')
        _hname = _hsa['name']
        hpb = hs_boot()
        hpb.evaluate(f"location.hash = '#/join/{hroom}'")
        _hmet = poll(lambda: bfeed(hpb).count(f'Secure channel established with {_hname}.') >= 1, 120)
        check('hs replay: B meets A', bool(_hmet), bfeed(hpb)[-160:])
        hp2 = hs_boot(f'window.__replayHs = {json.dumps(_hsa)};')
        hp2.evaluate(f"location.hash = '#/join/{hroom}'")
        _hrej = poll(lambda: 'Rejected a peer with an invalid signature' in bfeed(hpb), 90)
        hpb.wait_for_timeout(3000)
        _hn = bfeed(hpb).count(f'Secure channel established with {_hname}.')
        check('hs replay: B turns away the hs replayed from a second peer', bool(_hrej), bfeed(hpb)[-200:])
        check('hs replay: B holds A once, not a second peer posing as A', _hn == 1, f'{_hn} channels named {_hname}')
    for c in hctxs:
        c.close()

    # --- relay: a TURN relay set per device in Settings, used by every connection after ---
    # turn.invalid never resolves, so nothing is relayed and no real credential is involved.
    # The init script records the ICE list of every RTCPeerConnection the page builds, and of
    # every setConfiguration that changes one already open (Trystero recycles its pooled
    # offers instead of rebuilding them), which is the only place the relay can be seen
    # taking effect. A setConfiguration the browser refuses is recorded as failed.
    RL_LOG = """
      (() => {
        const Orig = window.RTCPeerConnection
        window.__iceLog = []
        window.__pcs = []
        const urlsOf = cfg => ((cfg && cfg.iceServers) || []).flatMap(s => [].concat(s.urls))
        const relayOnly = cfg => !!cfg && cfg.iceTransportPolicy === 'relay'
        class Recorded extends Orig {
          constructor(cfg, ...rest) {
            window.__iceLog.push({ urls: urlsOf(cfg), relayOnly: relayOnly(cfg), kind: 'new' })
            super(cfg, ...rest)
            window.__pcs.push(this)
          }
        }
        const set = Orig.prototype.setConfiguration
        Orig.prototype.setConfiguration = function (cfg) {
          const rec = { urls: urlsOf(cfg), relayOnly: relayOnly(cfg), kind: 'set', failed: false }
          window.__iceLog.push(rec)
          try {
            return set.call(this, cfg)
          } catch (e) {
            rec.failed = true
            throw e
          }
        }
        window.RTCPeerConnection = Recorded
      })()
    """
    RL_SNIPPET = '''const iceServers = [
      {
        urls: "stun:stun.relay.metered.ca:80",
      },
      {
        urls: "turn:turn.invalid:80",
        username: "fakeuser01",
        credential: "fakecred01",
      },
      {
        urls: "turn:turn.invalid:80?transport=tcp",
        username: "fakeuser01",
        credential: "fakecred01",
      },
      {
        urls: "turn:turn.invalid:443",
        username: "fakeuser01",
        credential: "fakecred01",
      },
      {
        urls: "turns:turn.invalid:443?transport=tcp",
        username: "fakeuser01",
        credential: "fakecred01",
      },
    ];'''
    rctx = browser.new_context()
    rctx.add_init_script(RL_LOG)
    rpg = rctx.new_page()
    rerrs = []
    rpg.on('pageerror', lambda e: rerrs.append(str(e)))
    rpg.goto(BASE)
    rpg.wait_for_selector('.composer', timeout=30000)

    def rl_card():
        return rpg.locator('details.card[data-tool="settings"]').last

    def rl_open():
        rpg.evaluate("location.hash = '#/t/settings'")
        try:
            rl_card().locator('p.turn-status').wait_for(state='attached', timeout=15000)
        except Exception:
            pass

    def rl_status():
        s = rl_card().locator('p.turn-status')
        return s.inner_text() if s.count() else ''

    def rl_msg():
        m = rl_card().locator('p.turn-msg')
        return m.inner_text() if m.count() and m.is_visible() else ''

    def rl_log():
        return rpg.evaluate('window.__iceLog || []')

    rl_open()
    check('relay: a fresh profile has no relay, and Settings says what that costs',
          'No relay server' in rl_status() and 'carrier-grade NAT' in rl_status(), rl_status())
    rl_in = rl_card().locator('textarea.turn-input')
    # Rooms joined at boot have already built their pooled offers by now.
    poll(lambda: any(r['kind'] == 'new' and not r['relayOnly'] for r in rl_log()), 30)
    rl_mark0 = len(rl_log())
    rl_in.fill(RL_SNIPPET)
    rl_card().locator('button', has_text='Save').click()
    check('relay: the pasted dashboard snippet is saved and named by its host',
          bool(poll(lambda: 'turn.invalid' in rl_status() and 'set on this device' in rl_status(), 10)), rl_status())
    check('relay: the status names the transports and no credential',
          '(UDP, TCP, TLS)' in rl_status() and 'fakecred01' not in rl_status() and 'fakeuser01' not in rl_status(), rl_status())
    check('relay: the textarea is cleared, so the credential does not stay on screen',
          rl_in.input_value() == '', rl_in.input_value()[:60])
    # Without a reload: the connections already open (the pooled offers the next peer is
    # answered with) take the relay at once.
    rl_live = poll(lambda: [r for r in rl_log()[rl_mark0:] if r['kind'] == 'set'], 10) or []
    check('relay: saving hands the relay to connections already open, without a reload',
          bool(rl_live) and all('turn:turn.invalid:80' in r['urls'] and not r['failed'] for r in rl_live),
          str(rl_live[:2]))
    # Saving runs the check. turn.invalid never resolves, so the check has to give up, and
    # within its 8 s timeout rather than hang.
    rl_said = poll(lambda: 'did not answer' in rl_msg(), 15)
    check('relay: saving checks the relay and reports that it did not answer', bool(rl_said), rl_msg())
    rl_t0 = rpg.evaluate('Date.now()')
    rl_card().locator('button', has_text='Check relay').click()
    rl_again = poll(lambda: 'did not answer' in rl_msg() and not rl_card().locator('button', has_text='Check relay').is_disabled(), 15)
    rl_ms = rpg.evaluate('Date.now()') - rl_t0
    check('relay: Check relay reports no answer within its timeout', bool(rl_again) and rl_ms < 10000, f'{rl_ms} ms: {rl_msg()}')
    check('relay: the check ran over the relay alone, with only the saved addresses',
          any(r['relayOnly'] and r['urls'] and all(u.startswith(('turn:', 'turns:')) for u in r['urls']) for r in rl_log()),
          str([r for r in rl_log() if r['relayOnly']][:2]))
    for bad, why in (('[{"urls":"http://x"}]', 'an http: address'), ('just some words', 'plain text')):
        rl_in.fill(bad)
        rl_card().locator('button', has_text='Save').click()
        rl_err = poll(lambda: rl_card().locator('p.turn-msg.settings-error').count() == 1 and 'expected' in rl_msg().lower(), 5)
        check(f'relay: {why} is refused with a reason', bool(rl_err), rl_msg())
        check(f'relay: {why} leaves the saved relay in place', 'turn.invalid' in rl_status(), rl_status())
    check('relay: no error text repeats the credential', 'fakecred01' not in rl_msg(), rl_msg())
    # turn.invalid fails its DNS lookup and gathering ends in about 0.1 s, so the timeout is
    # only exercised by a relay that drops packets: 192.0.2.1 (TEST-NET-1) is never routed and
    # gathering against it does not end on its own. The check must give up at its 8 s timer.
    rl_in.fill('[{"urls":"turn:192.0.2.1:3478","username":"fakeuser01","credential":"fakecred01"}]')
    rl_t0 = rpg.evaluate('Date.now()')
    rl_card().locator('button', has_text='Save').click()
    rl_silent = poll(lambda: 'did not answer' in rl_msg() and not rl_card().locator('button', has_text='Check relay').is_disabled(), 20)
    rl_ms = rpg.evaluate('Date.now()') - rl_t0
    check('relay: a relay that never answers is given up on at the timeout, not before or long after',
          bool(rl_silent) and '192.0.2.1' in rl_status() and 7000 <= rl_ms < 11000, f'{rl_ms} ms: {rl_msg()} | {rl_status()}')
    rl_in.fill(RL_SNIPPET)
    rl_card().locator('button', has_text='Save').click()
    poll(lambda: 'turn.invalid' in rl_status() and 'did not answer' in rl_msg(), 15)
    # At rest the store is encrypted, so the credential must not sit in IndexedDB as text.
    rl_plain = rpg.evaluate("""async () => {
      const dec = new TextDecoder()
      const flat = v => JSON.stringify(v, (k, x) => x instanceof ArrayBuffer ? dec.decode(x)
        : ArrayBuffer.isView(x) ? dec.decode(x) : x)
      let hit = false
      for (const d of await indexedDB.databases()) {
        const db = await new Promise((ok, no) => { const q = indexedDB.open(d.name); q.onsuccess = () => ok(q.result); q.onerror = no })
        for (const name of db.objectStoreNames) {
          const all = await new Promise(ok => { const q = db.transaction(name).objectStore(name).getAll(); q.onsuccess = () => ok(q.result) })
          if (flat(all).includes('fakecred01')) hit = true
        }
        db.close()
      }
      return hit
    }""")
    check('relay: the credential is not stored as plain text', rl_plain is False, str(rl_plain))

    rpg.reload()
    rpg.wait_for_selector('.composer', timeout=30000)
    rl_open()
    check('relay: a reload keeps the relay', bool(poll(lambda: 'turn.invalid' in rl_status(), 10)), rl_status())
    check('relay: the paste is not shown back after a reload', rl_card().locator('textarea.turn-input').input_value() == '')
    RL_CODE = 'r' + os.urandom(3).hex()
    rpg.evaluate(f"location.hash = '#/join/{RL_CODE}'")
    rl_used = poll(lambda: any(r['kind'] == 'new' and 'turn:turn.invalid:80' in r['urls'] for r in rl_log() if not r['relayOnly']), 30)
    check('relay: connections built after a reload carry the saved relay', bool(rl_used), str(rl_log()[-2:]))
    rl_conns = [r['urls'] for r in rl_log() if not r['relayOnly']]
    check('relay: every connection keeps the ICE list at four addresses or fewer',
          bool(rl_conns) and all(len(u) <= 4 for u in rl_conns), str([len(u) for u in rl_conns]))
    check("relay: the paste's own STUN and its fourth TURN address never reach a connection",
          bool(rl_conns) and not any('stun:stun.relay.metered.ca:80' in u or 'turn:turn.invalid:443' in u for u in rl_conns),
          str(rl_conns[-1:]))

    rl_open()
    # Marked before Remove: the pooled offers changed in place by it are connections after
    # it too, and when the new peer answers one of them no connection is built at all.
    rl_mark = len(rl_log())
    rl_rm = rl_card().locator('button', has_text='Remove')
    if rl_rm.count():
        rl_rm.click()
    check('relay: Remove goes back to no relay', bool(poll(lambda: 'No relay server' in rl_status(), 5)), rl_status())
    # What shows the removal is the ICE list of connections from then on, in the same page:
    # the pooled offers changed in place and any connection built for the new room.
    RL_CODE2 = 's' + os.urandom(3).hex()
    rpg.evaluate(f"location.hash = '#/join/{RL_CODE2}'")
    rctx_b = browser.new_context()
    rctx_b.add_init_script(RL_LOG)
    rpg_b = rctx_b.new_page()
    rpg_b.on('pageerror', lambda e: rerrs.append('B: ' + str(e)))
    rpg_b.goto(f'{BASE}/#/join/{RL_CODE2}')
    rpg_b.wait_for_selector('.composer', timeout=30000)
    rl_met = poll(lambda: 'connected' in (rpg.locator('.topbar .badge').inner_text() or '')
                  and 'connected' in (rpg_b.locator('.topbar .badge').inner_text() or ''), 150)
    check('relay: a device joining after Remove connects', bool(rl_met), rpg.locator('.topbar .badge').inner_text())
    # Removal reaches the open connections synchronously as setConfiguration records, so
    # what precedes the first of them was built before Remove took effect.
    rl_seg = rl_log()[rl_mark:]
    rl_first = next((i for i, r in enumerate(rl_seg) if r['kind'] == 'set'), 0)
    rl_after = [r for r in rl_seg[rl_first:] if not r['relayOnly']]
    check('relay: connections after Remove carry no relay, in the same page',
          bool(rl_after) and not any(u.startswith(('turn:', 'turns:')) for r in rl_after for u in r['urls'])
          and not any(r.get('failed') for r in rl_after),
          str(rl_after[:2]))
    # A direct link must not be marked as relayed: the marker reads the selected pair, and
    # neither side has a relay now. The first stats read runs on the first 2 s pass after
    # the link is up, so 3 s is past it.
    rpg.wait_for_timeout(3000)
    check('relay: a direct link shows connected without a relay badge',
          'connected' in row_states(rpg) and rpg.locator('.peer .peer-relay').count() == 0,
          f"{row_states(rpg)} relay={rpg.locator('.peer .peer-relay').count()}")
    rctx_b.close()
    check('relay: no page errors', not rerrs, ' | '.join(rerrs)[:200])
    rctx.close()

    # --- relay only: every connection through the relay, from the next load ---
    # Trystero's pool of offering connections is built once per page, so the policy is
    # page-wide and a change applies from a reload. Room connections carry STUN plus the
    # relay; the bare TURN list also appears from iceServers validation, which never gathers.
    roctx = browser.new_context()
    roctx.add_init_script(RL_LOG)
    ropg = roctx.new_page()
    ropg.goto(BASE)
    ropg.wait_for_selector('.composer', timeout=30000)

    def ro_card():
        ropg.evaluate("location.hash = '#/t/settings'")
        c = ropg.locator('details.card[data-tool="settings"]').last
        c.locator('input.relay-only-chk').wait_for(state='attached', timeout=15000)
        return c

    def ro_rooms(relay):
        return [r for r in ropg.evaluate('window.__iceLog || []') if r['kind'] == 'new' and r['relayOnly'] == relay
                and any(u.startswith('stun:') for u in r['urls']) and any(u.startswith(('turn:', 'turns:')) for u in r['urls'])]

    def ro_stun(only=False):
        # Connections that would reach a STUN server: room connections carry STUN plus the
        # relay, nearby's public-address probe STUN alone. iceServers validation builds
        # TURN-only lists that never gather.
        return [r for r in ropg.evaluate('window.__iceLog || []') if r['kind'] == 'new' and r['urls']
                and (all if only else any)(u.startswith('stun:') for u in r['urls'])]

    def ro_chip():
        c = ropg.locator('button.code-chip')
        return c.inner_text().strip() if c.is_visible() else ''

    roc = ro_card()
    ro_chk = roc.locator('input.relay-only-chk')
    check('relay only: off, and unavailable with no relay', not ro_chk.is_checked() and ro_chk.is_disabled())
    roc.locator('textarea.turn-input').fill(RL_SNIPPET)
    roc.locator('button', has_text='Save').click()
    check('relay only: available once a relay is set', bool(poll(lambda: not ro_chk.is_disabled(), 10)))
    ro_chk.check()
    _ro_apply = roc.locator('button', has_text='Reload to apply')
    check('relay only: asks for a reload to apply', _ro_apply.is_visible())
    # The stored value is on and the page still runs with it off, so a Settings opened again
    # before the reload has to say so too.
    ropg.evaluate("location.hash = '#/'")
    roc = ro_card()
    _ro_apply = roc.locator('button', has_text='Reload to apply')
    check('relay only: a reopened Settings still asks for the reload', _ro_apply.is_visible())
    _ro_apply.click()
    ropg.wait_for_selector('.composer', timeout=30000)
    _ro_rel = poll(lambda: ro_rooms(True), 30) or []
    ropg.wait_for_timeout(3000)
    check('relay only: after the reload every room connection is relay-only', bool(_ro_rel) and not ro_rooms(False),
          f'{len(_ro_rel)} relay-only, direct: {ro_rooms(False)[:1]}')
    # The nearby room is named after the public IP, so it would give the address away.
    check('relay only: nearby stays off, without its STUN probe', not ro_stun(only=True), str(ro_stun(only=True)[:1]))
    _ro_code = poll(ro_chip, 20)
    roc = ro_card()
    roc.locator('button', has_text='Remove').click()
    poll(lambda: 'No relay server' in roc.locator('p.turn-status').inner_text(), 10)
    ropg.reload()
    ropg.wait_for_selector('.composer', timeout=30000)
    check('relay only: with no relay left, no room joins and the feed says why',
          bool(poll(lambda: 'no relay server is set, so no room connects' in feed_text(ropg), 15)), feed_text(ropg)[-200:])
    ropg.wait_for_timeout(3000)
    check('relay only: with no relay, no connection is built at all', not ro_stun(), str(ro_stun()[:1]))
    roc = ro_card()
    check('relay only: still switchable off with no relay', roc.locator('input.relay-only-chk').is_enabled())
    # What was held back joins once a relay is saved, the stored code room included: the
    # refusal kept it rather than clearing it.
    roc.locator('textarea.turn-input').fill(RL_SNIPPET)
    roc.locator('button', has_text='Save').click()
    _ro_back = poll(ro_chip, 20)
    check('relay only: saving a relay joins the code room it held back', bool(_ro_code) and _ro_back == _ro_code,
          f'{_ro_back!r} vs {_ro_code!r}')
    roctx.close()

    # --- rooms off: the tools alone, reachable by no one ---
    # Every WebSocket the page opens is kept, so the rendezvous sockets can be seen closing.
    WS_LOG = """
      (() => {
        const Orig = window.WebSocket
        window.__ws = []
        window.WebSocket = class extends Orig {
          constructor(...a) {
            super(...a)
            window.__ws.push(this)
          }
        }
      })()
    """
    ofctx = browser.new_context()
    ofctx.add_init_script(RL_LOG)
    ofctx.add_init_script(WS_LOG)
    ofpg = ofctx.new_page()
    of_ws = []
    ofpg.on('websocket', lambda w: of_ws.append(w.url))
    ofpg.goto(f'{BASE}/')
    ofpg.wait_for_selector('.composer', timeout=30000)

    def of_chip():
        c = ofpg.locator('button.code-chip')
        return c.inner_text().strip() if c.is_visible() else ''

    def of_toggle(off):
        ofpg.locator('.topbar button[data-tool="connect"]').click()
        _c = ofpg.locator('.modal input.offline-chk')
        _c.wait_for(timeout=5000)
        _c.check() if off else _c.uncheck()

    _OF_LIVE_WS = "window.__ws.filter((w) => w.readyState < 2).map((w) => w.url)"
    _OF_LIVE_PC = "window.__pcs.filter((p) => p.connectionState !== 'closed').length"
    _of_code = poll(of_chip, 20)
    poll(lambda: ofpg.evaluate(_OF_LIVE_WS), 15)
    # A second tab of the same device has to follow, or it keeps the device reachable.
    ofpg2 = ofctx.new_page()
    ofpg2.goto(f'{BASE}/')
    ofpg2.wait_for_selector('.composer', timeout=30000)
    poll(lambda: ofpg2.locator('button.code-chip').is_visible(), 20)
    of_toggle(True)
    check('rooms off: Connect shrinks to the switch', bool(poll(lambda: ofpg.locator('.modal .group-label').count() == 0, 5)))
    ofpg.keyboard.press('Escape')
    check('rooms off: the code room is left and the chip goes', bool(poll(lambda: not of_chip(), 10)))
    check('rooms off: the topbar says Offline', ofpg.locator('.topbar .badge').first.inner_text().strip() == 'Offline',
          ofpg.locator('.topbar .badge').first.inner_text())
    # Trystero keeps its relay sockets and peer connections after the last room is left.
    check('rooms off: switched on a running page, every relay socket closes',
          bool(poll(lambda: not ofpg.evaluate(_OF_LIVE_WS), 10)), str(ofpg.evaluate(_OF_LIVE_WS))[:160])
    # A connection Trystero builds for a signal it was still handling closes a tick later.
    check('rooms off: and every peer connection closes', bool(poll(lambda: ofpg.evaluate(_OF_LIVE_PC) == 0, 5)),
          str(ofpg.evaluate(_OF_LIVE_PC)))
    # The room-link button would mint a code to share; held back, it would only be queued and
    # replace the stored room once rooms come back on.
    _of_link_btn = ofpg.locator('.topbar button.room-link')
    if _of_link_btn.is_visible():
        _of_link_btn.click()
        check('rooms off: the room-link button says rooms are off and mints nothing',
              bool(poll(lambda: any('Rooms are off' in t for t in ofpg.locator('.toast').all_inner_texts()), 3)),
              str(ofpg.locator('.toast').all_inner_texts()))
    ofpg.wait_for_timeout(6000)
    check('rooms off: no relay socket reopens', not ofpg.evaluate(_OF_LIVE_WS), str(ofpg.evaluate(_OF_LIVE_WS))[:160])
    check('rooms off: the other tab of the device follows',
          bool(poll(lambda: ofpg2.locator('.topbar .badge').first.inner_text().strip() == 'Offline'
                    and not ofpg2.evaluate(_OF_LIVE_WS), 10)), str(ofpg2.evaluate(_OF_LIVE_WS))[:160])
    ofpg2.close()
    of_toggle(False)
    ofpg.keyboard.press('Escape')
    _of_back = poll(of_chip, 30)
    check('rooms on: the same code room comes back on the running page', bool(_of_code) and _of_back == _of_code,
          f'{_of_back!r} vs {_of_code!r}')
    # Going offline is one press away, not only a checkbox inside Connect: the roster holds a
    # Go offline button at its head, the status chip opens it, and Tools lists an entry.
    _of_status = ofpg.locator('.topbar button.status-chip')
    if not ofpg.locator('.sidebar button.offline-toggle').is_visible():
        ofpg.locator('.topbar button.roster-toggle').click()
    _of_side = ofpg.locator('.sidebar button.offline-toggle')
    check('go offline: the roster has a Go offline switch, and no public-list switch beside it',
          bool(poll(lambda: _of_side.is_visible(), 3)) and _of_side.get_attribute('aria-label') == 'Go offline'
          and ofpg.locator('.sidebar input[type=checkbox]').count() == 0)
    # The chip opens the roster at a press, and Enter held a moment longer presses nothing in it.
    ofpg.locator('.topbar button.roster-toggle').click()
    _of_status.focus()
    for _ in range(3):
        ofpg.keyboard.down('Enter')
    ofpg.keyboard.up('Enter')
    _of_side.focus()
    ofpg.keyboard.down('Tab'), ofpg.keyboard.up('Tab')
    ofpg.wait_for_timeout(300)
    check('go offline: a held Enter on the chip opens the roster and goes no further',
          _of_side.is_visible() and _of_side.get_attribute('aria-label') == 'Go offline', str(_of_side.get_attribute('aria-label')))
    _of_side.click()
    check('go offline: one press goes offline and the chip says so',
          bool(poll(lambda: _of_status.inner_text().strip() == 'Offline' and not ofpg.evaluate(_OF_LIVE_WS), 10)), _of_status.inner_text())
    _of_status.click()
    check('go offline: the Offline chip opens the roster on the switch',
          bool(poll(lambda: ofpg.evaluate("document.activeElement?.classList.contains('offline-toggle')"), 3)))
    check('go offline: the button is the way back', _of_side.get_attribute('aria-label') == 'Reconnect', str(_of_side.get_attribute('aria-label')))
    _of_side.click()
    check('go online: pressing it again brings the code room back', poll(of_chip, 30) == _of_code, str(of_chip()))
    ofpg.locator('.topbar button', has_text='Tools').first.click()
    _of_entry = ofpg.locator('.menu.tool-grid button.tool-open[data-tool="offline"]')
    check('go offline: Tools lists it as an entry that can be pinned to the bar',
          bool(poll(lambda: _of_entry.count() == 1, 3)) and 'Go offline' in _of_entry.inner_text(),
          _of_entry.inner_text() if _of_entry.count() else 'absent')
    ofpg.keyboard.press('Escape')
    check('rooms on: the relay sockets reopen', bool(poll(lambda: ofpg.evaluate(_OF_LIVE_WS), 15)))
    of_toggle(True)
    ofpg.keyboard.press('Escape')
    poll(lambda: not of_chip(), 10)
    ofpg.reload()
    ofpg.wait_for_selector('.composer', timeout=30000)
    of_ws.clear()
    ofpg.wait_for_timeout(8000)
    check('rooms off: after a reload no relay socket opens', not [u for u in of_ws if u.startswith('wss://')], str(of_ws[:3]))
    check('rooms off: after a reload no peer connection is built', not ofpg.evaluate('window.__iceLog || []'),
          str(ofpg.evaluate('window.__iceLog || []'))[:160])
    _of_link = f'zz{os.urandom(3).hex()}'
    ofpg.evaluate(f"location.hash = '#/join/{_of_link}'")
    check('rooms off: a #/join link is refused out loud',
          bool(poll(lambda: 'Rooms are off, so this device did not join' in feed_text(ofpg), 8)), feed_text(ofpg)[-160:])
    of_toggle(False)
    ofpg.keyboard.press('Escape')
    _of_back = poll(of_chip, 30)
    check('rooms on again: the room refused while off is the one joined',
          (_of_back or '').lower().replace('-', '') == _of_link, f'{_of_back!r} vs {_of_link!r}')
    ofctx.close()

    # --- composer collapse: a manual, persisted toggle that keeps the control row ---
    # Collapsing is deliberately not wired to sharing: it only ever moves when the toggle
    # is clicked, so this drives the toggle and nothing else.
    kctx = browser.new_context()
    kpg = kctx.new_page()
    kerrs = []
    kpg.on('pageerror', lambda e: kerrs.append(str(e)))
    kpg.goto(BASE)
    kpg.wait_for_selector('.composer', timeout=30000)
    kpg.wait_for_timeout(1200)

    ktoggle = kpg.locator('.composer .bar button.composer-toggle')
    kta = kpg.locator('.composer textarea')

    def kh(sel):
        return kpg.eval_on_selector(sel, 'e => e.getBoundingClientRect().height')

    def kshut():
        return kpg.eval_on_selector('.composer-wrap', "e => e.classList.contains('composer-collapsed')")

    check('composer: the collapse toggle sits on the control row', ktoggle.count() == 1)
    check('composer: it starts expanded and reports that state',
          not kshut() and ktoggle.get_attribute('aria-expanded') == 'true',
          str(ktoggle.get_attribute('aria-expanded')))

    # Grow the box before measuring: a one-line composer gives back too little height to
    # tell a real collapse apart from sub-pixel layout noise.
    kta.click()
    kpg.keyboard.type('draft line one')
    for _ in range(3):
        kpg.keyboard.press('Shift+Enter')
        kpg.keyboard.type('another draft line')
    kpg.wait_for_timeout(400)
    kseen = lambda: kpg.evaluate("() => document.querySelector('.composer-wrap').getBoundingClientRect().top - document.querySelector('.feed').getBoundingClientRect().top")
    open_ta, open_wrap, open_feed = kh('.composer textarea'), kh('.composer-wrap'), kseen()
    check('composer: typing grows the box, so autosize is live while expanded',
          open_ta > 55, str(open_ta))

    open_icon = ktoggle.locator('svg.ico').inner_html()
    ktoggle.click()
    kpg.wait_for_timeout(400)
    shut_wrap, shut_feed = kh('.composer-wrap'), kseen()
    check('composer: clicking the toggle collapses it', kshut() and not kta.is_visible())
    check('composer: the toggle flips to the expand state',
          ktoggle.get_attribute('aria-expanded') == 'false' and ktoggle.locator('svg.ico').count() == 1
          and ktoggle.locator('svg.ico').inner_html() != open_icon,
          str(ktoggle.get_attribute('aria-expanded')))
    check('composer: collapsing gives up the typing area',
          shut_wrap < open_wrap - 40, '%.1f -> %.1f' % (open_wrap, shut_wrap))
    check('composer: the feed takes the height the composer gave up',
          shut_feed > open_feed + 40, '%.1f -> %.1f' % (open_feed, shut_feed))
    # The min-content floor on .composer-wrap is what stops the feed squeezing the bar off
    # screen. Collapsing has to shrink under it by removing content, never by lifting it.
    check('composer: the collapsed row is still floored at the control bar',
          shut_wrap >= kh('.composer .bar'), '%.1f vs bar %.1f' % (shut_wrap, kh('.composer .bar')))
    check('composer: Send and the share controls stay reachable while collapsed',
          kpg.locator('.composer .bar button.primary').is_visible()
          and kpg.locator('.composer .bar button[title^="Share your screen"]').is_visible()
          and ktoggle.is_visible())

    # send() clears the draft and re-runs autosize. A display:none textarea reports
    # scrollHeight 0, so without the guard this real click leaves `height: 0px` inline.
    kpg.locator('.composer .bar button.primary').click()
    kpg.wait_for_timeout(700)
    check('composer: Send still sends the draft while collapsed',
          'another draft line' in kpg.locator('.feed').inner_text())
    check('composer: autosize does not write a zero height while collapsed',
          kpg.eval_on_selector('.composer textarea', 'e => e.style.height') not in ('0px', ''),
          str(kpg.eval_on_selector('.composer textarea', 'e => e.style.height')))

    kpg.reload()
    kpg.wait_for_selector('.composer', timeout=30000)
    kpg.wait_for_timeout(1200)
    check('composer: the collapsed state survives a reload',
          kshut() and not kpg.locator('.composer textarea').is_visible())
    check('composer: the reloaded toggle offers to expand',
          kpg.locator('.composer .bar button.composer-toggle').get_attribute('aria-expanded') == 'false')

    kpg.locator('.composer .bar button.composer-toggle').click()
    kpg.wait_for_timeout(400)
    check('composer: expanding restores the typing area',
          not kshut() and kpg.locator('.composer textarea').is_visible())
    check('composer: the row is back to its expanded height',
          kh('.composer-wrap') > shut_wrap + 10, '%.1f vs collapsed %.1f' % (kh('.composer-wrap'), shut_wrap))
    kmsg = 'expanded again probe ' + os.urandom(3).hex()
    kpg.locator('.composer textarea').click()
    kpg.keyboard.type(kmsg)
    kpg.keyboard.press('Enter')
    kpg.wait_for_timeout(700)
    check('composer: the restored textarea still sends a message',
          kmsg in kpg.locator('.feed').inner_text(), kmsg)
    # Autosize has to be live again, not left switched off by the collapse.
    kpg.locator('.composer textarea').click()
    back_one = kh('.composer textarea')
    kpg.keyboard.type('a')
    for _ in range(3):
        kpg.keyboard.press('Shift+Enter')
        kpg.keyboard.type('a')
    kpg.wait_for_timeout(400)
    check('composer: autosize runs again once expanded',
          kh('.composer textarea') > back_one + 20, '%.1f -> %.1f' % (back_one, kh('.composer textarea')))
    check('composer: no page error on the collapse path', not kerrs, ' | '.join(kerrs)[:200])
    kctx.close()

    # --- on-screen keyboard: the shell insets by the occluded strip ---
    # A headless browser cannot raise a real keyboard, so this covers only our half of the
    # contract: a visualViewport that shrinks by N moves the composer out from under the
    # occluded strip and leaves the feed on screen. Whether the platform reports that
    # geometry is out of scope. Driven through a stub installed before the app boots.
    VV_STUB = """
    window.__vvH = window.innerHeight; window.__vvTop = 0;
    const t = new EventTarget();
    const fake = {
      get height() { return window.__vvH }, get width() { return window.innerWidth },
      get offsetTop() { return window.__vvTop }, get offsetLeft() { return 0 },
      get pageTop() { return window.__vvTop }, get pageLeft() { return 0 }, get scale() { return 1 },
      addEventListener: t.addEventListener.bind(t),
      removeEventListener: t.removeEventListener.bind(t),
      dispatchEvent: t.dispatchEvent.bind(t) };
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
    window.__setVV = (h, top) => { window.__vvH = h; window.__vvTop = top || 0;
      fake.dispatchEvent(new Event('resize')); fake.dispatchEvent(new Event('scroll')) };
    """
    kctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    kp = kctx.new_page()
    kerrs = []
    kp.on('pageerror', lambda e: kerrs.append(str(e)))
    kp.add_init_script(VV_STUB)
    kp.goto(BASE)
    kp.wait_for_selector('.composer', timeout=30000)
    kp.wait_for_timeout(1200)
    for _i in range(8):
        kp.locator('.composer textarea').fill(f'keyboard filler line {_i}')
        kp.locator('.composer textarea').press('Enter')
        kp.wait_for_timeout(120)
    KB_PX = 320
    krest = kp.evaluate("""() => {
      const cw = document.querySelector('.composer-wrap').getBoundingClientRect()
      return {inset: getComputedStyle(document.documentElement).getPropertyValue('--kb-inset').trim(),
              bottom: Math.round(cw.bottom), inner: window.innerHeight} }""")
    check('keyboard: an unoccluded viewport insets the shell by nothing',
          krest['inset'] == '0px', str(krest))
    check('keyboard: at rest the composer is inside the viewport',
          krest['bottom'] <= krest['inner'] + 1, str(krest))
    kp.evaluate(f"window.__setVV(window.innerHeight - {KB_PX}, 0)")
    kp.wait_for_timeout(400)
    kopen = kp.evaluate("""() => {
      const cw = document.querySelector('.composer-wrap').getBoundingClientRect()
      const f = document.querySelector('.feed').getBoundingClientRect()
      const vv = window.visualViewport
      return {inset: getComputedStyle(document.documentElement).getPropertyValue('--kb-inset').trim(),
              composerBottom: Math.round(cw.bottom), feedH: Math.round(cw.top - f.top),
              visibleBottom: Math.round(vv.offsetTop + vv.height)} }""")
    check('keyboard: the shell insets by the occluded height',
          kopen['inset'].endswith('px') and abs(float(kopen['inset'][:-2]) - KB_PX) <= 2, str(kopen))
    check('keyboard: the composer bottom stays inside the visible area',
          kopen['composerBottom'] <= kopen['visibleBottom'] + 1, str(kopen))
    # Insetting has to keep the conversation too. Scrolling the field into view inside a
    # shell that clips its overflow buys the composer at the feed's expense.
    check('keyboard: the feed is still on screen with the keyboard up',
          kopen['feedH'] > 40, str(kopen))
    kp.evaluate("window.__setVV(window.innerHeight, 0)")
    kp.wait_for_timeout(400)
    kclosed = kp.evaluate("() => getComputedStyle(document.documentElement)"
                          ".getPropertyValue('--kb-inset').trim()")
    check('keyboard: dismissing it gives the shell its height back', kclosed == '0px', repr(kclosed))
    check('keyboard: no page error on the viewport path', not kerrs, ' | '.join(kerrs)[:200])
    kctx.close()

    # A browser without visualViewport (older Safari, any non-browser host) must still get
    # the unshifted layout, so the absent case is driven rather than reasoned about: the
    # property stays at its 0px token and nothing throws.
    nctx = browser.new_context(viewport={'width': 390, 'height': 844})
    npg = nctx.new_page()
    nerrs = []
    npg.on('pageerror', lambda e: nerrs.append(str(e)))
    npg.add_init_script("Object.defineProperty(window, 'visualViewport',"
                        " {configurable: true, get: () => undefined})")
    npg.goto(BASE)
    npg.wait_for_selector('.composer', timeout=30000)
    npg.wait_for_timeout(900)
    nres = npg.evaluate("""() => { const cw = document.querySelector('.composer-wrap').getBoundingClientRect()
      return {vv: typeof window.visualViewport, bottom: Math.round(cw.bottom), inner: window.innerHeight,
              inset: getComputedStyle(document.documentElement).getPropertyValue('--kb-inset').trim()} }""")
    check('no visualViewport: the keyboard handling is a complete no-op',
          nres['vv'] == 'undefined' and not nerrs and nres['inset'] == '0px'
          and nres['bottom'] <= nres['inner'] + 1, f'{nres} errs={nerrs}')
    nctx.close()

    # --- scroll-to-bottom control ---
    # addCard pins scrollTop to scrollHeight so the feed follows new content, but after
    # scrolling up there was no way back. Driven at a phone width because its one geometric
    # constraint, never sitting on a card's own delete button, is a phone problem: at 390px
    # that button moves inside the card.
    sctx = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    spg = sctx.new_page()
    serrs = []
    spg.on('pageerror', lambda e: serrs.append(str(e)))
    spg.goto(BASE)
    spg.wait_for_selector('.composer', timeout=30000)
    spg.wait_for_timeout(1200)
    JUMP = '.feed .jump-latest'
    FEED_DIST = ("() => { const f = document.querySelector('.feed');"
                 " return {dist: Math.round(f.scrollHeight - f.scrollTop - f.clientHeight),"
                 " over: Math.round(f.scrollHeight - f.clientHeight)} }")
    check('scroll: an empty feed has the control mounted and hidden',
          spg.locator(JUMP).count() == 1 and not spg.locator(JUMP).is_visible(),
          f'{spg.locator(JUMP).count()} in the DOM')
    # Android browsers cannot capture the screen, so on a phone the start screen leads with
    # the code. This browser can, so only the pointer tells the two apart here.
    sstart = spg.locator('.empty-start button').all_inner_texts()
    check('start screen: a phone is offered joining first and no Share my screen',
          [x.strip() for x in sstart] == ['Join with a code', 'See the tools']
          and spg.locator('.empty-start button.primary').inner_text().strip() == 'Join with a code', str(sstart))
    swho = spg.locator('.start-who .start-field').evaluate_all('l => l.map(e => { const r = e.getBoundingClientRect(); return [r.left, r.right] })')
    check('start screen: the name and the room fit a phone', len(swho) == 2 and all(l >= 0 and r <= 390 for l, r in swho), str(swho))
    for _i in range(26):
        spg.locator('.composer textarea').fill(f'scroll filler line {_i}')
        spg.locator('.composer textarea').press('Enter')
    # Every one of those sends toasts "message queued", and the toast host is a real
    # overlay across the lower half of the screen. Wait them out, or the hit tests below
    # answer a question about the toasts instead of the control.
    for _ in range(40):
        if spg.locator('#toasts > *').count() == 0:
            break
        spg.wait_for_timeout(250)
    spg.wait_for_timeout(400)
    check('scroll: the toasts cleared, so hit tests here are about the control',
          spg.locator('#toasts > *').count() == 0, f'{spg.locator("#toasts > *").count()} toasts up')
    srest = spg.evaluate(FEED_DIST)
    check('scroll: the feed really overflows and follows the newest item',
          srest['over'] > 200 and srest['dist'] <= 4, str(srest))
    check('scroll: the control stays hidden while the feed sits at the bottom',
          not spg.locator(JUMP).is_visible(), str(srest))
    # opacity:0 leaves an element invisible and still tappable, so the hidden state is
    # asserted out of the hit tree (visibility, pointer-events, elementFromPoint) rather
    # than merely transparent.
    shid = spg.evaluate("""() => { const b = document.querySelector('.feed .jump-latest')
      if (!b) return 'absent'
      const cs = getComputedStyle(b), r = b.getBoundingClientRect()
      return {vis: cs.visibility, pe: cs.pointerEvents,
              hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b} }""")
    check('scroll: the hidden control is not a transparent tap target',
          shid != 'absent' and shid['vis'] == 'hidden' and shid['hit'] is False, str(shid))
    spg.locator('.composer textarea').fill('one\ntwo\nthree\nfour')
    spg.wait_for_timeout(300)
    spg.locator('.composer textarea').press_sequentially(' and on', delay=40)
    spg.wait_for_timeout(300)
    sgrown = spg.evaluate(FEED_DIST)
    check('scroll: the message box taking more lines leaves the newest item in view',
          sgrown['dist'] <= 4 and sgrown['over'] > srest['over'] + 20, f'{srest} -> {sgrown}')
    spg.locator('.composer textarea').fill('')
    # An expanded stage takes the feed off the page. Back on it, it is where it was left.
    skept = spg.evaluate("""async () => { const f = document.querySelector('.feed'), wait = () => new Promise(r => setTimeout(r, 200))
      f.scrollTop = 300; await wait(); f.style.display = 'none'; await wait(); f.style.display = ''; await wait(); return f.scrollTop }""")
    check('scroll: a feed hidden for a while keeps the place it was read at', abs(skept - 300) <= 2, str(skept))
    spg.evaluate("() => { document.querySelector('.feed').scrollTop = 0 }")
    spg.wait_for_timeout(400)
    check('scroll: the control appears once the feed is scrolled away from the bottom',
          spg.locator(JUMP).is_visible(), str(spg.evaluate(FEED_DIST)))
    sgeo = spg.evaluate("""() => {
      const b = document.querySelector('.feed .jump-latest')
      if (!b) return null
      const r = b.getBoundingClientRect()
      const card = document.querySelector('.feed-item').getBoundingClientRect()
      const comp = document.querySelector('.composer').getBoundingClientRect()
      const dels = [...document.querySelectorAll('.feed-item > .del')]
        .map(d => d.getBoundingClientRect())
        .filter(d => d.width > 0 && d.height > 0 && d.bottom > 0 && d.top < window.innerHeight)
        .map(d => ({x: d.x, y: d.y, w: d.width, h: d.height}))
      return {jump: {x: r.x, y: r.y, w: r.width, h: r.height}, dels: dels,
              cardLeft: card.left, cardRight: card.right,
              compTop: comp.top, compLeft: comp.left, compRight: comp.right} }""")
    sj = sgeo['jump'] if sgeo else None
    if not sgeo:
        check('scroll: the control has a box to measure', False, 'no .jump-latest in the DOM')
    else:
        sover = [d for d in sgeo['dels']
                 if sj['x'] < d['x'] + d['w'] and d['x'] < sj['x'] + sj['w']
                 and sj['y'] < d['y'] + d['h'] and d['y'] < sj['y'] + sj['h']]
        # Without this the overlap check below passes on a feed with no delete controls on
        # screen at all, which makes it a proxy rather than a test.
        check('scroll: there really are delete controls on screen to collide with',
              len(sgeo['dels']) >= 2, f"{len(sgeo['dels'])} on screen")
        check('scroll: the control does not overlap a delete control at 390px',
              not sover, f"{len(sover)} of {len(sgeo['dels'])} overlapped; jump={sj}")
        check('scroll: the control clears the composer',
              sj['y'] + sj['h'] <= sgeo['compTop'] + 1,
              f"jump bottom={sj['y'] + sj['h']} composer top={sgeo['compTop']}")
        # `scrollbar-gutter: stable both-edges` keeps the feed and the composer on one
        # column, and a control hanging outside that column breaks the alignment.
        check('scroll: the control stays inside the shared feed/composer column',
              sj['x'] >= max(sgeo['cardLeft'], sgeo['compLeft']) - 1
              and sj['x'] + sj['w'] <= min(sgeo['cardRight'], sgeo['compRight']) + 1,
              f"jump={sj} card=[{sgeo['cardLeft']},{sgeo['cardRight']}] "
              f"composer=[{sgeo['compLeft']},{sgeo['compRight']}]")
    if sj:
        stop = spg.evaluate("""() => { const b = document.querySelector('.feed .jump-latest')
          const r = b.getBoundingClientRect()
          const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
          return at === b ? true : (at ? at.className || at.tagName : 'nothing') }""")
        check('scroll: the visible control is the topmost thing at its own centre',
              stop is True, str(stop))
        # A real tap at real coordinates. locator.tap() scrolls its target into view
        # first, and for a sticky element that means scrolling the feed to the bottom,
        # which is the one thing that makes this control disappear before the tap lands.
        spg.touchscreen.tap(round(sj['x'] + sj['w'] / 2), round(sj['y'] + sj['h'] / 2))
    sland = spg.evaluate(FEED_DIST)
    for _ in range(24):
        spg.wait_for_timeout(150)
        sland = spg.evaluate(FEED_DIST)
        if sland['dist'] <= 4:
            break
    check('scroll: the control returns the feed to the bottom', sland['dist'] <= 4, str(sland))
    spg.wait_for_timeout(400)
    check('scroll: the control hides again once the feed is back at the bottom',
          not spg.locator(JUMP).is_visible(), str(spg.evaluate(FEED_DIST)))
    check('scroll: no page error on the scroll-control path', not serrs, ' | '.join(serrs)[:200])
    sctx.close()

    # Status lines land under the start screen. In a short window they scrolled its buttons
    # away, and scrolled back, the "Jump to latest" control covered them.
    hctx = browser.new_context(viewport={'width': 398, 'height': 360})
    hpg = hctx.new_page()
    hpg.add_init_script("navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('', 'NotFoundError') }")
    hpg.goto(BASE)
    hpg.wait_for_selector('.composer', timeout=30000)
    HOME = ("() => { const f = document.querySelector('.feed'), b = document.querySelector('.empty-start button').getBoundingClientRect(), top = f.getBoundingClientRect().top, end = document.querySelector('.composer-wrap').getBoundingClientRect().top;"
            " return {top: f.scrollTop, below: f.scrollHeight - f.scrollTop - f.clientHeight, height: end - top, first: b.top >= top && b.bottom <= end,"
            " jump: getComputedStyle(document.querySelector('.feed .jump-latest')).visibility} }")
    hst = hpg.evaluate(HOME)
    check('start screen: a computer leads with Share my screen, a narrow window too',
          hpg.locator('.empty-start button.primary').inner_text().strip() == 'Share my screen')
    gctx = browser.new_context()
    gpg = gctx.new_page()
    gpg.goto(f"{BASE}/#/join/{hpg.locator('.start-who input').nth(1).input_value()}")
    hcame = poll_page(hpg, lambda: hpg.locator('.feed .sys', has_text='Secure channel').count() == 1, 150)
    hst = hpg.evaluate(HOME)
    htime = hpg.locator('.feed .sys', has_text='Secure channel').locator('time')
    check('status lines: one about a device that came says when', bool(re.fullmatch(r'\d\d:\d\d( [AP]M)?', htime.inner_text().replace('\u202f', ' '))) and 'T' in (htime.get_attribute('datetime') or ''), htime.inner_text())
    check('start screen: status lines leave it in view in a short window', bool(hcame) and hst['top'] == 0 and hst['first'] and hst['below'] > 0, str(hst))
    gctx.close()
    hpg.evaluate("() => { const d = document.createElement('div'); d.id = 'filler'; d.style.height = '600px'; document.querySelector('.feed-inner').append(d) }")
    hpg.wait_for_timeout(300)
    hst = hpg.evaluate(HOME)
    check('start screen: Jump to latest never covers it', hst['below'] > hst['height'] * 0.75 and hst['jump'] == 'hidden', str(hst))
    hpg.evaluate("() => document.getElementById('filler').remove()")
    hpg.locator('.composer .bar button[title^="Share your microphone"]').click()
    hnote = hpg.locator('.feed .media-note')
    check('start screen: an answer to something pressed scrolls into view',
          bool(poll(lambda: hnote.count() == 1, 10)) and hpg.evaluate(
              "() => { const n = document.querySelector('.feed .media-note').getBoundingClientRect(), box = document.querySelector('.composer-wrap').getBoundingClientRect(); return n.bottom <= box.top + 1 }"),
          str(hpg.evaluate(HOME)))
    hctx.close()

    # The name and the room are changed where the start screen shows them.
    wctx = browser.new_context()
    wpg = wctx.new_page()
    werrs = []
    wpg.on('pageerror', lambda e: werrs.append(str(e)))
    wpg.goto(BASE)
    wname, wroom = wpg.locator('.start-who input').first, wpg.locator('.start-who input').nth(1)
    wroom.wait_for(timeout=30000)
    wchip = lambda: wpg.locator('.code-chip').first.inner_text().strip().upper()
    poll_page(wpg, lambda: wroom.input_value() and wchip() == wroom.input_value(), 20)
    was = wroom.input_value()
    check('start screen: the room it shows is the one in the top bar', len(was) >= 4 and was == wchip(), f'{was} {wchip()}')
    wname.fill('desk by the door')
    wname.press('Enter')
    wpg.get_by_role('button', name='Join with a code').click()
    check('start screen: Join with a code empties the room to be typed in', wroom.input_value() == '' and wroom.evaluate('e => e === document.activeElement'))
    wroom.press('Tab')
    check('start screen: left as it was, the room comes back', bool(poll_page(wpg, lambda: wroom.input_value() == was, 3)) and wchip() == was, wroom.input_value())
    # Half a code, and the window left to read the rest of it: the field goes with the page's focus.
    wroom.fill('zhalf')
    wpg.evaluate("document.activeElement.blur()")
    wpg.wait_for_timeout(1500)
    check('start screen: half a code left there is joined by nobody', wchip() == was and wroom.input_value().lower() == 'zhalf', f'{wchip()} {wroom.input_value()}')
    wjoin = wpg.locator('.start-who .start-field button')
    check('start screen: and Join stands beside it', wjoin.is_visible() and wjoin.inner_text() == 'Join')
    wroom.fill('')
    wroom.press('Tab')
    check('start screen: until it is taken out', bool(poll_page(wpg, lambda: wroom.input_value() == was, 3)) and not wjoin.is_visible(), wroom.input_value())
    wroom.fill('ab')
    wroom.press('Enter')
    check('start screen: a code too short is refused', bool(poll_page(wpg, lambda: wpg.locator('.toast', has_text='at least 4').count() == 1, 3)) and wroom.input_value() == was)
    wcode = 'z' + os.urandom(3).hex()
    wroom.fill(wcode)
    wroom.press('Enter')
    check('start screen: a code typed over it is the room', bool(poll_page(wpg, lambda: wchip() == wcode.upper(), 15)) and wroom.input_value() == wcode.upper(), wchip())
    check('start screen: and the field keeps the focus', wroom.evaluate('e => e === document.activeElement') and not wjoin.is_visible())
    wnext = 'z' + os.urandom(3).hex()
    wroom.fill(wnext)
    wjoin.click()
    check('start screen: Join joins what was typed', bool(poll_page(wpg, lambda: wchip() == wnext.upper() and not wjoin.is_visible(), 15)) and wroom.input_value() == wnext.upper(), wchip())
    wroom.fill(wcode)
    wroom.press('Enter')
    poll_page(wpg, lambda: wchip() == wcode.upper(), 15)
    check('start screen: which says so and stays', wpg.locator('.feed .sys', has_text=f'Joined room {wcode.upper()}').count() == 2 and wpg.locator('.feed .empty').is_visible())
    waway = 'z' + os.urandom(3).hex()
    wroom.fill(waway)
    wpg.mouse.click(60, 300)
    check('start screen: a press elsewhere joins what was typed too', bool(poll_page(wpg, lambda: wchip() == waway.upper() and not wjoin.is_visible(), 15)) and wroom.input_value() == waway.upper(), f'{wchip()} {wroom.input_value()}')
    wback = wpg.locator('.feed .sys button', has_text=f'Back to {wcode.upper()}')
    wback.click()
    check('start screen: and the line that says so has the way back', bool(poll_page(wpg, lambda: wchip() == wcode.upper(), 15)) and wback.count() == 0 and wroom.input_value() == wcode.upper(), f'{wchip()} {wroom.input_value()}')
    wpg.locator('.composer textarea').fill('hello')
    wpg.locator('.composer textarea').press('Enter')
    poll_page(wpg, lambda: wpg.locator('.feed .empty').count() == 0, 5)
    wside = wpg.locator('.sidebar input[aria-label="This device name"]')
    wside.evaluate("e => { e.value = 'desk by the window'; e.dispatchEvent(new Event('change')) }")  # the list is closed with nobody there
    wpg.locator('.composer button.clear-feed').click()
    wpg.locator('.composer button.clear-feed').click()
    check('start screen: back after the feed is cleared, with the name of now', bool(poll_page(wpg, lambda: wpg.locator('.feed .empty').is_visible(), 5)) and wname.input_value() == 'desk by the window', wname.input_value())
    wpg.reload()
    wroom.wait_for(timeout=30000)
    check('start screen: both are there after a reload', bool(poll_page(wpg, lambda: wroom.input_value() == wcode.upper(), 10)) and wname.input_value() == 'desk by the window',
          f'{wroom.input_value()} {wname.input_value()}')
    check('start screen: no page error', not werrs, ' | '.join(werrs)[:200])
    wctx.close()

    # --- the top bar folds away when it is unpinned ---
    # What it leaves is a strip at the top edge, so each way back to it is tried: the mouse, the
    # keyboard, an open menu, and a finger, which does not hover.
    TOP = "() => { const r = document.querySelector('.topbar').getBoundingClientRect(); return Math.round(r.bottom) }"
    BODY = "() => Math.round(document.querySelector('.body').getBoundingClientRect().top)"
    TALL = "() => document.querySelector('.body').offsetHeight"
    bctx = browser.new_context(viewport={'width': 1280, 'height': 800})
    bpg = bctx.new_page()
    bpg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    bpg.wait_for_selector('.composer', timeout=30000)
    pin = bpg.locator('.topbar .bar-pin')
    b_full, b_body = bpg.evaluate(TOP), bpg.evaluate(BODY)
    folded = lambda pg: poll_page(pg, lambda: pg.evaluate(TOP) <= 16, 4)
    back = lambda pg: poll_page(pg, lambda: pg.evaluate(TOP) >= b_full - 1, 4)
    check('top bar: pinned at first', pin.get_attribute('aria-pressed') == 'true' and b_full > 40, str(b_full))
    pin.click()
    check('top bar: unpinned it says how to get it back', 'Point at the top edge' in bpg.locator('#toasts').inner_text(), bpg.locator('#toasts').inner_text())
    bpg.mouse.move(640, 500)
    check('top bar: it folds away and the room it took goes to the page', bool(folded(bpg)) and bpg.evaluate(BODY) <= b_body - 36, str((bpg.evaluate(TOP), bpg.evaluate(BODY), b_body)))
    b_tall = bpg.evaluate(TALL)
    bpg.mouse.move(640, 3), bpg.mouse.move(640, 500)
    bpg.wait_for_timeout(500)
    check('top bar: a mouse that only touches the edge does not bring it', bpg.evaluate(TOP) <= 16 and bpg.evaluate(BODY) <= b_body - 36, str((bpg.evaluate(TOP), bpg.evaluate(BODY))))
    bpg.mouse.move(640, 3)
    b_was = bpg.evaluate(BODY)
    check('top bar: the mouse at the top edge brings it back, over a page of which nothing moves', bool(back(bpg)) and (bpg.wait_for_timeout(400) or bpg.evaluate(BODY) == b_was) and bpg.evaluate(TALL) == b_tall,
          str((bpg.evaluate(TOP), bpg.evaluate(BODY), b_was, bpg.evaluate(TALL), b_tall)))
    bpg.locator('.topbar .tools-btn').click()
    bmenu = bpg.locator('.tool-grid').bounding_box()
    bpg.mouse.move(bmenu['x'] + 60, bmenu['y'] + 90)
    bpg.wait_for_timeout(900)
    check('top bar: it stays while a menu of it is open, which hangs from it', bpg.evaluate(TOP) >= b_full - 1 and abs(bmenu['y'] - b_full) < 16, str((bpg.evaluate(TOP), bmenu)))
    bpg.keyboard.press('Escape')
    bpg.mouse.move(640, 500)
    check('top bar: closed with Escape, a menu does not hold it', bool(folded(bpg)), str(bpg.evaluate(TOP)))
    bpg.mouse.move(640, 3)
    back(bpg)
    bpg.locator('.topbar button[data-tool="connect"]').click()
    bpg.locator('.modal').wait_for(timeout=5000)
    bpg.mouse.move(640, 500)
    bpg.keyboard.press('Escape')
    check('top bar: nor does a dialog closed with Escape', bool(folded(bpg)), str(bpg.evaluate(TOP)))
    bpg.reload()
    bpg.wait_for_selector('.composer', timeout=30000)
    check('top bar: still unpinned after a reload', bool(folded(bpg)), str(bpg.evaluate(TOP)))
    bpg.keyboard.press('Tab')
    b_at = poll_page(bpg, lambda: bpg.evaluate("document.activeElement.closest('.topbar') !== null") or bpg.keyboard.press('Tab'), 6)
    check('top bar: the keyboard reaches it and it shows', bool(b_at) and bool(back(bpg)), str(bpg.evaluate(TOP)))
    bpg.mouse.move(640, 3)
    back(bpg)
    b_side, b_people = bpg.locator('.sidebar'), bpg.locator('.topbar button.roster-toggle')
    if not b_side.is_visible():
        b_people.click()
    # Both boxes, as left, top, right, bottom: neither may cover the other nor leave a gap.
    B_BOX = "() => ['.topbar', '.sidebar'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round) })"
    b_down = bpg.evaluate(B_BOX)
    bpg.mouse.move(640, 500)
    folded(bpg)
    b_up = bpg.evaluate(B_BOX)
    check('top bar: with the panel beside the page it ends there, and the panel has the whole height', b_down[0][2] == b_down[1][0] and b_down[1] == b_up[1] and b_up[1][1] == 0 and b_up[1][3] == 800, str((b_down, b_up)))
    bpg.locator('.sidebar button.side-pin').click()
    bpg.mouse.move(640, 500)
    poll_page(bpg, lambda: not b_side.is_visible(), 3)
    bpg.mouse.move(640, 3)
    back(bpg)
    b_people.hover()
    poll_page(bpg, lambda: b_side.is_visible(), 3)
    bpg.wait_for_timeout(400)
    b_down = bpg.evaluate(B_BOX)
    bpg.mouse.move(1200, 300, steps=5)
    bpg.wait_for_timeout(1000)
    b_held = bpg.evaluate(B_BOX)
    check('top bar: the panel unpinned too opens under it', b_down[1][1] == b_down[0][3] >= b_full - 1, str(b_down))
    check('top bar: which waits for the panel, so that nothing moves under the mouse', b_held == b_down, str((b_down, b_held)))
    bpg.mouse.move(640, 500)
    check('top bar: and goes after it', bool(folded(bpg)) and not b_side.is_visible(), str(bpg.evaluate(TOP)))
    b_line = bpg.locator('.side-edge').bounding_box()
    bpg.mouse.move(b_line['x'] + 4, b_line['y'] + 40)
    poll_page(bpg, lambda: b_side.is_visible(), 3)
    bpg.wait_for_timeout(400)
    b_up = bpg.evaluate(B_BOX)
    check('top bar: called without it the panel has the whole height', b_up[1][1] == 0 and b_up[1][3] == 800 and b_up[0][3] <= 16, str(b_up))
    bpg.mouse.move(1200, 3, steps=5)
    bpg.wait_for_timeout(700)
    check('top bar: and a mouse at the top of it moves neither', bpg.evaluate(B_BOX) == b_up, str((b_up, bpg.evaluate(B_BOX))))
    bpg.locator('.sidebar button.side-pin').click()
    bpg.mouse.move(640, 3)
    back(bpg)
    pin.click()
    bpg.mouse.move(640, 500)
    bpg.wait_for_timeout(900)
    check('top bar: pinned again it stays', bpg.evaluate(TOP) >= b_full - 1 and bpg.evaluate(BODY) == b_body, str((bpg.evaluate(TOP), bpg.evaluate(BODY))))
    pin.click()
    bstage = bctx.new_page()
    bstage.goto(f'{BASE}/#/stage/x{os.urandom(3).hex()}')
    bstage.wait_for_selector('.app-shell > .body', state='attached', timeout=30000)
    bstage.wait_for_timeout(500)
    check('top bar: unpinned it takes nothing from the stage link', bstage.evaluate(BODY) == 0, str(bstage.evaluate(BODY)))
    bctx.close()
    bctx = browser.new_context(viewport={'width': 360, 'height': 740}, has_touch=True, is_mobile=True)
    bpg = bctx.new_page()
    bpg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    bpg.wait_for_selector('.composer', timeout=30000)
    bpg.locator('.topbar .bar-pin').tap()
    bpg.touchscreen.tap(180, 400)
    b_gone = folded(bpg)
    # Held as long as a finger does, over where a button slides in.
    b_box = bpg.locator('.topbar button[data-tool="connect"]').bounding_box()
    b_cdp = bctx.new_cdp_session(bpg)
    b_cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': b_box['x'] + b_box['width'] / 2, 'y': 8}]})
    bpg.wait_for_timeout(180)
    b_cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
    b_back = back(bpg)
    bpg.wait_for_timeout(500)
    check('top bar: on a phone a tap at the top edge shows it, and presses nothing in it', bool(b_gone) and bool(b_back) and bpg.locator('.modal').count() == 0 and bpg.locator('.tool-grid').count() == 0, str((b_gone, b_back, bpg.locator('.modal').count())))
    bpg.locator('.topbar button[data-tool="connect"]').tap()
    b_dialog = poll_page(bpg, lambda: bpg.locator('.modal').count() == 1, 4)
    bpg.keyboard.press('Escape')
    bpg.touchscreen.tap(180, 400)
    check('top bar: the next tap does, and one elsewhere folds it', bool(b_dialog) and bool(folded(bpg)), str((b_dialog, bpg.evaluate(TOP))))
    bpg.mouse.move(180, 300)
    bpg.mouse.move(180, 6)
    check('top bar: with a mouse beside the finger pointing works too', bool(back(bpg)), str(bpg.evaluate(TOP)))
    bctx.close()

    # --- the scrollbar of the chat goes down to the edge of the window ---
    # Playwright hides scrollbars, so this has a browser of its own that shows them.
    with_bars = p.chromium.launch(headless=True, ignore_default_args=['--hide-scrollbars'])
    bars = with_bars.new_context(viewport={'width': 1366, 'height': 592}).new_page()
    berrs = []
    bars.on('pageerror', lambda e: berrs.append(str(e)))
    bars.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    bars.wait_for_selector('.composer', timeout=30000)
    bars_box = bars.locator('.composer textarea')
    for i in range(30):
        bars_box.fill(f'line {i}')
        bars_box.press('Enter')
    BARS = """() => { const f = document.querySelector('.feed'), r = f.getBoundingClientRect(), box = document.querySelector('.composer-wrap').getBoundingClientRect()
      const last = [...document.querySelectorAll('.feed-item')].pop().getBoundingClientRect(), jump = document.querySelector('.jump-latest').getBoundingClientRect()
      return { wide: (f.offsetWidth - f.clientWidth) / 2, right: innerWidth - r.right, bottom: innerHeight - r.bottom, at: Math.round(f.scrollTop), end: Math.round(f.scrollHeight - f.scrollTop - f.clientHeight),
        clear: Math.round(box.top - last.bottom), jump: Math.round(box.top - jump.bottom), box: Math.round(box.top) } }"""
    bar_is = lambda: bars.evaluate(BARS)
    bars.wait_for_timeout(300)
    bs = bar_is()
    check('scrollbar: it is at the edge of the window, down to the bottom', bs['wide'] > 5 and bs['right'] == 0 and bs['bottom'] == 0, str(bs))
    check('scrollbar: the newest message stands clear of the message box', bs['end'] <= 1 and 0 <= bs['clear'] <= 30, str(bs))
    bars_box.fill('a\nb\nc\nd')
    bars.wait_for_timeout(300)
    bs2 = bar_is()
    check('scrollbar: also of a box that grows', bs2['box'] < bs['box'] - 30 and bs2['end'] <= 1 and abs(bs2['clear'] - bs['clear']) <= 2, str((bs, bs2)))
    bars_box.fill('')
    bars.wait_for_timeout(300)
    bars.mouse.move(1366 - 5, 592 - 40)  # the thumb, beside the message box
    bars.mouse.down()
    bars.mouse.move(1366 - 5, 300, steps=6)
    bars.mouse.up()
    bars.wait_for_timeout(300)
    bs = bar_is()
    check('scrollbar: it is dragged where it stands beside the message box', bs['end'] > 300, str(bs))
    check('scrollbar: the way back to the newest stands over the box', 0 <= bs['jump'] <= 30 and bars.locator('.jump-latest').is_visible(), str(bs))
    under = bars.evaluate("(y) => [20, 280, 683, 1090, 1340].map((x) => [...document.elementsFromPoint(x, y)][0].closest('.feed') !== null)", bs['box'] + 60)
    check('scrollbar: no message is seen or pressed under the box', not any(under), str(under))
    bars.locator('.topbar button.roster-toggle').click()
    bars.locator('.sidebar button.side-pin').click()
    bars.mouse.move(500, 300)
    poll_page(bars, lambda: not bars.locator('.sidebar').is_visible(), 3)
    bar_line = bars.locator('.side-edge').bounding_box()
    check('scrollbar: the line of the panel stands beside it', 0 <= 1366 - bs['wide'] - bar_line['x'] - bar_line['width'] <= 1 and bar_is()['right'] == 0, str((bar_line, bar_is())))
    bars.mouse.move(1366 - 4, bar_line['y'] + 40)
    bars.wait_for_timeout(600)
    check('scrollbar: and a mouse on the scrollbar does not bring the panel', not bars.locator('.sidebar').is_visible())
    bars.mouse.move(bar_line['x'] - 40, 120)
    bars.mouse.wheel(0, -200)
    bars.wait_for_timeout(200)
    check('scrollbar: beside it the wheel turns the messages', bar_is()['at'] < bs['at'], str((bs['at'], bar_is()['at'])))
    check('scrollbar: no page error', not berrs, '; '.join(berrs)[:300])
    with_bars.close()

    # --- the room code is kept off the page when asked ---
    # For somebody whose screen others see. The page is looked at as it is read, tooltips included,
    # rather than at each place known to show a code.
    ek = 'k' + os.urandom(4).hex()
    ek2 = ek[:-1] + ('2' if ek[-1] != '2' else '3')
    ectx = browser.new_context(viewport={'width': 1280, 'height': 800}, permissions=['clipboard-read', 'clipboard-write'])
    epg = ectx.new_page()
    epg.goto(f'{BASE}/#/join/{ek}?private')
    epg.wait_for_selector('.composer', timeout=30000)
    e_shows = lambda pg, code: pg.evaluate("(c) => [document.body.innerText, location.href, document.title, ...[...document.querySelectorAll('[title]')].map((n) => n.title)].filter((x) => x.toLowerCase().includes(c)).map((x) => x.slice(0, 80))", code)
    e_chip = lambda pg: pg.locator('button.code-chip').inner_text().strip().lower()
    e_ready = lambda pg, want: poll_page(pg, lambda: want in e_chip(pg), 20)
    e_dots = lambda pg, sel: pg.locator(sel).first.evaluate("(f) => getComputedStyle(f).getPropertyValue('-webkit-text-security')") == 'disc'
    e_ready(epg, ek)
    epg.fill('.composer textarea', f'come to {BASE}/#/join/{ek}?p=1')
    epg.press('.composer textarea', 'Enter')
    check('room code: it shows at first, in the bar, the address and a message', bool(poll_page(epg, lambda: len(e_shows(epg, ek)) >= 2, 5)))
    epg.locator('.code-eye').click()
    check('room code: one press takes it off the page and out of the address', bool(poll_page(epg, lambda: not e_shows(epg, ek), 5)) and '••••' in e_chip(epg), str(e_shows(epg, ek)))
    epg.fill('.composer textarea', f'or type {ek.upper()} there')
    epg.press('.composer textarea', 'Enter')
    epg.wait_for_timeout(500)
    epg.wait_for_timeout(200)
    e_link = epg.locator('.feed a[data-said]').first
    check('room code: nor is it where a link says it leads', ek not in (e_link.get_attribute('href') or '').lower(), str(e_link.get_attribute('href')))
    e_link.click()
    epg.locator('.modal .link-full').wait_for(timeout=5000)
    check('room code: while the link still opens, and what it asks shows none either', '#/join/••••' in epg.locator('.modal .link-full').inner_text() and not e_shows(epg, ek), epg.locator('.modal .link-full').inner_text())
    epg.keyboard.press('Escape')
    check('room code: and what is written after it', not e_shows(epg, ek) and 'or type ••••' in epg.locator('.feed').first.inner_text(), str(e_shows(epg, ek)))
    epg.locator('.code-eye').click()
    check('room code: shown again, it is back in the bar, the address and the messages', bool(poll_page(epg, lambda: ek in e_chip(epg) and epg.evaluate('location.hash') == f'#/join/{ek}?private' and f'or type {ek.upper()} there' in epg.locator('.feed').first.inner_text(), 5)), str((e_chip(epg), epg.evaluate('location.hash'))))
    epg.locator('.code-eye').click()
    epg.locator('button.code-chip').click()
    e_copied = lambda pg: pg.evaluate('navigator.clipboard.readText()').strip().lower()
    check('room code: a press still copies it', bool(poll_page(epg, lambda: e_copied(epg) == ek, 5)))
    epg.locator('.topbar button[data-tool="connect"]').click()
    epg.locator('.modal input.code-big').wait_for(timeout=5000)
    epg.wait_for_timeout(500)
    check('room code: Connect shows dots in its place, and in that of the pairing link', not e_shows(epg, ek) and e_dots(epg, '.modal input.code-big') and e_dots(epg, '.modal input[aria-label="Pairing link"]'), str(e_shows(epg, ek)))
    epg.keyboard.press('Escape')
    epg2 = ectx.new_page()
    epg2.goto(f'{BASE}/#/join/{ek2}')
    epg2.wait_for_selector('.composer', timeout=30000)
    check('room code: nor in the address, from the start', bool(poll_page(epg2, lambda: ek2 not in epg2.evaluate('location.href'), 2)), epg2.evaluate("location.href.replace(/join.*/, 'join')"))
    check('room code: another tab starts without it on the page', bool(poll_page(epg2, lambda: '••••' in e_chip(epg2) and not e_shows(epg2, ek2), 20)), str(e_shows(epg2, ek2)))
    epg2.wait_for_timeout(1000)
    epg.reload()
    epg.wait_for_selector('.composer', timeout=30000)
    e_ready(epg, '••••')
    epg.bring_to_front()
    epg.locator('button.code-chip').click()
    check('room code: a reload stays in the room of its own tab, off the page still', bool(poll_page(epg, lambda: e_copied(epg) == ek, 10)) and not e_shows(epg, ek) and 'private' in e_chip(epg), str((e_shows(epg, ek), e_chip(epg))))
    epg.locator('.code-eye').click()
    check('room code: shown again in one tab, it shows in the others', bool(poll_page(epg2, lambda: ek2 in e_chip(epg2) and epg2.evaluate('location.hash') == f'#/join/{ek2}', 5)), str((e_chip(epg2), epg2.evaluate('location.hash'))))
    epg2.locator('.code-eye').click()
    check('room code: and goes in all of them', bool(poll_page(epg, lambda: not e_shows(epg, ek), 5)), str(e_shows(epg, ek)))
    # What is copied while it is hidden is what was written.
    epg.bring_to_front()
    epg.fill('.composer textarea', f'the code is {ek}')
    epg.press('.composer textarea', 'Enter')
    e_said = epg.locator('.feed-item', has_text='the code is').last
    e_said.hover()
    e_said.locator('button[title^="Copy"], button[aria-label^="Copy"]').first.click()
    check('room code: a message copied has it', bool(poll_page(epg, lambda: e_copied(epg) == f'the code is {ek}', 5)) and not e_shows(epg, ek), e_copied(epg).replace(ek, '<code>'))
    # A room with a history of its own has its secret in the address.
    FakeLogRelays().attach(ectx)
    e_secret = base64.urlsafe_b64encode(os.urandom(16)).decode().rstrip('=')
    epg.goto(f'{BASE}/#/r/{e_secret}')
    epg.reload()
    epg.wait_for_selector('.composer', timeout=30000)
    check('room code: the secret of a persistent room leaves the address', bool(poll_page(epg, lambda: e_secret not in epg.evaluate('location.href') and 'saved room' in e_chip(epg), 20)), str((epg.evaluate('location.hash').replace(e_secret, '<secret>'), e_chip(epg))))
    epg.reload()
    epg.wait_for_selector('.composer', timeout=30000)
    epg.locator('.code-eye').click()
    check('room code: which a reload stays in, and shows again', bool(poll_page(epg, lambda: epg.evaluate('location.hash') == f'#/r/{e_secret}', 20)), epg.evaluate('location.hash').replace(e_secret, '<secret>'))
    epg.locator('.code-eye').click()
    epg2.goto('about:blank')
    epg2.goto(f'{BASE}/#/shell')
    epg2.wait_for_selector('input[name=room]', timeout=15000)
    epg2.fill('input[name=room]', ek2)
    e_typed = e_dots(epg2, 'input[name=room]')
    epg2.press('input[name=room]', 'Enter')
    check('room code: nor does the page of a terminal show it', bool(poll_page(epg2, lambda: 'Computers in ••••' in epg2.evaluate('document.body.innerText'), 10)) and e_typed and not e_shows(epg2, ek2), epg2.evaluate('document.body.innerText')[:200].lower().replace(ek2, '<code>'))
    ectx.close()

    # --- the public list is offered to whoever waits alone ---
    lctx = browser.new_context(viewport={'width': 1280, 'height': 800})
    lctx.add_init_script("{ const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms === 180000 ? 2500 : ms, ...a) }")
    lpg = lctx.new_page()
    lk = 'w' + os.urandom(4).hex()
    lpg.goto(f'{BASE}/#/join/{lk}')
    lpg.wait_for_selector('.composer', timeout=30000)
    l_offer = lambda pg: pg.locator('.list-offer')
    check('waiting alone: whoever came by a link is offered the public list after a while', bool(poll_page(lpg, lambda: l_offer(lpg).count() == 1, 20)) and 'see your name' in l_offer(lpg).inner_text(), lpg.locator('.feed').first.inner_text()[-200:])
    lctx2 = browser.new_context(viewport={'width': 1280, 'height': 800})
    lpg2 = lctx2.new_page()
    lpg2.goto(f'{BASE}/#/join/{lk}')
    check('waiting alone: it goes once somebody comes', bool(poll_page(lpg, lambda: l_offer(lpg).count() == 0, 60)))
    lctx2.close()
    lpg3 = lctx.new_page()
    lpg3.goto(f'{BASE}/#/join/y{os.urandom(4).hex()}')
    lpg3.wait_for_selector('.composer', timeout=30000)
    poll_page(lpg3, lambda: l_offer(lpg3).count() == 1, 20)
    l_offer(lpg3).locator('button', has_text='Not now').click()
    check('waiting alone: declined, it goes and the list stays off', l_offer(lpg3).count() == 0 and not lpg3.locator('.sys', has_text='Public list on').count())
    l_kept = lambda: lpg3.evaluate("""() => new Promise((r) => { const o = indexedDB.open('wt-data'); o.onsuccess = () => {
      const q = o.result.transaction('kv').objectStore('kv').getAllKeys(); q.onsuccess = () => { o.result.close(); r(q.result.includes('list-offered')) } } })""")
    l_first = l_kept()
    check('waiting alone: the answer is kept', bool(poll_page(lpg3, l_kept, 10)))
    lpg3.reload()
    lpg3.wait_for_selector('.composer', timeout=30000)
    if not lpg3.locator('.sidebar').is_visible():
        lpg3.locator('.topbar button.roster-toggle').click()
    lpg3.locator('button.room-link').first.click()
    lpg3.wait_for_timeout(6000)
    check('waiting alone: and is not offered by itself again', l_offer(lpg3).count() == 0, str((l_first, l_kept(), lpg3.locator('.feed').first.inner_text()[-200:])))
    for _ in range(2):
        lpg3.locator('button.refresh-rooms').click()
        poll_page(lpg3, lambda: lpg3.locator('button.refresh-rooms[aria-busy]').count() == 0, 20)
    check('waiting alone: looking for everyone twice asks for it', bool(poll_page(lpg3, lambda: l_offer(lpg3).count() == 1, 20)))
    l_offer(lpg3).locator('button', has_text='Go on the list').click()
    check('waiting alone: one press turns it on', bool(poll_page(lpg3, lambda: lpg3.locator('.sys', has_text='Public list on').count() == 1 and l_offer(lpg3).count() == 0, 20)))
    lctx.close()

    # --- the public list is offered on the start screen ---
    # The list is one room for everyone in the run, so only who is counted here may be on it.
    def b_page(ctx, url='/'):
        pg = ctx.new_page()
        pg.goto(BASE + url)
        pg.wait_for_selector('.composer', timeout=30000)
        pg.evaluate(NEARBY_OFF)
        return pg
    def b_ctx(**more):
        ctx = browser.new_context(viewport={'width': 1280, 'height': 800}, **more)
        ctx.add_init_script("{ const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms === 8000 ? 1500 : ms === 180000 ? 1000 : ms, ...a) }")
        return ctx
    b_asks = lambda pg: pg.locator('.start-list').is_visible()
    b_line = lambda pg: pg.locator('.sys', has_text='Public list on')
    bctx = b_ctx()
    bpg = b_page(bctx)
    b_asked = bool(poll_page(bpg, lambda: b_asks(bpg), 10))
    b_text = bpg.locator('.start-list').inner_text() if b_asked else ''
    check('start list: whoever opens the bare address is asked, and told what others see of them', b_asked and 'your name and IP address' in b_text and not b_line(bpg).count(), b_text)
    if not bpg.locator('.sidebar').is_visible():
        bpg.locator('.topbar button.roster-toggle').click()
    bpg.locator('button.room-link').first.click()
    bpg.wait_for_timeout(3000)
    check('start list: and not a second time in the messages, waiting alone', b_asks(bpg) and bpg.locator('.list-offer').count() == 0)
    b_came = b_page(bctx, '/')
    check('start list: unanswered, it is asked again in the same room, once others had time to connect', bool(poll_page(b_came, lambda: b_asks(b_came), 15)))
    b_came.close()
    b_link = b_page(bctx, f'/#/join/z{os.urandom(4).hex()}')
    b_link.wait_for_timeout(3500)
    check('start list: whoever came by a link is not asked there', not b_asks(b_link))
    b_link.close()
    bpg.locator('.start-list button', has_text='Go on the list').click()
    check('start list: one press goes on it', bool(poll_page(bpg, lambda: b_line(bpg).count() == 1, 20)) and not b_asks(bpg))
    check('start list: the line says when nobody else is there', bool(poll_page(bpg, lambda: 'No one else has joined it' in b_line(bpg).inner_text(), 10)), b_line(bpg).inner_text())
    bctx2 = b_ctx()
    bpg2 = b_page(bctx2)
    poll_page(bpg2, lambda: b_asks(bpg2), 10)
    bpg2.locator('.start-list button', has_text='Go on the list').click()
    check('start list: and counts who comes', bool(poll_page(bpg, lambda: '1 other is on it now' in b_line(bpg).inner_text(), 60)), b_line(bpg).inner_text())
    bpg.locator('.topbar button.roster-toggle').click()
    poll_page(bpg, lambda: not bpg.locator('.sidebar').is_visible(), 5)
    b_line(bpg).locator('button', has_text='See who').click()
    check('start list: whom the panel shows at a press', bool(poll_page(bpg, lambda: bpg.locator('.pgroup.presence .peer').count() == 1 and bpg.locator('.pgroup.presence .peer').is_visible(), 5))
          and bpg.evaluate("document.activeElement.parentElement.matches('.pgroup.presence')"))
    bctx2.close()
    check('start list: whoever leaves is no longer counted', bool(poll_page(bpg, lambda: 'No one else has joined it' in b_line(bpg).inner_text(), 60)), b_line(bpg).inner_text())
    b_line(bpg).locator('button', has_text='Leave the list').click()
    check('start list: the way off it is on the line, and goes with it', bool(poll_page(bpg, lambda: bpg.locator('.sys', has_text='Public list off').count() == 1 and b_line(bpg).locator('button').count() == 0, 20)))
    bctx.close()
    bctx = b_ctx()
    bpg = b_page(bctx)
    poll_page(bpg, lambda: b_asks(bpg), 10)
    bpg.locator('.start-list button', has_text='Not now').click()
    check('start list: declined, it goes', not b_asks(bpg) and not b_line(bpg).count())
    poll_page(bpg, lambda: bpg.evaluate("""() => new Promise((r) => { const o = indexedDB.open('wt-data'); o.onsuccess = () => {
      const q = o.result.transaction('kv').objectStore('kv').getAllKeys(); q.onsuccess = () => { o.result.close(); r(q.result.includes('list-offered')) } } })"""), 10)
    bpg.reload()
    bpg.wait_for_selector('.composer', timeout=30000)
    bpg.wait_for_timeout(3500)
    check('start list: and is not asked again', not b_asks(bpg))
    bctx.close()
    bctx, bctx2 = b_ctx(), b_ctx()
    bpg = b_page(bctx)
    b_asked = bool(poll_page(bpg, lambda: b_asks(bpg), 10))
    bpg2 = b_page(bctx2, f"/#/join/{bpg.locator('.start-who input').nth(1).input_value()}")
    check('start list: it goes once somebody comes', b_asked and bool(poll_page(bpg, lambda: not b_asks(bpg) and bpg.locator('.sys', has_text='Secure channel').count() == 1, 60)))
    bctx.close(), bctx2.close()

    # --- the messages are as wide as Settings say, in steps ---
    wctx = browser.new_context(viewport={'width': 1600, 'height': 800})
    wpg = wctx.new_page()
    werr = []
    wpg.on('pageerror', lambda e: werr.append(str(e)))
    w_at = f'{BASE}/#/join/x{os.urandom(3).hex()}'
    wpg.goto(w_at)
    w_title = wpg.title()
    wpg.wait_for_selector('.composer', timeout=30000)
    wd = lambda sel='.feed-inner': wpg.locator(sel).evaluate('(n) => { const r = n.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)] }')
    w_first = wd()
    w_mid = w_first[0] + w_first[1]
    for x in (w_mid - 2, w_mid + 6, w_mid + 14):
        wpg.mouse.move(x, 400), wpg.mouse.down(), wpg.mouse.move(x + 120, 400, steps=4), wpg.mouse.up()
    check('width: a drag at the edge of the messages moves nothing', wd() == w_first, str((w_first, wd())))
    wpg.evaluate("location.hash = '#/t/settings'")
    w_sel = wpg.locator('select.width-select')
    w_sel.wait_for(timeout=20000)
    w_sel.select_option('wide')
    w_wide = wd()
    check('width: wide is wider, for the message box too', w_wide[1] > w_first[1] + 100 and wd('.composer') == w_wide, str((w_first, w_wide, wd('.composer'))))
    wpg.reload()
    wpg.wait_for_selector('.composer', timeout=30000)
    check('width: and it stays so', wd() == w_wide, str(wd()))
    wpg.evaluate("location.hash = '#/t/settings'")
    w_sel.wait_for(timeout=20000)
    check('width: which Settings show', w_sel.input_value() == 'wide', w_sel.input_value())
    w_sel.select_option('full')
    w_all, w_box = wd(), wpg.locator('.center').bounding_box()
    check('width: the whole page is what there is', w_all[1] > w_wide[1] and w_all[0] >= w_box['x'] and w_all[0] + w_all[1] <= w_box['x'] + w_box['width'], str((w_all, w_box)))
    w_sel.select_option('normal')
    check('width: set back, it is what it was', wd() == w_first, str((wd(), w_first)))

    # --- the panel of devices and people, beside the page or over it ---
    s_side, s_btn, s_pin = wpg.locator('.sidebar'), wpg.locator('.topbar button.roster-toggle'), wpg.locator('.sidebar button.side-pin')
    s_mid = lambda: wpg.mouse.move(500, 300)
    s_open = lambda: poll_page(wpg, lambda: s_side.is_visible(), 3)
    s_shut = lambda: poll_page(wpg, lambda: not s_side.is_visible(), 3)
    if not s_side.is_visible():
        s_btn.click()
    s_beside = wd('.center')
    s_pin.click()
    check('panel: unpinned it lies over the page, which takes the room', wd('.center')[1] > s_beside[1] + 100 and s_side.is_visible(), str((s_beside, wd('.center'))))
    s_mid()
    check('panel: and goes once the mouse has left it', bool(s_shut()))
    s_edge = wpg.locator('.side-edge')
    s_strip, s_feed = s_edge.bounding_box(), wpg.locator('.feed').bounding_box()
    s_x, s_y = s_strip['x'] + s_strip['width'] / 2, s_strip['y'] + s_strip['height'] / 2
    s_words = wpg.evaluate("() => Math.max(...[...document.querySelectorAll('.feed-inner, .composer')].map((x) => x.getBoundingClientRect().right))")
    check('panel: a line of it stays on the right, in the margin of the page', s_words <= s_strip['x'] and s_feed['x'] + s_feed['width'] - 40 <= s_strip['x'], str((s_strip, s_feed, s_words)))
    s_line = lambda: wpg.evaluate("getComputedStyle(document.querySelector('.side-edge'), '::after').backgroundColor")
    s_plain = s_line()
    wpg.evaluate("document.querySelector('.roster-toggle').classList.add('news')")
    s_amber = s_line()
    wpg.evaluate("document.querySelector('.roster-toggle').classList.remove('news')")
    check('panel: whose line has another color with news of someone', s_amber != s_plain and s_line() == s_plain, str((s_plain, s_amber)))
    wpg.mouse.move(s_x, s_y), s_mid()
    wpg.wait_for_timeout(500)
    check('panel: a mouse that crosses the strip does not bring it', not s_side.is_visible())
    wpg.mouse.down(), wpg.mouse.move(s_x, s_y)
    wpg.wait_for_timeout(500)
    check('panel: nor one with its button held', not s_side.is_visible())
    wpg.mouse.up(), s_mid()
    wpg.wait_for_timeout(300)
    check('panel: nor letting go there', not s_side.is_visible())
    wpg.mouse.move(s_x, s_y)
    check('panel: one that stays on it does', bool(s_open()))
    s_mid()
    check('panel: which goes again', bool(s_shut()))
    # Anywhere along that side of the page, and not only at the line.
    s_far = (s_strip['x'] - 60, s_feed['y'] + 30)
    wpg.mouse.move(*s_far)
    check('panel: so does one that rests in the margin beside the scrollbar, far from the line', bool(s_open()), str((s_far, s_strip)))
    wpg.locator('.sidebar button[aria-label="Hide this panel"]').click()
    s_shut()
    for i in range(6):
        wpg.mouse.move(s_far[0] + i, s_far[1])
        wpg.wait_for_timeout(100)
    check('panel: closed by its button, it does not come back under the mouse', not s_side.is_visible())
    s_mid(), wpg.mouse.move(*s_far)
    check('panel: but once the mouse comes there again', bool(s_open()))
    s_mid(), s_shut()
    wpg.mouse.move(s_strip['x'] - 140, s_far[1])
    wpg.wait_for_timeout(700)
    check('panel: nothing further in brings it', not s_side.is_visible())
    wpg.mouse.move(s_x, s_y), s_open()
    wpg.mouse.click(s_x, s_y)
    s_mid()
    wpg.wait_for_timeout(900)
    check('panel: pressed there, it stays', s_side.is_visible())
    wpg.mouse.click(500, 300)
    s_shut()
    wpg.mouse.move(s_x, s_y), wpg.mouse.down(), wpg.mouse.up(), s_mid()
    wpg.wait_for_timeout(900)
    check('panel: a quick press too', s_side.is_visible())
    wpg.mouse.click(500, 300)
    s_shut()
    s_btn.hover()
    check('panel: pointing at its button brings it', bool(s_open()) and s_btn.get_attribute('aria-expanded') == 'true')
    s_side.hover(position={'x': 40, 'y': 60})
    wpg.wait_for_timeout(700)
    check('panel: it stays while the mouse is on it', s_side.is_visible())
    s_name = wpg.locator('.sidebar .own-name input')
    s_name.focus()
    s_mid()
    wpg.wait_for_timeout(900)
    check('panel: and while a name is typed in it', s_side.is_visible())
    wpg.keyboard.press('Escape')
    s_mid()
    if s_side.is_visible():
        wpg.locator('.sidebar h4').first.click()
        wpg.keyboard.press('Escape')
    check('panel: Escape puts it away', bool(s_shut()))
    s_btn.click()
    s_mid()
    wpg.wait_for_timeout(900)
    check('panel: opened by a press it waits for another one', s_side.is_visible())
    wpg.mouse.click(500, 300)
    check('panel: anywhere outside it', bool(s_shut()))
    wpg.reload()
    wpg.wait_for_selector('.composer', timeout=30000)
    check('panel: it is so after a reload', not s_side.is_visible())
    check('title: whoever has been here reads the name alone in the tab', re.fullmatch(r'(.+ · )?urletc', wpg.title()) and 'share your screen' in w_title, str((w_title, wpg.title())))
    # Who is connected, named beside the page meanwhile.
    n_who = wpg.locator('.side-who')
    n_said = lambda: [x.strip() for x in n_who.locator('> div').all_inner_texts()] if n_who.is_visible() else []
    def n_enter(name, at, first=''):
        c = browser.new_context(viewport={'width': 1280, 'height': 800})
        c.add_init_script(f"addEventListener('DOMContentLoaded', () => {{ {first} }})")
        pg = c.new_page()
        pg.on('pageerror', lambda e: werr.append(str(e)))
        pg.goto(at)
        pg.wait_for_selector('.composer', timeout=30000)
        pg.evaluate("(n) => { const i = document.querySelector('.sidebar input[aria-label=\"This device name\"]'); i.value = n; i.dispatchEvent(new Event('change')) }", name)
        return c, pg
    n_ctx, n_pg = n_enter('ana at the sea', w_at)  # in that room: nearby gets no voice or camera
    check('beside: who is connected is named while the panel is away', bool(poll_page(wpg, lambda: 'ana at the sea' in n_said(), 60)), str(n_said()))
    n_box, n_words = n_who.bounding_box(), wpg.locator('.composer').bounding_box()
    n_text = n_who.locator('span', has_text='ana at the sea').bounding_box()
    check('beside: in the margin, clear of the message box and of the line', n_box['x'] >= n_words['x'] + n_words['width'] and n_text['x'] + n_text['width'] < s_strip['x'] and n_text['y'] + n_text['height'] <= 800, str((n_box, n_words, n_text)))
    check('beside: it takes no press', wpg.evaluate("([x, y]) => !document.elementFromPoint(x, y).closest('.side-who')", [n_text['x'] + 5, n_text['y'] + 5]))
    wpg.evaluate("""navigator.mediaDevices.getDisplayMedia = async () => { const c = document.createElement('canvas'); c.width = 320; c.height = 180; const g = c.getContext('2d')
      setInterval(() => { g.fillStyle = '#' + Math.random().toString(16).slice(2, 8); g.fillRect(0, 0, 320, 180) }, 100); return c.captureStream(10) }""")
    wpg.locator('.topbar button', has_text='Share screen').first.click()
    check('beside: nobody is named on a screen that others are watching', bool(poll_page(wpg, lambda: not n_said() and wpg.locator('.stage-tile').count() > 0, 20)), str(n_said()))
    wpg.evaluate("document.querySelectorAll('.stage-tile video').forEach((v) => v.srcObject?.getTracks().forEach((t) => { t.stop(); t.dispatchEvent(new Event('ended')) }))")
    check('beside: until it ends', bool(poll_page(wpg, lambda: 'ana at the sea' in n_said(), 20)), str(n_said()))
    wpg.set_viewport_size({'width': 900, 'height': 800})
    n_small = n_who.evaluate("(e) => [e.getBoundingClientRect().left, [...e.querySelectorAll('span')].filter((x) => x.offsetWidth).length]")
    check('beside: with no room for names there are none over the page', n_small[1] == 0, str(n_small))
    wpg.set_viewport_size({'width': 1600, 'height': 800})
    n_opt = wpg.locator('.modal input.side-names-chk')
    def n_switch():
        wpg.locator('.topbar button[data-tool="connect"]').click()
        n_opt.wait_for(timeout=5000)
        return n_opt.is_checked()
    check('beside: the head of the panel has no switch for them', wpg.locator('.sidebar .side-head .side-names').count() == 0)
    check('beside: Connect says they are named, under This device', n_switch() and 'This device' in wpg.locator('.modal .group-label').evaluate_all(
          "(ls, box) => ls.filter((l) => l.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).map((l) => l.textContent).slice(-1)", n_opt.element_handle()))
    n_opt.uncheck()
    wpg.keyboard.press('Escape')
    check('beside: they can be turned off there', not n_who.is_visible())
    wpg.reload()
    wpg.wait_for_selector('.composer', timeout=30000)
    poll_page(wpg, lambda: '1 connected' in wpg.locator('.topbar').inner_text(), 60)
    check('beside: and stay off', not n_who.is_visible() and not n_switch())
    n_opt.check()
    wpg.keyboard.press('Escape')
    check('beside: and on again', bool(poll_page(wpg, lambda: 'ana at the sea' in n_said(), 30)), str(n_said()))
    # As in a call, a name lights up while its voice is heard, and so does its initial in the panel.
    n_pg.locator('.composer .bar button[title^="Share your microphone"]').click()
    n_lit = "document.querySelector('.side-who > div.talking')?.textContent.includes('ana at the sea') && !!document.querySelector('.sidebar .peer .avatar.talking')"
    check('beside: a name lights up while its voice is heard, and its initial in the panel', bool(poll_page(wpg, lambda: wpg.evaluate(n_lit), 30, 0.1)),
          wpg.evaluate("document.querySelector('.side-who')?.outerHTML.slice(0, 300)"))
    check('beside: and goes out between words', bool(poll_page(wpg, lambda: wpg.evaluate("!document.querySelector('.side-who > div.talking')"), 10, 0.1)))
    n_pg.locator('.composer .bar button[title^="Share your camera"]').click()
    n_cam = wpg.locator('.side-who > div', has_text='ana at the sea').locator('svg')
    check('beside: what they share shows beside the name', bool(poll_page(wpg, lambda: n_cam.count() == 1, 30)), str(n_said()))
    n_ctx.close()
    check('beside: whoever leaves goes from there', bool(poll_page(wpg, lambda: 'ana at the sea' not in n_said(), 60)), str(n_said()))
    # A stranger on the public list is counted, and not named.
    n_far = "const t = setInterval(() => { window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false })); if (document.querySelector('.composer textarea')) setTimeout(() => clearInterval(t), 800) }, 50)"
    n_ctx, n_pg = n_enter('bea elsewhere', f'{BASE}/#/join/x{os.urandom(4).hex()}', n_far)
    for pg in (wpg, n_pg):
        pg.evaluate("window.dispatchEvent(new CustomEvent('wt:presence', { detail: true }))")
    check('beside: of the public list it says how many', bool(poll_page(wpg, lambda: any(x.endswith('on the public list') for x in n_said()), 60)) and not any('bea' in x for x in n_said()), str(n_said()))
    wpg.evaluate("window.dispatchEvent(new CustomEvent('wt:presence', { detail: false }))")
    n_ctx.close()
    s_btn.click()
    s_pin.click()
    s_mid()
    wpg.wait_for_timeout(900)
    check('panel: pinned again it is beside the page', s_side.is_visible() and not s_edge.is_visible() and wd('.center') == s_beside, str((s_beside, wd('.center'))))

    # --- the room code, changed where it stands ---
    c_chip, c_pen, c_in = wpg.locator('.topbar button.code-chip'), wpg.locator('.topbar button.code-pencil'), wpg.locator('.topbar input.code-edit')
    c_text = lambda: c_chip.inner_text().strip() if c_chip.is_visible() else ''
    c_was = c_text()
    c_pen.click()
    check('code: the pencil makes it a field with the code in it', c_in.input_value() == c_was and not c_chip.is_visible() and wpg.evaluate('document.activeElement.className').startswith('code-edit'), c_in.input_value())
    c_in.fill('something else')
    wpg.keyboard.press('Escape')
    check('code: Escape leaves it as it was', c_in.count() == 0 and c_text() == c_was, c_text())
    c_pen.click()
    c_in.fill('ab')
    wpg.keyboard.press('Enter')
    check('code: one that is too short is said to be', bool(poll_page(wpg, lambda: 'at least 4' in wpg.locator('#toasts').inner_text(), 3)) and c_in.input_value() == c_was, c_in.input_value() if c_in.count() else c_text())
    c_new = 'x9' + os.urandom(3).hex()
    c_in.fill(c_new)
    wpg.keyboard.press('Enter')
    check('code: Enter moves to that room', bool(poll_page(wpg, lambda: c_text() == c_new.upper(), 30)) and c_in.count() == 0, c_text())
    c_pen.click()
    wpg.mouse.click(500, 300)
    check('code: left as it was, the field goes and the room stays', bool(poll_page(wpg, lambda: c_in.count() == 0, 3)) and c_text() == c_new.upper(), c_text())
    # Half a code, and the window left to read the rest: the field goes with the focus of the page.
    c_pen.click()
    c_in.fill('zhalf')
    wpg.evaluate('document.activeElement.blur()')
    wpg.wait_for_timeout(1000)
    check('code: half a code is joined by nobody while the rest is being read', c_in.count() == 1 and c_in.input_value() == 'zhalf')
    c_box = c_in.bounding_box()
    wpg.mouse.move(c_box['x'] + 8, c_box['y'] + c_box['height'] / 2)
    wpg.mouse.down()
    wpg.mouse.move(c_box['x'] + 60, 300, steps=4)
    wpg.mouse.up()
    wpg.wait_for_timeout(500)
    check('code: nor when its text is selected past the edge of the field', c_in.count() == 1 and c_in.input_value() == 'zhalf')
    c_room = lambda: 'x9' + os.urandom(3).hex()
    c_over = c_room()
    c_in.fill(c_over)
    wpg.mouse.click(500, 300)
    check('code: a press elsewhere moves to the room that was typed', bool(poll_page(wpg, lambda: c_text() == c_over.upper(), 30)) and c_in.count() == 0, c_text())
    c_back = wpg.locator('.feed .sys button', has_text=f'Back to {c_new.upper()}')
    c_back.click()
    check('code: with the way back beside what is said of it', bool(poll_page(wpg, lambda: c_text() == c_new.upper(), 30)) and c_back.count() == 0, c_text())
    c_pen.click()
    c_in.fill('ab')
    wpg.mouse.click(500, 300)
    check('code: too short it is said to be, and nothing changes', bool(poll_page(wpg, lambda: c_in.count() == 0 and 'at least 4' in wpg.locator('#toasts').inner_text(), 3)) and c_text() == c_new.upper(), c_text())
    c_tab = c_room()
    c_pen.click()
    c_in.fill(c_tab)
    wpg.keyboard.press('Tab')
    check('code: Tab is going on elsewhere too', bool(poll_page(wpg, lambda: c_text() == c_tab.upper(), 30)) and c_in.count() == 0, c_text())
    # What is pressed to leave the field often is about the room.
    wctx.grant_permissions(['clipboard-read', 'clipboard-write'])
    c_copy = c_room()
    c_pen.click()
    c_in.fill(c_copy)
    wpg.locator('.topbar button.room-link').click()
    check('code: the link copied with that press is of the new room', bool(poll_page(wpg, lambda: wpg.evaluate('navigator.clipboard.readText()').lower().endswith(f'#/join/{c_copy}'), 30)) and c_text() == c_copy.upper(), c_text())
    c_send = c_room()
    wpg.locator('.composer textarea').fill('for the new room')
    c_pen.click()
    c_in.fill(c_send)
    wpg.locator('.composer button.send, .composer button:has-text("Send")').first.click()
    c_said = wpg.locator('.feed .msg', has_text='for the new room')
    check('code: a message sent with that press is for the new room', bool(poll_page(wpg, lambda: c_said.count() == 1 and c_text() == c_send.upper(), 30)) and 'Dropped' not in wpg.locator('.feed').inner_text(), wpg.locator('.feed').inner_text()[-200:])
    wpg.locator('.topbar button[data-tool="connect"]').click()
    c_big = c_room()
    wpg.locator('.modal input.code-big').fill(c_big)
    wpg.locator('.modal button', has_text='Copy invite link').click()
    check('code: so it is in Connect', bool(poll_page(wpg, lambda: wpg.evaluate('navigator.clipboard.readText()').lower().endswith(f'#/join/{c_big}') and wpg.locator('.modal input.code-big').input_value().lower() == c_big, 30)), wpg.locator('.modal input.code-big').input_value())
    wpg.keyboard.press('Escape')
    wpg.set_viewport_size({'width': 390, 'height': 800})
    check('code: on a phone nothing in the bar is pushed out', wpg.evaluate('document.documentElement.scrollWidth <= innerWidth'))
    check('no page error with any of it', not werr, '; '.join(werr)[:300])
    wctx.close()

    # --- a line on a special day ---
    # A page that is driven by a test has none, or every count of the feed would be off on that day.
    def special(at, **opts):
        ctx = browser.new_context(viewport={'width': 1280, 'height': 800}, **opts)
        ctx.add_init_script("Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false })")
        pg = ctx.new_page()
        pg.on('pageerror', lambda e: oerr.append(str(e)))
        pg.clock.install(time=at)
        pg.goto(BASE)
        pg.wait_for_selector('.composer', timeout=30000)
        pg.wait_for_timeout(1000)
        return pg
    oerr = []
    o_line = lambda pg: pg.locator('.feed .occasion')
    o_air = lambda pg: pg.locator('.celebration > span')
    opg = special(datetime.datetime(2026, 12, 31, 23, 58))
    check('special day: nothing is said the day before', o_line(opg).count() == 0)
    opg.clock.fast_forward('03:00')
    o_came = poll_page(opg, lambda: o_line(opg).count() == 1, 10)
    check('special day: a page left open says it at midnight, and the start screen stays', bool(o_came) and 'Happy New Year!' in o_line(opg).inner_text() and opg.locator('.feed .empty').is_visible(), str(o_line(opg).all_inner_texts()))
    check('special day: nothing moves before it is asked to', o_air(opg).count() == 0)
    opg.locator('.occasion button', has_text='Celebrate').click()
    opg.wait_for_timeout(900)
    o_up = opg.evaluate("() => [...document.querySelectorAll('.celebration > span')].filter((x) => { const r = x.getBoundingClientRect(); return r.top < innerHeight - 20 && r.bottom > 0 }).length")
    o_free = opg.evaluate("() => { for (let x = 20; x < innerWidth; x += 60) for (let y = 20; y < innerHeight; y += 60) if (document.elementFromPoint(x, y)?.closest('.celebration')) return false; return true }")
    check('special day: the button sends emojis over the page, which take no press', o_up > 10 and o_free and opg.evaluate('document.documentElement.scrollHeight <= innerHeight'), str((o_up, o_free)))
    o_first = o_air(opg).count()
    for _ in range(14):
        opg.locator('.occasion button').click()
    check('special day: pressed again and again each press adds some, and there are never too many', o_first < o_air(opg).count() <= 130, str((o_first, o_air(opg).count())))
    check('special day: and they go by themselves', bool(poll_page(opg, lambda: opg.locator('.celebration').count() == 0, 12)))
    opg.reload()
    o_line(opg).wait_for(timeout=30000)
    opg.locator('.feed-item', has=opg.locator('.occasion')).locator('.del').first.evaluate('(b) => { b.click(); b.click() }')
    opg.wait_for_timeout(300)
    opg.reload()
    opg.wait_for_selector('.composer', timeout=30000)
    opg.wait_for_timeout(1500)
    check('special day: taken off, it is not said again', o_line(opg).count() == 0)
    opg.context.close()
    opg = special(datetime.datetime(2027, 1, 1, 10, 0), locale='pt-BR', reduced_motion='reduce')
    check('special day: opened on the day, it is there, in the language of the page', 'Feliz Ano Novo!' in ' '.join(o_line(opg).all_inner_texts()), str(o_line(opg).all_inner_texts()))
    opg.locator('.occasion button', has_text='Comemorar').click()
    opg.wait_for_timeout(1700)
    o_still = [o_air(opg).evaluate_all('(all) => all.map((x) => { const r = x.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom), +getComputedStyle(x).opacity] })') for _ in range(2) if not opg.wait_for_timeout(200)]
    check('special day: with less motion asked for the emojis stand still, all in sight', o_still[0] == o_still[1] and len(o_still[0]) == 14 and all(x >= 0 and y >= 0 and right <= 1280 and bottom <= 800 and seen == 1 for x, y, right, bottom, seen in o_still[0]), str(o_still[:1]))
    check('special day: and fade by themselves', bool(poll_page(opg, lambda: opg.locator('.celebration').count() == 0, 10)))
    opg.context.close()
    check('special day: no page error', not oerr, '; '.join(oerr)[:300])

    # --- what a link shows of itself ---
    # The sites are stubs. What the page may load from them is the policy of the build.
    lkctx = browser.new_context()
    lk_asked = []
    LK_GIF = base64.b64decode('R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=')
    def lk_site(route):
        url = route.request.url
        lk_asked.append(url)
        if 'oembed' not in url:
            return route.fulfill(status=404) if 'gone' in url else route.fulfill(content_type='image/gif', body=LK_GIF)
        about = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)['url'][0]
        if about.endswith('404'):
            return route.fulfill(status=404, headers={'access-control-allow-origin': '*'}, body='no')
        body = {'title': 'A video <b>bold</b>', 'author_name': 'Some channel'} if 'youtube' in url else {'title': 'A song', 'thumbnail_url': 'https://i.scdn.co/image/ab12'} if 'spotify' in url else {'author_name': 'Some One', 'html': '<blockquote><p lang="en">Two &amp; <a href="https://t.co/x">three</a><br>lines<img src=x onerror=alert(1)></p>&mdash; Some One</blockquote>'}
        route.fulfill(json=body, headers={'access-control-allow-origin': '*'})
    for x in ('https://www.youtube.com/**', 'https://publish.x.com/**', 'https://open.spotify.com/**', 'https://i.ytimg.com/**', 'https://i.scdn.co/**', 'https://i.imgur.com/**', 'https://i.giphy.com/**', 'https://static-cdn.jtvnw.net/**', 'https://example.com/**'):
        lkctx.route(x, lk_site)
    lkpg = lkctx.new_page()
    lk_err = []
    lkpg.on('pageerror', lambda e: lk_err.append(str(e)))
    lkpg.on('console', lambda m: lk_err.append(m.text) if 'Content Security Policy' in m.text else None)
    lkpg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    lkpg.wait_for_selector('.composer', timeout=30000)
    lkpg.evaluate("window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    def lk_say(text):
        lkpg.fill('.composer textarea', text)
        lkpg.press('.composer textarea', 'Enter')
        return lkpg.locator('.feed-item .msg', has_text=text.split()[0]).last
    lk_said = lambda m: m.locator('.link-look.told')
    m = lk_say('one https://youtu.be/jNQXAC9IVRw')
    check('links: a video shows its title, who made it and its picture', bool(poll_page(lkpg, lambda: lk_said(m).count() == 1, 10)) and lk_said(m).locator('strong').inner_text() == 'A video <b>bold</b>' and 'YouTube · Some channel' in lk_said(m).inner_text()
          and bool(poll_page(lkpg, lambda: lk_said(m).locator('img').evaluate('(i) => i.naturalWidth') == 1, 5)), str((m.inner_text(), lk_asked)))
    lk_said(m).click()
    check('links: it asks before it opens, as the link does', bool(poll_page(lkpg, lambda: lkpg.locator('.link-ask').count() == 1, 5)) and 'youtu.be' in lkpg.locator('.link-ask').inner_text())
    lkpg.keyboard.press('Escape')
    m = lk_say('two https://x.com/some_one/status/20')
    check('links: a post says what is written in it, as text', bool(poll_page(lkpg, lambda: lk_said(m).count() == 1, 10)) and lk_said(m).locator('.link-look-text').inner_text() == 'Two & three\nlines' and lk_said(m).locator('img').count() == 0, m.inner_text())
    m = lk_say('three https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT and https://www.twitch.tv/some_channel')
    check('links: a song and a channel, each its own', bool(poll_page(lkpg, lambda: lk_said(m).count() == 2, 10)) and 'A song' in m.inner_text() and 'some_channel (Twitch)' in m.inner_text(), m.inner_text())
    m = lk_say('four https://i.imgur.com/e2e.gif')
    check('links: a picture is shown', bool(poll_page(lkpg, lambda: m.locator('.link-pic:not(.waits) img').count() == 1, 10)), m.inner_html()[-300:])
    m.locator('.link-pic img').click()
    check('links: and larger at a press', bool(poll_page(lkpg, lambda: lkpg.locator('.lightbox').count() == 1, 3)))
    lkpg.keyboard.press('Escape')
    m = lk_say('five https://i.imgur.com/gone.gif https://youtu.be/xxxxxxxx404 https://example.com/x.gif')
    lkpg.wait_for_timeout(2500)
    check('links: one that is gone leaves nothing behind, and no other site is asked', m.locator('.link-pic, .link-look').count() == 0 and not any('example.com' in x for x in lk_asked), str((m.inner_text(), lk_asked)))
    n_asked = len(lk_asked)
    m = lk_say('six https://www.youtube.com/watch?v=jNQXAC9IVRw&t=9')
    check('links: the same one again is not asked about again', bool(poll_page(lkpg, lambda: lk_said(m).count() == 1, 10)) and not any('oembed' in x for x in lk_asked[n_asked:]), str(lk_asked[n_asked:]))
    for i in range(30):
        lk_say(f'line{i}')
    lkpg.locator('.feed').first.evaluate('(f) => (f.scrollTop = 0)')
    n_asked = len(lk_asked)
    m = lk_say('seven https://i.imgur.com/below.gif')
    lkpg.locator('.feed').first.evaluate('(f) => (f.scrollTop = 0)')
    lkpg.evaluate("location.hash = '#/t/settings'")
    lkpg.wait_for_selector('.link-previews-chk', timeout=20000)
    lkpg.locator('.link-previews-chk').uncheck()
    check('links: turned off in Settings, none is left', bool(poll_page(lkpg, lambda: lkpg.locator('.link-looks').count() == 0, 5)))
    n_asked = len(lk_asked)
    m = lk_say('eight https://i.imgur.com/off.gif')
    lkpg.wait_for_timeout(1500)
    check('links: and none is loaded', m.locator('.link-looks').count() == 0 and len(lk_asked) == n_asked, str(lk_asked[n_asked:]))
    check('links: no page error, and nothing the policy of the page refused', not lk_err, '; '.join(lk_err)[:400])
    lkctx.close()

    # --- clipboard: the app opens on the Clipboard tool, and keeps it current ---
    # Driven with real clipboard content through the real boot path rather than by mounting
    # a card, since the behaviour under test is what boot does with what was copied. The
    # headless clipboard is one surface for the whole browser, so this block writes known
    # content and blanks it again at the end.
    CLIP_TEXT = 'urletc clipboard boot probe ' + os.urandom(3).hex()
    CLIP_TEXT2 = 'urletc clipboard refocus probe ' + os.urandom(3).hex()
    CLIP_TOOL = '.feed-item details.card[data-tool="clipboard"]'
    WRITE_IMAGE = """async () => {
      const c = document.createElement('canvas'); c.width = 240; c.height = 90
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height)
      g.fillStyle = '#000'; g.font = 'bold 34px Georgia, serif'; g.textBaseline = 'middle'
      g.fillText('clip img', 12, 46)
      const blob = await new Promise(r => c.toBlob(r, 'image/png'))
      await navigator.clipboard.write([new ClipboardItem({'image/png': blob})])
      return blob.size }"""
    # Count reads at the API, so "nothing was read" rests on the call never happening
    # rather than on an absent card, which is also what a broken read looks like.
    COUNT_READS = """
      window.__clipReads = 0
      const orig = navigator.clipboard && navigator.clipboard.read
      if (orig) Object.defineProperty(navigator.clipboard, 'read', {configurable: true,
        value: function () { window.__clipReads++; return orig.apply(this, arguments) }})
    """

    # Cards rather than feed items: a peer connecting mid-window writes a `sys` line into
    # the same feed, and counting those makes "nothing was appended" fail for a reason
    # unrelated to the clipboard.
    def card_count(pg):
        return pg.locator('.feed-item details.card').count()

    gctx = browser.new_context(viewport={'width': 900, 'height': 820},
                               permissions=['clipboard-read', 'clipboard-write'])
    gpg = gctx.new_page()
    gerrs, gdialogs = [], []
    gpg.on('pageerror', lambda e: gerrs.append(str(e)))
    gpg.on('dialog', lambda d: (gdialogs.append(d.type), d.dismiss()))
    gpg.add_init_script(COUNT_READS)
    # The clipboard is the browser's, so it still holds whatever an earlier check copied. The
    # probe goes on it from a page of the same origin that is not the app, so the app's first
    # read, and the first entry of its clipboard history, is the probe.
    gpg.goto(f'{BASE}/llms.txt')
    gpg.evaluate('t => navigator.clipboard.writeText(t)', CLIP_TEXT)
    gpg.goto(BASE)
    gpg.wait_for_selector('.composer', timeout=30000)
    check('clipboard: the probe text really is on the clipboard',
          gpg.evaluate('navigator.clipboard.readText()') == CLIP_TEXT)
    gpg.reload()
    gpg.wait_for_selector('.composer', timeout=30000)
    # Mount, a permission query, the read, the tool chunk and the tool's own read all come
    # before the text is on screen.
    try:
        gpg.wait_for_function('t => document.querySelector(".feed").innerText.includes(t)', arg=CLIP_TEXT,
                              timeout=20000)
    except Exception:
        pass
    gstate = gpg.evaluate("() => navigator.permissions.query({name: 'clipboard-read'}).then(s => s.state)")
    check('clipboard: the granted context really reports clipboard-read granted',
          gstate == 'granted', str(gstate))
    check('clipboard: boot really read the clipboard',
          (gpg.evaluate('window.__clipReads') or 0) >= 1, str(gpg.evaluate('window.__clipReads')))
    check('clipboard: boot opens the clipboard tool card, not a capability-detection card',
          gpg.locator(CLIP_TOOL).count() == 1,
          f'{gpg.locator(CLIP_TOOL).count()} tool cards; feed={feed_text(gpg)[:200]!r}')
    check('clipboard: the card shows the text that was on the clipboard',
          CLIP_TEXT in feed_text(gpg), feed_text(gpg)[:200])
    glead = gpg.evaluate(r"""(txt) => {
      const card = document.querySelector('.feed-item details.card[data-tool="clipboard"]')
      if (!card) return 'no clipboard tool card'
      const pre = [...card.querySelectorAll('pre')].find(p => p.textContent.includes(txt))
      const stat = [...card.querySelectorAll('div')].find(
        d => !d.children.length && /\d+ words, \d+ chars/.test(d.textContent))
      if (!pre || !stat) return {pre: !!pre, stat: !!stat}
      return {contentFirst: !!(pre.compareDocumentPosition(stat) & Node.DOCUMENT_POSITION_FOLLOWING),
              stat: stat.textContent.trim()} }""", CLIP_TEXT)
    check('clipboard: the text card leads with the text, not with the character count',
          isinstance(glead, dict) and glead.get('contentFirst') is True, str(glead))
    gsize = gpg.evaluate(WRITE_IMAGE)
    check('clipboard: an image really was written to the clipboard',
          isinstance(gsize, int) and gsize > 500, str(gsize))
    gcards = card_count(gpg)
    greads = gpg.evaluate('window.__clipReads')
    gpg.evaluate("() => window.dispatchEvent(new Event('focus'))")
    gimg = False
    for _ in range(30):
        gpg.wait_for_timeout(250)
        if gpg.locator(CLIP_TOOL + ' img.preview').count() >= 1:
            gimg = True
            break
    check('clipboard: an image copied after load surfaces on refocus', gimg,
          f'feed={feed_text(gpg)[:200]!r}')
    # Mounting a preview is not reading the image. This branch rendered a manual Run OCR
    # button and ignored the auto-OCR mode, so an image on the clipboard was read
    # automatically in the feed and left untouched here. Assert no button and the recognised
    # text, not the presence of the card.
    _runocr = gpg.locator(CLIP_TOOL).locator('button', has_text='Run OCR')
    check('clipboard: the image card needs no Run OCR button in the default mode',
          _runocr.count() == 0, f'{_runocr.count()} buttons')
    _gpre = gpg.locator(CLIP_TOOL + ' pre')
    _gocr = ocr_settle(gpg, _gpre.last) if _gpre.count() else '(no output area)'
    check('clipboard: the image card reads the text out of the image',
          'clip' in _gocr.lower(), _gocr[:140])
    _held = gpg.evaluate("navigator.clipboard.read().then((items) => items.flatMap((i) => i.types))")
    check('clipboard: reading the image leaves it on the clipboard', _held == ['image/png'], str(_held))
    check('clipboard: refocus re-read the clipboard instead of reusing the boot read',
          (gpg.evaluate('window.__clipReads') or 0) > greads,
          f'{greads} reads before, {gpg.evaluate("window.__clipReads")} after')
    check('clipboard: surfacing it appended no second card',
          card_count(gpg) == gcards and gpg.locator(CLIP_TOOL).count() == 1,
          f'{card_count(gpg)} cards (was {gcards}), {gpg.locator(CLIP_TOOL).count()} tool cards')
    gcards2 = card_count(gpg)
    gpg.evaluate("() => window.dispatchEvent(new Event('focus'))")
    gpg.wait_for_timeout(1500)
    check('clipboard: refocusing with unchanged content appends nothing',
          card_count(gpg) == gcards2 and gpg.locator(CLIP_TOOL).count() == 1,
          f'{card_count(gpg)} cards (was {gcards2}), {gpg.locator(CLIP_TOOL).count()} tool cards')
    # History: what the card read stays on this device, newest first, with Copy again, a
    # delete per entry, a two-press Clear all and a switch that stops recording.
    _hist = gpg.locator(CLIP_TOOL + ' .clip-history')
    _hentries = _hist.locator('.clip-entry')
    _htext = _hentries.filter(has_text=CLIP_TEXT)
    # Newest first: the boot text is the oldest read.
    check('clipboard history: the text and the image it read are both kept, the boot text last',
          bool(poll_page(gpg, lambda: _hentries.count() >= 2 and _htext.count() == 1, 10))
          and _hist.locator('img.clip-thumb').count() == 1 and CLIP_TEXT in _hentries.last.text_content(),
          _hist.text_content()[:200] if _hist.count() else 'no history list')
    _hn = _hentries.count()
    _hfold = gpg.locator(CLIP_TOOL + ' .clip-fold > summary')
    check('clipboard history: folded, it says how many are saved',
          not _hist.is_visible() and f'{_hn} saved on this device' in _hfold.inner_text(), _hfold.inner_text()[:120])
    _hfold.click()
    check('clipboard history: a press opens it', bool(poll_page(gpg, _hist.is_visible, 5)))
    if _htext.count() == 1:
        _htext.locator('button[title="Copy this again"]').click()
        check('clipboard history: Copy again puts the old text back on the clipboard',
              clip_after(gpg, CLIP_TEXT) == CLIP_TEXT)
        _htext.locator('button[title="Delete this from the history"]').click()
        check('clipboard history: deleting one entry takes only that one',
              bool(poll_page(gpg, lambda: _htext.count() == 0 and _hentries.count() == _hn - 1, 5)),
              f'{_hentries.count()} entries (was {_hn})')
    _hclear = gpg.locator(CLIP_TOOL + ' .clip-history-head button', has_text=re.compile('Clear all|Press again'))
    _hclear.click()
    check('clipboard history: the first press on Clear all only arms it',
          _hclear.inner_text() == 'Press again to clear all' and _hentries.count() >= 1, _hclear.inner_text())
    _hclear.click()
    check('clipboard history: the second press clears it',
          bool(poll_page(gpg, lambda: _hentries.count() == 0, 5)) and 'Nothing yet' in _hist.inner_text(),
          _hist.inner_text()[:120])
    gpg.locator(CLIP_TOOL + ' label', has_text='Keep a history').locator('input[type=checkbox]').uncheck()
    _off_text = 'urletc clipboard off probe ' + os.urandom(3).hex()
    gpg.evaluate('t => navigator.clipboard.writeText(t)', _off_text)
    gpg.evaluate("() => window.dispatchEvent(new Event('focus'))")
    poll_page(gpg, lambda: _off_text in feed_text(gpg), 8)
    gpg.wait_for_timeout(800)
    check('clipboard history: turned off, what the card reads is shown but not kept',
          _off_text in feed_text(gpg) and _hentries.count() == 0 and 'History is off.' in _hist.inner_text(),
          f'{_hentries.count()} entries; {_hist.inner_text()[:80]!r}')
    gpg.reload()
    gpg.wait_for_selector(CLIP_TOOL + ' .clip-fold', timeout=30000)
    gpg.wait_for_timeout(1500)
    check('clipboard history: left open, it is open after a reload', _hist.is_visible())
    _keep = gpg.locator(CLIP_TOOL + ' label', has_text='Keep a history').locator('input[type=checkbox]')
    check('clipboard history: off stays off across a reload, with nothing recorded',
          not _keep.is_checked() and _hentries.count() == 0, f'checked={_keep.is_checked()} entries={_hentries.count()}')
    _keep.check()
    # The choice that copies: what was found in the picture replaces it on the clipboard.
    gpg.evaluate(WRITE_IMAGE)
    gpg.locator(CLIP_TOOL + ' select.ocr-select').select_option('copy')
    gpg.locator(CLIP_TOOL + ' button', has_text='Scan clipboard').click()
    _copied = poll_page(gpg, lambda: (lambda t: t if 'clip' in t.lower() else None)(gpg.evaluate("navigator.clipboard.readText().catch(() => '')")), 30)
    check('clipboard: set to copy, the text read in an image goes on the clipboard', bool(_copied), repr(_copied))
    check('clipboard: no page error on the granted path', not gerrs, ' | '.join(gerrs)[:200])
    check('clipboard: loading and refocusing raised no dialog', not gdialogs, str(gdialogs))
    gctx.close()

    # The half the console owns: with a blank clipboard at load there is no card, so
    # content copied later has to open one. The tool keeps an already-open card current via
    # its re-scan-on-focus switch, while the console decides whether there is a card at
    # all. Two owners for one job makes a tab collect a new card on every focus, so the
    # dedupe is asserted over repeated focuses.
    rctx = browser.new_context(viewport={'width': 900, 'height': 820},
                               permissions=['clipboard-read', 'clipboard-write'])
    rpg = rctx.new_page()
    rerrs = []
    rpg.on('pageerror', lambda e: rerrs.append(str(e)))
    rpg.goto(BASE)
    rpg.wait_for_selector('.composer', timeout=30000)
    rpg.evaluate("() => navigator.clipboard.writeText(' ')")
    rpg.reload()
    rpg.wait_for_selector('.composer', timeout=30000)
    rpg.wait_for_timeout(2000)
    check('clipboard: a blank clipboard opens nothing at boot',
          rpg.locator(CLIP_TOOL).count() == 0, feed_text(rpg)[:200])
    rpg.evaluate('t => navigator.clipboard.writeText(t)', CLIP_TEXT2)
    rpg.evaluate("() => window.dispatchEvent(new Event('focus'))")
    ropened = False
    for _ in range(30):
        rpg.wait_for_timeout(250)
        if rpg.locator(CLIP_TOOL).count() >= 1 and CLIP_TEXT2 in feed_text(rpg):
            ropened = True
            break
    check('clipboard: content copied with no card open opens one on refocus', ropened,
          f'{rpg.locator(CLIP_TOOL).count()} tool cards; feed={feed_text(rpg)[:200]!r}')
    rcards = card_count(rpg)
    for _ in range(2):
        rpg.evaluate("() => window.dispatchEvent(new Event('focus'))")
        rpg.wait_for_timeout(1500)
    check('clipboard: two more refocuses with the same content add no second card',
          rpg.locator(CLIP_TOOL).count() == 1 and card_count(rpg) == rcards,
          f'{rpg.locator(CLIP_TOOL).count()} tool cards, {card_count(rpg)} cards (was {rcards})')
    check('clipboard: no page error on the refocus path', not rerrs, ' | '.join(rerrs)[:200])
    rctx.close()

    # What is pasted: one card, and none again once the person closed it.
    PASTE_IN = """([text, box]) => {
      if (box) document.querySelector('.composer textarea').focus()
      else if (document.activeElement) document.activeElement.blur()
      const dt = new DataTransfer(); dt.setData('text/plain', text)
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) }"""
    ectx = browser.new_context(viewport={'width': 900, 'height': 820}, permissions=['clipboard-read', 'clipboard-write'])
    epg = ectx.new_page()
    eerrs = []
    epg.on('pageerror', lambda e: eerrs.append(str(e)))
    epg.goto(f'{BASE}/llms.txt')
    epg.evaluate("() => navigator.clipboard.writeText(' ')")
    epg.goto(BASE)
    epg.wait_for_selector('.composer', timeout=30000)
    ecard = epg.locator(CLIP_TOOL)
    ebox = epg.locator('.composer textarea')
    for _t in ('a7k2m9x4', f'{BASE}/#/t/qr'):
        epg.evaluate(PASTE_IN, [_t, True])
    epg.wait_for_timeout(1000)
    check("clipboard: a room's code or urletc's own link pasted into the message box opens no card", ecard.count() == 0)
    epg.evaluate(PASTE_IN, ['pasted into the box', True])
    check('clipboard: text pasted into the message box shows on the Clipboard card too',
          bool(poll(lambda: ecard.count() == 1 and 'pasted into the box' in ecard.inner_text(), 10)), feed_text(epg)[-200:])
    epg.evaluate(PASTE_IN, ['pasted on the page', False])
    check('clipboard: the next paste shows on that card, not on one more',
          bool(poll(lambda: ecard.count() == 1 and 'pasted on the page' in ecard.locator('pre').first.inner_text(), 10)) and ebox.input_value() == '', feed_text(epg)[-200:])
    ecard.hover()
    for _ in range(2):
        epg.locator('.feed-item:has(details.card[data-tool="clipboard"]) > button.del').click()
    check('clipboard: closing the card says that it stays closed and where it is',
          bool(poll(lambda: ecard.count() == 0 and epg.locator('.toast', has_text='stays closed').count() == 1, 5)), str(epg.locator('.toast').all_inner_texts()))
    epg.evaluate(PASTE_IMAGE_JS)
    poll(lambda: epg.locator('.composer .tray-item').count() == 1, 5)
    epg.evaluate(PASTE_IN, ['typed instead', False])
    epg.evaluate('t => navigator.clipboard.writeText(t)', CLIP_TEXT)
    epg.evaluate("() => window.dispatchEvent(new Event('focus'))")
    epg.wait_for_timeout(1500)
    check('clipboard: closed, no paste nor copied text opens it, and what is pasted goes to the message box',
          ecard.count() == 0 and epg.locator('.composer .tray-item').count() == 1 and ebox.input_value() == 'typed instead', f'{ecard.count()} {ebox.input_value()!r}')
    epg.reload()
    epg.wait_for_selector('.composer', timeout=30000)
    epg.wait_for_timeout(2500)
    check('clipboard: closed stays closed across a reload', ecard.count() == 0, feed_text(epg)[-200:])
    for _ in range(2):
        epg.evaluate("location.hash = '#/'")
        epg.wait_for_timeout(200)
        epg.evaluate("location.hash = '#/t/clipboard'")
        poll(lambda: ecard.count() >= 1, 10)
    epg.wait_for_timeout(500)
    check('clipboard: opened from Tools it is back, and opened twice it is still one', ecard.count() == 1, f'{ecard.count()} cards')
    epg.reload()
    epg.wait_for_selector('.composer', timeout=30000)
    check('clipboard: and it opens by itself again', bool(poll(lambda: ecard.count() == 1, 15)), feed_text(epg)[-200:])
    check('clipboard: no page error over pasting and closing', not eerrs, ' | '.join(eerrs)[:200])
    ectx.close()

    # The gate itself: without the permission nothing may be read, at boot or on refocus,
    # so neither loading the page nor returning to the tab can raise a prompt.
    uctx = browser.new_context(viewport={'width': 900, 'height': 820})
    upg = uctx.new_page()
    uerrs, udialogs = [], []
    upg.on('pageerror', lambda e: uerrs.append(str(e)))
    upg.on('dialog', lambda d: (udialogs.append(d.type), d.dismiss()))
    upg.add_init_script(COUNT_READS)
    upg.goto(BASE)
    upg.wait_for_selector('.composer', timeout=30000)
    upg.wait_for_timeout(2000)
    ustate = upg.evaluate("() => navigator.permissions.query({name: 'clipboard-read'}).then(s => s.state)")
    check('clipboard: the ungranted context really is not granted', ustate != 'granted', str(ustate))
    upg.evaluate("() => window.dispatchEvent(new Event('focus'))")
    upg.wait_for_timeout(1500)
    check('clipboard: without the permission the clipboard is never read',
          upg.evaluate('window.__clipReads') == 0, str(upg.evaluate('window.__clipReads')))
    check('clipboard: without the permission no card is opened',
          upg.locator(CLIP_TOOL).count() == 0, feed_text(upg)[:200])
    check('clipboard: without the permission nothing raises a dialog', not udialogs, str(udialogs))
    check('clipboard: no page error on the ungranted path', not uerrs, ' | '.join(uerrs)[:200])
    uctx.close()

    # --- clipboard: a URL on the clipboard, and the auto-copy switch ---
    # Boot opening the Clipboard tool card instead of a detection card moved the URL case
    # onto a surface that only ran parseUrl, so the card on arrival answered "what is in
    # this link" and never "is it safe", while the pasted-link card in the feed answered
    # the latter. Same order as the URL Check tool: blocklist, structural read, then parts.
    lctx = browser.new_context(viewport={'width': 900, 'height': 900},
                               permissions=['clipboard-read', 'clipboard-write'])
    lpg = lctx.new_page()
    lerrs = []
    lpg.on('pageerror', lambda e: lerrs.append(str(e)))
    lpg.goto(BASE)
    lpg.wait_for_selector('.composer', timeout=30000)
    lpg.evaluate("() => navigator.clipboard.writeText('https://urletc.vercel.app/docs')")
    lpg.evaluate("location.hash = '#/t/clipboard'")
    lpg.wait_for_selector(CLIP_TOOL, timeout=20000)
    lcard = lpg.locator(CLIP_TOOL).last
    # In some full runs the first read came back without the URL while a rerun passed, so
    # the clipboard is written and scanned once more before a missing verdict counts. The
    # card reads the clipboard as it opens and is drawn again for the press, which takes the
    # first verdict away for a moment, so the check polls instead of looking once.
    for _ in range(2):
        _scan = lcard.locator('button', has_text='Scan clipboard')
        if _scan.count():
            _scan.first.click()
        try:
            lcard.locator('.url-check-structural').first.wait_for(timeout=20000)
            break
        except Exception:
            lpg.evaluate("() => navigator.clipboard.writeText('https://urletc.vercel.app/docs')")
    check('clipboard: a URL on the clipboard gets the structural verdict, not just a parse',
          bool(poll(lambda: lcard.locator('.url-check-structural').count(), 10)),
          lcard.inner_text()[-300:].replace('\n', ' / '))
    # The card says "Checking blocklist feeds..." until the lookup settles, so the answer
    # is read off the feed result, or off the placeholder once it names the feeds as down.
    def _lfeed():
        r = lcard.locator('.url-check-feedresult')
        if r.count():
            return r.first.inner_text()
        t = lcard.locator('.url-check-pending').all_inner_texts()
        return t[0] if t and t[0].startswith('Feeds unavailable') else None
    _lans = (poll(_lfeed, 30) or '').lower()
    check('clipboard: the blocklist answer is on the card',
          any(w in _lans for w in ('listed by', 'related listing', 'not on ', 'unavailable')),
          (_lans or lcard.inner_text().lower())[:220].replace('\n', ' / '))
    check('clipboard: the parts breakdown is kept, under the verdict and not instead of it',
          lcard.locator('.url-check-parts').count() >= 1)
    # The choice the console reads before it overwrites the clipboard with OCR output, offered
    # on the card in full (copy / show / off) since a copy-only checkbox left no way to stop
    # images being read from here. The contract is that it moves the preference the other
    # surface reads, so it is asserted in Settings in both directions rather than in storage.
    _ac = lcard.locator('select.ocr-select[aria-label="Text in images (OCR)"]')
    check('clipboard: the OCR choice is on the clipboard card itself',
          _ac.count() == 1, f'{_ac.count()} matching selects')
    if _ac.count() == 1:
        check('clipboard: it starts on read and never copy, the default', _ac.input_value() == 'show', _ac.input_value())
        _opts = _ac.evaluate('s => [...s.options].map(o => o.value)')
        check('clipboard: it offers show, copy and off', _opts == ['show', 'copy', 'off'], str(_opts))
        _ac.select_option('off')
        lpg.wait_for_timeout(600)
        lpg.evaluate("location.hash = '#/t/settings'")
        lpg.wait_for_selector('details.card[data-tool="settings"] select.ocr-select', timeout=20000)
        lpg.wait_for_timeout(400)
        _sel = lpg.locator('details.card[data-tool="settings"] select.ocr-select').last
        check('clipboard: choosing off there moves the preference the console actually reads',
              _sel.input_value() == 'off', f'settings select = {_sel.input_value()!r}')
        _sel.select_option('copy')
        lpg.wait_for_timeout(500)
        check('clipboard: changing it in Settings updates the open clipboard card live',
              _ac.input_value() == 'copy', f'card select = {_ac.input_value()!r}')
    check('clipboard: no page error on the URL and auto-copy path', not lerrs, ' | '.join(lerrs)[:200])
    lctx.close()

    # Leave the shared headless clipboard blank; later blocks do not expect content on it.
    page.evaluate("() => navigator.clipboard.writeText(' ')")

    # --- topbar geometry after the theme button was removed ---
    # The sheet sheds topbar children at 860, 720, 470 and 360, ordered by which controls have a
    # second entry point elsewhere. The drawer toggle has none, and was shed at 380 until
    # the room link took its place, since the address bar already carries the same invite.
    # Asserted at every width rather than the one the desktop run happens to use: the bar
    # must not overflow, it must shed brand, status chip and room link in that order, the
    # drawer toggle must survive all of them, and the theme button must be gone everywhere.
    vp0 = page.viewport_size
    TB = ("() => { const t = document.querySelector('.topbar');"
          " const vis = [...t.children].filter(c => getComputedStyle(c).display !== 'none');"
          " const pad = parseFloat(getComputedStyle(t).paddingLeft) + parseFloat(getComputedStyle(t).paddingRight);"
          " const gap = parseFloat(getComputedStyle(t).columnGap) || 0;"
          " const used = vis.filter(c => !c.classList.contains('spacer'))"
          "   .reduce((s, c) => s + c.getBoundingClientRect().width, 0);"
          " return {over: t.scrollWidth > t.clientWidth + 1,"
          "  slack: Math.round(t.clientWidth - pad - used - gap * (vis.length - 1)),"
          "  theme: [...t.querySelectorAll('button')]"
          "    .filter(b => (b.title || '').includes('black and white')).length,"
          "  pins: t.querySelectorAll('button.tool-pin:not([data-tool=connect]), button.screen-share').length,"
          "  pin: vis.some(c => (c.classList.contains('tool-pin') && c.dataset.tool !== 'connect') || c.classList.contains('screen-share')),"
          "  connect: vis.some(c => c.dataset.tool === 'connect'),"
          "  brand: vis.some(c => c.classList.contains('brand')),"
          "  badge: vis.some(c => c.classList.contains('badge')),"
          "  link: vis.some(c => c.classList.contains('room-link')),"
          "  roster: vis.some(c => c.classList.contains('roster-toggle'))} }")
    # (width, brand visible, room link visible, screen button and pins visible). The status
    # chip is only asserted where a rule hides it outright; above 470 its visibility is
    # connection state, not layout. The screen button is the widest thing the bar carries, so
    # it sheds first, at 720; the brand goes at 800 (Portuguese and Spanish labels need the
    # room); at 560 the bar overflowed from 561 to 640px, which 600, 620 and 640 now cover.
    for w, want_brand, want_link, want_pin in ((320, False, False, False), (360, False, False, False),
                                               (390, False, True, False), (600, False, True, False),
                                               (620, False, True, False), (640, False, True, False),
                                               (700, False, True, False), (740, False, True, True),
                                               (768, False, True, True), (820, True, True, True)):
        page.set_viewport_size({'width': w, 'height': 720})
        page.wait_for_timeout(350)
        tb = page.evaluate(TB)
        check(f'the screen button is in the topbar DOM at {w}px', tb['pins'] >= 1, str(tb))
        check(f'the screen button and pins shed where the sheet claims at {w}px', tb['pin'] == want_pin, str(tb))
        check(f'topbar does not overflow at {w}px', not tb['over'] and tb['slack'] >= 0, str(tb))
        check(f'topbar sheds what the sheet claims at {w}px',
              tb['brand'] == want_brand and tb['link'] == want_link
              and (tb['badge'] is False or w > 470), str(tb))
        check(f'the drawer toggle is never shed, at {w}px', tb['roster'], str(tb))
        check(f'the Connect pin is never shed, at {w}px', tb['connect'], str(tb))
        check(f'no theme button on the topbar at {w}px', tb['theme'] == 0, str(tb))
    page.set_viewport_size(vp0)
    page.wait_for_timeout(300)

    # ============ store and service worker: regressions ============
    # --- store: a re-key in one tab reaches every other tab ---
    # Each tab holds the wrap key in memory while wt-keys is shared, so a tab that kept
    # writing after another tab enabled a passphrase or reset the device sealed items under
    # a key nothing could load, and the next boot showed "Boot failed" on every load. Two
    # tabs of one profile are driven through both re-keys, then an item sealed under a key
    # no tab holds is planted to stand in for a write that raced one.
    SEAL_FOREIGN = r"""async (key) => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('wt-data')
        r.onupgradeneeded = () => r.result.createObjectStore('kv')
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt'])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode('true')))
      await new Promise((res, rej) => {
        const tx = db.transaction('kv', 'readwrite')
        tx.objectStore('kv').put({ iv, ct }, key)
        tx.oncomplete = () => res()
        tx.onerror = () => rej(tx.error)
      })
      db.close()
      return [...ct].join(',')
    }"""
    PEEK_SEALED = r"""async (key) => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('wt-data')
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      const v = await new Promise((res) => {
        const rq = db.transaction('kv', 'readonly').objectStore('kv').get(key)
        rq.onsuccess = () => res(rq.result)
        rq.onerror = () => res(null)
      })
      db.close()
      return v ? [...v.ct].join(',') : null
    }"""
    kx_code = 'x' + os.urandom(3).hex()
    kx_ctx = browser.new_context()
    kx_a, kx_b = kx_ctx.new_page(), kx_ctx.new_page()
    kx_errs = []
    for _pg in (kx_a, kx_b):
        _pg.on('pageerror', lambda e: kx_errs.append(str(e)))
        _pg.on('dialog', lambda d: d.accept())
        _pg.goto(f'{BASE}/#/join/{kx_code}')
        _pg.wait_for_selector('.composer', timeout=30000)

    def kx_reloaded(pg):
        try:
            pg.wait_for_function('() => window.__kxAlive === undefined', timeout=20000)
            return True
        except Exception:
            return False

    kx_b.evaluate('window.__kxAlive = 1')
    kx_a.evaluate("location.hash = '#/t/settings'")
    kx_a.wait_for_selector('input[aria-label="New vault passphrase"]', timeout=20000)
    kx_a.fill('input[aria-label="New vault passphrase"]', 'kx correct horse')
    kx_a.fill('input[aria-label="Confirm passphrase"]', 'kx correct horse')
    kx_a.locator('button', has_text='Enable passphrase lock').last.click()
    _kx_locked = kx_reloaded(kx_b)
    if _kx_locked:
        try:
            kx_b.wait_for_selector('input[aria-label="Vault passphrase"]', timeout=20000)
        except Exception:
            _kx_locked = False
    check('store: enabling a passphrase in one tab sends the other tab to the unlock screen',
          _kx_locked, kx_b.locator('#app').inner_text()[:160].replace('\n', ' / '))
    if _kx_locked:
        kx_b.fill('input[aria-label="Vault passphrase"]', 'kx correct horse')
        kx_b.locator('button', has_text='Unlock').click()
        try:
            kx_b.wait_for_selector('.composer', timeout=30000)
            _kx_open = True
        except Exception:
            _kx_open = False
        check('store: that tab opens the vault with the passphrase the first tab set',
              _kx_open, kx_b.locator('#app').inner_text()[:160].replace('\n', ' / '))

    kx_a.evaluate('window.__kxAlive = 1')
    kx_b.evaluate('window.__kxAlive = 1')
    kx_a.wait_for_selector('button:has-text("Delete everything on this device")', timeout=20000)
    kx_a.locator('button', has_text='Delete everything on this device').last.click()
    _kx_wiped = kx_reloaded(kx_a) and kx_reloaded(kx_b)
    check('store: a reset in one tab reloads the other tab too', _kx_wiped,
          kx_b.locator('#app').inner_text()[:160].replace('\n', ' / '))
    try:
        kx_b.wait_for_selector('.composer', timeout=30000)
        _kx_b_up = True
    except Exception:
        _kx_b_up = False
    check('store: after the reset the other tab boots straight into the console', _kx_b_up,
          kx_b.locator('#app').inner_text()[:160].replace('\n', ' / '))

    # The drawer toggle writes sidebar-open. Written from the tab that did not reset, it
    # has to be readable by the tab that did, so both are on the one key now on disk.
    kx_a.wait_for_selector('.composer', timeout=30000)
    if _kx_b_up:
        kx_b.locator('.roster-toggle').click()
        poll(lambda: kx_b.locator('.sidebar.open').count() == 1, 5)
        kx_b.wait_for_timeout(300)
    kx_a.reload()
    kx_a.wait_for_selector('.composer, #app pre', timeout=30000)
    check('store: the resetting tab still boots after the other tab wrote',
          kx_a.locator('.composer').count() == 1, kx_a.locator('#app').inner_text()[:200].replace('\n', ' / '))
    check('store: it reads that write, so both tabs share one key',
          kx_a.locator('.sidebar.open').count() == 1)

    kx_sealed = kx_a.evaluate(SEAL_FOREIGN, 'sidebar-open')
    kx_a.reload()
    kx_a.wait_for_selector('.composer, #app pre', timeout=30000)
    check('store: an item sealed under a key no tab holds does not stop boot',
          kx_a.locator('.composer').count() == 1, kx_a.locator('#app').inner_text()[:200].replace('\n', ' / '))
    check('store: that item reads as its default', kx_a.locator('.sidebar.open').count() == 0)
    check('store: that item is left on disk untouched', kx_a.evaluate(PEEK_SEALED, 'sidebar-open') == kx_sealed)
    check('store: no page error across the re-key paths', not kx_errs, ' | '.join(kx_errs)[:200])
    kx_ctx.close()

    # --- service worker: an update never reloads a tab out from under live media ---
    # A deployed worker activates and claims every open tab as soon as any tab of the
    # origin navigates, and the plugin's default reload ended calls and shares on the spot.
    # Registering the worker under a second script URL is the same update as a deploy:
    # workbox-window reports it as an external update and the shipped onNeedReload runs.
    # Nearby is switched off so this tab has no peer, which leaves the camera as the only
    # thing holding the reload back.
    up_ctx = browser.new_context(permissions=['microphone', 'camera'])
    up_ctx.add_init_script(VISIBILITY)
    up_pg = up_ctx.new_page()
    up_errs = []
    up_pg.on('pageerror', lambda e: up_errs.append(str(e)))
    up_pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    up_pg.wait_for_selector('.composer', timeout=30000)
    up_pg.evaluate("location.hash = '#/t/settings'")
    up_nb = up_pg.locator('label', has_text='Nearby discovery').locator('input[type=checkbox]')
    up_nb.first.wait_for(state='attached', timeout=20000)
    up_nb.first.uncheck()
    up_pg.evaluate("location.hash = ''")
    try:
        up_pg.wait_for_function("() => navigator.serviceWorker.getRegistration().then((r) => !!(r && r.active))",
                                timeout=20000)
        _up_sw = True
    except Exception:
        _up_sw = False
    check('update: the page has an active service worker to update', _up_sw)
    up_pg.locator('button[title^="Share your camera"]').click()
    try:
        up_pg.wait_for_function("() => [...document.querySelectorAll('video')].some((v) => v.srcObject"
                                " && v.srcObject.getTracks().some((t) => t.readyState === 'live'))", timeout=15000)
        _up_cam = True
    except Exception:
        _up_cam = False
    check('update: the camera is live before the update lands', _up_cam)
    up_pg.evaluate('window.__upAlive = 1')
    # A deploy is a worker swap with this page's bundle missing from the active build. The
    # script element has already run, so pointing it elsewhere changes nothing but that.
    up_pg.evaluate("document.querySelector('script[type=module][src]').setAttribute('src', '/assets/index-e2e-stale.js')")
    up_pg.evaluate("() => navigator.serviceWorker.register('/sw.js?e2e=' + Math.random().toString(36).slice(2))")
    _up_toast = poll(lambda: up_pg.locator('.toast.update-ready').count() == 1, 20)
    check('update: a tab with a live camera says an update is ready', bool(_up_toast),
          up_pg.locator('#toasts').inner_text()[:160])
    check('update: that tab keeps running instead of reloading', up_pg.evaluate('window.__upAlive') == 1)
    check('update: the notice carries a Reload button',
          up_pg.locator('.toast.update-ready button', has_text='Reload').count() == 1)
    check('update: that button takes a press', up_pg.evaluate(
        "() => { const b = document.querySelector('.toast.update-ready button'); if (!b) return false; const r = b.getBoundingClientRect();"
        " return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b }"))
    # Absence of a reload cannot be polled for, so this waits out one pass of the 5 s check.
    up_pg.evaluate('window.__background(true)')
    up_pg.wait_for_timeout(6000)
    check('update: hiding the tab does not reload it while the camera is live',
          up_pg.evaluate('window.__upAlive') == 1)
    up_pg.evaluate('window.__background(false)')
    up_pg.locator('button[title="Stop sharing cam/mic/screen"]').click()
    try:
        up_pg.wait_for_function('() => window.__upAlive === undefined', timeout=20000)
        _up_reloaded = True
    except Exception:
        _up_reloaded = False
    check('update: once the camera stops, the idle tab reloads onto the update by itself', _up_reloaded)
    check('update: no page error on the update path', not up_errs, ' | '.join(up_errs)[:200])
    up_ctx.close()

    # --- a file of the page is missing for a moment, as right after a deploy ---
    sm_ctx = browser.new_context(service_workers='block')
    sm_page = sm_ctx.request.get(BASE).text()
    sm_files = {'the script': re.search(r'src="(/assets/index-[^"]+\.js)"', sm_page)[1], 'a file it needs': re.search(r'modulepreload"[^>]+href="(/assets/i18n-[^"]+)"', sm_page)[1],
                'the style sheet': re.search(r'href="(/assets/index-[^"]+\.css)"', sm_page)[1]}

    def sm_gone(asked, times):
        def answer(route):
            asked.append(1)
            route.fulfill(status=404, content_type='text/plain', body='The page could not be found') if len(asked) <= times else route.continue_()
        return answer
    for sm_name, sm_file in sm_files.items():
        sm_pg, sm_asked = sm_ctx.new_page(), []
        sm_pg.route('**' + sm_file, sm_gone(sm_asked, 2))
        sm_pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
        sm_up = poll_page(sm_pg, lambda: len(sm_asked) > 2 and sm_pg.locator('.composer textarea').is_visible() and sm_pg.evaluate("getComputedStyle(document.querySelector('.app-shell')).display") == 'grid', 20)
        check(f'missing file: {sm_name} missing at first, the page comes up by itself', bool(sm_up) and '#/join/x' in sm_pg.url, str((len(sm_asked), sm_pg.url, sm_pg.locator('body').inner_text()[:80])))
        sm_pg.close()
    sm_pg, sm_asked = sm_ctx.new_page(), []
    sm_pg.route('**' + sm_files['the script'], sm_gone(sm_asked, 99))
    sm_pg.goto(BASE)
    sm_pg.wait_for_timeout(12000)
    check('missing file: one that stays away is asked for four times and no more', len(sm_asked) == 4, str(len(sm_asked)))
    sm_ctx.close()

    # A worker of the build the page already runs is no update. The first load after a
    # deploy runs the new build from the network, and its worker activating a moment later
    # reloaded the idle page, back onto the unlock screen in passphrase mode.
    cu_ctx = browser.new_context()
    cu_pg = cu_ctx.new_page()
    cu_pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    cu_pg.wait_for_selector('.composer', timeout=30000)
    cu_pg.wait_for_function("() => navigator.serviceWorker.getRegistration().then((r) => !!(r && r.active))", timeout=20000)
    cu_pg.evaluate('window.__cuAlive = 1')
    cu_pg.evaluate("() => navigator.serviceWorker.register('/sw.js?e2e=' + Math.random().toString(36).slice(2))")
    cu_pg.wait_for_timeout(8000)
    check('update: a worker of the build the page runs neither reloads it nor says an update is ready',
          cu_pg.evaluate('window.__cuAlive') == 1 and cu_pg.locator('.toast.update-ready').count() == 0)
    cu_ctx.close()

    # A tab just opened has nothing to lose, so an old build gives way even with people in the
    # room, where it used to stay until everybody left. evaluate() counts as the person pressing
    # something, so the page does all of it by itself and only its loads are counted.
    ju_ctx = browser.new_context()
    ju_ctx.add_init_script("""addEventListener('load', async () => {
      const go = sessionStorage.getItem('e2e-go')
      if (!go) return
      sessionStorage.removeItem('e2e-go')
      while (!document.querySelector('.composer') || !navigator.serviceWorker.controller) await new Promise((r) => setTimeout(r, 100))
      const peer = document.createElement('div')
      peer.className = 'peer'
      peer.append(Object.assign(document.createElement('i'), { className: 'dot ok' }))
      document.body.append(peer)
      if (go === 'pressed') await new Promise((r) => addEventListener('click', r, { once: true }))
      document.querySelector('script[type=module][src]').setAttribute('src', '/assets/index-e2e-stale.js')
      navigator.serviceWorker.register('/sw.js?e2e=' + Math.random().toString(36).slice(2))
    })""")
    ju_pg = ju_ctx.new_page()
    ju_loads = []
    ju_pg.on('load', lambda _: ju_loads.append(1))
    ju_pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    ju_pg.wait_for_function('() => !!navigator.serviceWorker.controller', timeout=20000)
    for how, ends in (('', 2), ('pressed', 1)):
        ju_pg.evaluate('(how) => sessionStorage.setItem("e2e-go", how || "opened")', how)
        ju_loads.clear()
        ju_pg.reload()
        if how:
            ju_pg.wait_for_timeout(1500)
            ju_pg.mouse.click(5, 300)
        poll_page(ju_pg, lambda: len(ju_loads) >= 2, 8 if how else 20)
        check('update: an old build in use stays while somebody is in the room' if how else 'update: an old build just opened gives way even then', len(ju_loads) == ends, str(len(ju_loads)))
    ju_ctx.close()

    # Back, like a tab the browser brings back at its next start, asks for the page as it was
    # stored however old it is. A host that numbers its pages tells which one is shown.
    class Numbered(http.server.BaseHTTPRequestHandler):
        served = 1

        def log_message(self, *a):
            pass

        def do_GET(self):
            r = urllib.request.urlopen(urllib.request.Request(BASE + self.path, headers={'accept': self.headers.get('accept', '*/*')}))
            body, page_ = r.read(), 'text/html' in r.headers.get('content-type', '')
            if page_:
                body = body.replace(b'<head>', f'<head><meta name="served" content="{Numbered.served}">'.encode(), 1)
            self.send_response(200)
            for k, v in r.headers.items():
                if k.lower() not in ('content-length', 'transfer-encoding', 'connection', 'etag', 'last-modified', 'cache-control', 'date'):
                    self.send_header(k, v)
            self.send_header('content-length', str(len(body)))
            self.send_header('cache-control', 'public, max-age=0, must-revalidate')
            self.send_header('etag', f'"{Numbered.served if page_ else 0}"')
            self.end_headers()
            self.wfile.write(body)
    bk_srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Numbered)
    threading.Thread(target=bk_srv.serve_forever, daemon=True).start()
    bk_at = f'http://localhost:{bk_srv.server_address[1]}/'
    bk_ctx = browser.new_context()
    bk_pg = bk_ctx.new_page()
    bk_no = lambda: bk_pg.locator('meta[name=served]').get_attribute('content')
    bk_pg.goto(bk_at)
    bk_pg.wait_for_function('() => !!navigator.serviceWorker.controller', timeout=30000)
    bk_pg.reload()
    bk_first = bk_no()
    bk_pg.goto('about:blank')
    Numbered.served = 2
    bk_pg.go_back()
    check('update: Back opens the page the server has now, not the stored one', (bk_first, bk_no()) == ('1', '2'), f'{bk_first} then {bk_no()}')
    bk_ctx.close()
    bk_srv.shutdown()

    # --- service worker: the runtime cache follows the build ---
    # One constant cache name meant nothing was ever evicted or revalidated: public/ files
    # kept their first copy forever, the SPA fallback served for a chunk a deploy removed
    # was stored under the .js URL, and activate deleted every other cache on the origin,
    # the downloaded Whisper model included. 'wt-precache-v1' is the name every earlier
    # build used, so seeding it stands in for the cache a returning visitor still has.
    def rc_eval(pg, js, arg=None):
        try:
            return pg.evaluate(js, arg)
        except Exception:
            return None  # the page reloaded onto the update mid-call
    rc_ctx = browser.new_context()
    rc_pg = rc_ctx.new_page()
    rc_pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    rc_pg.wait_for_selector('.composer', timeout=30000)
    rc_pg.wait_for_function('() => !!navigator.serviceWorker.controller', timeout=20000)
    rc_cur = rc_pg.evaluate("""async () => {
      for (const n of await caches.keys()) if (await (await caches.open(n)).match('/index.html')) return n
      return null
    }""")
    check('cache: the precache is in a cache named after the build',
          bool(rc_cur) and rc_cur.startswith('wt-precache-') and rc_cur != 'wt-precache-v1', str(rc_cur))
    # The speech model cache name is fixed in stt-assets.ts, and the service worker keeps it
    # and the previous build's; the unpinned name is the old cache.
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'workers', 'stt-assets.ts')) as _f:
        RC_MODEL = re.search(r"MODEL_CACHE = '([\w-]+)'", _f.read()).group(1)
    rc_pg.evaluate("""async ({ cur, model }) => {
      await (await caches.open('wt-precache-v1')).put('/e2e-old-build', new Response('old'))
      await (await caches.open('transformers-cache')).put('/e2e-old-model', new Response('old model'))
      await (await caches.open(model)).put('/e2e-model', new Response('model'))
      await (await caches.open(cur)).put('/tesseract/worker-tt.js',
        new Response('// stale', { headers: { 'content-type': 'text/javascript' } }))
    }""", {'cur': rc_cur or 'wt-precache-v1', 'model': RC_MODEL})
    rc_body = rc_pg.evaluate("() => fetch('/tesseract/worker-tt.js').then((r) => r.text())")
    check('cache: a public/ file comes from the network, not a stale cached copy',
          rc_body != '// stale' and len(rc_body) > 100, rc_body[:80])
    rc_gone = f'/assets/gone-{os.urandom(4).hex()}.js'
    rc_ct = rc_pg.evaluate("(u) => fetch(u).then((r) => r.headers.get('content-type'))", rc_gone)
    check('cache: a chunk the server no longer has comes back as the HTML fallback', 'text/html' in (rc_ct or ''),
          str(rc_ct))
    # The store is fire-and-forget, so a later request that is stored marks the point by
    # which the earlier one would have been. The same file under a query is never stored:
    # the host answers it with the file, so a tool could fill the cache with copies.
    rc_q = f'/icon-alert.svg?e2e={os.urandom(3).hex()}'
    rc_pg.evaluate('(u) => fetch(u).then((r) => r.text())', rc_q)
    rc_mark = '/icon-alert.svg'
    rc_pg.evaluate('(u) => caches.keys().then(async (ks) => { for (const k of ks) await (await caches.open(k)).delete(u) })', rc_mark)
    rc_pg.evaluate('(u) => fetch(u).then((r) => r.text())', rc_mark)
    check('cache: a later public/ response is stored',
          bool(poll(lambda: rc_pg.evaluate('(u) => caches.match(u).then((r) => !!r)', rc_mark), 5)))
    check('cache: a URL with a query is passed through, never stored',
          rc_pg.evaluate('(u) => caches.match(u).then((r) => !r)', rc_q))
    check('cache: that HTML is never stored under the .js URL',
          rc_pg.evaluate('(u) => caches.match(u).then((r) => !r)', rc_gone))
    rc_ctx.set_offline(True)
    rc_off = rc_eval(rc_pg, "() => fetch('/tesseract/worker-tt.js').then((r) => r.text()).catch((e) => 'ERR ' + e)")
    rc_ctx.set_offline(False)
    check('cache: offline, the public/ file still answers from the fresh copy',
          bool(rc_off) and not rc_off.startswith('ERR') and rc_off != '// stale', str(rc_off)[:80])
    rc_pg.evaluate("() => navigator.serviceWorker.register('/sw.js?e2e=' + Math.random().toString(36).slice(2))")

    def rc_pruned():
        k = rc_eval(rc_pg, '() => caches.keys()')
        return k if k is not None and 'wt-precache-v1' not in k else None
    rc_keys = poll(rc_pruned, 20) or rc_eval(rc_pg, '() => caches.keys()')
    check('cache: the next worker to activate drops the previous build cache',
          rc_keys is not None and 'wt-precache-v1' not in rc_keys, str(rc_keys))
    check('cache: it keeps the downloaded speech model', rc_keys is not None and RC_MODEL in rc_keys,
          str(rc_keys))
    check('cache: it drops a speech model cache under an older pin', rc_keys is not None and 'transformers-cache' not in rc_keys,
          str(rc_keys))
    check('cache: it keeps the current build cache', rc_keys is not None and rc_cur in rc_keys, str(rc_keys))
    rc_ctx.close()

    # A tab left open across a deploy asks for a chunk the new deployment no longer has and
    # gets index.html back. Workers are blocked here so the route answers the request the
    # way Vercel's rewrite does.
    st_ctx = browser.new_context(service_workers='block')
    st_pg = st_ctx.new_page()
    st_pg.route('**/assets/studio-*.js',
                lambda r: r.fulfill(status=200, content_type='text/html', body='<!doctype html><title>urletc</title>'))
    st_room = f'#/join/x{os.urandom(3).hex()}'
    st_id = tool_id_for('studio')

    def st_open(pg):
        pg.locator('.topbar button', has_text='Tools').first.click()
        pg.locator('.menu.tool-grid .tool-more').click()
        pg.locator(f'.menu.tool-grid button.tool-open[data-tool="{st_id}"]').click()

    def st_card(pg):
        c = pg.locator(f'details.card[data-tool="{st_id}"]')
        return c.last.inner_text().replace('\n', ' / ')[:200] if c.count() else 'no card'

    st_pg.goto(f'{BASE}/{st_room}')
    st_pg.wait_for_selector('.composer', timeout=30000)
    st_pg.evaluate('window.__stBefore = 1')
    # Idle: the tab reloads into the tool once, keeping its room address. The chunk is still
    # missing after it, so the card then says so instead of reloading again.
    st_open(st_pg)
    st_retry = poll(lambda: 'did not load, even after a reload' in st_card(st_pg), 30)
    check('cache: an idle tab whose tool chunk is gone after a deploy reloads into the tool once',
          bool(st_retry) and st_pg.evaluate('window.__stBefore') is None and st_pg.locator(f'details.card[data-tool="{st_id}"]').count() == 1,
          st_card(st_pg))
    check('cache: the reload keeps the room address', st_pg.url == f'{BASE}/{st_room}', st_pg.url)
    st_note = poll(lambda: st_pg.locator('.toast.update-ready').count() == 1, 15)
    check('cache: a tool whose chunk is gone after a deploy offers the update', bool(st_note), st_card(st_pg))
    st_ctx.close()

    # Not idle (an armed close guard stands for work a reload would lose): no reload, and the
    # card offers one that reopens the tool. Vercel now answers a missing chunk 404.
    st_ctx = browser.new_context(service_workers='block')
    st_pg = st_ctx.new_page()
    st_pg.route('**/assets/studio-*.js', lambda r: r.fulfill(status=404, content_type='text/plain', body='not found'))
    st_errs_va = []
    st_pg.on('request', lambda r: st_errs_va.append(r.url) if '/_vercel/' in r.url else None)
    st_pg.goto(f'{BASE}/{st_room}')
    st_pg.wait_for_selector('.composer', timeout=30000)
    st_pg.evaluate("() => { window.__stBefore = 1; document.documentElement.dataset.closeGuard = 'on' }")
    st_open(st_pg)
    st_btn = st_pg.locator(f'details.card[data-tool="{st_id}"] .stale-tool button', has_text='Reload and open')
    st_offer = poll(lambda: st_btn.count() == 1, 15)
    check('cache: a busy tab keeps running and its card offers to reload into the tool',
          bool(st_offer) and st_pg.evaluate('window.__stBefore') == 1 and 'urletc was updated after this page opened' in st_card(st_pg),
          st_card(st_pg))
    st_pg.evaluate("() => { delete document.documentElement.dataset.closeGuard }")
    st_pg.unroute('**/assets/studio-*.js')
    if st_offer:
        st_btn.click()
    st_reopened = poll(lambda: st_pg.evaluate('window.__stBefore') is None and st_pg.locator(f'details.card[data-tool="{st_id}"]').count() == 1
                       and st_pg.locator(f'details.card[data-tool="{st_id}"] :is(.stale-tool, pre)').count() == 0, 30)
    check('cache: the reload opens the tool once its chunk loads', bool(st_reopened) and st_pg.url == f'{BASE}/{st_room}', f'{st_pg.url} {st_card(st_pg)}')
    st_ctx.close()
    check('metrics: a local build loads no analytics script', not st_errs_va,
          'requests to /_vercel/ from the preview')

    # --- page view counting (src/core/metrics.ts) ---
    # The production host is served from this build, and Vercel's script is stood in for by
    # one that follows its documented contract: it drains window.vaq, takes beforeSend, and
    # for a pageview with a path reports location.href with that path, fragment kept (as the
    # real one does). Whatever beforeSend lets through is what Vercel would receive.
    PROD = 'https://urletc.vercel.app'
    va_fake = """(() => {
      const s = document.currentScript.dataset; let before = (e) => e; let path = null; const sent = []
      window.__vaSent = sent
      const send = () => {
        const u = new URL(location.href); if (path && u.pathname !== path) { u.pathname = path; u.search = '' }
        const ev = before({ type: 'pageview', url: u.href }); if (!ev) return
        fetch('/_vercel/insights/view', { method: 'POST', body: JSON.stringify({ o: ev.url, r: document.referrer }) })
      }
      window.va = (c, a) => { if (c === 'beforeSend') before = a; else if (c === 'pageview') { if (a && a.path) path = a.path; send() } }
      for (const [c, a] of window.vaq || []) window.va(c, a)
      if (s.disableAutoTrack === undefined) send()
    })()"""
    va_ctx = browser.new_context(service_workers='block')
    va_ctx.add_init_script(FAKE_SCREEN)
    va_pg = va_ctx.new_page()
    va_views, va_all = [], []

    def va_route(route):
        url = route.request.url
        va_all.append(url)
        path = url[len(PROD):] or '/'
        if path.startswith('/_vercel/insights/script.js'):
            return route.fulfill(status=200, content_type='text/javascript', body=va_fake)
        if path.startswith('/_vercel/insights/'):
            va_views.append(route.request.post_data or '')
            return route.fulfill(status=200, body='ok')
        return route.fulfill(response=route.fetch(url=BASE + path))
    va_pg.route(f'{PROD}/**', va_route)
    va_key = 'Zk3pQ9vT2xLmN8bR4cWy7A'
    va_pg.goto(f'{PROD}/#/r/{va_key}')
    va_pg.wait_for_selector('.composer', timeout=30000)
    poll(lambda: len(va_views) >= 1, 15)
    va_pg.locator('.topbar button', has_text='Tools').first.click()
    va_pg.locator('.menu.tool-grid .tool-more').click()
    va_pg.locator(f'.menu.tool-grid button.tool-open[data-tool="{tool_id_for("studio")}"]').click()
    poll(lambda: len(va_views) >= 2, 15)
    va_os = [json.loads(v).get('o') for v in va_views if v.startswith('{')]
    check('metrics: a room link counts as /room and a tool as /t/<id>, with no fragment',
          va_os[:2] == [f'{PROD}/room', f'{PROD}/t/{tool_id_for("studio")}'], str(va_os))
    check('metrics: no request to the analytics endpoints carries the room key',
          not any(va_key in v for v in va_views) and not any(va_key in u for u in va_all if '/_vercel/' in u), str(va_views)[:300])
    va_pg.locator('.topbar button.screen-share').click()
    poll(lambda: len(va_views) >= 3, 15)
    va_os = [json.loads(v).get('o') for v in va_views if v.startswith('{')]
    check('metrics: a shared screen counts as /t/screen', va_os[2:] == [f'{PROD}/t/screen'], str(va_os))
    # The second view is counted on the route change, while the tool's chunks are still
    # loading through va_route; closing then disposes a fetch the handler is about to
    # fulfill, and the error surfaces at the next call of the suite.
    va_pg.unroute_all(behavior='ignoreErrors')
    va_ctx.close()

    # --- service worker: one online visit is enough to start offline ---
    # The entry chunk's static imports load before the worker exists on a first visit, and
    # the precache glob held only the entry itself, so an offline start failed the module
    # graph before main.ts ran and the page stayed blank. The entry's own imports are read
    # off the built file, so the check follows whatever the build splits out.
    of_ctx = browser.new_context()
    of_pg = of_ctx.new_page()
    of_pg.goto(f'{BASE}/#/join/x{os.urandom(3).hex()}')
    of_pg.wait_for_selector('.composer', timeout=30000)
    of_pg.wait_for_function('() => !!navigator.serviceWorker.controller', timeout=20000)
    of_deps = of_pg.evaluate(r"""async () => {
      const js = await (await fetch(document.querySelector('script[type=module][src]').src)).text()
      const deps = [...new Set([...js.matchAll(/from\s*"\.\/([^"]+\.js)"/g)].map((m) => '/assets/' + m[1]))]
      const cached = []
      for (const n of await caches.keys()) {
        for (const r of await (await caches.open(n)).keys()) cached.push(new URL(r.url).pathname)
      }
      return { deps, missing: deps.filter((d) => !cached.includes(d)) }
    }""")
    check('offline: the entry chunk has static imports to check', len(of_deps['deps']) > 0, str(of_deps))
    check('offline: every static import of the entry is in the worker cache', of_deps['missing'] == [],
          str(of_deps['missing']))
    # Ten seconds after the start the page asks the worker for the small lazy chunks.
    OF_LEFT = r"""async () => {
      const list = [...(await (await fetch('/sw.js')).text()).matchAll(/"url":\s*"(assets\/[^"]+)"/g)].map((m) => '/' + m[1])
      const cached = new Set()
      for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) cached.add(new URL(r.url).pathname)
      return { listed: list.length, left: list.filter((u) => !cached.has(u)) }
    }"""
    of_left = poll(lambda: (lambda x: x if not x['left'] else None)(of_pg.evaluate(OF_LEFT)), 40, step=1) or of_pg.evaluate(OF_LEFT)
    check('offline: once the page is idle the small tools are stored too', of_left['listed'] > 30 and not of_left['left'], str(of_left)[:200])
    # Without the part that joins rooms, as on a visit too short to store it, every join fails.
    of_chip = lambda: of_pg.locator('button.code-chip').inner_text().strip()
    of_code = of_chip()
    of_gone = of_pg.evaluate(r"""async () => { let n = 0
      for (const k of await caches.keys()) { const c = await caches.open(k)
        for (const r of await c.keys()) if (/\/session-[^/]+\.js$/.test(r.url)) n += Number(await c.delete(r)) }
      return n }""")
    of_ctx.set_offline(True)
    of_pg.evaluate('window.__ofAlive = 1')
    try:
        of_pg.goto(f'{BASE}/?e2e-offline={os.urandom(3).hex()}', timeout=20000)
        of_pg.wait_for_selector('.composer', timeout=20000)
        _of_up = of_pg.evaluate('window.__ofAlive') is None
    except Exception:
        _of_up = False
    check('offline: a fresh load with no network still opens the console', _of_up)
    if _of_up:
        # Never opened on this device: its chunk is only there because the worker took it.
        of_pg.evaluate("location.hash = '#/t/json-format'")
        _of_tool = of_pg.locator('details.card[data-tool="json-format"] textarea')
        check('offline: a small tool never opened before still opens', bool(poll(lambda: _of_tool.count() > 0, 15)),
              of_pg.locator('.feed').inner_text()[-160:])
        check('offline: a join that fails says it waits for the internet', of_gone > 0 and bool(poll(lambda: of_pg.locator('.feed .sys', has_text='No internet').count() > 0, 15)),
              f"{of_gone} {of_pg.locator('.feed').inner_text()[-200:]}")
    of_ctx.set_offline(False)
    if _of_up:
        check('offline: once it is back the room used before is joined again', len(of_code) > 3 and bool(poll(lambda: of_chip() == of_code, 30)))
    of_ctx.close()

    # --- service worker registers and its precache install does not reject ---
    # sw.js is a third execution context, and an unhandled rejection inside it reaches
    # neither page.on('console') nor page.on('pageerror'). That is how
    #   InvalidStateError: Cache.addAll(): duplicate requests (.../manifest.webmanifest)
    # went unseen: vite-plugin-pwa injects its generated webmanifest into the precache list
    # itself and vite.config.ts also named it in globPatterns, so the URL appeared twice,
    # addAll rejected, the install event failed and offline support was dead on every load.
    # Asserted three ways: the worker reaches "activated" (a rejected install never does,
    # so `ready` never resolves), the served list holds no duplicate URL, and addAll over
    # that exact list resolves.
    sw = page.evaluate(r"""async () => {
      if (!('serviceWorker' in navigator)) return { err: 'no serviceWorker support' }
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((r) => setTimeout(() => r(null), 20000)),
      ])
      if (!reg) return { err: 'navigator.serviceWorker.ready never resolved; install rejected' }
      const src = await (await fetch('/sw.js')).text()
      const urls = [...src.matchAll(/"url":\s*"([^"]+)"/g)].map((m) => m[1])
      let addAll = 'ok'
      try {
        const c = await caches.open('e2e-precache-probe')
        await c.addAll(urls)
      } catch (e) {
        addAll = e.name + ': ' + e.message
      } finally {
        await caches.delete('e2e-precache-probe')
      }
      return {
        state: reg.active ? reg.active.state : null,
        count: urls.length,
        dup: urls.filter((u, i) => urls.indexOf(u) !== i),
        manifest: urls.filter((u) => u.endsWith('manifest.webmanifest')).length,
        addAll,
      }
    }""")
    check('service worker reaches the activated state', sw.get('state') == 'activated', str(sw)[:200])
    check('precache list is non-empty', (sw.get('count') or 0) >= 3, str(sw.get('count')))
    check('precache list has no duplicate URL', sw.get('dup') == [], str(sw.get('dup'))[:160])
    check('precache list holds manifest.webmanifest exactly once', sw.get('manifest') == 1, str(sw.get('manifest')))
    check('precache Cache.addAll resolves (no duplicate-requests InvalidStateError)',
          sw.get('addAll') == 'ok', str(sw.get('addAll'))[:160])
    # Backstop for whichever context does surface it, since the rejection names its class.
    sw_reject = [l for l in logs
                 if 'addall' in l.lower() or 'duplicate requests' in l.lower() or 'invalidstateerror' in l.lower()]
    check('no Cache.addAll rejection anywhere in the run', not sw_reject, ' | '.join(sw_reject[:2])[:200])
    # Only favicon is dropped. Filtering relay or WebSocket lines here would let a passing
    # run coexist with a console full of red: every announce to a rate-limiting or
    # proof-of-work relay logs a line, and a relay list refusing traffic is fatal to
    # discovery.
    interesting = [l for l in logs if 'error' in l.lower() and 'favicon' not in l]
    # A Trusted Types or CSP violation means a feature is dead, so it fails the run rather
    # than scrolling past. 'trustedhtml' is matched explicitly because the sink error reads
    # "This document requires 'TrustedHTML' assignment", which matches neither
    # 'trustedscript' nor 'trusted type'.
    fatal = [l for l in interesting
             if 'trustedscript' in l.lower() or 'trustedhtml' in l.lower()
             or 'trusted type' in l.lower()
             or 'content security policy' in l.lower() or 'refused to load' in l.lower()]
    check('no Trusted Types or CSP violations in the console', not fatal, ' | '.join(fatal[:3]))

    # Rendezvous relays are third-party and do flap, and the app tolerates that, so a few
    # lines are fair. A wall of them means the relay list is refusing traffic (rate limit,
    # proof-of-work, dead host) rather than one relay having a bad minute. Counted over the
    # whole run and including warnings, since Trystero reports a refused announce through
    # console.warn while the browser reports a failed socket through console.error.
    relay_noise = [l for l in logs
                   if (l.startswith('error') or l.startswith('warning') or l.startswith('pageerror'))
                   and ('relay' in l.lower() or 'websocket' in l.lower() or 'wss://' in l.lower())]
    check(f'relay/websocket console noise stays under {RELAY_NOISE_BUDGET} lines',
          len(relay_noise) <= RELAY_NOISE_BUDGET,
          f'{len(relay_noise)} lines, e.g. ' + ' | '.join(l[:90] for l in relay_noise[:3]))

    # The relay list lives in src/p2p/session.ts but only works if connect-src allows it,
    # and drift between the two kills P2P silently, so the served CSP has to cover every
    # relay the bundle dials.
    csp = (page.evaluate("() => fetch(location.href).then(r => r.headers.get('content-security-policy') || '')")
           or '')
    missing = sorted(h for h in relay_hosts() if csp and f'wss://{h}' not in csp)
    check('every relay in the source is allowed by connect-src', not missing,
          ('CSP header absent' if not csp else 'missing: ' + ', '.join(missing)))

    # The production policy lives in vercel.json and the preview copy in vite.config.ts.
    # They have to stay identical, or a regression passes this suite and ships anyway, and
    # every origin a tool declares in its manifest has to be in connect-src, or that tool's
    # fetches fail on the deploy while the manifest says they are allowed.
    _vite = repo_text('vite.config.ts')

    def _vite_policy(name):
        body = re.search(r'const ' + name + r' = \[(.*?)\]\.join', _vite, re.S).group(1)
        return '; '.join(a or b for a, b in re.findall(r'"([^"]*)"|\'([^\']*)\'', body))

    _vercel = {h['source']: next(x['value'] for x in h['headers'] if x['key'] == 'Content-Security-Policy')
               for h in json.loads(repo_text('vercel.json'))['headers']}
    check('csp: vite.config.ts and vercel.json carry the same app policy',
          _vite_policy('CSP') == _vercel['/((?!sandbox/|s/[^/]+$|api/page$).*)'], _vite_policy('CSP')[:120])
    check('csp: vite.config.ts and vercel.json carry the same sandbox policy',
          _vite_policy('SANDBOX_CSP') == _vercel['/sandbox/(.*)'], _vite_policy('SANDBOX_CSP')[:120])
    check('csp: the preview serves the policy vercel.json declares', not csp or csp == _vercel['/((?!sandbox/|s/[^/]+$|api/page$).*)'], csp[:120])
    _connect = next(d for d in _vercel['/((?!sandbox/|s/[^/]+$|api/page$).*)'].split('; ') if d.startswith('connect-src')).split()[1:]
    _declared = sorted({o for block in re.findall(r'net: \[([^\]]*)\]', repo_text('src', 'tools', 'index.ts'))
                        for o in re.findall(r"'(https?://[^']+)'", block)})
    check('csp: every manifest net origin is in connect-src',
          len(_declared) >= 9 and all(o in _connect for o in _declared),
          'missing: ' + ', '.join(o for o in _declared if o not in _connect) + f' ({len(_declared)} declared)')
    # The room log dials LOG_RELAYS (src/p2p/log-core.mjs); one missing from connect-src
    # silently drops that relay from every read and write on the deploy.
    _log_missing = [u for u in log_relay_urls() if u not in _connect]
    check('csp: every room log relay is in connect-src', not _log_missing, 'missing: ' + ', '.join(_log_missing))
    # Each AI preset's API origin, Anthropic's included, or that provider fails with a CSP error.
    _ai_src = repo_text('src', 'shell', 'ai', 'providers.ts')
    _ai_origins = sorted({re.match(r'https?://[^/]+', u).group(0) for u in re.findall(r"base: '(https?://[^']+)'", _ai_src)} | {'https://api.anthropic.com'})
    check('csp: every AI provider origin is in connect-src', len(_ai_origins) >= 9 and all(o in _connect for o in _ai_origins),
          'missing: ' + ', '.join(o for o in _ai_origins if o not in _connect) + f' ({len(_ai_origins)} found)')

    # --- factory reset ("Delete everything on this device") ---
    # Last in the suite and in its own context on purpose: the main page auto-accepts every
    # dialog (see page.on('dialog') above), and accepting this one destroys the device
    # identity and vault key that every earlier block depends on.
    #
    # Both paths are driven. Dismissing must leave every store untouched; accepting must
    # take out three separate persistence layers, so all three are read back directly:
    # localStorage (the theme), IndexedDB wt-data (the OCR preference) and IndexedDB
    # wt-keys (the identity keypair, read as its exported public key so a regenerated one
    # is visibly different rather than merely present).
    IDENT = r"""async () => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('wt-keys')
        r.onupgradeneeded = () => r.result.createObjectStore('kv')
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      if (!db.objectStoreNames.contains('kv')) { db.close(); return null }
      const pair = await new Promise((res) => {
        const rq = db.transaction('kv', 'readonly').objectStore('kv').get('identity:sign:v1')
        rq.onsuccess = () => res(rq.result)
        rq.onerror = () => res(null)
      })
      db.close()
      if (!pair || !pair.publicKey) return null
      const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
      return [...raw].map((b) => b.toString(16).padStart(2, '0')).join('')
    }"""
    # Opened exactly the way idb-keyval opens it (no explicit version, store created in
    # onupgradeneeded) so probing or seeding cannot leave the app's own handle facing a
    # database with no 'kv' store.
    KV = r"""async ([name, put, store = 'kv']) => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open(name)
        r.onupgradeneeded = () => r.result.createObjectStore(store)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      if (!db.objectStoreNames.contains(store)) { db.close(); return [] }
      if (put) {
        await new Promise((res, rej) => {
          const tx = db.transaction(store, 'readwrite')
          tx.objectStore(store).put(put[1], put[0])
          tx.oncomplete = () => res()
          tx.onerror = () => rej(tx.error)
        })
      }
      const ks = await new Promise((res) => {
        const rq = db.transaction(store, 'readonly').objectStore(store).getAllKeys()
        rq.onsuccess = () => res(rq.result.map(String))
        rq.onerror = () => res([])
      })
      db.close()
      return ks
    }"""

    wctx = browser.new_context(viewport={'width': 900, 'height': 900})
    wpg = wctx.new_page()
    werrs = []
    wpg.on('pageerror', lambda e: werrs.append(str(e)))
    wdlg, wmode = [], ['dismiss']
    wpg.on('dialog', lambda d: (wdlg.append(d.message), d.accept() if wmode[0] == 'accept' else d.dismiss()))
    wpg.goto(BASE)
    wpg.wait_for_selector('.composer', timeout=30000)
    wpg.evaluate("location.hash = '#/t/settings'")
    wpg.wait_for_selector('select.ocr-select', timeout=20000)
    wpg.wait_for_timeout(600)
    wcard = wpg.locator('details.card').last

    # Real writes into each layer, through the app's own controls.
    wcard.locator('select.theme-select').select_option('light')       # localStorage wt-theme
    wcard.locator('select.ocr-select').select_option('off')           # IndexedDB wt-data
    wpg.wait_for_timeout(800)
    wpg.evaluate(KV, ['wt-feeds', ['e2e-wipe-probe', {'text': 'x', 'fetchedAt': 0, 'bytes': 1}]])
    wpg.evaluate(KV, ['wt-term', ['e2e-wipe-probe', 'x'], 'keys'])           # shells a computer accepted
    wpg.evaluate("sessionStorage.setItem('e2e-wipe-probe', 'x')")
    before_ident = wpg.evaluate(IDENT)
    check('wipe: setup wrote every layer the reset must reach',
          wpg.evaluate("localStorage.getItem('wt-theme')") == 'light'
          and 'image-ocr' in wpg.evaluate(KV, ['wt-data', None])
          and 'e2e-wipe-probe' in wpg.evaluate(KV, ['wt-feeds', None])
          and isinstance(before_ident, str) and len(before_ident) == 64,
          f'theme={wpg.evaluate("localStorage.getItem(\'wt-theme\')")!r} ident={before_ident!r}')

    wbtn = wcard.locator('button', has_text='Delete everything on this device')
    check('settings: the factory reset control is on the card', wbtn.count() == 1, f'{wbtn.count()} matches')
    check('settings: the factory reset control carries the danger styling',
          'danger' in (wbtn.first.get_attribute('class') or ''), wbtn.first.get_attribute('class'))

    # Dismiss path. The sentinel proves the page never reloaded, which a wipe always does.
    wpg.evaluate('window.__wtAlive = 1')
    wbtn.first.click()
    wpg.wait_for_timeout(2500)
    check('settings: the factory reset asks before doing anything', len(wdlg) == 1, str(wdlg))
    _msg = (wdlg[0] if wdlg else '').lower()
    check('settings: the confirm names what is lost',
          all(w in _msg for w in ('messages', 'identity', 'pairing', 'preferences')), _msg[:160])
    check('settings: dismissing the confirm does not reload',
          wpg.evaluate('window.__wtAlive') == 1)
    check('settings: dismissing the confirm leaves the vault intact',
          'image-ocr' in wpg.evaluate(KV, ['wt-data', None])
          and wcard.locator('select.ocr-select').input_value() == 'off')
    check('settings: dismissing the confirm leaves the identity and theme intact',
          wpg.evaluate(IDENT) == before_ident
          and wpg.evaluate("localStorage.getItem('wt-theme')") == 'light')

    # Accept path. Everything above is asserted first because this destroys the context.
    wmode[0] = 'accept'
    wbtn.first.click()
    try:
        wpg.wait_for_function('() => window.__wtAlive === undefined', timeout=20000)
        wpg.wait_for_selector('.composer', timeout=30000)
        wpg.wait_for_timeout(1200)
        _reloaded = True
    except Exception as e:
        _reloaded = False
        check('settings: accepting the confirm wipes and reloads', False, str(e)[:160])
    if _reloaded:
        check('settings: accepting the confirm wipes and reloads', True)
        check('wipe: localStorage is cleared (theme falls back to the dark default)',
              wpg.evaluate("localStorage.getItem('wt-theme')") is None
              and wpg.evaluate('document.documentElement.dataset.theme') == 'dark',
              str(wpg.evaluate("localStorage.getItem('wt-theme')")))
        check('wipe: the wt-feeds blocklist cache is cleared',
              'e2e-wipe-probe' not in wpg.evaluate(KV, ['wt-feeds', None]))
        check('wipe: the terminal key and the tab storage are cleared',
              'e2e-wipe-probe' not in wpg.evaluate(KV, ['wt-term', None, 'keys'])
              and wpg.evaluate("sessionStorage.getItem('e2e-wipe-probe')") is None,
              str(wpg.evaluate(KV, ['wt-term', None, 'keys'])))
        after_ident = wpg.evaluate(IDENT)
        check('wipe: wt-keys is cleared, so the device identity is a new keypair',
              isinstance(after_ident, str) and after_ident != before_ident,
              f'{before_ident!r} -> {after_ident!r}')
        # Boot re-seeds a few wt-data keys (join code, personal secret), so the assertion is
        # that the preference written above is gone, not that the store is empty.
        wpg.evaluate("location.hash = ''")
        wpg.wait_for_timeout(300)
        wpg.evaluate("location.hash = '#/t/settings'")
        wpg.wait_for_selector('select.ocr-select', timeout=20000)
        wpg.wait_for_timeout(600)
        check('wipe: wt-data is cleared, so saved preferences are back to their defaults',
              'image-ocr' not in wpg.evaluate(KV, ['wt-data', None])
              and wpg.locator('details.card').last.locator('select.ocr-select').input_value() == 'show')
    check('wipe: no page error on the factory reset path', not werrs, ' | '.join(werrs)[:200])
    wctx.close()

    print('\nconsole errors (filtered):', *interesting[:10], sep='\n  ')
    print(f'relay/websocket lines this run: {len(relay_noise)}')
    browser.close()

print(f'\n=== {len(passed)} passed, {len(failed)} failed ===')
for f_ in failed:
    print('FAILED:', f_)
    # Job logs need a signed-in account to read, while annotations are public through the
    # check-runs API, so on Actions each failure is also raised as one.
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e check failed::' + f_.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
