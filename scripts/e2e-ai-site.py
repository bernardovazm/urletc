"""E2E: the AI chat answered by a chat site through the browser extension (extension/).

Full Chromium with the extension loaded, the app served on its real origin (the extension
reaches no other) from the build at E2E_BASE, and stand-ins for Gemini and ChatGPT that carry
the markup the real pages had on 2026-12-22. The stand-ins report themselves hidden and get no
animation frames or resize notices, as a background tab does: a reply shows up only if the
extension runs those itself (extension/awake.js).

The stand-ins are served over TLS from this process, with the two names mapped to it: a tab
opened by an extension sends its first request before Playwright can route it, so a route
would let the test reach the real sites.

Then `urletc ai` (scripts/term-ai.mjs): the browser it starts, with a profile of its own, has the
extension, opens the chat in the computer's room and gets an answer; a second one hands over to
that window.
"""
import http.server
import json
import os
import ssl
import subprocess
import sys
import tempfile
import shlex
import socket
import threading
import time
import urllib.request
from playwright.sync_api import sync_playwright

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

# What both stand-ins do with a question; `ui` differs in markup.
SITE_JS = """
window.asked = []
window.asks = [] // the address each question was asked at
function serve(ui) {
  let writing = null
  let slow = false
  const press = () => {
    if (writing) { writing.stop = true; return }
    const q = ui.read()
    if (!q.trim() || slow) return
    if (q.trim().split('\\n').pop().includes('slow-page')) {
      slow = true // the question shows only later, and presses until then do nothing
      return setTimeout(() => { slow = false; accept(q) }, 3600)
    }
    accept(q)
  }
  ui.press(press)
  const accept = (q) => {
    if (q.trim().split('\\n').pop().includes('needs-sign-in') && !sessionStorage.signed) return ui.dialog()
    window.asked.push(q)
    window.asks.push(location.pathname + location.search)
    ui.clear()
    ui.user(q)
    if (location.pathname === ui.home) history.pushState({}, '', ui.chat)
    const box = ui.answer()
    const words = q.trim().split('\\n').pop().includes('long-story') ? Array.from({ length: 4000 }, (_, i) => 'word' + i) : null
    const me = (writing = { stop: false })
    ui.busy(true)
    const end = () => { writing = null; ui.busy(false) }
    let i = 0
    const draw = () => {
      if (words) {
        box.textContent = words.slice(0, (i += 5)).join(' ')
        return me.stop || i >= words.length ? end() : ui.later(box, draw)
      }
      box.append(document.getElementById('reply').content.cloneNode(true))
      box.querySelector('[data-n]').textContent = 'Answer ' + window.asked.length + '.'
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
  dialog: () => { const d = add('div', document.body); d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.textContent = 'Sign in to keep chatting' },
})
</script>""" % SITE_JS

# `?signed` in the address signs in, for good: the page then has the box ChatGPT gives an account.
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
}
const box = document.querySelector('textarea, #prompt-textarea'), send = document.querySelector('[data-composer-submit]'), log = document.getElementById('log')
box.addEventListener('input', () => (send.disabled = !box.value))
const add = (role) => { const li = log.appendChild(document.createElement('li')); li.dataset.messageRole = role; return li }
serve({
  home: '/', chat: '/uc/0123',
  press: (fn) => send.addEventListener('click', fn),
  read: () => box.value, clear: () => { box.value = ''; send.disabled = true },
  user: (q) => (add('user').textContent = q),
  answer: () => { const d = document.createElement('div'); d.setAttribute('data-assistant-markdown-root', ''); return add('assistant').appendChild(d) },
  busy: (b) => send.toggleAttribute('data-stop-generating', b),
  later: (el, fn) => { const o = new ResizeObserver(() => { o.disconnect(); fn() }); o.observe(log) },
  dialog: () => {},
})
</script>""" % SITE_JS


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


def poll(fn, secs, page):
    end = time.time() + secs
    while time.time() < end:
        if fn():
            return True
        page.wait_for_timeout(100)
    return bool(fn())


PORT = serve_sites()
with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        '', channel='chromium', headless=True, locale='en-US', service_workers='block', viewport={'width': 1280, 'height': 860},
        args=[f'--disable-extensions-except={EXT}', f'--load-extension={EXT}', '--ignore-certificate-errors',
              f'--host-resolver-rules=MAP gemini.google.com:443 127.0.0.1:{PORT}, MAP chatgpt.com:443 127.0.0.1:{PORT}'])
    ctx.add_init_script(HIDDEN)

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
    page.on('dialog', lambda d: d.accept())
    page.goto(f'{APP}/#/t/ask-ai')
    page.wait_for_selector('.ai-chat:not(.hidden) .ai-input', timeout=30000)
    check('first open: the chat is there at once, answered by ChatGPT, outside any history',
          not page.locator('.ai-setup').is_visible() and page.locator('.ai-provider').inner_text().strip() == 'ChatGPT'
          and 'temporary chat that stays out of your history' in page.locator('.ai-foot').inner_text(), page.locator('.ai-foot').inner_text())
    page.locator('.ai-provider').click()
    page.wait_for_selector('.ai-setup:not(.hidden) .ai-site', timeout=5000)
    check('setup: the account is not used unless asked for', not page.locator('.ai-own').is_checked())
    says = {b['site']: b['text'] for b in page.locator('.ai-site').evaluate_all(
        '(bs) => bs.map((b) => ({ site: b.dataset.site, text: b.lastElementChild.textContent }))')}
    check('setup: Gemini and ChatGPT answer here with the extension, the others by copy and paste',
          says.get('Gemini') == 'Answers here' and says.get('ChatGPT') == 'Answers here' and says.get('Claude') == 'Copy and paste', str(says))
    page.locator('.ai-site[data-site=Gemini]').click()
    page.wait_for_selector('.ai-chat:not(.hidden) .ai-input', timeout=5000)

    def sites(host):
        return [q for q in ctx.pages if host in q.url and q is not own]

    def ask(text, answers):
        page.fill('.ai-input', text)
        page.press('.ai-input', 'Enter')
        poll(lambda: page.locator('.ai-panel.ai-busy').count() == 0 and (page.locator('.ai-assistant').count() >= answers or page.locator('.ai-error').count()), 25, page)

    ask('What is here?', 1)
    first = page.locator('.ai-assistant').last
    err = page.locator('.ai-error').all_inner_texts()
    check('gemini: the reply of a hidden tab comes into the panel', 'Answer 1.' in first.inner_text() if first.count() else False, str(err))
    check('gemini: its code block is a command to run, without the block header',
          page.locator('.ai-assistant .ai-cmd textarea').last.input_value() == 'Get-Date\n$env:COMPUTERNAME', str(err))
    check('gemini: bold, link and list survive', first.locator('b, strong').count() == 1 and 'a link (https://example.com/x)' in first.inner_text()
          and '• one\n• two' in first.inner_text(), first.inner_text())
    chat = sites('gemini.google.com')
    asked = chat[0].evaluate('asked') if chat else []
    check('gemini: one tab of its own, asked once, with the page and the question',
          len(chat) == 1 and len(asked) == 1 and asked[0].rstrip().endswith('What is here?') and 'assistant built into urletc' in asked[0], str((len(chat), [a[:80] for a in asked])))
    check('gemini: the tab opens behind urletc', page.evaluate('document.visibilityState') == 'visible' and '#urletc' not in chat[0].url, chat[0].url)

    ask('And now?', 2)
    asked = chat[0].evaluate('asked')
    check('gemini: a second question continues the same chat, with only what is new',
          len(sites('gemini.google.com')) == 1 and len(asked) == 2 and asked[1].strip().endswith('And now?') and 'assistant built into urletc' not in asked[1], str([a[:120] for a in asked[1:]]))

    page.fill('.ai-input', 'long-story')
    page.press('.ai-input', 'Enter')
    streamed = poll(lambda: 'word20' in page.locator('.ai-assistant').last.inner_text(), 15, page)
    page.locator('.ai-send').click()
    check('gemini: a long reply streams in, and Stop ends it there and here',
          streamed and poll(lambda: page.locator('.ai-panel.ai-busy').count() == 0, 5, page) and '(stopped)' in page.locator('.ai-assistant').last.inner_text()
          and poll(lambda: chat[0].evaluate("document.querySelector('mat-icon').getAttribute('fonticon')") == 'arrow_upward', 5, page))

    ask('needs-sign-in please', 9)
    check('gemini: a box asking to sign in is reported, with a way to that tab',
          page.locator('.ai-error', has_text='signing in').count() == 1 and page.locator('.ai-error button', has_text='Show Gemini').count() == 1,
          str(page.locator('.ai-error').all_inner_texts()))
    page.locator('.ai-error button', has_text='Show Gemini').click()
    check('gemini: Show Gemini brings that tab forward and leaves Ask again in place',
          len(sites('gemini.google.com')) == 1 and page.locator('.ai-error button', has_text='Ask again').count() == 1)
    page.bring_to_front()
    chat[0].evaluate("sessionStorage.signed = '1'; document.querySelector('[role=dialog]').remove()")
    before = page.locator('.ai-assistant').count()
    page.locator('.ai-error button', has_text='Ask again').click()
    check('gemini: Ask again sends the same question once that is done',
          poll(lambda: page.locator('.ai-assistant').count() > before and page.locator('.ai-panel.ai-busy').count() == 0, 20, page)
          and chat[0].evaluate('asked').pop().strip().endswith('needs-sign-in please'), str(page.locator('.ai-error').all_inner_texts()))

    chat[0].close()
    ask('Still there?', before + 2)
    chat = sites('gemini.google.com')
    asked = chat[0].evaluate('asked') if chat else ['']
    check('gemini: with its tab closed, a new chat is told the conversation so far',
          len(chat) == 1 and len(asked) == 1 and 'And now?' in asked[0] and 'Answer 2.' in asked[0] and asked[0].rstrip().endswith('Still there?'), str([a[-200:] for a in asked]))

    # The person moves that tab to another conversation: it is not typed into.
    chat[0].evaluate("document.getElementById('log').replaceChildren(); history.pushState({}, '', '/app/ffffffffffffffff')")
    ask('Same chat?', before + 3)
    check('gemini: a tab showing another conversation is not typed into; a new chat starts',
          len(sites('gemini.google.com')) == 1 and chat[0].evaluate('location.pathname') == '/app/0123456789abcdef' and chat[0].evaluate('asked.length') == 1,
          str((chat[0].url, chat[0].evaluate('asked.length'))))
    check("the person's own Gemini tab was never touched", own.evaluate("asked.length === 0 && !sessionStorage['urletc-tab'] && document.querySelector('.ql-editor').innerText.trim() === ''"))

    # New chat at the site's start page: only the address's fragment changes.
    chat[0].evaluate("history.pushState({}, '', '/app')")
    page.locator('.ai-panel button[aria-label="New chat"]').click()
    ask('From the top', 1)
    check('gemini: New chat starts one there too', chat[0].evaluate('asked.length') == 1 and page.locator('.ai-assistant').count() == 1 and 'Answer 1.' in page.locator('.ai-assistant').last.inner_text(),
          str(page.locator('.ai-error').all_inner_texts()))

    page.locator('.ai-provider').click()
    page.locator('.ai-site[data-site=ChatGPT]').click()
    n = page.locator('.ai-assistant').count()
    ask('Over here now', n + 1)
    gpt = sites('chatgpt.com')
    asked = gpt[0].evaluate('asked') if gpt else ['']
    check('chatgpt: the reply of a hidden tab comes into the panel, code included',
          page.locator('.ai-assistant .ai-cmd textarea').last.input_value() == 'uname -a' and 'bash' not in page.locator('.ai-assistant .ai-prose').last.inner_text(),
          str(page.locator('.ai-error').all_inner_texts()))
    check('chatgpt: another site is told the conversation so far', len(asked) == 1 and 'From the top' in asked[0] and asked[0].rstrip().endswith('Over here now'), str([a[-200:] for a in asked]))

    ask('slow-page', n + 2)
    check('chatgpt: a page slow to take the question is asked once, and its reply still arrives',
          gpt[0].evaluate('asked.length') == 2 and 'Answer 2.' in page.locator('.ai-assistant').last.inner_text(),
          str((gpt[0].evaluate('asked.length'), page.locator('.ai-error').all_inner_texts())))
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
    ask('Go on', n + 2)
    check('chatgpt: and the next question goes on in that chat', gpt[0].evaluate('asked.length') == 2, str(page.locator('.ai-error').all_inner_texts()))
    page.locator('.ai-provider').click()
    page.locator('.ai-own').check()
    page.locator('.ai-setup-cancel').click()
    check('setup: the account chosen shows under the chat', 'with your account there' in page.locator('.ai-foot').inner_text(), page.locator('.ai-foot').inner_text())
    ask('Keep this one', n + 3)
    own_tab = [q for q in sites('chatgpt.com') if q is not gpt[0]]
    check('chatgpt: with the account chosen, a new chat starts there, told the conversation so far',
          len(own_tab) == 1 and own_tab[0].evaluate("asks.join() === '/' && asked[0].includes('Keep this out')"),
          str(([q.url for q in ctx.pages], page.locator('.ai-error').all_inner_texts())))
    page.locator('.ai-provider').click()
    page.locator('.ai-own').uncheck()

    # Private windows, once the browser's switch for them is on. Turning it on restarts the
    # extension, which cuts off the copy in pages already open.
    with ctx.expect_page() as opened:
        page.locator('.ai-setup button', has_text='Allow private windows').click()
    ext = opened.value
    ext.wait_for_url('chrome://extensions/**')
    check("setup: Allow private windows opens the browser's page for the extension", '?id=' in ext.url, ext.url)
    # An unpacked extension restarts only while Developer mode is on.
    ext.evaluate("""(async () => {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })
      await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: new URLSearchParams(location.search).get('id'), incognitoAccess: true })
    })()""")
    page.wait_for_timeout(1500)
    ext.close()
    page.bring_to_front()
    page.reload()
    page.wait_for_selector('.ai-chat:not(.hidden) .ai-input', timeout=20000)
    poll(lambda: 'private window' in page.locator('.ai-foot').inner_text(), 5, page)
    check('private: the chat says it asks in a private window', 'in a private window without your account' in page.locator('.ai-foot').inner_text(), page.locator('.ai-foot').inner_text())
    before = set(ctx.pages)
    n = page.locator('.ai-assistant').count()
    ask('Between us', n + 1)
    priv = [q for q in ctx.pages if q not in before and 'chatgpt.com' in q.url]
    check('private: the question goes to a window with no account, and its reply comes back',
          len(priv) == 1 and priv[0].evaluate("!localStorage.signed && asked.length === 1") and page.locator('.ai-assistant').count() == n + 1,
          str(([q.url for q in ctx.pages], page.locator('.ai-error').all_inner_texts())))
    check('no page error in urletc', not errors, str(errors[:3]))
    page.close()
    check('private: that window closes with the urletc tab', poll(lambda: all(q.is_closed() for q in priv), 5, own), str([q.url for q in ctx.pages]))
    ctx.close()

    # --- urletc ai ---
    with tempfile.TemporaryDirectory(prefix='urletc-ai-win-', ignore_cleanup_errors=True) as home, socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        cdp = s.getsockname()[1]
        s.close()
        # The browser it is told to start: full Chromium, headless, with the sites mapped as above
        # and a port for this test to look through.
        launcher = os.path.join(home, 'browser')
        rules = ', '.join(f'MAP {h}:443 127.0.0.1:{PORT}' for h in ('gemini.google.com', 'chatgpt.com', 'urletc.vercel.app'))
        with open(launcher, 'w') as f:
            f.write(f'#!/bin/sh\nexec {shlex.quote(p.chromium.executable_path)} --headless=new --no-sandbox --lang=en-US --ignore-certificate-errors '
                    f'--remote-debugging-port={cdp} --host-resolver-rules={shlex.quote(rules)} "$@"\n')
        os.chmod(launcher, 0o755)
        env = {**os.environ, 'URLETC_TERM_HOME': os.path.join(home, 'state'), 'URLETC_BROWSER': launcher}
        agent = [os.environ.get('E2E_NODE', 'node'), os.path.join(REPO, 'scripts', 'urletc.mjs')]
        # A room saved for this computer, and an agent running in another: what `agent --room` does.
        subprocess.run([*agent, 'access', 'on'], env=env, capture_output=True, timeout=60)
        cfg = os.path.join(home, 'state', 'agent.json')
        saved = json.load(open(cfg))
        code = 'a' + os.urandom(4).hex()[:7]
        json.dump({**saved, 'code': 'b' + code[1:]}, open(cfg, 'w'))
        control = socket.socket(socket.AF_UNIX)
        control.bind(os.path.join(home, 'control'))
        control.listen()

        def running_agent():
            while True:
                try:
                    c, _ = control.accept()
                except OSError:
                    return
                with c:
                    c.recv(4096)
                    c.sendall(json.dumps({'code': code}).encode() + b'\n')

        threading.Thread(target=running_agent, daemon=True).start()
        os.makedirs(os.path.join(home, 'state', 'run'), exist_ok=True)
        json.dump({'pipe': os.path.join(home, 'control'), 'token': 'x'}, open(os.path.join(home, 'state', 'run', 'control.json'), 'w'))
        win = subprocess.Popen([*agent, 'ai'], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        b = None
        end = time.time() + 60
        while time.time() < end and not b and win.poll() is None:
            try:
                b = p.chromium.connect_over_cdp(f'http://127.0.0.1:{cdp}')
            except Exception:
                time.sleep(0.3)
        w = b.contexts[0] if b else None
        # Its first tab, opened before the extension was in, gives way to the one with the chat.
        end = time.time() + 40
        while w and time.time() < end and not any('/join/' in q.url for q in w.pages):
            own_wait = w.pages[0] if w.pages else None
            try:
                own_wait.wait_for_timeout(200) if own_wait else time.sleep(0.2)
            except Exception:
                pass
        page = next((q for q in w.pages if '/join/' in q.url), None) if w else None
        up = False
        if page:
            page.set_default_timeout(8000)
            up = poll(lambda: page.locator('.ai-chat:not(.hidden) .ai-foot', has_text='temporary chat').count() == 1, 40, page)
        check('urletc ai: a window opens on the AI chat with the extension in it', up,
              f'{win.poll()} {page.url if page else None} {page.locator("body").inner_text()[:300] if page else ""} {win.stderr.read()[-300:] if win.poll() is not None else ""}')
        if up:
            check("urletc ai: it is in the running agent's room", bool(poll(lambda: page.locator('button.code-chip').inner_text().strip().lower() == code, 15, page)),
                  page.locator('button.code-chip').inner_text())
            args = subprocess.run(['ps', '-ww', '-eo', 'args'], capture_output=True, text=True).stdout
            check('urletc ai: the room code is on no command line', code not in args.lower())
            page.fill('.ai-input', 'What is here?')
            page.press('.ai-input', 'Enter')
            poll(lambda: page.locator('.ai-panel.ai-busy').count() == 0 and page.locator('.ai-assistant').count(), 25, page)
            check('urletc ai: ChatGPT answers there, signed in nowhere',
                  'Answer 1.' in (page.locator('.ai-assistant').last.inner_text() if page.locator('.ai-assistant').count() else ''),
                  str(page.locator('.ai-error').all_inner_texts()))
            again = subprocess.run([*agent, 'ai'], env=env, capture_output=True, text=True, timeout=60)
            check('urletc ai: a second one hands over to the window already open and ends', again.returncode == 0 and win.poll() is None, f'{again.returncode} {again.stderr[-300:]}')
        if b:
            b.new_browser_cdp_session().send('Browser.close')
        try:
            rc = win.wait(20)
        except subprocess.TimeoutExpired:
            win.kill()
            rc = 'still running'
        check('urletc ai: ends when its window closes', rc == 0, f'{rc}')
        control.close()
        none = subprocess.run([*agent, 'ai'], env={**env, 'URLETC_BROWSER': os.path.join(home, 'missing')}, capture_output=True, text=True, timeout=60)
        check('urletc ai: a browser that cannot start is said in one line', none.returncode == 1 and 'did not start' in none.stderr and none.stderr.count('\n') == 1, none.stderr[-300:])

print(f'\n{len(passed)} passed, {len(failed)} failed')
for f in failed:
    print('FAILED', f)
sys.exit(1 if failed else 0)
