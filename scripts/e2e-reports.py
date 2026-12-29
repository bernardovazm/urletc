"""E2E: usage and quality reports (ARCHITECTURE section 10). The production host is served from this
build and `api/report` stands in for the function, which scripts/reports-check.mjs covers; the public
key in the scripts is replaced on the way by one whose other half is here.

Asserted: a fault is reported by its kind and place and not its words; a minute into a share both ends
report the same picture; no report has the room code, a name or a message; Settings shows the last
one; what a closed tab had not sent goes with the next page; turned off, nothing of it stays or is
sent, not even what waited; nor does it outlive deleting everything here; nor with rooms off, nor from
an automated browser. Under Global Privacy Control only that a page was opened is counted, as anywhere,
with nothing about the browser.
"""
import json
import os
import subprocess
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, COVER_OFF, MONITOR, REPO, check, poll, report, share

PROD = 'https://urletc.vercel.app'
PERSON = "Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });"
# Every connection says that it goes through a relay.
RELAYED = """(() => { const stats = RTCPeerConnection.prototype.getStats
  RTCPeerConnection.prototype.getStats = async function (...a) {
    return new Map([...(await stats.apply(this, a))].map(([k, s]) => [k, s.type === 'local-candidate' ? { ...s, candidateType: 'relay' } : s]))
  } })()"""
CORE = "import { open, REPORTS_TO } from './src/core/report-core.mjs';"


def node(code, stdin=''):
    return subprocess.run(['node', '--input-type=module', '-e', CORE + code], cwd=REPO, input=stdin, capture_output=True, text=True, check=True).stdout


keys = json.loads(node("""const p = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
  console.log(JSON.stringify({ jwk: await crypto.subtle.exportKey('jwk', p.privateKey), old: REPORTS_TO }))"""))


def opened(texts):
    return json.loads(node("""const { jwk, texts } = JSON.parse(await new Response(process.stdin).text())
      const key = await crypto.subtle.importKey('jwk', jwk, { name: 'X25519' }, false, ['deriveBits'])
      console.log(JSON.stringify(await Promise.all(texts.map((t) => open(t, key, jwk.x)))))""", json.dumps({'jwk': keys['jwk'], 'texts': texts})))


class Visitor:
    """A browser of its own on the production host; `sent` has the reports it posted, opened."""

    def __init__(self, browser, init):
        self.ctx = browser.new_context(service_workers='block', viewport={'width': 1280, 'height': 860}, locale='en-US')
        self.ctx.add_init_script(init)
        self.posts, self.errors, self.sites = [], [], set()
        self.down, self.slow, self.asked = False, False, []
        self.ctx.route(f'{PROD}/**', self.route)

    def route(self, route):
        path = route.request.url[len(PROD):] or '/'
        if path == '/api/report':
            if self.down:
                return route.abort()
            self.posts.append(route.request.post_data or '')
            self.sites.add(route.request.headers.get('sec-fetch-site') or route.request.headers.get('origin'))
            if self.slow:
                return self.asked.append(route)
            return route.fulfill(status=204)
        if path == '/assets/fault-Ab12Cd34.js':
            return route.fulfill(status=200, content_type='text/javascript', body='export const fault = (x) => x.of')
        if path.startswith('/_vercel/'):
            return route.fulfill(status=200, content_type='text/javascript', body='')
        got = route.fetch(url=BASE + path)
        if path.split('?')[0].endswith('.js') and keys['old'] in got.text():
            return route.fulfill(response=got, body=got.text().replace(keys['old'], keys['jwk']['x']))
        return route.fulfill(response=got)

    def open(self, hash_):
        pg = self.ctx.new_page()
        pg.on('pageerror', lambda e: self.errors.append(str(e)))
        pg.goto(f'{PROD}/{hash_}')
        pg.wait_for_selector('.composer', timeout=30000)
        return pg

    def sent(self, since=0):
        return [r for r in opened(self.posts[since:]) if not (r and 'view' in r)]

    def views(self):
        return [r for r in opened(self.posts) if r and 'view' in r]


code = 'e2' + os.urandom(4).hex()
SECRET = 'plum tart ' + os.urandom(3).hex()
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'])
        ann, ben = Visitor(browser, PERSON + MONITOR), Visitor(browser, PERSON + COVER_OFF + ';' + RELAYED)
        # What is asked not to report, or is no person, is let run meanwhile.
        quiet = [Visitor(browser, PERSON + "Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true })"), Visitor(browser, '')]
        # A tab in the background, until somebody looks at it.
        back = Visitor(browser, PERSON + "let away = true; Object.defineProperty(Document.prototype, 'visibilityState', { get: () => away ? 'hidden' : 'visible' }); window.__look = () => { away = false; document.dispatchEvent(new Event('visibilitychange')) }")
        unseen = back.open('#/t/settings')
        others = [v.open('#/t/settings') for v in quiet]
        a, b = ann.open(f'#/join/{code}'), ben.open(f'#/join/{code}')
        tile = b.locator('.stage-tile.kind-screen')
        share(a)
        check('the viewer gets the shared screen', poll(lambda: tile.count() == 1, CONNECT, b))
        a.fill('.composer textarea', SECRET)
        a.press('.composer textarea', 'Enter')
        # A fault of one of the page's scripts, and one with words of the person's and a place made up in it.
        a.evaluate("import('/assets/fault-Ab12Cd34.js').then((m) => setTimeout(m.fault, 0))")
        a.evaluate("(s) => setTimeout(() => { throw new Error(s + '\\n    at x (' + location.origin + '/assets/plum-Ab12Cd34.js:1:1)') }, 0)", SECRET)
        first = poll(lambda: [r for r in ann.sent() if r and r['why'] == 'error'], 30, a)
        errs = first and [[e['name'], e['what'], e.get('at')] for e in first[0]['err']]
        check('a fault is reported by its kind and its place, and not by its words', errs == [['TypeError', 'of-nothing', ['fault-Ab12Cd34.js:1:31']], ['Error', 'other', []]], str(errs))
        check('with the version, the browser and what was used', first and first[0]['app'] and first[0]['br'][0] == 'chrome' and first[0]['br'][1] > 100 and first[0].get('use', {}).get('screen') == 1 and first[0]['use'].get('message') == 1, str(first)[:600])

        mine = lambda: [e for r in ann.sent() if r for e in r.get('out', [])]
        theirs = lambda: [e for r in ben.sent() if r for e in r.get('in', [])]
        check('a minute into a share the sharer reports it', poll(lambda: [e for e in mine() if e['secs'] >= 40], 90, a), str(ann.sent())[:900])
        out = (mine() or [{}])[-1]
        check('its size, its rate, what coded it and what held it', out.get('src', [])[:2] == [1280, 720] and out.get('got', [0, 0, 0])[2] > 5 and out.get('kbps', 0) > 10 and out.get('codec') and out.get('surf') == 'monitor' and 'held' in out, str(out))
        check('and so does who watches', poll(lambda: theirs(), 60, b), str(ben.sent())[:900])
        seen = (theirs() or [{}])[-1]
        check('of the same picture, by the same name', seen.get('ref') and seen.get('ref') == out.get('ref'), str((seen.get('ref'), out.get('ref'))))
        check('with its rate and its freezes', seen.get('got', [0, 0, 0])[2] > 5 and 'froze' in seen, str(seen))
        met = [r['conn'] for r in ann.sent() if r and r.get('conn')]
        check('and the connections that were made', any(c.get('code', {}).get('ok') for c in met), str(met))
        far = [r['conn'].get('code', {}) for r in ben.sent() if r and r.get('conn')]
        check('and those through a relay, once each', sum(c.get('relay', 0) for c in far) == 1 == sum(c.get('ok', 0) for c in far) and seen.get('relay') == 1, str((far, seen.get('relay'))))
        every = json.dumps(ann.sent() + ben.sent())
        names = [pg.locator('input[aria-label="This device name"]').first.input_value() for pg in (a, b)]
        check('an opened page is counted by its kind, the first of that day in this browser told apart, and nothing else', all([sorted(v) for v in x.views()] == [['at', 'first', 'n', 'v', 'view']] and x.views()[0]['view'] == '/live' and x.views()[0]['at'] % 3600 == 0 for x in (ann, ben)), str((ann.views(), ben.views())))
        check('no report has the code, a message or a name in it', None not in ann.sent() + ben.sent() and code not in every and 'plum' not in every and all(names) and not any(x in every for x in names), every[:600])

        # --- Settings ---
        a.evaluate("location.hash = '#/t/settings'")
        box = a.locator('.reports-sel')
        box.wait_for(state='visible', timeout=15000)
        a.locator('.report-last summary').click()
        shown = json.loads(a.locator('.report-json').inner_text())
        check('Settings shows the last report as it was before sealing', shown['n'] == ann.sent()[-1]['n'], str(shown)[:300])

        # --- a tab closed before it sent ---
        n = len(ben.posts)
        b.fill('.composer textarea', 'bye')
        b.press('.composer textarea', 'Enter')
        b.wait_for_timeout(500)
        b.goto('about:blank')
        b = ben.open(f'#/join/{code}')
        left = poll(lambda: [r for r in ben.sent(n) if r and r['why'] == 'left'], 40, b)
        check('what a page that went had not sent goes with the next one', left and left[0].get('use', {}).get('message') == 1, str(ben.sent(n))[:600])
        check('a page opened again that day is another view of the same browser', [v.get('first') for v in ben.views()] == [1, None], str(ben.views()))

        # --- off, with reports waiting for a connection ---
        waits = lambda pg: pg.evaluate("JSON.parse(localStorage.getItem('wt-report-waiting') ?? '[]').length")
        ann.down = True
        for i, name in enumerate(('EvalError', 'URIError')):
            a.evaluate("(name) => setTimeout(() => { throw new window[name]('') }, 0)", name)
            poll(lambda: waits(a) > i, 40, a)
        check('without a connection reports wait', waits(a) == 2, str(waits(a)))
        ann.down, ann.slow, n = False, True, len(ann.posts)
        a.evaluate("setTimeout(() => { throw new RangeError('late') }, 0)")
        poll(lambda: ann.asked, 30, a)
        box.select_option('off')
        for r in ann.asked:
            r.fulfill(status=204)
        ann.slow = False
        a.wait_for_timeout(3000)
        check('turned off while they go out, no other follows', len(ann.posts) == n + 1, str(len(ann.posts) - n))
        kept = lambda pg: pg.evaluate("Object.keys(localStorage).filter((k) => k.startsWith('wt-report') && !['wt-reports', 'wt-report-opened'].includes(k))")
        n = len(ann.posts)
        check('turned off, nothing of it stays', kept(a) == [] and a.evaluate("localStorage.getItem('wt-report-opened')") is None and a.locator('.report-json').inner_text() == 'No report sent yet.', str(kept(a)))
        a.evaluate("setTimeout(() => { throw new Error('again') }, 0)")
        a.wait_for_timeout(13000)
        a.reload()
        a.wait_for_selector('.composer', timeout=30000)
        a.evaluate("setTimeout(() => { throw new Error('again') }, 0)")
        a.wait_for_timeout(13000)
        check('and nothing is sent, also after a reload', len(ann.posts) == n and kept(a) == [], str((len(ann.posts) - n, kept(a))))

        # --- everything here deleted ---
        b.fill('.composer textarea', 'again')
        b.press('.composer textarea', 'Enter')
        b.wait_for_timeout(500)
        b.on('dialog', lambda d: d.accept())
        b.evaluate("location.hash = '#/t/settings'; window.__before = 1")
        with b.expect_event('load', timeout=30000):  # a page on its way out answers no question
            b.get_by_role('button', name='Delete everything on this device').click()
        gone = b.evaluate('!window.__before')
        b.wait_for_selector('.composer', timeout=30000)
        check('deleting everything here deletes that too', gone and kept(b) == [], str(kept(b)))
        n = len(ben.posts)  # one with the picture can be due while the button is pressed
        b.wait_for_timeout(13000)
        check('and nothing from before goes out', not ben.sent(n), str(ben.sent(n))[:400])

        for pg in others:
            pg.locator('.reports-sel').wait_for(state='visible', timeout=15000)
            pg.evaluate("setTimeout(() => { throw new Error('x') }, 0)")
        check('Settings says so where the browser asks not to be tracked', others[0].locator('.reports-sel').input_value() == 'views' and others[0].get_by_text('this browser asks sites not to track').is_visible())
        others[0].wait_for_timeout(13000)
        check('which sends only that it was opened, and an automated browser nothing', len(quiet[0].posts) == 1 == len(quiet[0].views()) and not quiet[1].posts, str([len(v.posts) for v in quiet]))
        others[0].locator('.reports-sel').select_option('on')
        others[0].evaluate("setTimeout(() => { null.x }, 0)")
        check('until somebody turns it on there', poll(lambda: quiet[0].sent(), 20, others[0]))

        none = not back.posts
        unseen.evaluate('__look()')
        check('a page that loads in the background counts once it is looked at', none and poll(lambda: len(back.views()) == 1, 10, unseen), str((none, back.views())))
        unseen.locator('.reports-sel').select_option('views')
        unseen.on('dialog', lambda d: d.accept())
        unseen.evaluate('window.__before = 1')
        unseen.get_by_role('button', name='Delete everything on this device').click()
        poll(lambda: unseen.evaluate('!window.__before'), 30, unseen)
        check('deleting everything here keeps the choice of the count alone', unseen.evaluate("localStorage.getItem('wt-reports')") == 'views')

        # --- rooms off: the page contacts no one ---
        n = len(quiet[0].posts)
        others[0].evaluate("document.querySelector('.offline-toggle').click()")
        off = poll(lambda: others[0].locator('.sys', has_text='Rooms off.').count() == 1, 10, others[0])
        others[0].evaluate("setTimeout(() => { undefined.y }, 0)")
        others[0].wait_for_timeout(13000)
        check('with rooms off reports wait too', off and len(quiet[0].posts) == n, str((off, len(quiet[0].posts) - n)))
        check('the function can tell the page is its own', ann.sites | ben.sites | quiet[0].sites == {'same-origin'} or ann.sites == {PROD}, str(ann.sites))
        browser.close()
except Exception:
    import traceback
    check('the run itself completes', False, traceback.format_exc()[-1500:])
report('reports')
