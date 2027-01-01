"""E2E: the AI chat answered by a chat site through the browser extension (extension/).

Full Chromium with the extension loaded, the app served on its real origin (the extension
reaches no other) from the build at E2E_BASE, and stand-ins for Gemini and ChatGPT that carry
the markup the real pages had on 2026-12-22. The stand-ins report themselves hidden and get no
animation frames or resize notices, as a background tab does: a reply shows up only if the
extension runs those itself (extension/awake.js).

The stand-ins are served over TLS from this process, with the two names mapped to it: a tab
opened by an extension sends its first request before Playwright can route it, so a route
would let the test reach the real sites.

Then the chat answered by a computer in the room (scripts/term-answers.mjs): an agent with the
stand-ins behind its browser, and pages with no extension in the same room over the real relays,
which see each other's questions and answers too.
"""
import glob
import http.server
import io
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import shlex
import signal
import threading
import time
import urllib.request
import zipfile
from playwright.sync_api import Error, TimeoutError, sync_playwright

BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
EXT = os.path.join(REPO, 'extension')
APP = 'https://urletc.vercel.app'
passed, failed = [], []


def check(name, cond, extra=''):
    (passed if cond else failed).append(name)
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else f' {extra}'))
    if not cond and os.environ.get('GITHUB_ACTIONS'):
        print(f'::error title=e2e-ai-site::{name} {str(extra)[:300]}')


# As a tab in the background: hidden, with no frames and no resize notices. It has to run before
# the extension's own script, which keeps what it finds; when a new tab ran them the other way
# round, a reload puts them in order.
HIDDEN = """
if (['gemini.google.com', 'chatgpt.com'].includes(location.hostname)) {
  if (!/native code/.test(String(window.requestAnimationFrame)) && (sessionStorage.again = +(sessionStorage.again || 0) + 1) < 6) location.reload()
  else {
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => true })
    window.requestAnimationFrame = () => 0
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  }
}
"""

# The page's connections, and how many were asked for a first description made and set at once.
CONNECTIONS = """
window.pcs = []
window.atOnce = 0
window.RTCPeerConnection = class extends RTCPeerConnection {
  constructor(c) { super(c); pcs.push(this) }
  setLocalDescription(...d) {
    if (!d[0] && !this.localDescription) atOnce++
    return super.setLocalDescription(...d)
  }
}
"""

# What both stand-ins do with a question; `ui` differs in markup.
SITE_JS = """
window.asked = []
window.asks = [] // the address each question was asked at
window.sheets = 0
// The person's words come last, in a tag of their own when the page goes with them.
const line = (q) => q.trim().replace(/\\s*<\\/request-\\w+>$/, '').split('\\n').pop()
function serve(ui) {
  let writing = null
  let slow = false
  const press = () => {
    if (writing) { writing.stop = true; return }
    const q = ui.read()
    if (!q.trim() || slow) return
    if (line(q).includes('slow-page')) {
      slow = true // the question shows only later, and presses until then do nothing
      return setTimeout(() => { slow = false; accept(q) }, 3600)
    }
    accept(q)
  }
  ui.press(press)
  // Pictures pasted into the box: lost while the page is still starting, and refused after three.
  window.pictures = [] // how many each question had
  const born = Date.now()
  let took = 0
  document.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files ?? [])]
    if (!files.length || Date.now() - born < 900) return
    e.preventDefault()
    for (const f of files) {
      if (++took > 3) return ui.dialog()
      const form = document.querySelector('form') ?? document.querySelector('input-area-v2')
      const img = form.appendChild(document.createElement('img'))
      img.src = URL.createObjectURL(f)
      const up = form.appendChild(document.createElement('i'))
      up.dataset.composerImageUploadStatus = ''
      setTimeout(() => { up.remove(); img.dataset.up = '1' }, 700)
    }
  })
  const accept = (q) => {
    if (line(q).includes('needs-sign-in') && !sessionStorage.signed) return ui.dialog()
    // Asked before in this browser, and wants an account until nothing of that is left.
    if (line(q).includes('worn-out') && localStorage.before) return ui.dialog()
    // The box a visitor gets with an X on it: the question stays unsent behind it.
    if (line(q).includes('box-for-good') || (line(q).includes('box-at-press') && !window.held)) return (window.held = true), ui.sheet()
    localStorage.before = '1'
    window.asked.push(q)
    window.pictures.push(document.querySelectorAll('img[data-up]').length)
    document.querySelectorAll('img').forEach((i) => i.remove())
    window.asks.push(location.pathname + location.search)
    ui.clear()
    ui.user(q)
    if (location.pathname === ui.home) history.pushState({}, '', ui.chat)
    const n = window.asked.length
    // Taken, but not begun for a while: until then there is nothing on the page to stop.
    if (line(q).includes('late-start')) return setTimeout(() => begin(q, n), 1500)
    begin(q, n)
  }
  const begin = (q, n) => {
    const box = ui.answer()
    const half = line(q).includes('half-story') && !localStorage.half
    if (half) localStorage.half = '1'
    const words = half || line(q).includes('long-story') ? Array.from({ length: 4000 }, (_, i) => 'word' + i) : null
    const me = (writing = { stop: false })
    ui.busy(true)
    const end = () => {
      writing = null
      ui.busy(false)
      if (line(q).includes('box-after')) ui.sheet()
    }
    let i = 0
    const draw = () => {
      if (words) {
        box.textContent = words.slice(0, (i += 5)).join(' ')
        return me.stop || i >= words.length ? end() : ui.later(box, draw)
      }
      if (/<\\/(?:command_output|helper_answer)[^>]*>\\s*$|^I ran this on desk:/.test(q)) box.textContent = 'Read it. Answer ' + n + '.'
      else {
        // One block, or an answer of several: a listing with no language, which a shell would read
        // as a file to empty, and a deletion before the last.
        for (const cmd of line(q).includes('tidy-up') ? [line(q).includes('slow') ? 'touch gone; sleep 5' : 'touch kept gone; seq 400', 'kept -> listed', 'rm gone', 'ls kept'] : line(q).includes('split-it') ? ['helper: The doors\\nThere are 3 doors.\\nCount them.', 'helper: The windows\\nCount the windows.'] : ['']) {
          const reply = document.getElementById('reply').content.cloneNode(true)
          const block = reply.querySelector('code')
          reply.querySelector('[data-n]').textContent = 'Answer ' + n + '.'
          if (cmd) block.textContent = cmd
          // What it notes for later chats, in a block that lost its name too.
          if (line(q).includes('note-it')) block.textContent = 'room memory\\nThe door is blue'
          if (cmd.includes('->') || cmd.startsWith('helper:') || line(q).includes('note-it')) block.dataset.codeLanguage = block.closest('div').querySelector(':scope > div').textContent = ''
          box.append(reply)
        }
      }
      end()
    }
    ui.later(box, draw)
  }
}
"""

GEMINI = """<!doctype html><title>Gemini</title><style>message-content{display:block}</style>
<template id=reply><p><span data-n></span> Has <b>bold</b> and <a href="https://example.com/x">a link</a>.</p>
<response-element><code-block><div><div><span>PowerShell</span><button>Copy</button></div>
<pre><code data-code-language="powershell">Get-Date
$env:COMPUTERNAME
</code></pre></div></code-block></response-element>
<ul><li><p>one</p></li><li><p>two</p></li></ul></template>
<main id=log></main>
<div class="ql-editor" contenteditable="true" role="textbox"><p><br></p></div>
<input-area-v2><button><mat-icon fonticon="arrow_upward"></mat-icon></button></input-area-v2>
<script>%s
const box = document.querySelector('.ql-editor'), icon = document.querySelector('mat-icon'), log = document.getElementById('log')
const add = (tag, parent = log) => parent.appendChild(document.createElement(tag))
serve({
  home: '/app', chat: '/app/0123456789abcdef',
  press: (fn) => document.querySelector('input-area-v2 button').addEventListener('click', fn),
  read: () => box.innerText, clear: () => (box.innerHTML = '<p><br></p>'),
  user: (q) => (add('user-query').textContent = q),
  answer: () => add('message-content', add('model-response')),
  busy: (b) => icon.setAttribute('fonticon', b ? 'stop' : 'arrow_upward'),
  later: (_, fn) => requestAnimationFrame(fn),
  dialog: () => { const d = add('div', document.body); d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.innerHTML = 'Sign in to keep chatting <button onclick="window.agreed = 1">I agree</button><div style="width:300px">Learn from my chats <button role="switch" style="width:32px;height:18px" onclick="window.agreed = 1"></button></div>' },
  // Over the whole page, with an X that only its place and its sign tell.
  sheet: () => {
    sheets++
    const d = add('div', document.body)
    d.setAttribute('role', 'dialog')
    d.setAttribute('aria-modal', 'true')
    d.style.cssText = 'position:fixed;inset:0;background:#0008'
    d.innerHTML = '<div style="position:absolute;inset:80px 200px;background:#fff"><h2>Entrar para continuar</h2><p>Crie uma conta para mais respostas.</p><button onclick="window.agreed = 1">Aceitar e entrar</button><button style="position:absolute;top:8px;right:8px;width:40px;height:40px"><mat-icon>close</mat-icon></button></div>'
    d.querySelector('mat-icon').parentElement.addEventListener('click', () => d.remove())
  },
})
</script>""" % SITE_JS

# `?signed` in the address signs in, for good: the page then has the box ChatGPT gives an account,
# and writes its replies as it does there, with the code directly in the reply's body.
CHATGPT = """<!doctype html><title>ChatGPT</title>
<template id=reply><p><span data-n></span></p><div><span><button>Copy</button></span><div><span>bash</span></div><pre><code data-code-language="bash">uname -a</code></pre></div></template>
<ol id=log></ol>
<form><textarea id="mobile-composer-prompt"></textarea><button type="button" data-composer-submit></button></form>
<script>%s
if (location.search.includes('signed')) localStorage.signed = '1'
if (localStorage.signed) {
  const d = document.createElement('div')
  d.id = 'prompt-textarea'
  d.contentEditable = 'true'
  Object.defineProperty(d, 'value', { get: () => d.innerText.trim(), set: (v) => (d.innerText = v) })
  document.querySelector('textarea').replaceWith(d)
  document.getElementById('reply').innerHTML = `<p><span data-n></span></p>
<pre><div><div>bash</div><div><button>Copy code</button></div><div><code class="hljs language-bash">cat &lt;&lt;E
a

b
E
</code></div></div></pre>
<p>Then:</p>
<ol><li><p>Look:</p><pre><div><div>sh</div><div><code class="language-sh">date

id
</code></div></div></pre></li><li><p>Done.</p></li></ol>`
}
const box = document.querySelector('textarea, #prompt-textarea'), send = document.querySelector('[data-composer-submit]'), log = document.getElementById('log')
box.addEventListener('input', () => (send.disabled = !box.value))
const add = (role) => { const li = log.appendChild(document.createElement('li')); li.dataset.messageRole = role; return li }
serve({
  home: '/', chat: '/uc/0123',
  press: (fn) => send.addEventListener('click', fn),
  read: () => box.value, clear: () => { box.value = ''; send.disabled = true },
  user: (q) => (add('user').textContent = q),
  answer: () => {
    const d = document.createElement('div')
    if (localStorage.signed) d.className = 'markdown'
    else d.setAttribute('data-assistant-markdown-root', '')
    return add('assistant').appendChild(d)
  },
  // The same button stops a reply, with nothing in the box.
  busy: (b) => { send.toggleAttribute('data-stop-generating', b); send.disabled = !b && !box.value },
  later: (el, fn) => { const o = new ResizeObserver(() => { o.disconnect(); fn() }); o.observe(log) },
  dialog: () => { const d = document.body.appendChild(document.createElement('dialog')); d.textContent = 'Log in or sign up'; d.showModal() },
  sheet: () => {
    sheets++
    const d = document.body.appendChild(document.createElement('dialog'))
    d.innerHTML = '<div data-mobile-auth-dialog><form method="dialog"><button aria-label="Close" data-bottom-sheet-close="" value="close-button" type="submit">x</button></form><h2>Thanks for trying</h2><button type="button">Log in</button></div>'
    d.addEventListener('close', () => d.remove())
    d.showModal()
  },
})
</script>""" % SITE_JS


LOADS = []  # the host of each page served


class Sites(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        host = self.headers.get('host', '').split(':')[0]
        if host == 'urletc.vercel.app':  # the build, for the browser `urletc ai` starts
            try:
                r = urllib.request.urlopen(BASE + self.path)
            except urllib.error.HTTPError as e:
                r = e
            body = r.read()
            self.send_response(r.status)
            for k, v in r.headers.items():
                if k.lower() not in ('content-length', 'transfer-encoding', 'connection', 'date'):
                    self.send_header(k, v)
            self.send_header('content-length', str(len(body)))
            self.end_headers()
            return self.wfile.write(body)
        page = {'gemini.google.com': GEMINI, 'chatgpt.com': CHATGPT}.get(host)
        if page and self.path.split('?')[0] in ('/', '/app'):
            LOADS.append(host)
        body = (page or '').encode()
        self.send_response(200 if page else 404)
        self.send_header('content-type', 'text/html; charset=utf-8')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass

    def handle(self):
        try:
            super().handle()
        except (ConnectionError, ssl.SSLError):
            pass  # a tab closed while its page was on the way


def serve_sites():
    """The stand-ins on a port of their own, under a certificate made for this run."""
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Sites)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with tempfile.TemporaryDirectory(prefix='urletc-ai-site-') as d:
        key, crt = os.path.join(d, 'k.pem'), os.path.join(d, 'c.pem')
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', key, '-out', crt],
                       check=True, capture_output=True)
        tls.load_cert_chain(crt, key)
    # The handshake waits for the connection's own thread: a browser opens some ahead of need,
    # and one left silent would hold up every other.
    srv.socket = tls.wrap_socket(srv.socket, server_side=True, do_handshake_on_connect=False)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv.server_address[1]


def said(q):
    """A question as the person wrote it, out of the tag it goes in when the page goes along."""
    return re.sub(r'\s*</request-\w+>$', '', q.strip())


def namespace():
    """The rendezvous namespace of the served build: e2e.sh exports it, and a build made by hand
    carries it in its session chunk."""
    if os.environ.get('E2E_NS'):
        return os.environ['E2E_NS']
    for f in glob.glob(os.path.join(REPO, 'dist', 'assets', 'session-*.js')):
        m = re.search(r'`urletc-([A-Za-z0-9]+)`', open(f, encoding='utf-8').read())
        if m:
            return m.group(1)
    return ''


def poll(fn, secs, page):
    """Whether fn() comes true. A page in the middle of loading, as a stand-in is when it reloads
    itself (HIDDEN), has no answer yet."""
    def now():
        try:
            return bool(fn())
        except Error as e:
            if 'Execution context was destroyed' in str(e):
                return False
            raise
    end = time.time() + secs
    while time.time() < end:
        if now():
            return True
        page.wait_for_timeout(100)
    return now()


BOX = '.composer textarea'
BAR = '.composer .ai-bar'


def busy(pg):
    send = pg.locator('.composer .bar button.primary')
    try:
        return send.inner_text().strip() == 'Stop'
    except TimeoutError:  # the button is always there: say whether the page stood still or lost it
        since = time.time()
        pg.locator(BOX).wait_for(state='attached', timeout=60000)
        print(f'the page answered {time.time() - since:.1f} s later, with {send.count()} such buttons, {pg.evaluate("Math.round(performance.now() / 1000)")} s after it loaded')
        raise


def where(pg):
    """How the chat asks, as its name in the bar says when pointed at."""
    return pg.locator('.ai-provider').get_attribute('title') or ''


def turns(pg):
    return ' '.join(pg.locator('.ai-turn').all_inner_texts())


def remove(pg, item):
    """Takes a card off the feed, with the two presses that needs."""
    item.hover()
    for _ in range(2):
        item.locator('button[aria-label^="Remove from feed"]').first.click()


def settings(pg):
    pg.locator('.ai-provider').click()
    pg.wait_for_selector('.ai-settings .ai-site', timeout=5000)


def close_settings(pg):
    pg.locator('.ai-settings button[aria-label="Close"]').click()


PORT = serve_sites()
MAPPED = ['--ignore-certificate-errors', f'--host-resolver-rules=MAP gemini.google.com:443 127.0.0.1:{PORT}, MAP chatgpt.com:443 127.0.0.1:{PORT}']


def adding(p, home):
    """The setup's three steps, then the zip it links to added while that page stays open. A
    person drops it on chrome://extensions; here the browser is told to load it over CDP, which
    unpacks nothing, so the test does."""
    ctx = p.chromium.launch_persistent_context('', channel='chromium', headless=True, locale='en-US', service_workers='block',
                                               viewport={'width': 1280, 'height': 860}, ignore_default_args=['--disable-extensions'], args=['--enable-unsafe-extension-debugging', *MAPPED])
    ctx.route(f'{APP}/**', lambda route: route.fulfill(response=ctx.request.get(BASE + route.request.url[len(APP):])))
    page = ctx.new_page()
    page.set_default_timeout(8000)
    page.set_default_navigation_timeout(30000)
    page.goto(f'{APP}/#/t/ask-ai')
    page.wait_for_selector(BAR, timeout=30000)
    check('adding: without the extension or a computer the chat says it is asked by hand, and points at the app',
          poll(lambda: 'only when you open it there' in where(page) and page.locator('.ai-intro a[href="#/t/download"]').count() == 1, 10, page), where(page))
    settings(page)
    page.locator('.ai-add > summary').click()
    steps = page.locator('.ai-settings .ai-steps > li')
    link = steps.locator('a[download]')
    check('adding: three steps, the first a file from this site', steps.count() == 3 and link.get_attribute('href') == '/urletc-extension.zip', str(steps.all_inner_texts()))
    got = ctx.request.get(f'{BASE}/urletc-extension.zip')
    folder = os.path.join(home, 'dropped')
    with zipfile.ZipFile(io.BytesIO(got.body())) as z:
        names = sorted(z.namelist())
        z.extractall(folder)
    want = sorted(os.path.relpath(os.path.join(d, f), EXT) for d, _, fs in os.walk(EXT) for f in fs if not f.endswith('.md'))
    check('adding: the file is the extension, without its documentation', got.ok and names == want, str(names))
    cdp = ctx.browser.new_browser_cdp_session()
    ids = [cdp.send('Extensions.loadUnpacked', {'path': folder})['id']]
    close_settings(page)
    check('adding: the open page takes it at once', poll(lambda: 'temporary chat' in where(page), 10, page), where(page))
    # The same key names it, so a newer file replaces it; the page's old copy of page.js is cut off.
    manifest = os.path.join(folder, 'manifest.json')
    m = json.load(open(manifest))
    json.dump({**m, 'version': '99.0'}, open(manifest, 'w'))
    ids.append(cdp.send('Extensions.loadUnpacked', {'path': folder})['id'])
    HELLO = """() => new Promise((done) => {
      const got = []
      addEventListener('message', (e) => e.data?.urletc === 'from-extension' && e.data.id === 'x' && got.push(e.data.version ?? e.data.code))
      postMessage({ urletc: 'to-extension', id: 'x', op: 'hello' }, location.origin)
      setTimeout(() => done(got), 500)
    })"""
    said = []
    poll(lambda: said.append(page.evaluate(HELLO)) or said[-1] == ['99.0'], 8, page)
    check('adding: a newer one takes its place, and answers alone in the page still open', ids[0] == ids[1] and said[-1] == ['99.0'], f'{ids} {said[-1:]}')
    ctx.close()


with sync_playwright() as p:
    with tempfile.TemporaryDirectory(prefix='urletc-ai-add-') as home:
        adding(p, home)

    ctx = p.chromium.launch_persistent_context(
        '', channel='chromium', headless=True, locale='en-US', service_workers='block', viewport={'width': 1280, 'height': 860},
        args=[f'--disable-extensions-except={EXT}', f'--load-extension={EXT}', *MAPPED])
    ctx.add_init_script(HIDDEN)
    # Devices of a suite that runs beside this one are near, and one that comes or goes is a changed page to tell the chat of.
    ctx.add_init_script("""if (location.origin === '%s') {
  const t = setInterval(() => window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false })), 50)
  setTimeout(() => clearInterval(t), 8000)
}""" % APP)

    def app(route):
        r = ctx.request.get(BASE + route.request.url[len(APP):])
        route.fulfill(response=r)
    ctx.route(f'{APP}/**', app)

    # A chat the person has open: the extension must leave it alone.
    own = ctx.new_page()
    own.goto('https://gemini.google.com/app')

    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.set_default_timeout(8000)
    page.set_default_navigation_timeout(30000)
    page.on('dialog', lambda d: d.accept())
    page.goto(f'{APP}/#/t/ask-ai')
    page.wait_for_selector(BAR, timeout=30000)
    check('first open: the chat is there at once, answered by ChatGPT, outside any history',
          poll(lambda: 'temporary chat that stays out of your history' in where(page), 10, page) and page.locator('.modal').count() == 0
          and page.locator('.ai-provider').inner_text().strip() == 'ChatGPT', where(page))
    # A busy computer: the page is held past the time findExtension waits, so the answer is late.
    slow = ctx.new_page()
    slow.add_init_script("""if (location.hostname === 'urletc.vercel.app') {
      const post = window.postMessage.bind(window)
      window.postMessage = (m, ...a) => {
        post(m, ...a)
        if (m?.op !== 'hello' || window.held) return
        window.held = true
        for (const t = Date.now() + 900; Date.now() < t; );
      }
    }""")
    slow.goto(f'{APP}/#/t/ask-ai')
    slow.wait_for_selector(BAR, timeout=30000)
    check('first open: an extension slow to answer is found all the same',
          poll(lambda: 'temporary chat' in where(slow), 10, slow) and slow.evaluate('window.held') is True, where(slow))
    slow.close()
    settings(page)
    check('settings: the account is not used unless asked for', not page.locator('.ai-own').is_checked())
    for name, says in (('Claude', 'only when you open it there'), ('Gemini', 'with your account there if you are signed in')):
        page.locator(f'.ai-site[data-site={name}]').click()
        check(f'settings: {name} chosen, it says how it is asked', poll(lambda: says in page.locator('.ai-where').inner_text(), 3, page), page.locator('.ai-where').inner_text())
    close_settings(page)

    def sites(host):
        return [q for q in ctx.pages if host in q.url and q is not own]

    def ask(text, answers):
        page.fill(BOX, text)
        page.press(BOX, 'Enter')
        page.wait_for_timeout(100)
        if not poll(lambda: not busy(page) and (page.locator('.ai-assistant').count() >= answers or page.locator('.ai-error').count()), 25, page):
            print(f'{"::warning title=e2e-ai-site::" if os.environ.get("GITHUB_ACTIONS") else ""}no answer to {text!r} in 25 s: {page.locator(".ai-turn").all_inner_texts()[-2:]!r}, {page.locator(".ai-assistant").count()} of {answers}')

    ask('What is here?', 1)
    first = page.locator('.ai-assistant').last
    err = page.locator('.ai-error').all_inner_texts()
    check('gemini: the reply of a hidden tab comes into the feed', 'Answer 1.' in first.inner_text() if first.count() else False, str(err))
    check('gemini: its code block is a command to run, without the block header',
          page.locator('.ai-assistant .ai-cmd textarea').last.input_value() == 'Get-Date\n$env:COMPUTERNAME', str(err))
    check('gemini: bold, link and list survive', first.locator('b, strong').count() == 1 and 'a link (https://example.com/x)' in first.inner_text()
          and '• one\n• two' in first.inner_text(), first.inner_text())
    chat = sites('gemini.google.com')
    asked = chat[0].evaluate('asked') if chat else []
    check('gemini: one tab of its own, asked once, with the page and the question',
          len(chat) == 1 and len(asked) == 1 and said(asked[0]).endswith('What is here?') and 'assistant built into urletc' in asked[0], str((len(chat), [a[:80] for a in asked])))
    check('gemini: the tab opens behind urletc', page.evaluate('document.visibilityState') == 'visible' and '#urletc' not in chat[0].url, chat[0].url)

    ask('And now?', 2)
    asked = chat[0].evaluate('asked')
    check('gemini: a second question continues the same chat, with only what is new',
          len(sites('gemini.google.com')) == 1 and len(asked) == 2 and said(asked[1]).endswith('And now?') and 'assistant built into urletc' not in asked[1], str([a[:120] for a in asked[1:]]))

    page.fill(BOX, 'long-story')
    page.press(BOX, 'Enter')
    streamed = poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 15, page)
    page.locator('.composer .bar button.primary').click()
    check('gemini: a long reply streams in, and Stop ends it there and here',
          streamed and poll(lambda: not busy(page), 5, page) and '(stopped)' in page.locator('.ai-assistant').last.inner_text()
          and poll(lambda: chat[0].evaluate("document.querySelector('mat-icon').getAttribute('fonticon')") == 'arrow_upward', 5, page))

    ask('box-after', 4)
    covered = chat[0].evaluate("!!document.querySelector('[role=dialog]')")
    ask('And after it?', 5)
    check('gemini: a box over the page is closed by its X, found by its place and sign, and the same chat goes on',
          covered and chat[0].evaluate("!document.querySelector('[role=dialog]') && sheets === 1 && !window.agreed") and len(sites('gemini.google.com')) == 1
          and not page.locator('.ai-error').count(), str((covered, chat[0].evaluate('sheets'), page.locator('.ai-error').all_inner_texts())))
    ask('needs-sign-in please', 13)
    check('gemini: a box with no X is reported, with a way to that tab, and nothing in it pressed',
          page.locator('.ai-error', has_text='signing in').count() == 1 and not chat[0].evaluate('window.agreed') and page.locator('.ai-error button', has_text='Show Gemini').count() == 1,
          str(page.locator('.ai-error').all_inner_texts()))
    page.locator('.ai-error button', has_text='Show Gemini').click()
    check('gemini: Show Gemini brings that tab forward and leaves Ask again in place',
          len(sites('gemini.google.com')) == 1 and page.locator('.ai-error button', has_text='Ask again').count() == 1)
    page.bring_to_front()
    chat[0].evaluate("sessionStorage.signed = '1'; document.querySelector('[role=dialog]').remove()")
    before = page.locator('.ai-assistant').count()
    page.locator('.ai-error button', has_text='Ask again').click()
    check('gemini: Ask again sends the same question once that is done',
          poll(lambda: page.locator('.ai-assistant').count() > before and not busy(page), 20, page)
          and said(chat[0].evaluate('asked').pop()).endswith('needs-sign-in please'), str(page.locator('.ai-error').all_inner_texts()))

    chat[0].close()
    ask('Still there?', before + 2)
    chat = sites('gemini.google.com')
    asked = chat[0].evaluate('asked') if chat else ['']
    check('gemini: with its tab closed, a new chat is told the conversation so far',
          len(chat) == 1 and len(asked) == 1 and 'And now?' in asked[0] and 'Answer 2.' in asked[0] and said(asked[0]).endswith('Still there?'), str([a[-200:] for a in asked]))

    # The person moves that tab to another conversation: it is not typed into.
    chat[0].evaluate("document.getElementById('log').replaceChildren(); history.pushState({}, '', '/app/ffffffffffffffff')")
    ask('Same chat?', before + 3)
    check('gemini: a tab showing another conversation is not typed into; a new chat starts',
          len(sites('gemini.google.com')) == 1 and chat[0].evaluate('location.pathname') == '/app/0123456789abcdef' and chat[0].evaluate('asked.length') == 1,
          str((chat[0].url, chat[0].evaluate('asked.length'))))
    check("the person's own Gemini tab was never touched", own.evaluate("asked.length === 0 && !sessionStorage['urletc-tab'] && document.querySelector('.ql-editor').innerText.trim() === ''"))

    # What an answer noted is told to the chat it came from too, by its number, and once.
    ask('Please note-it', before + 4)
    noted = page.locator('.ai-assistant').nth(page.locator('.ai-assistant').count() - 1)
    poll(lambda: noted.locator('.ai-kept').count() == 1, 5, page)
    ask('What else?', before + 5)
    ask('And then?', before + 6)
    asked = chat[0].evaluate('asked')
    check('gemini: what an answer notes is kept, and not shown as code', noted.locator('.ai-kept').count() == 1 and 'The door is blue' in noted.locator('.ai-kept').inner_text()
          and 'room memory' not in noted.inner_text() and noted.locator('.ai-cmd, .ai-code').count() == 0, noted.inner_text())
    check('gemini: that chat is told its number with the next question, and not again',
          len(asked) == 4 and '#1 (' in asked[2] and 'The door is blue' in asked[2] and 'The page changed' not in asked[2] and said(asked[2]).endswith('What else?') and '#1 (' not in asked[3],
          str([len(asked), [[x in a for x in ('#1 (', 'The door is blue', 'The page changed')] + [a.partition('The page changed')[2][-1500:-300]] for a in asked[2:]]]))
    check('gemini: each question says again to note what is lasting, right before it', len(asked) == 4 and all(a.count('end with the memory block') == 1 for a in asked)
          and asked[3].startswith('Look first') and asked[3].endswith('\n\nAnd then?'), str([a[-400:] for a in asked]))

    # New chat at the site's start page: only the address's fragment changes.
    chat[0].evaluate("history.pushState({}, '', '/app')")
    page.locator('.ai-bar button[aria-label="New chat"]').click()
    ask('From the top', 1)
    check('gemini: New chat starts one there too', chat[0].evaluate('asked.length') == 1 and page.locator('.ai-assistant').count() == 1 and 'Answer 1.' in page.locator('.ai-assistant').last.inner_text(),
          str(page.locator('.ai-error').all_inner_texts()))

    # Stopped before the site began to answer: what it still writes is not the next answer.
    page.fill(BOX, 'late-start')
    page.press(BOX, 'Enter')
    poll(lambda: chat[0].evaluate('asked.length') == 2, 10, page)
    page.wait_for_timeout(600)
    page.locator('.composer .bar button.primary').click()
    poll(lambda: not busy(page), 5, page)
    ask('After that one', 2)
    check('gemini: after a Stop before the reply began, the next question gets its own reply',
          'Answer 3.' in page.locator('.ai-assistant').last.inner_text() and page.locator('.ai-assistant').count() == 2,
          str((page.locator('.ai-assistant').all_inner_texts(), page.locator('.ai-error').all_inner_texts())))

    # The site's tab goes away in the middle of a reply.
    page.fill(BOX, 'half-story')
    page.press(BOX, 'Enter')
    poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 15, page)
    chat[0].close()
    lost = poll(lambda: page.locator('.ai-error button', has_text='Ask again').count() == 1, 10, page)
    if lost:
        page.locator('.ai-error button', has_text='Ask again').click()
    check('gemini: Ask again after half a reply asks again, and the half is gone',
          lost and poll(lambda: not busy(page) and 'Answer 1.' in page.locator('.ai-assistant').last.inner_text(), 20, page)
          and page.locator('.ai-assistant').count() == 3 and 'word20' not in turns(page), str(page.locator('.ai-error').all_inner_texts()))

    # New chat in the middle of a reply: nothing of it comes into the new one.
    page.fill(BOX, 'long-story')
    page.press(BOX, 'Enter')
    poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 15, page)
    page.locator('.ai-bar button[aria-label="New chat"]').click()
    page.wait_for_timeout(1500)
    clear = page.locator('.ai-turn').count() == 0 and not busy(page)
    ask('Something else', 1)
    check('New chat during a reply starts empty, and the next question is on its own',
          clear and page.locator('.ai-turn').count() == 2 and 'word' not in turns(page)
          and 'long-story' not in sites('gemini.google.com')[0].evaluate('asked').pop(), str(page.locator('.ai-turn').all_inner_texts()))

    # The same conversation in a second urletc tab.
    twin = ctx.new_page()
    twin.goto(f'{APP}/#/t/ask-ai')
    twin.wait_for_selector('.ai-turn', timeout=20000)
    page.bring_to_front()
    ask('Seen by both', 2)
    check('two tabs show the same conversation', poll(lambda: twin.locator('.ai-turn').count() == 4 and 'Seen by both' in turns(twin), 5, page),
          str(twin.locator('.ai-turn').all_inner_texts()))
    twin.close()

    settings(page)
    page.locator('.ai-site[data-site=ChatGPT]').click()
    close_settings(page)
    n = page.locator('.ai-assistant').count()
    ask('Over here now', n + 1)
    gpt = sites('chatgpt.com')
    asked = gpt[0].evaluate('asked') if gpt else ['']
    check('chatgpt: the reply of a hidden tab comes into the feed, code included',
          page.locator('.ai-assistant .ai-cmd textarea').last.input_value() == 'uname -a' and 'bash' not in page.locator('.ai-assistant .ai-prose').last.inner_text(),
          str(page.locator('.ai-error').all_inner_texts()))
    check('chatgpt: another site is told the conversation so far', len(asked) == 1 and 'Something else' in asked[0] and said(asked[0]).endswith('Over here now'), str([a[-200:] for a in asked]))

    ask('slow-page', n + 2)
    check('chatgpt: a page slow to take the question is asked once, and its reply still arrives',
          gpt[0].evaluate('asked.length') == 2 and 'Answer 2.' in page.locator('.ai-assistant').last.inner_text(),
          str((gpt[0].evaluate('asked.length'), page.locator('.ai-error').all_inner_texts())))

    # The box asking a visitor to sign in, which has an X.
    ask('box-after', n + 3)
    shut = lambda: gpt[0].evaluate("!document.querySelector('dialog')")
    covered = not shut()
    ask('And now?', n + 4)
    check('chatgpt: its box asking to sign in is closed by its own X, and the same chat goes on',
          covered and shut() and len(sites('chatgpt.com')) == 1 and gpt[0].evaluate('[asked.length, sheets].join()') == '4,1',
          str((covered, len(sites('chatgpt.com')), gpt[0].evaluate('[asked.length, sheets].join()'), page.locator('.ai-error').all_inner_texts())))
    ask('box-at-press', n + 5)
    check('chatgpt: one that comes as the question is sent is closed too, and the question goes once',
          shut() and gpt[0].evaluate('[asked.length, sheets].join()') == '5,2', str((gpt[0].evaluate('[asked.length, sheets].join()'), page.locator('.ai-error').all_inner_texts())))
    page.fill(BOX, 'box-for-good')
    page.press(BOX, 'Enter')
    meant = poll(lambda: page.locator('.ai-error', has_text='signing in').count() == 1, 40, page)
    # Asked again in a new chat first, as after any chat that takes no more questions.
    gpt = sites('chatgpt.com')
    check('chatgpt: one that keeps coming back is left open, and the feed says the site wants an account',
          meant and len(gpt) == 1 and not shut() and gpt[0].evaluate('[asked.length, sheets].join()') == '0,3', str(([q.evaluate('[asked.length, sheets].join()') for q in gpt], page.locator('.ai-error').all_inner_texts())))
    gpt[0].close()

    # Pictures go along with the question until the site refuses one, which then goes as text.
    PASTE = """async () => {
      const c = document.createElement('canvas'); c.width = 300; c.height = 80
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 300, 80); g.fillStyle = '#000'; g.font = 'bold 48px Georgia, serif'; g.fillText('Hello', 40, 58)
      const d = new DataTransfer(); d.items.add(new File([await new Promise((r) => c.toBlob(r, 'image/png'))], 'shot.png', { type: 'image/png' }))
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }))
    }"""

    def with_pictures(text, k, answers):
        for i in range(k):
            page.evaluate(PASTE)
            poll(lambda: page.locator('.tray-item').count() == i + 1, 5, page)
        ask(text, answers)
    n = page.locator('.ai-assistant').count()
    page.evaluate(PASTE)
    poll(lambda: page.locator('.tray-item').count() == 1, 5, page)
    page.fill(BOX, 'Stopped early')
    page.press(BOX, 'Enter')
    poll(lambda: sites('chatgpt.com') and sites('chatgpt.com')[0].evaluate("document.querySelectorAll('form img').length") == 1, 20, page)
    page.locator('.composer .bar button.primary').click()
    ended = poll(lambda: not busy(page), 3, page)
    ask('And now', n + 1)
    gpt = sites('chatgpt.com')
    check('pictures: one a stopped question left in the box is not sent twice',
          ended and len(gpt) == 1 and gpt[0].evaluate('pictures.join()') == '1' and page.locator('.ai-assistant').count() == n + 1,
          str((ended, [q.evaluate('pictures.join()') for q in gpt], page.locator('.ai-error').all_inner_texts())))
    gpt[0].close()
    n += 1
    with_pictures('What does it say?', 1, n + 1)
    gpt = sites('chatgpt.com')
    check('pictures: one goes with the question into a page just opened, once its upload is over',
          len(gpt) == 1 and gpt[0].evaluate('pictures.join()') == '1' and page.locator('.ai-assistant').count() == n + 1,
          str(([q.evaluate('pictures.join()') for q in gpt], page.locator('.ai-error').all_inner_texts())))
    with_pictures('And these two?', 2, n + 2)
    check('pictures: two at once go together', gpt[0].evaluate('pictures.join()') == '1,2', gpt[0].evaluate('pictures.join()'))
    settings(page)
    page.locator('.ai-text-only').check()
    close_settings(page)
    with_pictures('Its text alone?', 1, n + 3)
    last = gpt[0].evaluate('asked').pop()
    check('pictures: with only their text chosen, the picture stays here and what it says goes',
          gpt[0].evaluate('pictures.join()') == '1,2,0' and '<attachment name="shot.png"' in last and 'Hello' in last and page.locator('.ai-assistant').count() == n + 3
          and page.locator('.ai-user').last.locator('img.preview').count() == 1, str((gpt[0].evaluate('pictures.join()'), last[-200:], page.locator('.ai-error').all_inner_texts())))
    settings(page)
    page.locator('.ai-text-only').uncheck()
    close_settings(page)
    with_pictures('One more?', 1, n + 4)
    last = gpt[0].evaluate('asked').pop()
    check('pictures: one the site refuses goes as the text read in it, in a new chat, and the feed says so',
          gpt[0].evaluate('pictures.join()') == '0' and '<attachment name="shot.png"' in last and 'Hello' in last and page.locator('.ai-assistant').count() == n + 4
          and page.locator('.sys', has_text='did not take the picture').count() == 1, str((gpt[0].evaluate('pictures.join()'), last[-200:], page.locator('.ai-error').all_inner_texts())))
    gpt[0].close()

    # Two parts of a request go to helpers at the other site, and what they say comes back to the
    # chat that handed them over.
    settings(page)
    page.locator('.ai-helpers-on').check()
    page.locator('.ai-helper-pick').select_option('Gemini')
    close_settings(page)
    says = page.locator('.composer .ai-helpers').get_attribute('title')
    before = page.locator('.ai-assistant').count()
    page.fill(BOX, 'split-it please')
    page.press(BOX, 'Enter')
    parts = page.locator('.ai-helped')
    poll(lambda: page.locator('.ai-assistant').count() == before + 2 and not busy(page), 60, page)
    gem, gpt = sites('gemini.google.com'), sites('chatgpt.com')
    asked, told = gem[-1].evaluate('asked') if gem else [''], gpt[0].evaluate('asked')
    check('helpers: the bar says who helps, and each part shows under the answer, with who did it',
          'to Gemini' in says and parts.count() == 2 and all('Gemini' in x and 'Answer 1.' in x for x in parts.all_inner_texts())
          and page.locator('.ai-assistant').nth(before).locator('.ai-task').all_inner_texts() == ['The doors', 'The windows']
          and page.locator('.ai-assistant').nth(before).locator('.ai-cmd').count() == 0, str((says, parts.all_inner_texts(), page.locator('.ai-error').all_inner_texts())))
    check('helpers: each is asked in a chat of its own, and told its part alone',
          len(asked) == 1 and asked[0].endswith('Count the windows.') and 'doors' not in asked[0] and 'split-it' not in asked[0] and 'assistant built into urletc' not in asked[0], str(asked))
    check('helpers: the chat that handed the parts over gets both answers and writes the whole',
          len(told) == 2 and 'tagged helper' in told[0] and all(f'<helper_answer part="{x}" by="Gemini">' in told[1] for x in ('The doors', 'The windows'))
          and 'Read it.' in page.locator('.ai-assistant').last.inner_text(), str([a[-900:] for a in told]))
    page.locator('.composer .ai-helpers').click()
    check('helpers: a press on the bar turns them off', page.locator('.composer .ai-helpers').get_attribute('aria-pressed') == 'false')
    gem[-1].close()
    gpt[0].close()

    # Signed in there: the question goes to a chat the site does not save, and to the account's
    # own page only when that is chosen.
    seen = ctx.new_page()
    seen.goto('https://chatgpt.com/?signed')
    seen.close()
    n = page.locator('.ai-assistant').count()
    ask('Keep this out', n + 1)
    gpt = sites('chatgpt.com')
    check('chatgpt: someone signed in there is asked in a temporary chat',
          len(gpt) == 1 and gpt[0].evaluate("!!localStorage.signed && asks.join() === '/?temporary-chat=true'"),
          str(([q.url for q in gpt], page.locator('.ai-error').all_inner_texts())))
    reply = page.locator('.ai-assistant').last
    check('chatgpt: a reply with its code among its text keeps both, and the blank lines of the code',
          [q.input_value() for q in reply.locator('.ai-cmd textarea').all()] == ['cat <<E\na\n\nb\nE', 'date\n\nid'] and 'Then:' in reply.inner_text() and 'Done.' in reply.inner_text(),
          str((reply.inner_text(), [q.input_value() for q in reply.locator('.ai-cmd textarea').all()])))
    ask('Go on', n + 2)
    check('chatgpt: and the next question goes on in that chat', gpt[0].evaluate('asked.length') == 2, str(page.locator('.ai-error').all_inner_texts()))
    settings(page)
    page.locator('.ai-own').check()
    close_settings(page)
    check('settings: the account chosen shows on the bar', 'with your account there' in where(page), where(page))
    ask('Keep this one', n + 3)
    own_tab = [q for q in sites('chatgpt.com') if q is not gpt[0]]
    check('chatgpt: with the account chosen, a new chat starts there, told the conversation so far',
          len(own_tab) == 1 and own_tab[0].evaluate("asks.join() === '/' && asked[0].includes('Keep this out')"),
          str(([q.url for q in ctx.pages], page.locator('.ai-error').all_inner_texts())))
    settings(page)
    page.locator('.ai-own').uncheck()

    # Private windows, once the browser's switch for them is on. Turning it on restarts the
    # extension, which cuts off the copy in pages already open.
    with ctx.expect_page() as opened:
        page.locator('.ai-settings button', has_text='Allow private windows').click()
    ext = opened.value
    ext.wait_for_url('chrome://extensions/**')
    check("settings: Allow private windows opens the browser's page for the extension", '?id=' in ext.url, ext.url)
    # An unpacked extension restarts only while Developer mode is on.
    ext.evaluate("""(async () => {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })
      await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: new URLSearchParams(location.search).get('id'), incognitoAccess: true })
    })()""")
    page.wait_for_timeout(1500)
    ext.close()
    page.bring_to_front()
    page.reload()
    page.wait_for_selector(BAR, timeout=20000)
    check('private: the chat says it asks in a private window', poll(lambda: 'in a private window without your account' in where(page), 5, page), where(page))
    before = set(ctx.pages)
    n = page.locator('.ai-assistant').count()
    ask('Between us', n + 1)
    priv = [q for q in ctx.pages if q not in before and 'chatgpt.com' in q.url]
    check('private: the question goes to a window with no account, and its reply comes back',
          len(priv) == 1 and priv[0].evaluate("!localStorage.signed && asked.length === 1") and page.locator('.ai-assistant').count() == n + 1,
          str(([q.url for q in ctx.pages], page.locator('.ai-error').all_inner_texts())))
    settings(page)
    page.locator('.ai-own').check()
    close_settings(page)
    ask('With my account now', n + 2)
    check('private: that window closes once the account is used instead', page.locator('.ai-assistant').count() == n + 2 and all(q.is_closed() for q in priv),
          str(([q.url for q in ctx.pages], page.locator('.ai-error').all_inner_texts())))
    settings(page)
    page.locator('.ai-own').uncheck()
    close_settings(page)
    before = set(ctx.pages)
    ask('And without it', n + 3)
    priv = [q for q in ctx.pages if q not in before and 'chatgpt.com' in q.url]

    # A conversation per room, asked in the same tab of the site. What was `said` in the room before
    # leaves the feed with it.
    def enter(room, said, pg=page):
        pg.evaluate("(r) => { location.hash = '/join/' + r }", room)
        return poll(lambda: room in pg.locator('button.code-chip').inner_text().lower() and said not in turns(pg), 15, pg)

    def last_asked():
        return [q for q in ctx.pages if q not in before and 'chatgpt.com' in q.url][-1].evaluate('asked')
    red, blue = ('e2' + os.urandom(4).hex() for _ in range(2))
    empty = enter(red, 'And without it') and page.locator('.ai-turn').count() == 0
    ask('Red one', 1)
    empty = enter(blue, 'Red one') and empty
    ask('Blue one', 1)
    check('rooms: each has a conversation of its own, and the site is not told the other one',
          empty and len(last_asked()) == 1 and 'Blue one' in last_asked()[0] and 'Red one' not in last_asked()[0] and 'And without it' not in last_asked()[0],
          str((empty, len(last_asked()), page.locator('.ai-error').all_inner_texts())))
    enter(red, 'Blue one')
    back = poll(lambda: 'Red one' in turns(page), 5, page) and 'Blue one' not in turns(page)
    ask('Red two', 2)
    check("rooms: back in the first, a new chat is told its conversation, not the other room's",
          back and len(last_asked()) == 1 and 'Red one' in last_asked()[0] and said(last_asked()[0]).endswith('Red two') and 'Blue one' not in last_asked()[0],
          str((back, len(last_asked()), page.locator('.ai-error').all_inner_texts())))
    page.evaluate("""() => {
      const d = new DataTransfer(); d.items.add(new File(['not a picture'], 'broken.png', { type: 'image/png' }))
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }))
    }""")
    poll(lambda: page.locator('.tray-item').count() == 1, 5, page)
    ask('And this?', 3)
    check('files: a picture that cannot be read does not hold the question back',
          not busy(page) and page.locator('.ai-assistant').count() == 3 and 'broken.png' in last_asked()[-1], str((busy(page), page.locator('.ai-error').all_inner_texts())))

    # With no instructions: the site gets the words alone, and a chat that had some is left behind.
    settings(page)
    page.locator('.ai-plain').check()
    close_settings(page)
    ask('In my own words', 4)
    bare = last_asked()
    ask('And the next', 5)
    after = last_asked()
    OURS = re.compile(r'You are the assistant|</?(?:page|room|card|message|line|attachment|command_output|user|assistant|request-\w+)\b')
    check('plain: a new chat is told what was said before and the question, in no tags and with no instructions',
          len(bare) == 1 and bare[0].startswith('What we said before:\n\nMe: Red one\n\nYou: ') and '\n\n---\n\nIn my own words' in bare[0] and not OURS.search(bare[0]), str(bare)[:600])
    check('plain: and the next question goes there as it was typed', len(after) == 2 and after[1] == 'And the next', str(after[1:])[:300])
    settings(page)
    page.locator('.ai-plain').uncheck()
    close_settings(page)
    ask('With them again', 6)
    check('plain: turned off, a new chat gets the instructions', len(last_asked()) == 1 and 'You are the assistant' in last_asked()[0] and said(last_asked()[0]).endswith('With them again'),
          str(last_asked())[:300])

    # Two tabs in one room: what each asked stays, and New chat in one clears both.
    twin = ctx.new_page()
    twin.set_default_timeout(8000)
    twin.set_default_navigation_timeout(30000)
    twin.on('dialog', lambda d: d.accept())
    twin.goto(f'{APP}/#/t/ask-ai')
    twin.wait_for_selector(BAR, timeout=20000)
    enter(red, 'And without it', twin)
    there = poll(lambda: 'Red two' in turns(twin), 10, twin)
    page.bring_to_front()
    settings(page)
    page.locator('.ai-plain').check()
    held = poll(lambda: twin.locator('.ai-asks').is_disabled(), 5, page)
    page.locator('.ai-plain').uncheck()
    freed = poll(lambda: twin.locator('.ai-asks').is_enabled(), 5, page)
    close_settings(page)
    check('two tabs: without instructions in one, no command runs by itself in the other either', held and freed, str((held, freed)))
    page.fill(BOX, 'long-story')
    page.press(BOX, 'Enter')
    poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 20, page)
    twin.bring_to_front()
    twin.fill(BOX, 'Asked beside it')
    twin.press(BOX, 'Enter')
    poll(lambda: 'Asked beside it' in turns(twin) and not busy(twin), 40, twin)
    page.bring_to_front()
    if busy(page):
        page.locator('.composer .bar button.primary').click()
    both = [poll(lambda: 'Asked beside it' in turns(pg) and 'long-story' in turns(pg) and 'word20' in turns(pg), 10, pg) for pg in (page, twin)]
    check('two tabs: each keeps what the other asked meanwhile', there and all(both), str((there, both, turns(page)[-200:], turns(twin)[-200:])))
    # Its card removed in one while the other is in the middle of an answer: only that answer is left.
    page.fill(BOX, 'long-story again')
    page.press(BOX, 'Enter')
    poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 20, page)
    twin.bring_to_front()
    poll(lambda: 'long-story again' in turns(twin), 5, twin)
    remove(twin, twin.locator('.feed-item:has(.ai-chat)'))
    off = twin.locator('.ai-chat').count() == 0 and twin.locator('.ai-toggle').get_attribute('aria-pressed') == 'false'
    page.bring_to_front()
    if busy(page):
        page.locator('.composer .bar button.primary').click()
    gone = poll(lambda: page.locator('.ai-turn').count() == 1 and 'word20' in turns(page), 10, page)
    twin.bring_to_front()
    twin.locator('.ai-toggle').click()
    same = poll(lambda: twin.locator('.ai-turn').count() == 1 and 'word20' in turns(twin), 10, twin)
    check('two tabs: a card removed in one while the other is busy stays removed, and turns the chat off there', off and gone and same, str((off, gone, same, turns(page)[:200], turns(twin)[:200])))
    # Pressed in the tab in front, as a person does: it asks first.
    twin.locator('.ai-bar button[aria-label="New chat"]').click()
    page.bring_to_front()
    check('two tabs: New chat in one empties the other', poll(lambda: page.locator('.ai-turn').count() == 0, 8, page), str(page.locator('.ai-turn').count()))
    ask('After that', 1)
    check('two tabs: and what comes next is shown in both', poll(lambda: twin.locator('.ai-turn').count() == 2, 8, page) and page.locator('.ai-turn').count() == 2,
          str((twin.locator('.ai-turn').count(), page.locator('.ai-turn').count())))
    def private():
        return [q for q in ctx.pages if q not in before and 'chatgpt.com' in q.url]
    each = len(private())
    twin.close()
    check('private: each urletc tab has one of its own, which closes with it', each == 2 and poll(lambda: len(private()) == 1, 5, page), str((each, len(private()))))
    priv = private()
    check('no page error in urletc', not errors, str(errors[:3]))
    page.close()
    check('private: and closes with the urletc tab', len(priv) == 1 and poll(lambda: all(q.is_closed() for q in priv), 5, own), str([q.url for q in ctx.pages]))
    ctx.close()

    # --- answered by a computer in the room ---
    # The page is an ordinary one with no extension; the agent's browser is full Chromium,
    # headless, with the sites mapped as above.
    with tempfile.TemporaryDirectory(prefix='urletc-ai-app-', ignore_cleanup_errors=True) as home:
        launcher = os.path.join(home, 'browser')
        starts = os.path.join(home, 'starts')
        rules = ', '.join(f'MAP {h}:443 127.0.0.1:{PORT}' for h in ('gemini.google.com', 'chatgpt.com'))
        with open(launcher, 'w') as f:
            f.write(f'#!/bin/sh\necho start >> {shlex.quote(starts)}\nexec {shlex.quote(p.chromium.executable_path)} --headless=new --no-sandbox --lang=en-US '
                    f'--ignore-certificate-errors --host-resolver-rules={shlex.quote(rules)} "$@"\n')
        os.chmod(launcher, 0o755)
        env = {**os.environ, 'HOME': home, 'URLETC_TERM_HOME': os.path.join(home, 'state'), 'URLETC_BROWSER': launcher, 'URLETC_ORIGIN': BASE, 'URLETC_NS': namespace()}
        agent = [os.environ.get('E2E_NODE', 'node'), os.path.join(REPO, 'scripts', 'urletc.mjs')]

        def cli(*args, env=env):
            return subprocess.run([*agent, *args], env=env, capture_output=True, text=True, timeout=60)

        def up(name, env):
            return subprocess.Popen([*agent, 'agent', '--no-tray', '--room', code, '--name', name, '--allow-root'], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

        def ended(proc):
            try:
                return proc.communicate(timeout=20)[0]
            except subprocess.TimeoutExpired:
                proc.kill()
                return 'still running'
        code = 'e2' + os.urandom(4).hex()
        cli('ask', 'on')
        run = up('desk', env)
        b = p.chromium.launch(args=MAPPED)
        c = b.new_context(locale='en-US', viewport={'width': 1280, 'height': 860}, permissions=['clipboard-read', 'clipboard-write'])
        c.add_init_script(CONNECTIONS)
        page = c.new_page()
        page.set_default_timeout(8000)
        page.set_default_navigation_timeout(30000)
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('dialog', lambda d: d.accept())
        page.goto(f'{BASE}/#/join/{code}?app')
        page.wait_for_selector(BOX, timeout=30000)
        check("computer: the link the app opens its room with offers the AI chat, off, at the room's address",
              poll(lambda: page.locator('.ai-toggle').is_visible() and page.evaluate('location.hash') == f'#/join/{code}', 10, page) and page.locator('.ai-chat').count() == 0)
        page.locator('.ai-toggle').click()
        found = poll(lambda: 'on desk' in where(page), 90, page)
        check('computer: it is found, and the chat says it asks there', found, where(page))
        check('computer: its browser is not started before it is needed', not os.path.exists(starts))
        def waiting(text):
            """Sends `text` and waits: the device the chat says is asked about, and the one `status` names there."""
            page.fill(BOX, text)
            page.press(BOX, 'Enter')
            here = lambda: re.findall(r'Waiting for someone at desk to allow this device\. It shows there as (\w{8})', page.locator('.feed').inner_text())
            there = lambda: re.findall(r'Asking about\s+(\w{8}) for the AI chat:', cli('status').stdout)
            poll(here, 40, page)
            return [''.join(here()[-1:]).lower(), ''.join(there())]
        seen = waiting('Anyone there?')
        check('computer: while it asks before each device, the first question waits for somebody there, who sees the same device',
              seen[0] and seen[0] == seen[1] and not os.path.exists(starts), str((seen, page.locator('.ai-error').all_inner_texts())))
        page.locator('.composer .bar button.primary').click()
        check('computer: Stop takes that back there too', poll(lambda: 'Asking about' not in cli('status').stdout, 10, page) and not busy(page), cli('status').stdout[-400:])
        seen = waiting('Anyone there?')
        cli('deny', seen[1])
        check('computer: refused there, the chat says so, and no browser was started', poll(lambda: page.locator('.ai-error', has_text='desk did not allow this device').count() == 1, 10, page)
              and page.locator('.ai-assistant').count() == 0 and not os.path.exists(starts), str((seen, page.locator('.ai-error').all_inner_texts())))
        cli('access', 'off')
        seen = waiting('Anyone there?')
        check('computer: with terminal access off a device refused stays refused', seen == ['', ''] and page.locator('.ai-error', has_text='desk did not allow this device').count() == 1, str(seen))
        # Turned off and on, asking starts over.
        cli('ask', 'off')
        cli('ask', 'on')
        poll(lambda: 'on desk' in where(page), 60, page)
        seen = waiting('Anyone there?')
        check('computer: with terminal access off it still asks, for the AI chat alone', seen[0] and seen[0] == seen[1] and not os.path.exists(starts), str((seen, where(page), page.locator('.ai-error').all_inner_texts())))
        cli('deny', seen[1])
        poll(lambda: page.locator('.ai-error', has_text='desk did not allow this device').count() == 1, 10, page)
        cli('ask', 'off')
        check('computer: with terminal access off it answers all the same', poll(lambda: 'on desk' in where(page), 60, page), where(page))
        page.locator('.ai-error button', has_text='Ask again').click()
        poll(lambda: page.locator('.ai-assistant', has_text='Answer 1.').count() == 1 and not busy(page), 60, page)
        first = page.locator('.ai-assistant').last.inner_text() if page.locator('.ai-assistant').count() else ''
        check('computer: ChatGPT answers through it, into the feed', 'Answer 1.' in first and 'ChatGPT through desk' in first, str((first, page.locator('.ai-error').all_inner_texts())))
        with_pictures('What does it say?', 1, 2)
        check('computer: a question with a picture gets there whole', 'Answer 2.' in page.locator('.ai-assistant').last.inner_text(), str(page.locator('.ai-error').all_inner_texts()))
        page.fill(BOX, 'long-story')
        page.press(BOX, 'Enter')
        streamed = poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 20, page)
        page.locator('.composer .bar button.primary').click()
        check('computer: a long reply streams in, and Stop ends it', streamed and poll(lambda: not busy(page), 5, page) and '(stopped)' in page.locator('.ai-assistant').last.inner_text())
        # Stop while a picture is still on its way there, and the chat turned off in an answer.
        page.evaluate(PASTE)
        poll(lambda: page.locator('.tray-item').count() == 1, 5, page)
        page.fill(BOX, 'Never mind')
        page.press(BOX, 'Enter')
        page.wait_for_timeout(300)
        page.locator('.composer .bar button.primary').click()
        check('computer: Stop ends a question that is still being sent', poll(lambda: not busy(page), 3, page))
        page.fill(BOX, 'long-story')
        page.press(BOX, 'Enter')
        poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 40, page)
        page.locator('.ai-toggle').click()
        check('off: turned off in the middle of an answer, what came of it stays and nothing is an error',
              poll(lambda: '(stopped)' in page.locator('.ai-assistant').last.inner_text(), 5, page) and page.locator('.ai-error').count() == 0,
              str((page.locator('.ai-assistant').last.inner_text()[-60:], page.locator('.ai-error').all_inner_texts())))
        page.locator('.ai-toggle').click()
        poll(lambda: 'on desk' in where(page), 60, page)
        n = page.locator('.ai-assistant').count()
        ask('Back again', n + 1)
        check('off: turned on again, the same computer answers', 'Answer' in page.locator('.ai-assistant').last.inner_text() and page.locator('.ai-assistant').count() == n + 1,
              str(page.locator('.ai-error').all_inner_texts()))

        # ChatGPT asks for an account from now on: the way out is another site, or that browser anew.
        def error():
            return [q.strip() for q in page.locator('.ai-error button').all_inner_texts()]
        ask('worn-out', n + 2)
        ways = ['Show it on desk', 'Ask again', 'Ask Gemini', 'Clear its browser and ask again']
        check('errors: a site that wants an account comes with every way on', error() == ways,
              str((error(), page.locator('.ai-error').all_inner_texts(), busy(page), page.locator('.ai-assistant').count() - n, page.locator('.ai-assistant').last.inner_text()[-200:])))
        page.locator('.ai-error button', has_text='Ask Gemini').click()
        poll(lambda: page.locator('.ai-assistant').count() == n + 2 and not busy(page), 40, page)
        check('errors: Ask Gemini asks the same there, and stays with it',
              'Gemini through desk' in page.locator('.ai-assistant').last.inner_text() and 'Gemini' in page.locator('.ai-provider').inner_text() and not error(),
              str((page.locator('.ai-assistant').last.inner_text()[:80], page.locator('.ai-error').all_inner_texts())))
        settings(page)
        page.locator('.ai-settings .ai-site[data-site=ChatGPT]').click()
        close_settings(page)
        ask('worn-out again', n + 3)
        with open(starts) as f:
            began = len(f.readlines())
        page.locator('.ai-error button', has_text='Clear its browser and ask again').click()
        poll(lambda: page.locator('.ai-assistant').count() == n + 3 and not busy(page), 60, page)
        with open(starts) as f:
            again = len(f.readlines())
        check('errors: its browser cleared and started anew, the site answers in a new chat',
              again == began + 1 and 'Answer 1.' in page.locator('.ai-assistant').last.inner_text() and 'ChatGPT through desk' in page.locator('.ai-assistant').last.inner_text() and not error(),
              str((began, again, page.locator('.ai-assistant').last.inner_text()[:80], page.locator('.ai-error').all_inner_texts())))
        ask('And after that?', n + 4)
        check('errors: and the next question goes on in that chat', 'Answer 2.' in page.locator('.ai-assistant').last.inner_text(), str(page.locator('.ai-error').all_inner_texts()))
        # A browser whose graphics process hangs draws nothing, and still calls the page shown.
        procs = subprocess.run(['ps', '-ww', '-eo', 'pid,args'], capture_output=True, text=True).stdout.splitlines()
        graphics = [int(x.split()[0]) for x in procs if '--type=gpu-process' in x and home in x]
        for x in graphics:
            os.kill(x, signal.SIGSTOP)
        try:
            ask('Without a frame', n + 5)
            drawn = page.locator('.ai-assistant').last.inner_text()
        finally:
            for x in graphics:
                os.kill(x, signal.SIGCONT)
        check("computer: an answer comes also while the browser there draws nothing", graphics and 'Answer 3.' in drawn and not busy(page), str((graphics, drawn, page.locator('.ai-error').all_inner_texts())))
        poll(lambda: not busy(page), 60, page)
        page.locator('.ai-bar button[aria-label="New chat"]').click()  # Gemini's answer holds a command for another system
        poll(lambda: page.locator('.ai-turn').count() == 0, 5, page)

        # Commands: each waits for Run until another level is picked.
        cli('access', 'on')
        poll(lambda: page.locator('.ai-asks').is_visible(), 90, page)
        # Asking first, once more: a yes is for what was asked.
        cli('ask', 'on')
        seen = waiting('Which system?')
        time.sleep(3)  # a yes counts 3 s after the question (ALLOW_AFTER_MS)
        said = cli('allow', seen[1], 'ai').stdout
        done = poll(lambda: page.locator('.ai-assistant .ai-cmd').count() > 0 and not busy(page), 60, page)
        check('computer: allowed there, the question that waited is answered', done and 'to use the AI chat, and nothing else,' in said, str((seen, said, page.locator('.ai-error').all_inner_texts())))
        page.wait_for_timeout(3000)  # no terminal is asked for right after a yes to the AI chat
        page.locator('.ai-run').last.click()
        poll(lambda: re.search(r'Asking about\s+\w{8} for the terminal:', cli('status').stdout), 40, page)
        shell = re.findall(r'Asking about\s+(\w{8}) for the terminal:', cli('status').stdout)
        wrong = cli('allow', seen[1], 'ai')
        check('computer: its command is asked about again, as the terminal it needs', shell == [seen[1]] and wrong.returncode == 1 and 'asking for the terminal now' in wrong.stderr + wrong.stdout,
              str((shell, wrong.stdout, wrong.stderr)))
        cli('deny', seen[1])
        check('computer: and refused, it does not run', poll(lambda: 'said no' in page.locator('.ai-result').last.inner_text(), 20, page), str(page.locator('.ai-result').all_inner_texts()))
        cli('ask', 'off')
        page.locator('.ai-bar button[aria-label="New chat"]').click()
        poll(lambda: page.locator('.ai-turn').count() == 0, 5, page)
        n = page.locator('.ai-assistant').count()
        ask('Which system?', n + 1)
        page.wait_for_timeout(1500)
        check('levels: at first a proposed command waits for its Run', page.locator('.ai-asks').input_value() == 'each' and page.locator('.ai-result').count() == 0
              and page.locator('.ai-run').last.inner_text().strip() == 'Run on desk', str((page.locator('.ai-asks').input_value(), page.locator('.ai-result').all_inner_texts())))
        # Two pressed one right after the other: the second waits for the connection of the first,
        # and pressed twice it still runs once.
        for cmd in ('sleep 3; echo first', 'echo second'):
            page.locator('.ai-cmd textarea').last.fill(cmd)
            page.locator('.ai-run').last.dblclick()
        queued = poll(lambda: page.locator('.ai-result', has_text='Waiting for what this page already runs on desk').count() == 1, 30, page)
        both = poll(lambda: page.locator('.ai-result', has_text='exit 0').count() == 2 and page.locator('.ai-assistant').count() == n + 2 and not busy(page), 60, page)
        both = both and page.locator('.ai-result').count() == 2
        check('commands: of two pressed at once the second waits for the first, each runs once, and both are answered together', queued and both,
              str((queued, page.locator('.ai-result').all_inner_texts(), page.locator('.ai-error').all_inner_texts())))
        page.locator('.ai-asks').select_option('risky')
        settings(page)
        check('levels: the one picked in the bar is the one in the settings', page.locator('.ai-settings input[name=ai-asks]:checked').get_attribute('value') == 'risky')
        close_settings(page)
        n = page.locator('.ai-assistant').count()
        page.evaluate("window.up = pcs.filter((p) => p.connectionState === 'connected')")
        for k in range(3):
            page.fill(BOX, 'Which system?')
            page.press(BOX, 'Enter')
            done = poll(lambda: page.locator('.ai-assistant').count() == n + 2 * (k + 1) and not busy(page), 60, page)
            check(f'commands: the proposed one runs and its output is answered, with nothing pressed ({k + 1})',
                  done and page.locator('.ai-result', has_text='Linux').count() == k + 1 and 'Read it.' in page.locator('.ai-assistant').last.inner_text(),
                  str((page.locator('.ai-assistant').count(), page.locator('.ai-result').all_inner_texts(), page.locator('.ai-error').all_inner_texts())))
        # An answer with a deletion in the middle, at each of the two levels that run unasked.
        kept_file, gone_file = (os.path.join(home, x) for x in ('kept', 'gone'))
        n, r = page.locator('.ai-assistant').count(), page.locator('.ai-result').count()
        page.set_viewport_size({'width': 1280, 'height': 620})  # the output before it fills the feed
        page.fill(BOX, 'Do the tidy-up')
        page.press(BOX, 'Enter')
        waits = poll(lambda: page.locator('.ai-warn:visible', has_text='It waits for you').count() == 1, 60, page)
        page.wait_for_timeout(1500)
        seen = page.evaluate("""() => {
          const run = [...document.querySelectorAll('.ai-run')].find((b) => b.innerText.includes('anyway'))
          const bar = document.querySelector('.ai-bar')
          const [button, text, top, feed, box] = [run, run.closest('.ai-cmd').querySelector('textarea'), bar, document.querySelector('.feed'), document.querySelector('.composer-wrap')].map((x) => x.getBoundingClientRect())
          return { over: Math.round(text.top - feed.top), under: Math.round(box.top - button.bottom), bar: Math.round(top.top - box.top) }
        }""")
        check('levels: the one that waits is in view over the bar, with what it waits for', min(seen.values()) >= 0,
              str((seen, page.locator('.ai-warn:visible').first.inner_text())))
        page.set_viewport_size({'width': 1280, 'height': 860})
        check('levels: a deletion waits, after what stands before it ran and with nothing answered yet',
              waits and os.path.exists(gone_file) and page.locator('.ai-result').count() == r + 1 and page.locator('.ai-assistant').count() == n + 1 and not busy(page),
              str((waits, os.path.exists(gone_file), page.locator('.ai-result').count() - r, page.locator('.ai-assistant').count() - n, page.locator('.ai-warn:visible').all_inner_texts())))
        page.locator('.ai-run', has_text='Run anyway on desk').click()
        done = poll(lambda: page.locator('.ai-assistant').count() == n + 2 and not busy(page), 60, page)
        check('levels: Run anyway goes on with the rest of that answer, and all of it is answered at once',
              done and os.path.exists(kept_file) and not os.path.exists(gone_file) and page.locator('.ai-result').count() == r + 3 and 'Read it.' in page.locator('.ai-assistant').last.inner_text(),
              str((done, os.path.exists(gone_file), page.locator('.ai-result').count() - r, page.locator('.ai-error').all_inner_texts())))
        page.locator('.ai-asks').select_option('never')
        page.fill(BOX, 'Do the tidy-up again')
        page.press(BOX, 'Enter')
        done = poll(lambda: page.locator('.ai-assistant').count() == n + 4 and not busy(page), 60, page)
        check('levels: on autopilot the deletion runs too, with nobody asked',
              done and os.path.exists(kept_file) and not os.path.exists(gone_file) and page.locator('.ai-result').count() == r + 6 and page.locator('.ai-warn:visible').count() == 0,
              str((done, os.path.exists(gone_file), page.locator('.ai-result').count() - r, page.locator('.ai-warn:visible').all_inner_texts(), page.locator('.ai-error').all_inner_texts())))
        labels = [x.strip() for x in page.locator('.ai-run').all_inner_texts()[-4:]]
        check('levels: what ran by itself says that Run would repeat it, and what did not run does not', labels == ['Run again on desk', 'Run on desk', 'Run again on desk', 'Run again on desk'], str(labels))
        check('levels: a block with no language is left to the person', not os.path.exists(os.path.join(home, 'listed')) and page.locator('.ai-cmd textarea').nth(-3).input_value() == 'kept -> listed',
              page.locator('.ai-cmd textarea').nth(-3).input_value())
        kept = page.evaluate("[up.length, up.filter((p) => p.connectionState === 'connected').length]")
        check('commands: one runs after another with no connection closed', kept[0] > 0 and kept[0] == kept[1], str(kept))
        # Without instructions the AI does not know that what it writes would run.
        settings(page)
        page.locator('.ai-plain').check()
        close_settings(page)
        n, r = page.locator('.ai-assistant').count(), page.locator('.ai-result').count()
        ask('Which system?', n + 1)
        page.wait_for_timeout(1500)
        check('plain: on autopilot too a proposed command waits for its Run', page.locator('.ai-assistant .ai-cmd').count() > 0 and page.locator('.ai-result').count() == r
              and page.locator('.ai-asks').input_value() == 'each' and page.locator('.ai-asks').is_disabled(), str((page.locator('.ai-result').count() - r, page.locator('.ai-asks').input_value())))
        page.locator('.ai-run').last.click()
        done = poll(lambda: page.locator('.ai-assistant').count() == n + 2 and not busy(page), 60, page)
        check('plain: once pressed, its output goes back in plain words', done and 'Read it.' in page.locator('.ai-assistant').last.inner_text(),
              str((page.locator('.ai-assistant').last.inner_text()[:120], page.locator('.ai-error').all_inner_texts())))
        settings(page)
        page.locator('.ai-plain').uncheck()
        close_settings(page)
        check('plain: turned off, the level picked before is back', page.locator('.ai-asks').input_value() == 'never' and page.locator('.ai-asks').is_enabled(), page.locator('.ai-asks').input_value())
        # Stop closes the connection a command ran on, and the computer comes back on a new one
        # within seconds: the list keeps it meanwhile.
        def run_last(mark):
            page.locator('.ai-cmd textarea').last.fill(f'touch {mark}; sleep 15; touch {mark}-2; echo late')
            page.locator('.ai-run').last.click()
            return poll(lambda: os.path.exists(os.path.join(home, mark)), 30, page)
        started = run_last('ran-first')
        page.locator('.ai-result button', has_text='Stop').last.click()
        lost = poll(lambda: not page.locator('.ai-asks').is_visible() or 'not connected' in page.locator('.ai-computer').inner_text(), 14, page)
        check('commands: the computer stays in the list after them', started and not lost, str((started, page.locator('.ai-computer').inner_text())))
        # Removing the chat's card stops the command running in it.
        started = run_last('ran-late')
        remove(page, page.locator('.feed-item:has(.ai-chat)'))
        page.wait_for_timeout(9000)
        check("commands: removing the chat's card stops the one running in it, and turns the chat off",
              started and not os.path.exists(os.path.join(home, 'ran-late-2')) and page.locator('.ai-chat').count() == 0 and page.locator('.ai-toggle').get_attribute('aria-pressed') == 'false',
              str((started, page.locator('.ai-chat').count(), page.locator('.ai-error').all_inner_texts())))
        page.locator('.ai-toggle').click()
        poll(lambda: page.locator('.ai-asks').is_visible(), 90, page)
        page.locator('.ai-asks').select_option('each')
        # One question kept to oneself and one with nobody there yet, for who joins next.
        page.locator('.ai-share').click()
        ask('Just for me', 1)
        page.locator('.ai-share').click()
        ask('Nobody here yet', 2)
        page.locator('.topbar button.tool-pin[data-tool="connect"]').click()
        # What is said of a computer is what is so now: this one was open, and is not any more.
        warned = page.locator('.modal .warn-line')
        opens = poll(lambda: 'desk' in warned.inner_text(), 30, page)
        cli('access', 'off')
        closed = poll(lambda: not warned.is_visible(), 30, page)
        page.keyboard.press('Escape')
        page.locator('.topbar button.tool-pin[data-tool="connect"]').click()
        page.wait_for_timeout(4000)
        check('connect: the invite warns of a computer only while its terminal is open', opens and closed and not warned.is_visible(), str((opens, closed, warned.all_inner_texts())))
        cli('access', 'on')
        poll(lambda: warned.is_visible(), 60, page)
        page.locator('.modal button', has_text='Show what is stored').click()
        check("stored: with nothing but the chat's own messages stored, it says that they are in its card",
              poll(lambda: page.locator('.toast', has_text="They are in the AI chat's card.").count() == 1, 3, page) and page.locator('.history-card').count() == 0, str(page.locator('.toast').all_inner_texts()))
        args = subprocess.run(['ps', '-ww', '-eo', 'args'], capture_output=True, text=True).stdout
        check("computer: one browser served all of it but the start over, with the room code on no command line of its own", open(starts).read().count('start') == 2
              and not any(code in x for x in args.lower().splitlines() if 'user-data-dir' in x), open(starts).read())
        # Another device: the site's page is opened there as soon as its chat is turned on, and the
        # first question finds it. With the browser gone meanwhile, typing does the same.
        c2 = b.new_context(locale='en-US', viewport={'width': 1280, 'height': 560})
        pg2 = c2.new_page()
        pg2.on('pageerror', lambda e: errors.append(str(e)))
        pg2.goto(f'{BASE}/#/join/{code}?app')
        pg2.wait_for_selector(BOX, timeout=30000)
        said_by = lambda k: poll(lambda: not busy(pg2) and pg2.locator('.ai-assistant').count() == k, 60, pg2) and pg2.locator('.ai-assistant').last.inner_text()

        # Someone who joins later can be sent what was asked and answered before. What leaves the
        # page is read before it is sealed.
        page.evaluate("""() => {
          const own = TextEncoder.prototype.encode
          window.sentOut = []
          TextEncoder.prototype.encode = function (s) {
            if (/"t":"(chat|hres)"/.test(s)) sentOut.push(JSON.parse(s))
            return own.call(this, s)
          }
        }""")
        me = page.locator('.sidebar input[aria-label="This device name"]').input_value()
        offered = poll(lambda: page.locator('.sys button', has_text='Send them').count() == 1, 90, page)
        if offered:
            page.locator('.sys button', has_text='Send them').click()
        past = pg2.locator('.history-card')
        came = offered and poll(lambda: past.count() == 1, 20, pg2)
        if came:
            past.locator('summary').first.click()
        heads = past.locator('.said-by').all_inner_texts() if came else []
        bodies = past.inner_text() if came else ''
        check('later: whoever joins afterwards can be sent the questions and the answers, but not those kept to oneself',
              f'{me}, to ChatGPT' in heads and f'ChatGPT, asked by {me}' in heads and 'Nobody here yet' in bodies and 'Just for me' not in bodies, str((offered, came, heads[-4:], bodies[-200:])))

        # From then on they get them as they come, as messages.
        met = poll(lambda: 'ChatGPT and' in (page.locator(BOX).get_attribute('placeholder') or ''), 30, page)
        ask('Tell everyone', 3)
        got = pg2.locator('.feed-item > .msg')
        met = met and poll(lambda: got.count() == 2, 10, pg2)
        heads = got.locator('.said-by').all_inner_texts()
        check('shared: the others get the question and the answer, each under whose words it is',
              met and heads[0].startswith(f'{me}, to ChatGPT') and heads[1].startswith(f'ChatGPT, asked by {me}') and 'Tell everyone' in got.first.inner_text() and 'Answer' in got.last.inner_text(),
              str((met, heads, page.locator('.ai-error').all_inner_texts())))
        wire = page.evaluate("() => sentOut.map((e) => (e.items ?? [e]).filter((m) => m.by).map((m) => [e.t, m.by, m.text])).flat()")
        check("shared: on the wire an answer starts with the AI's name, for a page from before it said whose words they are",
              {t for t, _, _ in wire} == {'chat', 'hres'} and all(text.startswith(f'{by}: ') for _, by, text in wire), str(wire)[:300])
        check('shared: a command in it is there to read and copy, and not to run', got.last.locator('.ai-code').inner_text() == 'uname -a' and got.last.locator('.ai-cmd, .ai-run').count() == 0)
        got.last.locator('summary').click()
        check('shared: an answer folds to its first line there too', not got.last.locator('.ai-body').is_visible() and got.last.locator('.ai-first').inner_text().startswith('Answer'), got.last.inner_text())
        them = pg2.locator('.sidebar input[aria-label="This device name"]').input_value()
        check('shared: the question says who got it, and an answer only where that is someone else',
              f'Sent to {them}' in page.locator('.ai-user').last.locator('.ai-sent').inner_text() and page.locator('.ai-assistant').last.locator('.sent-to').count() == 0, page.locator('.ai-user').last.inner_text())
        page.locator('.ai-share').click()
        ask('Between the two of us', 4)
        page.wait_for_timeout(1500)
        check('shared: kept to oneself, nothing of it goes to anyone', got.count() == 2 and page.locator('.ai-assistant').count() == 4 and page.locator('.ai-user').last.locator('.ai-sent').count() == 0
              and 'Ask ChatGPT' in page.locator(BOX).get_attribute('placeholder'), str((got.count(), page.locator('.ai-assistant').count(), page.locator(BOX).get_attribute('placeholder'))))
        page.locator('.ai-share').click()

        # A code typed with people in the room moves nobody: it is one more thing to ask.
        chip = page.locator('button.code-chip').inner_text()
        ask('k7m2p9qx', 5)
        check('shared: with people in the room, what looks like a room code goes to the AI like anything else',
              page.locator('.ai-assistant').count() == 5 and page.locator('.ai-user').last.locator('.bubble').inner_text() == 'k7m2p9qx' and page.locator('button.code-chip').inner_text() == chip,
              str((page.locator('.ai-assistant').count(), page.locator('.ai-user').last.inner_text())))

        # A question while the answer to another is on its way.
        page.fill(BOX, 'late-start')
        page.press(BOX, 'Enter')
        poll(lambda: page.locator('.ai-assistant').count() == 6, 10, page)
        page.fill(BOX, 'And one more thing')
        says = page.locator('.composer .bar button.primary').inner_text().strip()
        page.press(BOX, 'Enter')
        at_once = busy(page) and page.locator('.ai-user').last.inner_text().startswith('And one more thing')
        page.evaluate("location.hash = '#/t/ask-ai'")  # its tool opened again meanwhile ends nothing
        done = poll(lambda: page.locator('.ai-assistant').count() == 7 and not busy(page), 60, page)
        in_order = lambda: page.locator('.ai-turn').evaluate_all("(xs) => xs.map((x) => (x.classList.contains('ai-user') ? 'Q' : 'A')).join('')")
        order = in_order()
        check('busy: a question typed meanwhile is shown at once, and asked when the answer before it ends', says == 'Send' and at_once and done and order.endswith('QAQA'),
              str((says, at_once, done, order, page.locator('.ai-error').all_inner_texts())))
        # Two asked together, one of them kept to oneself: so is the answer, until it is passed on.
        page.fill(BOX, 'late-start')
        page.press(BOX, 'Enter')
        poll(lambda: page.locator('.ai-assistant').count() == 8, 10, page)
        for q in ('Only between us', 'And this for all'):
            page.locator('.ai-share').click()
            page.fill(BOX, q)
            page.press(BOX, 'Enter')
        done = poll(lambda: page.locator('.ai-assistant').count() == 9 and not busy(page), 60, page)
        page.wait_for_timeout(1000)
        n, seen = got.count(), ' '.join(got.all_inner_texts())
        number = lambda k: int(re.search(r'Answer (\d+)', page.locator('.ai-assistant').nth(k).inner_text())[1])
        its = f'Answer {number(-1)}.'
        pass_on = page.locator('.ai-assistant').last.locator('.ai-pass-on')
        check('shared: an answer that is also for a question kept to oneself stays here until it is passed on',
              done and 'And this for all' in seen and 'Only between us' not in seen and its not in seen and pass_on.count() == 1, str((done, n, its, seen[-200:], pass_on.count())))
        pass_on.click()
        check('shared: and passed on, it goes to them', poll(lambda: got.count() == n + 1 and its in got.last.inner_text(), 10, pg2) and pass_on.count() == 0, str((got.count() - n, got.last.inner_text()[-120:])))

        page.fill(BOX, 'long-story')
        page.press(BOX, 'Enter')
        streamed = poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 60, page)
        page.locator('.composer .bar button.primary').click()
        poll(lambda: not busy(page), 5, page)
        page.wait_for_timeout(1000)
        check('shared: and so does one that was stopped', streamed and '(stopped)' in page.locator('.ai-assistant').last.inner_text() and got.count() == n + 2 and pass_on.count() == 1,
              str((streamed, got.count() - n, pass_on.count())))

        # The feed stays in the order things were said.
        LAST = "() => [...document.querySelectorAll('.feed .feed-item > *')].filter((x) => x.matches('.msg, details.card')).slice(-3).map((x) => x.dataset.tool ?? x.classList[0]).join()"
        page.evaluate("location.hash = '#/t/json-format'")
        page.wait_for_selector('details.card[data-tool="json-format"]', timeout=8000)
        ask('With a card after it', 11)
        moved = page.evaluate(LAST)
        pg2.fill(BOX, 'Said in between')
        pg2.press(BOX, 'Enter')
        poll(lambda: page.locator('.feed .msg', has_text='Said in between').count() == 1, 10, page)
        ask('And after that message', 12)
        check('order: the card moves below other cards with a question, and a new one starts after what someone else wrote',
              moved.endswith('json-format,ask-ai') and page.evaluate(LAST) == 'ask-ai,msg,ask-ai' and page.locator(BAR).count() == 1 and page.locator('.ai-chat').last.locator('.ai-turn').count() == 2,
              str((moved, page.evaluate(LAST), page.locator(BAR).count())))

        before = len(LOADS)
        pg2.locator('.ai-toggle').click()
        early = poll(lambda: len(LOADS) == before + 1, 60, pg2)
        ends = "() => document.querySelector('.composer-wrap').getBoundingClientRect().top - document.querySelector('.ai-intro').getBoundingClientRect().bottom"
        check('on: its card says what happens with a question, all of it in view', poll(lambda: pg2.locator('.ai-asks').is_visible(), 60, pg2) and 'also goes to ChatGPT' in pg2.locator('.ai-intro').inner_text() and pg2.evaluate(ends) >= 0, str(pg2.evaluate(ends)))
        pg2.fill(BOX, 'Ahead of time')
        pg2.press(BOX, 'Enter')
        told = said_by(1)
        check('ahead: turning the chat on opens the site there, and the first question is asked in that page', early and told and 'Answer 1.' in told and len(LOADS) == before + 1,
              str((early, told, len(LOADS) - before, pg2.locator('.ai-error').all_inner_texts())))
        subprocess.run(['pkill', '-f', f'user-data-dir={home}'])
        poll(lambda: subprocess.run(['pgrep', '-f', f'user-data-dir={home}'], capture_output=True).returncode == 1, 10, pg2)
        pg2.evaluate('() => { const now = Date.now; Date.now = () => now() + 61_000 }')  # it is made ready once a minute
        pg2.fill(BOX, 'And after that')
        early = poll(lambda: len(LOADS) == before + 2, 60, pg2)
        pg2.press(BOX, 'Enter')
        told = said_by(2)
        check('ahead: with its browser closed meanwhile, typing opens both anew, and the site is told the conversation so far', early and told and 'Answer 1.' in told and len(LOADS) == before + 2,
              str((early, told, len(LOADS) - before, pg2.locator('.ai-error').all_inner_texts())))
        # A second computer: the one picked is asked, and the first again after it.
        home2 = os.path.join(home, 'lab')
        os.mkdir(home2)
        env2 = {**env, 'HOME': home2, 'URLETC_TERM_HOME': os.path.join(home2, 'state')}
        cli('ask', 'off', env=env2)  # on by default; this part is about which computer answers
        run2 = up('lab', env2)
        both = poll(lambda: page.locator('.ai-computer option', has_text='lab').count() == 1, 90, page)
        poll(lambda: pg2.locator('.ai-computer option', has_text='lab').count() == 1, 90, pg2)
        picks = pg2.evaluate("() => { const s = document.querySelector('.ai-computer'); return [s.selectedOptions[0].text, ...[...s.options].map((o) => o.text)] }")
        check('two computers: the one a conversation goes on with stays picked when another joins', picks[0] == 'desk' and 'lab' in picks, str(picks))
        c2.close()
        for name in ('lab', 'desk', 'lab'):
            page.locator('.ai-computer').select_option(label=name)
            poll(lambda: f'on {name}' in where(page), 30, page)
            # Its last connection was closed when the other one was picked: while a slow machine
            # connects anew, the other one answers, and says so.
            for _ in range(3):
                n = page.locator('.ai-assistant').count()
                page.fill(BOX, 'needs-nothing long-story')
                page.press(BOX, 'Enter')
                came = poll(lambda: page.locator('.ai-assistant').count() > n and 'word20' in page.locator('.ai-assistant').last.inner_text(), 60, page)
                by = page.locator('.ai-assistant').last.inner_text()[:40]
                page.locator('.composer .bar button.primary').click()
                if f'through {name}' in by:
                    break
                print('  [note]', name, 'was picked, answered:', repr(by), flush=True)
                came = False
                poll(lambda: not busy(page), 5, page)
                page.wait_for_timeout(5000)
            check(f'two computers: the one picked is asked ({name})', both and came and poll(lambda: not busy(page), 5, page), str((where(page), page.locator('.ai-assistant').last.inner_text()[:200], page.locator('.ai-error').all_inner_texts())))
        # On autopilot, another one picked in the middle of an answer: the rest was written for the
        # first, and waits, also once the page is loaded anew.
        page.locator('.ai-computer').select_option(label='desk')
        page.locator('.ai-asks').select_option('never')
        n = page.locator('.ai-assistant').count()
        page.fill(BOX, 'Do the slow tidy-up')
        page.press(BOX, 'Enter')
        began = poll(lambda: os.path.exists(gone_file), 60, page)
        page.locator('.ai-computer').select_option(label='lab')
        waits = poll(lambda: page.locator('.ai-warn:visible', has_text='It was written for desk.').count() == 1, 30, page)
        page.wait_for_timeout(1500)
        check('two computers: another one picked in the middle of an answer does not get its commands', began and waits and os.path.exists(gone_file) and page.locator('.ai-assistant').count() == n + 1,
              str((began, page.locator('.ai-warn:visible').all_inner_texts(), os.path.exists(gone_file), page.locator('.ai-assistant').count() - n, page.locator('.ai-assistant').last.inner_text()[:30], page.locator('.ai-computer option').all_inner_texts(), page.locator('.ai-result').all_inner_texts()[-1:])))
        page.reload()
        stopped = page.locator('.ai-cmd', has_text="The answer's commands stopped here.")
        back = poll(lambda: stopped.count() == 1 and page.locator('.ai-computer option', has_text='desk').count() == 1, 90, page)
        ran = page.locator('.ai-result', has_text='ls kept').count()
        page.locator('.ai-computer').select_option(label='desk')
        labels = lambda: [x.strip() for x in page.locator('.ai-assistant').last.locator('.ai-run').all_inner_texts()]
        check('levels: after a reload Run still tells what ran on that computer',
              poll(lambda: labels() == ['Run again on desk', 'Run on desk', 'Run on desk', 'Run on desk'], 60, page), str(labels()))
        stopped.locator('.ai-run').click()
        page.locator('.ai-run', has_text='Run anyway on desk').click()
        done = poll(lambda: page.locator('.ai-assistant').count() == n + 2 and not busy(page), 60, page)
        check('levels: after a reload the answer still stands where it stopped, and Run goes on with the rest of it',
              back and done and not os.path.exists(gone_file) and page.locator('.ai-result', has_text='ls kept').count() == ran + 1 and 'Read it.' in page.locator('.ai-assistant').last.inner_text(),
              str((back, done, os.path.exists(gone_file), page.locator('.ai-result', has_text='ls kept').count() - ran, page.locator('.ai-error').all_inner_texts())))
        # One picked only once the question is on its way: nothing in the answer was written for it.
        # On a device new to the room, where neither is picked yet.
        c3 = b.new_context(locale='en-US', viewport={'width': 1280, 'height': 860})
        pg3 = c3.new_page()
        pg3.set_default_timeout(8000)
        pg3.set_default_navigation_timeout(30000)
        pg3.on('pageerror', lambda e: errors.append(str(e)))
        pg3.goto(f'{BASE}/#/join/{code}?app')
        pg3.wait_for_selector(BOX, timeout=30000)
        pg3.locator('.ai-toggle').click()
        unpicked = poll(lambda: pg3.locator('.ai-computer option').all_inner_texts() == ['Pick a computer', 'desk', 'lab'], 90, pg3)
        settings(pg3)
        pg3.locator('.ai-settings input[name=ai-asks][value=never]').check()
        close_settings(pg3)
        pg3.fill(BOX, 'Do the tidy-up, late-start')
        pg3.press(BOX, 'Enter')
        poll(lambda: pg3.locator('.ai-assistant').count() == 1 and 'Thinking' in pg3.locator('.ai-assistant').last.inner_text(), 30, pg3)
        pg3.locator('.ai-computer').select_option(label='desk')
        waits = poll(lambda: pg3.locator('.ai-warn:visible', has_text='It was written before desk was picked.').count() == 1, 30, pg3)
        pg3.wait_for_timeout(1000)
        check('two computers: neither is picked for the person, and with none picked when it was asked the commands of an answer wait',
              unpicked and waits and not os.path.exists(gone_file) and pg3.locator('.ai-assistant').count() == 1,
              str((pg3.locator('.ai-computer option').all_inner_texts(), pg3.locator('.ai-warn:visible').all_inner_texts(), os.path.exists(gone_file), pg3.locator('.ai-assistant').last.inner_text()[:60])))
        c3.close()
        cli('stop', env=env2)
        ended(run2)

        # The room in the default browser: its code is on no command line.
        fake = os.path.join(home, 'bin')
        os.mkdir(fake)
        opened = os.path.join(home, 'opened')
        with open(os.path.join(fake, 'xdg-open'), 'w') as f:
            f.write(f'#!/bin/sh\necho "$1" > {shlex.quote(opened)}\n[ -n "$NONE" ] && exit 3\ncurl -s -o /dev/null -w "%{{redirect_url}}" "$1" > {shlex.quote(opened)}.to\ncurl -s -o /dev/null -w "%{{http_code}}" "$1" > {shlex.quote(opened)}.again || true\n')
        os.chmod(os.path.join(fake, 'xdg-open'), 0o755)
        env3 = {**env, 'PATH': fake + os.pathsep + env['PATH']}
        r = cli('open', env=env3)
        poll(lambda: os.path.exists(opened + '.again'), 5, page)
        line, to = open(opened).read(), open(opened + '.to').read()
        check('open: the browser is sent to the room, once, with the code on no command line',
              r.returncode == 0 and code not in line.lower() and to.lower() == f'{BASE}/#/join/{code}?app'.lower() and open(opened + '.again').read() != '302', str((r.returncode, r.stderr[-100:], code in line.lower(), to.replace(code, '***'))))
        r = cli('open', env={**env3, 'NONE': '1'})
        check('open: with no browser to open, it says where the room is', r.returncode == 1 and 'No browser opened' in r.stderr, str((r.returncode, r.stderr[-100:].replace(code, '***'))))

        # Longer than the page keeps one whose connection it just closed, as picking lab did.
        page.locator('.ai-asks').select_option('each')
        cli('ai', 'off')
        check('computer: with ai off it is no longer asked', poll(lambda: 'on desk' not in where(page), 60, page), where(page))
        check('computer: and its browser is gone', poll(lambda: os.path.join(home, 'state', 'ai') not in subprocess.run(['ps', '-ww', '-eo', 'args'], capture_output=True, text=True).stdout, 15, page))
        # A question then waits for the person to ask it there, with the reason, until the computer
        # answers again.
        n = page.locator('.ai-assistant').count()
        page.fill(BOX, 'Will it wait?')
        page.press(BOX, 'Enter')
        told = poll(lambda: page.locator('.ai-hand').count() == 1, 30, page) and page.locator('.ai-hand').inner_text()
        check('computer: a question then says that answering is off there, and offers to ask it by hand', told and 'Answering the AI chat is off on desk.' in told and 'Or ask it yourself' in told, str(told))
        cli('ai', 'on')
        done = poll(lambda: page.locator('.ai-assistant').count() == n + 1 and not busy(page), 90, page)
        check('computer: on again, it answers the question that waited, with nothing pressed', done and page.locator('.ai-hand').count() == 0 and 'Answer' in page.locator('.ai-assistant').last.inner_text(),
              str((done, page.locator('.ai-hand').count(), page.locator('.ai-error').all_inner_texts())))
        # Closed on a question, the page offers it again. Two asked before the computer is in view are
        # asked one after the other, each once.
        def again():
            page.reload()
            page.wait_for_selector(f'{BAR} .ai-new:enabled', timeout=30000)  # it takes questions
        page.fill(BOX, 'late-start')
        page.press(BOX, 'Enter')
        poll(lambda: page.locator('.ai-user').last.inner_text().startswith('late-start') and busy(page), 5, page)
        n = page.locator('.ai-assistant').count() - 1
        page.wait_for_timeout(500)
        again()
        offer = page.locator('.ai-error', has_text='This has no answer yet.')
        there = poll(lambda: offer.count() == 1, 10, page)
        offer.locator('button', has_text='Ask again').click()
        done = poll(lambda: page.locator('.ai-assistant').count() == n + 1 and not busy(page), 60, page)
        check('reload: a question the page was closed on can be asked again', there and done and offer.count() == 0, str((there, done, page.locator('.ai-error').all_inner_texts())))
        again()
        for q in ('One of two', 'And the other'):
            page.fill(BOX, q)
            page.press(BOX, 'Enter')
        # Where the computer takes longer than the 9 s the page looks for it, both go in one message.
        done = poll(lambda: in_order().endswith(('QAQA', 'AQQA')) and page.locator('.ai-hand').count() == 0 and not busy(page), 60, page)
        page.wait_for_timeout(1500)
        apart = in_order().endswith('QAQA')
        check('reload: of two asked while the computer is still looked for, each is asked once',
              done and page.locator('.ai-assistant').count() == n + (3 if apart else 2) and number(-1) == number(-2) + 1, str((done, apart, page.locator('.ai-assistant').count() - n, in_order(), turns(page)[-300:])))
        # Run pressed while the computer is still away belongs to the conversation it stands in. The
        # agent is held still meanwhile: a slow page would find it before the press.
        run.send_signal(signal.SIGSTOP)
        again()
        late = os.path.join(home, 'ran-after')
        page.locator('.ai-cmd textarea').last.fill(f'touch {late}')
        page.locator('.ai-run').last.click()
        waited = page.locator('.ai-cmd', has_text='Connecting to desk').count() == 1
        page.locator('.ai-bar button[aria-label="New chat"]').click()
        run.send_signal(signal.SIGCONT)
        back = poll(lambda: page.locator('.ai-asks').is_visible(), 60, page)
        page.wait_for_timeout(2000)
        check('reload: a Run that waits for its computer is dropped with its conversation',
              waited and back and not os.path.exists(late) and page.locator('.ai-result').count() == 0, str((waited, back, os.path.exists(late))))
        # With terminal access off nothing is waited for: the command is there to read.
        cli('access', 'off')
        poll(lambda: not page.locator('.ai-asks').is_visible() and 'on desk' in where(page), 60, page)
        settings(page)
        page.locator('.ai-settings input[name=ai-asks][value=never]').check()
        close_settings(page)
        ask('Which system?', 1)
        page.wait_for_timeout(1500)
        check('computer: one that only answers holds nothing up, and the list says that it runs no commands',
              not busy(page) and page.locator('.ai-result').count() == 0 and page.locator('.ai-cmd').count() == 1 and 'desk runs no commands now.' in (page.locator('.ai-computer').get_attribute('title') or ''),
              str((busy(page), page.locator('.ai-result').count(), page.locator('.ai-computer').get_attribute('title'))))
        settings(page)
        page.locator('.ai-settings .ai-site[data-site=Claude]').click()
        close_settings(page)
        page.locator('.ai-bar button[aria-label="New chat"]').click()
        says = page.locator('.ai-intro').inner_text()
        check('computer: of a site it cannot ask, the card does not say that it will', 'Goes to Claude only when you open it there.' in says and 'desk' not in says, says)
        page.evaluate("document.activeElement.blur()")
        page.fill(BOX, 'By hand then')
        page.press(BOX, 'Enter')
        says = poll(lambda: page.locator('.ai-hand').count() == 1, 30, page) and page.locator('.ai-hand').inner_text()
        check('computer: and a question to it says how to ask it, as the only way there is', says and says.startswith('Claude opens with your question in it.') and 'desk' not in says, str(says))
        page.locator('.ai-bar button[aria-label="New chat"]').focus()
        page.keyboard.press('Enter')
        check('new chat: begun from the keyboard, the focus stays on its button', poll(lambda: page.locator('.ai-turn').count() == 0, 5, page) and page.evaluate("document.activeElement.classList.contains('ai-new')"),
              str((page.locator('.ai-turn').count(), page.evaluate('document.activeElement.outerHTML')[:120])))
        check('computer: no page error in urletc', not errors, str(errors[:3]))
        made = page.evaluate('[atOnce, pcs.filter((p) => p.localDescription).length]')
        check("connections: a first offer or answer is not set as it is made, which Chromium can refuse for good", made[0] == 0 and made[1] > 0, str(made))
        b.close()
        cli('stop')
        out = ended(run)
        check('computer: urletc ends clean', run.returncode == 0, out[-300:])

print(f'\n{len(passed)} passed, {len(failed)} failed')
for f in failed:
    print('FAILED', f)
sys.exit(1 if failed else 0)
