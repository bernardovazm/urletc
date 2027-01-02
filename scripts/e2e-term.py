"""E2E: terminal access (ARCHITECTURE 5.8) between urletc and real browser contexts and
command-line clients.

The program is the single file the build serves, downloaded through the Download App card as a
person would. Agents sit in the shell room of a join code of this run: alpha starts in the
background (`start`) from a #/join link, bravo runs in the foreground (`agent --no-tray`) from
the bare code, and a third agent later takes alpha's name. Each has its own state folder
(URLETC_TERM_HOME) and a scratch HOME, so `echo $HOME` in a shell names the computer reached and
the persistence check edits that HOME's ~/.bashrc. The command-line clients get a state folder
of their own, so the agent ids they pin are theirs. Rendezvous goes through the real relays
under this build's namespace (VITE_RENDEZVOUS_NS), which every process is given as URLETC_NS.
--lan is passed where only meeting on this host matters, though it is the default.

Asserted: the card names the room, its commands are ones the program's usage takes, the Linux
file is the served one with the SHA-256 it states, the Windows download copies the room's
#/shell link on the click (Windows, and the Windows section of another system), and it says
it asks before a device in the room uses the program's terminal, and where a password and
turning off when unused are turned on; on an account that can
become root without a password, start asks for the room on a terminal, then "Start anyway?
[y/N]", n exits 4 and y saves allowRoot, and without a terminal it refuses; a fresh agent asks
first, has no password and never turns off on its own; with ask on, Tools > Shells
lists the room's computers with name, OS, code and Asks first; Open in a tab of its own waits,
saying how the device shows on the computer, until `allow` lets it in, `deny` ends it with its
reason, and `run` waits the same way; a device once allowed reattaches without a new question;
with asking off a terminal opens at once with the allow-listed environment; Open gives it
inside the Shells card too, as a device of its own beside the tab, with the list kept above it,
one terminal per computer, and Leave ending the shell there; a reload reattaches
to the same shell, two tabs and a duplicated tab get shells of their own, a failed key exchange
drops only that connection, and Leave returns to the list; `connect` works through a
pseudo-terminal; a fourth device is told the computer is busy, a tab closed without Leave keeps
its shell waiting and a command evicts it; `run` streams stdout and stderr apart, byte for
byte, exits with the command's code and kills what it left running; a link names a computer by
name (pinned on first use, in the browser and the client) or by agent id; a second agent taking
a pinned name is flagged in the list, asked about before Open, and refused by name; `access off`
ends open shells and commands with its reason and drops the computer from the list, `access on`
brings it back; with a password the list shows a lock, the tab asks for it, says Wrong password.
and asks again, connects with the right one and reattaches on a reload, run takes it from
URLETC_TERM_PASSWORD, a new password ends open shells with its reason and turning it off removes
the lock; a rename shows in the list under the same agent id; a room change moves the agent, its
old links reach nothing and the new room lists it; an old link shows the earlier-version
message; #/shell typed or assigned in a console tab is taken; status, start, stop and the
control channel; no host candidates leave with --no-lan; and the audit log holds no code, link
or password.
"""
import base64
import fcntl
import glob
import hashlib
import json
import os
import pty
import random
import re
import select
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import urllib.request
from playwright.sync_api import sync_playwright

BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
AGENT = os.path.join(REPO, 'scripts', 'urletc.mjs')
CONNECT_TIMEOUT = 90  # seconds; third-party relays are slow before they are wrong
EXE_URL = 'https://github.com/bernardovazm/urletc/releases/latest/download/urletc.exe'
RELEASE_URL = 'https://github.com/bernardovazm/urletc/releases/latest'
ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
SHOWN_PASSWORD = re.compile(r'\b[2-9a-hjkmnp-z]{4}-[2-9a-hjkmnp-z]{4}-[2-9a-hjkmnp-z]{4}\b')
OLD_LINK_TEXT = 'This link was made by an earlier version of urletc and no longer works.'
passed, failed = [], []


def check(name, cond, extra=''):
    (passed if cond else failed).append(f'{name}{": " + extra if extra and not cond else ""}')
    print(('PASS' if cond else 'FAIL'), name, extra if not cond else '', flush=True)


def wait_for(fn, timeout, step=0.3):
    deadline = time.time() + timeout
    val = None
    while time.time() < deadline:
        val = fn()
        if val:
            return val
        time.sleep(step)
    return val


def namespace():
    """The rendezvous namespace the served build was made with: e2e.sh exports it, and a
    build made by hand carries it in its session chunk."""
    if os.environ.get('E2E_NS'):
        return os.environ['E2E_NS']
    for f in glob.glob(os.path.join(REPO, 'dist', 'assets', 'session-*.js')):
        m = re.search(r'`urletc-([A-Za-z0-9]+)`', open(f, encoding='utf-8').read())
        if m:
            return m.group(1)
    return ''


def new_code():
    """A join code of this run alone: a fixed one would let a concurrent run, or a stray tab,
    into the rooms under test."""
    return 'e2' + ''.join(random.choice(ALPHABET) for _ in range(8))


NS = namespace()
WORK = tempfile.mkdtemp(prefix='urletc-e2e-')
CODE, CODE2, CODE_R, CODE_I, CODE_F = (new_code() for _ in range(5))
JOIN = f'{BASE}/#/join/{CODE}'
OLD_LINK = f'{BASE}/#/shell/team-room/ana-pc/k7m2p9x4q3w8/a1b2c3d4e5f60718'
BASE_ENV = {
    'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
    'SHELL': '/bin/bash',
    'LANG': 'C.UTF-8',
    'URLETC_ORIGIN': BASE,
    'URLETC_NS': NS,
    # Must not reach the shell.
    'SSH_AUTH_SOCK': '/tmp/e2e-agent.sock',
    'DISPLAY': ':93',
    'FAKE_API_TOKEN': 'tok-must-not-leak',
}


def computer(label):
    """The environment of one agent: a scratch HOME with a prompt the checks wait for, and a
    state folder of its own."""
    home = os.path.join(WORK, f'home-{label}')
    os.makedirs(home)
    open(os.path.join(home, '.bash_profile'), 'w').write("PS1='term$ '\n")
    open(os.path.join(home, '.bashrc'), 'w').write('# scratch rc for the terminal e2e\n')
    return {**BASE_ENV, 'HOME': home, 'URLETC_TERM_HOME': os.path.join(WORK, f'state-{label}')}


ENV_A, ENV_B, ENV_C = computer('a'), computer('b'), computer('c')
# The agent's test override: one idle minute lasts this many seconds.
# A browser named, so the AI chat is answered there whatever this computer has installed; it
# starts only for a question, and none is asked.
ENV_D = {**computer('d'), 'URLETC_TERM_IDLE_SECONDS': '3', 'URLETC_BROWSER': '/bin/false'}
CLIENT = {**BASE_ENV, 'HOME': WORK, 'URLETC_TERM_HOME': os.path.join(WORK, 'client')}
# Process names unique to this run, so a leftover from another run never counts.
TAG = random.randint(10000, 99999)
SLEEPS = [f'sleep {TAG}{i}' for i in range(4)]
procs = []
homes = []  # state folders whose agent the cleanup stops


def cli(*args, env=None, stdin='', timeout=150):
    return subprocess.run(['node', AGENT, *args], cwd=WORK, env=env or CLIENT, input=stdin, capture_output=True, text=True, errors='replace', timeout=timeout)


def cli_bytes(*args, env=None, stdin=b'', timeout=150):
    return subprocess.run(['node', AGENT, *args], cwd=WORK, env=env or CLIENT, input=stdin, capture_output=True, timeout=timeout)


def spawn(*args, env=None, stdin=''):
    """A client in the background, with its link (if any) on standard input; .result() waits."""
    p = subprocess.Popen(['node', AGENT, *args], cwd=WORK, env=env or CLIENT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    procs.append(p)
    p.stdin.write(stdin.encode())
    p.stdin.close()
    out = {'out': [], 'err': []}
    readers = []
    for name, stream in (('out', p.stdout), ('err', p.stderr)):
        def read(name=name, stream=stream):
            for line in iter(stream.readline, b''):
                out[name].append((time.time(), line.decode('utf-8', 'replace')))
        t = threading.Thread(target=read, daemon=True)
        t.start()
        readers.append(t)

    def result(timeout=150):
        try:
            p.wait(timeout)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
        for t in readers:
            t.join(5)
        return p.returncode, out['out'], ''.join(line for _, line in out['err'])
    p.result = result
    p.err = lambda: ''.join(line for _, line in out['err'])
    return p


def info(text):
    """Room, name, terminal access, link and agent id from what status and start print."""
    def field(label, pattern=r'\S+'):
        m = re.search(r'^' + label + r'\s+(' + pattern + r')', text, re.M)
        return m.group(1) if m else ''
    return {'room': field('Room'), 'name': field('Name'), 'access': field('Terminal access', 'on|off'), 'link': field('Link'), 'agent': field('Agent id', '[0-9a-f]{16}')}


def codes(text, line='Devices'):
    """Device codes on status's Devices or Waiting line."""
    m = re.search(r'^' + line + r'\s+(.*)$', text, re.M)
    return sorted(re.findall(r'\b([0-9a-f]{8}) \(', m.group(1))) if m else []


def exit_code(proc, timeout):
    try:
        return proc.wait(timeout)
    except subprocess.TimeoutExpired:
        return None


def pids(pattern):
    out = subprocess.run(['pgrep', '-f', pattern], capture_output=True, text=True).stdout.split()
    return [p for p in out if p.strip()]


def pin_of(code, name):
    """core.pinKey for a name in a code's shell room. It hashes the room id the code derives,
    so the checkout's core computes it rather than a copy of the derivation here."""
    js = "import(process.argv[1]).then(async c => process.stdout.write(await c.pinKey(await c.deriveShellRoom(process.argv[2]), process.argv[3])))"
    core = 'file://' + os.path.join(REPO, 'src', 'p2p', 'term-core.mjs')
    return subprocess.run(['node', '-e', js, core, code, name], capture_output=True, text=True, timeout=30).stdout.strip()


def link(code, agent=''):
    return f'{BASE}/#/shell/{code}' + (f'/{agent}' if agent else '')


class Agent:
    """`agent --no-tray` in the foreground, as a service manager runs it."""

    def __init__(self, env, *args):
        self.env = env
        homes.append(env['URLETC_TERM_HOME'])
        self.proc = subprocess.Popen(['node', AGENT, 'agent', '--no-tray', *args], cwd=WORK, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        procs.append(self.proc)
        self.buf = b''
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        # Reaped as soon as it exits, as a service manager does: `stop` waits until the pid is
        # gone, and an unreaped child stays a zombie that still answers to it.
        threading.Thread(target=self.proc.wait, daemon=True).start()
        if not wait_for(lambda: 'is running as' in self.text() or self.proc.poll() is not None, 60) or self.proc.poll() is not None:
            raise RuntimeError(f'the agent did not start: {self.text()[-800:]}')

    def _read(self):
        for b in iter(lambda: self.proc.stdout.read1(65536), b''):
            with self.lock:
                self.buf += b

    def text(self):
        with self.lock:
            return self.buf.decode('utf-8', 'replace')

    def stop(self, timeout=20):
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        return self.text()


class Console:
    """`connect` on a pseudo-terminal of its own, as in a terminal window."""

    def __init__(self, *args):
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
        self.proc = subprocess.Popen(['node', AGENT, 'connect', *args], cwd=WORK, env=CLIENT, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        procs.append(self.proc)
        os.close(slave)
        self.buf = b''
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        while True:
            try:
                b = os.read(self.master, 65536)
            except OSError:
                return
            if not b:
                return
            with self.lock:
                self.buf += b

    def text(self):
        with self.lock:
            return self.buf.decode('utf-8', 'replace')

    def key(self, b):
        os.write(self.master, b)


def on_terminal(args, env, answers, timeout=90):
    """The program on a pseudo-terminal of its own, as typed in a terminal window: each
    (prompt, answer) in `answers` is typed, with Enter, once the prompt shows. (exit code,
    everything the terminal showed, what it showed after the last answer), or None for the
    code when it did not end."""
    master, slave = pty.openpty()
    proc = subprocess.Popen(['node', AGENT, *args], cwd=WORK, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    procs.append(proc)
    os.close(slave)
    buf, after = b'', None
    todo = list(answers)
    seen = 0
    deadline = time.time() + timeout
    while time.time() < deadline:
        ready = select.select([master], [], [], 0.2)[0]
        if ready:
            try:
                b = os.read(master, 65536)
            except OSError:
                b = b''
            if not b:
                break
            buf += b
        if todo and todo[0][0].encode() in buf[seen:]:
            seen = buf.index(todo[0][0].encode(), seen) + len(todo[0][0])
            os.write(master, todo.pop(0)[1].encode() + b'\n')
            if not todo:
                after = len(buf)
        if not ready and proc.poll() is not None:
            break
    os.close(master)
    text = buf.decode('utf-8', 'replace')
    return exit_code(proc, 10), text, buf[after:].decode('utf-8', 'replace') if after is not None else ''


def watch(pg):
    pg.errors = []
    pg.on('console', lambda m: pg.errors.append(m.text) if m.type == 'error' else None)
    pg.on('pageerror', lambda e: pg.errors.append(str(e)))
    return pg


def app_errors(pg):
    """The page's errors without a public relay refusing its socket (a rate limit, say): the
    app runs on the relays that answer, and one the CSP refused shows in window.__csp."""
    return [e for e in pg.errors if not e.startswith("WebSocket connection to 'wss://")]


# Every clipboard write a page makes, kept for the checks; the write itself goes on.
COPIES = "window.__copied=[];(()=>{const c=navigator.clipboard;if(!c)return;const w=c.writeText.bind(c);c.writeText=t=>{window.__copied.push(String(t));return w(t)}})()"
CSP = "window.__csp=[];document.addEventListener('securitypolicyviolation',e=>window.__csp.push(e.violatedDirective))"


def new_context(browser, platform='', init=''):
    ctx = browser.new_context()
    ctx.grant_permissions(['clipboard-read', 'clipboard-write'], origin=BASE)
    ctx.add_init_script(CSP)
    ctx.add_init_script(COPIES)
    if platform:
        ctx.add_init_script("Object.defineProperty(Navigator.prototype,'platform',{get:()=>'%s'});Object.defineProperty(Navigator.prototype,'userAgentData',{get:()=>undefined})" % platform)
    if init:
        ctx.add_init_script(init)
    # The exe link opens the GitHub release in a tab of its own; nothing is fetched from there.
    ctx.route('https://github.com/**', lambda route: route.abort())
    return ctx


def open_page(browser, url, init=''):
    pg = watch(new_context(browser, init=init).new_page())
    pg.goto(url)
    return pg


def in_room(browser, code, tool, platform=''):
    """A console page in `code`'s room, with tool `tool` opened from #/t/<tool>."""
    pg = watch(new_context(browser, platform=platform).new_page())
    pg.goto(f'{BASE}/#/join/{code}')
    pg.wait_for_selector('.composer', timeout=30000)
    pg.evaluate('t => { location.hash = `#/t/${t}` }', tool)
    card = pg.locator(f'details.card[data-tool="{tool}"]')
    card.wait_for(timeout=30000)
    return pg, card


def safe(fn, default=None):
    """fn(), or `default` while the page is between documents."""
    try:
        return fn()
    except Exception:
        return default


# The view's device keys: IndexedDB 'wt-term', store 'keys', by the id in sessionStorage.
DEVICE_ID = "sessionStorage.getItem('urletc-term-device')"
KEY_EXISTS = """id => new Promise(res => { const r = indexedDB.open('wt-term'); r.onerror = () => res(false)
  r.onsuccess = () => { const db = r.result; const g = db.transaction('keys').objectStore('keys').get(id)
    g.onsuccess = () => { db.close(); res(!!g.result) }; g.onerror = () => { db.close(); res(false) } } })"""
AGE_KEY = """id => new Promise(res => { const r = indexedDB.open('wt-term'); r.onerror = () => res(false)
  r.onsuccess = () => { const db = r.result; const tx = db.transaction('keys', 'readwrite'); const st = tx.objectStore('keys')
    let found = false; const g = st.get(id)
    g.onsuccess = () => { if (g.result) { found = true; st.put({ ...g.result, ts: Date.now() - 25 * 3600e3 }, id) } }
    tx.oncomplete = () => { db.close(); res(found) }; tx.onerror = () => { db.close(); res(false) } } })"""
# The first X25519 deriveBits in a terminal page fails as a small-order point makes it fail.
REFUSE_X25519 = """(() => { if (!location.hash.startsWith('#/shell')) return
  const derive = SubtleCrypto.prototype.deriveBits; let refused = false
  SubtleCrypto.prototype.deriveBits = function (alg, ...rest) {
    if (!refused && alg && alg.name === 'X25519') { refused = true; window.__x25519Refused = true
      return Promise.reject(new DOMException('e2e small-order point', 'OperationError')) }
    return derive.call(this, alg, ...rest) } })()"""


def status(pg):
    try:
        return pg.locator('.term-status').inner_text(timeout=2000)
    except Exception:
        return ''


def note(pg):
    try:
        return pg.locator('.term-note').inner_text(timeout=2000)
    except Exception:
        return ''


def screen(pg):
    try:
        return pg.evaluate("[...document.querySelectorAll('.xterm-rows > div')].map(d => d.textContent).join('\\n')")
    except Exception:
        return ''


def type_in(pg, text):
    pg.locator('.xterm-helper-textarea').focus()
    pg.keyboard.type(text)
    pg.keyboard.press('Enter')


def status_title(pg):
    try:
        return pg.locator('.term-status').get_attribute('title', timeout=2000) or ''
    except Exception:
        return ''


def device(pg, name):
    """This tab's device code once it is connected to `name`, else ''. The bar names the
    computer and the code is on hover, where the person at the computer can compare it."""
    if status(pg) != name:
        return ''
    m = re.fullmatch(r'This device shows there as ([0-9a-f]{8})\.', status_title(pg))
    return m.group(1) if m else ''


def connected(pg, name, timeout=CONNECT_TIMEOUT):
    return wait_for(lambda: device(pg, name) if 'term$' in screen(pg) else '', timeout)


def shell_pid(pg, label):
    type_in(pg, f'echo {label}-$$')
    m = wait_for(lambda: re.search(label + r'-(\d+)', screen(pg)), 15)
    return m.group(1) if m else ''


def shell_home(pg, label):
    type_in(pg, f'echo {label}-$HOME-')
    m = wait_for(lambda: re.search(label + r'-(/\S+)-', screen(pg)), 15)
    return m.group(1) if m else ''


ROW_FLAGS = (('lock', '[role=img][aria-label="Needs a password"]'), ('asks', '.shell-ask'), ('changed', '.shell-changed'))


def rows(card):
    """The Shells list: (name, 'OS · code', flags) for each computer, in its order. flags is the
    set of what the row shows beyond that: lock (needs a password), asks (Asks first) and
    changed (not the computer pinned under that name)."""
    out = []
    for r in card.locator('.shell-row').all():
        try:
            flags = {f for f, sel in ROW_FLAGS if r.locator(sel).count()}
            if 'asks' in flags and r.locator('.shell-ask').inner_text(timeout=2000) != 'Asks first':
                flags.add('asks-text')
            out.append((r.locator('.shell-name').inner_text(timeout=2000), r.locator('span.muted:not(.shell-ask)').first.inner_text(timeout=2000), flags))
        except Exception:
            return None
    return out


def row_flags(card, agent_id):
    """The flags of that computer's row, or None while it is not listed."""
    for _, os_code, flags in rows(card) or []:
        if os_code.endswith(agent_id[:8]):
            return flags
    return None


def row_of(card, agent_id):
    return card.locator('.shell-row', has_text=agent_id[:8])


def open_from(card, agent_id, ctx):
    """Open in a new tab on that computer's row; the tab it opens."""
    with ctx.expect_page(timeout=15000) as tab:
        row_of(card, agent_id).get_by_role('button', name=re.compile(r'^Open .* in a new tab$')).click()
    return watch(tab.value)


def embed_screen(card):
    """The text of the terminal inside the Shells card."""
    try:
        return card.evaluate("c => [...c.querySelectorAll('.term-embed .xterm-rows > div')].map(d => d.textContent).join('\\n')")
    except Exception:
        return ''


# Elements that scroll, other than xterm's own scrollback. FitAddon sized the terminal to its
# padded parent's border-box, so the parent scrolled both ways by a row and a column.
SCROLLERS = """(root) => [root, ...root.querySelectorAll('*')].filter((e) => {
  const s = getComputedStyle(e)
  const y = /auto|scroll/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 1
  const x = /auto|scroll/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 1
  return (x || y) && !e.closest('.xterm')
}).map((e) => `${e.className} ${e.scrollWidth}x${e.scrollHeight} in ${e.clientWidth}x${e.clientHeight}`)"""


def scrollers(root):
    try:
        return root.evaluate(SCROLLERS)
    except Exception as e:
        return [str(e)]


def type_in_card(card, text):
    card.locator('.term-embed .xterm-helper-textarea').focus()
    card.page.keyboard.type(text)
    card.page.keyboard.press('Enter')


def leave(pg):
    """Leave, which reads Back to the list once the session has ended."""
    pg.get_by_role('button', name=re.compile(r'^(Leave|Back to the list)$')).click()


def listed(pg):
    """Whether the page shows a room's list of computers."""
    return safe(lambda: pg.locator('.term-list').count() == 1 and status(pg).startswith('Computers in '), False)


def waiting_as(pg, name):
    """The device code, lowercased, a tab's line names while someone at `name` is asked, or ''."""
    m = re.fullmatch(r'Waiting for someone at ' + re.escape(name) + r' to allow this device\. It shows there as ([0-9A-F]{8})\.', status(pg))
    return m.group(1).lower() if m else ''


def password_asked(pg, name):
    """Whether the tab shows the field for `name`'s password."""
    return safe(lambda: pg.get_by_label(f'Password for {name}').is_visible(), False)


def give_password(pg, value):
    pg.get_by_label(re.compile('^Password for ')).fill(value)
    pg.get_by_role('button', name='Connect').click()


def password_error(pg):
    return safe(lambda: pg.locator('form.term-form [role=alert]').inner_text(timeout=2000), '') or ''


def gone(pattern, timeout=10):
    return bool(wait_for(lambda: not pids(pattern), timeout))


def control_status(env):
    """The agent's status answer on its control channel, {} when it gives none."""
    try:
        return json.loads(control_request(env['URLETC_TERM_HOME'], {'op': 'status'}) or b'{}')
    except (OSError, ValueError):
        return {}


def waiting(env):
    """Device codes the agent is asking about, from its status answer."""
    return sorted(set(re.findall(r'[0-9a-f]{8}', json.dumps(control_status(env).get('waiting') or []))))


def agent_json(env):
    return json.load(open(os.path.join(env['URLETC_TERM_HOME'], 'agent.json')))


def control_request(state, req, token=None):
    """One line to an agent's control socket and the answer, b'' when it closed without one. Asked
    to show it is the process that asks, it takes the word as its name for a moment, as the CLI does."""
    c = json.load(open(os.path.join(state, 'run', 'control.json')))
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(10)
    s.connect(c['pipe'])
    s.sendall((json.dumps({**req, 'token': c['token'] if token is None else token, 'pid': os.getpid()}) + '\n').encode())
    got = b''
    name = None
    try:
        while True:
            while b'\n' not in got:
                b = s.recv(65536)
                if not b:
                    break
                got += b
            line, _, rest = got.partition(b'\n')
            word = json.loads(line).get('prove') if line.startswith(b'{"prove"') and name is None else None
            if not isinstance(word, str):
                break
            name = open('/proc/self/comm').read().strip()
            open('/proc/self/comm', 'w').write(word)
            s.sendall(b'{"proved":true}\n')
            got = rest
    except OSError:
        pass  # closed or reset: no answer
    finally:
        if name is not None:
            open('/proc/self/comm', 'w').write(name)
    s.close()
    return got


printed_d = ''
print(f'> terminal access against {BASE}, namespace {NS or "(release)"}, room {CODE.upper()}', flush=True)
check('setup: the served build has a test namespace', bool(NS), 'run against an e2e.sh build so the agents meet only this run')
secrets = [CODE, CODE2, CODE_R, CODE_I, f'#/shell/{CODE}', f'#/shell/{CODE2}', f'#/shell/{CODE_I}']

try:
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # ---------- the program, downloaded through Download App ----------
        # What a person runs is the single file the build serves, fetched the way the card
        # offers it, so every run below uses that download and not the checkout's script. The
        # card is opened by its former id, which links already out there carry.
        pg = watch(new_context(browser).new_page())
        pg.goto(BASE + '/#/t/term-share')
        card = pg.locator('details.card[data-tool="download"]')
        opened = wait_for(lambda: card.count() == 1, 30)
        check(
            'card: #/t/term-share, the old link, opens Download App at #/t/download',
            bool(opened) and pg.evaluate('location.hash') == '#/t/download' and 'Download App' in card.locator('summary').first.inner_text(),
            f"{pg.evaluate('location.hash')} {card.count()}",
        )
        pg.evaluate('h => { location.hash = h }', f'#/join/{CODE}')
        sentence = f'urletc puts this computer in room {CODE.upper()}, where any device in the room opens its terminal from Tools > Shells.'
        check('card: it follows the device into another room and names that room', bool(wait_for(lambda: sentence in card.inner_text(), 30)), card.inner_text()[:300])
        # Commands behind the card's closed More options have no rendered text, so every
        # command is read as text content.
        cmds = [t.strip() for t in card.locator('pre').all_text_contents()] if wait_for(lambda: card.locator('pre').count() >= 4, 30) else []
        served = urllib.request.urlopen(BASE + '/urletc.mjs', timeout=30).read()
        old = urllib.request.urlopen(BASE + '/urletc-term.mjs', timeout=30)
        check('download: the old /urletc-term.mjs redirects to /urletc.mjs, so saved curl lines keep working', old.geturl() == BASE + '/urletc.mjs' and old.read() == served, old.geturl())
        got = b''
        path = ''
        try:
            with pg.expect_download(timeout=30000) as dl:
                card.locator('a.term-download:not(.term-exe)').click()
            path = os.path.join(WORK, dl.value.suggested_filename)
            dl.value.save_as(path)
            got = open(path, 'rb').read()
        except Exception as e:
            print('download failed:', str(e)[:200])
        check('card: Download saves urletc.mjs, byte for byte the file this origin serves', path.endswith('/urletc.mjs') and got == served and len(got) > 100_000, f'{path} {len(got)} vs {len(served)}')
        sha = (card.locator('.term-sha').text_content() or '').strip() if card.locator('.term-sha').count() else ''
        check("card: the SHA-256 it shows is the served file's", sha == hashlib.sha256(served).hexdigest(), sha)
        check('card: the terminal alternative fetches that same URL', f'curl -fsSLO {BASE}/urletc.mjs' in cmds, str(cmds[:3]))
        check('card: the command it gives runs the program in this room', f'node urletc.mjs --room {CODE}' in cmds, str(cmds))
        text = card.inner_text()
        check('card: on Linux it says the program joins this room and where it is then', 'Run it. It joins this room, shows an icon in the panel and adds itself to the applications menu.' in text, text[:400])
        check(
            "card: the warning line says what terminal access gives the room, and who allows it",
            "Anyone in this room can ask to use that computer's terminal, and on Windows its mouse and keyboard; someone there allows each use unless asking was turned off." in text,
            text[-300:],
        )
        check(
            'card: on Linux it says it asks before a device uses it, and that its commands turn on a password or turning off',
            "Before a device in this room uses its terminal, it asks you on screen. Its icon's menu, or the commands under More options, can also require a password or turn it off when unused." in text,
            text[:600],
        )
        check('card: on Linux it asks for nothing else and offers no Windows program', not card.locator('.term-elsewhere').count() and not card.locator('a.term-exe').count())
        check('card: it renders under the production CSP with no error', not pg.evaluate('window.__csp') and not app_errors(pg), str(pg.evaluate('window.__csp'))[:120] + ' ' + str(app_errors(pg)[:2])[:200])
        pg.context.close()
        if path and got == served:
            AGENT = path
        usage = cli('--help', timeout=30)
        help_text = usage.stdout + usage.stderr
        check('download: it runs on its own, outside any checkout, and names the commit it was built from', AGENT == path and re.search(r'built from https://github\.com/\S+/commit/[0-9a-f]{7,}', help_text) is not None, help_text[-200:])
        # The words of the usage lines (`node urletc.mjs …`), so `access on|off` gives on and off.
        usage_lines = [line for line in help_text.splitlines() if re.match(r'^(usage: )?\s*node urletc\.mjs ', line)]
        words = {w for line in usage_lines for w in re.split(r'[\s|\[\]]+', line.split('urletc.mjs', 1)[1]) if re.fullmatch(r'[a-z][a-z-]*', w)}
        flags = set(re.findall(r'--[a-z][a-z-]*', help_text))
        shown_cmds = [c.split()[2:] for c in cmds if c.startswith('node urletc.mjs')]
        bad = [
            w
            for c in shown_cmds
            for i, w in enumerate(c)
            if (i == 0 and not w.startswith('-') and w not in words) or (i == 1 and c[0] in ('access', 'ask', 'ai', 'password') and w not in words) or (w.startswith('--') and len(w) > 2 and w not in flags)
        ]
        check(
            'card: the room command and status, ask on, allow, password on, idle, access off, open, ai off, stop, connect and run are all shown',
            ['--room', CODE] in shown_cmds
            and {c[0] for c in shown_cmds if c} >= {'status', 'allow', 'ask', 'password', 'idle', 'access', 'stop', 'connect', 'run', 'open', 'ai'}
            and all(c in shown_cmds for c in (['access', 'off'], ['ask', 'on'], ['password', 'on'])),
            str(cmds),
        )
        check(
            'card: every subcommand and flag it shows is one the program accepts',
            bool(shown_cmds) and words >= {'start', 'agent', 'status', 'stop', 'access', 'ask', 'password', 'idle', 'name', 'allow', 'deny', 'on', 'off', 'new', 'show', 'room', 'connect', 'run'} and not bad,
            f'{bad} {sorted(words)}',
        )

        # Windows gets the exe first, from the latest release, and its link also copies the
        # room's #/shell link, which a fresh install reads from the clipboard; another system
        # is told where the steps belong and gets both ways.
        def card_as(platform):
            pg, card = in_room(browser, CODE, 'download', platform)
            wait_for(lambda: card.locator('pre').count() >= 4 and CODE.upper() in card.inner_text(), 20)
            out = {
                'cmds': [t.strip() for t in card.locator('pre').all_text_contents()],
                'note': card.locator('.term-elsewhere').all_inner_texts(),
                'heads': card.locator('.term-for').all_text_contents(),
                'exe': card.locator('a.term-exe').get_attribute('href') if card.locator('a.term-exe').count() == 1 else None,
                'exe_first': card.locator('a.term-download').first.get_attribute('href') if card.locator('a.term-download').count() else None,
                'mjs': card.locator(f'a.term-download[href="{BASE}/urletc.mjs"]').count(),
                'release': card.locator('a', has_text='SHA-256 and commit').get_attribute('href') if card.locator('a', has_text='SHA-256 and commit').count() == 1 else None,
                'text': card.inner_text(),
            }
            before = pg.evaluate('window.__copied.length')
            card.locator('a.term-exe').click()
            out['copied'] = wait_for(lambda: safe(lambda: pg.evaluate('n => window.__copied.slice(n)', before)), 10) or []
            said = lambda: safe(lambda: card.locator('.term-step[role=status]').inner_text(timeout=2000), '') or ''
            wait_for(lambda: 'Copied' in said(), 10)
            out['said'] = said()
            pg.context.close()
            return out
        win = card_as('Win32')
        check('card: on Windows the first download is the exe from the latest release', win['exe'] == EXE_URL and win['exe_first'] == EXE_URL and not win['note'], str(win['exe']))
        check('card: and it names its size and where its SHA-256 and commit are', 'Windows 10 or 11 · 102 MB · SHA-256 and commit' in win['text'] and win['release'] == RELEASE_URL, f"{win['text'][:300]} {win['release']}")
        check('card: and it says the exe joins this room and where its icon goes', 'Open it. It joins this room and sits in the notification area.' in win['text'], win['text'][:400])
        check('card: and it names the SmartScreen prompt and the buttons that get past it', all(w in win['text'] for w in ('Windows protected your PC', 'More info', 'Run anyway')), win['text'][:300])
        check(
            "card: and that it asks before a device uses it, and its icon's menu turns on a password or turning off",
            "Before a device in this room uses its terminal, mouse and keyboard, it asks you on screen. Its icon's menu can also require a password or turn it off when unused." in win['text'],
            win['text'][:600],
        )
        check(
            "card: the exe link copies this room's #/shell link on the click, and says so",
            win['copied'] == [f'{BASE}/#/shell/{CODE}'] and "Copied this room's link. urletc reads it when it first starts." == win['said'],
            f"{win['copied']} {win['said']!r}",
        )
        check(
            'card: the prompt-free way downloads the same exe with curl.exe and runs it in this room',
            f'curl.exe -fsSLo urletc.exe {EXE_URL}' in win['cmds'] and f'.\\urletc.exe --room {CODE}' in win['cmds'],
            str(win['cmds']),
        )
        check('card: the Node way on Windows fetches with curl.exe, which PowerShell does not alias', f'curl.exe -fsSLO {BASE}/urletc.mjs' in win['cmds'] and win['mjs'] == 1 and not any(c.startswith('curl -') for c in win['cmds']), str(win['cmds']))
        mac = card_as('MacIntel')
        check('card: a device that is neither is told to get the program on the computer to reach', len(mac['note']) == 1 and 'neither Windows nor Linux' in mac['note'][0], str(mac['note']))
        check('card: and it shows both ways, the exe and the single file, under their systems', mac['exe'] == EXE_URL and mac['mjs'] == 1 and {'Windows', 'Linux, or Node.js'} <= set(mac['heads']), f"{mac['exe']} {mac['mjs']} {mac['heads']}")
        check("card: there the Windows section's exe link copies the room's link too", mac['copied'] == [f'{BASE}/#/shell/{CODE}'], str(mac['copied']))

        # ---------- refusal and the questions, before anything starts ----------
        groups = subprocess.run(['id', '-Gn'], capture_output=True, text=True).stdout.split()
        root_equiv = os.getuid() == 0 or subprocess.run(['sudo', '-n', 'true'], capture_output=True).returncode == 0 or any(g in groups for g in ('docker', 'lxd', 'incus', 'libvirt', 'disk'))
        asked = {**ENV_A, 'URLETC_TERM_HOME': os.path.join(WORK, 'asked')}
        homes.append(asked['URLETC_TERM_HOME'])
        asked_json = os.path.join(asked['URLETC_TERM_HOME'], 'agent.json')
        r = cli('start', env=asked, timeout=60)
        check('start: with no room saved and no terminal it exits 2 naming --room', r.returncode == 2 and r.stderr.strip() == 'No room: node urletc.mjs --room <code>', (r.stdout + r.stderr)[-300:])
        code, shown, _ = on_terminal(['start'], asked, [('Room link or code: ', '')])
        check('start: on a terminal it asks for the room, and an empty answer exits 2', code == 2 and 'Room link or code: ' in shown and cli('status', env=asked).returncode == 3, f'{code} {shown[-300:]!r}')
        if root_equiv:
            r = cli('agent', '--no-tray', '--room', CODE_R, env=asked, timeout=60)
            check('root: on a root-equivalent account the agent does not start without --allow-root', r.returncode == 1 and 'did not start' in r.stderr and '--allow-root' in r.stderr, (r.stdout + r.stderr)[-300:])
            code, shown, after = on_terminal(['start'], asked, [('Room link or code: ', f'{BASE}/#/join/{CODE_R.upper()}'), ('Start anyway? [y/N] ', 'n')])
            check(
                'root: on a terminal start takes the room link, then explains and asks "Start anyway? [y/N]"',
                'anyone in the room this computer joins could take over this whole computer, not just this account.' in shown and 'Start anyway? [y/N] ' in shown and 'did not start' not in shown,
                shown[-400:],
            )
            check(
                'root: n ends start with exit 4, nothing printed after the answer, no agent, the room saved and no allowRoot',
                code == 4 and after.strip() == 'n' and cli('status', env=asked).returncode == 3 and json.load(open(asked_json)).get('code') == CODE_R and json.load(open(asked_json))['allowRoot'] is False,
                f'{code} {after!r}',
            )
            r = cli('start', env=asked, timeout=60)
            check(
                'root: without a terminal start refuses, naming --allow-root, and starts nothing',
                r.returncode == 1 and 'did not start' in r.stderr and '--allow-root' in r.stderr and cli('status', env=asked).returncode == 3,
                (r.stdout + r.stderr)[-300:],
            )
            code, shown, after = on_terminal(['start'], asked, [('Start anyway? [y/N] ', 'y')])
            check(
                'root: y saves allowRoot and starts the agent in the saved room, which start prints',
                code == 0 and info(after)['room'] == CODE_R.upper() and cli('status', env=asked).returncode == 0 and json.load(open(asked_json))['allowRoot'] is True,
                f'{code} {after[-400:]!r}',
            )
            cli('stop', env=asked)
            code, shown, _ = on_terminal(['start'], asked, [])
            check('root: a later start does not ask again', code == 0 and 'Start anyway?' not in shown and info(shown)['link'], f'{code} {shown[-300:]!r}')
            cli('stop', env=asked)
        else:
            print('SKIP root: this account cannot become root without a password')

        # ---------- the agents ----------
        homes.append(ENV_A['URLETC_TERM_HOME'])
        r = cli('start', '--room', JOIN, '--name', 'alpha-pc', '--lan', '--allow-root', env=ENV_A)
        va = info(r.stdout)
        id_a = va['agent']
        check(
            'start: --room with a #/join link starts the agent in that room and prints room, name, access, link and agent id',
            r.returncode == 0 and va['room'] == CODE.upper() and va['name'] == 'alpha-pc' and va['access'] == 'on' and va['link'] == link(CODE, id_a) and 'none connected' in r.stdout,
            r.stdout + r.stderr,
        )
        check('start: and says where the room opens it', 'Open it from any device in that room with Tools > Shells.' in r.stdout, r.stdout[-300:])
        saved = json.load(open(os.path.join(ENV_A['URLETC_TERM_HOME'], 'agent.json')))
        log_a = os.path.join(ENV_A['URLETC_TERM_HOME'], 'agent.log')
        check(
            'start: its room and options are saved and its log is private',
            saved.get('code') == CODE and saved['name'] == 'alpha-pc' and saved.get('noLan') is False and saved['allowRoot'] is True and saved['access'] is True and oct(os.stat(log_a).st_mode & 0o777) == '0o600',
            str({k: saved.get(k) for k in ('code', 'name', 'noLan', 'allowRoot', 'access')}),
        )
        r = cli('start', env=ENV_A)
        check('start: a second start finds it running and prints its status', r.returncode == 0 and info(r.stdout)['agent'] == id_a and info(r.stdout)['room'] == CODE.upper(), r.stdout + r.stderr)
        b = Agent(ENV_B, '--room', CODE.upper(), '--name', 'bravo-pc', '--lan', '--allow-root')
        st = cli('status', env=ENV_B)
        vb = info(st.stdout)
        id_b = vb['agent']
        user = subprocess.run(['id', '-un'], capture_output=True, text=True).stdout.strip()
        check(
            'status: room from a bare code, name, terminal access on, link by agent id, and nobody connected',
            st.returncode == 0 and vb['room'] == CODE.upper() and vb['name'] == 'bravo-pc' and vb['access'] == 'on' and vb['link'] == link(CODE, id_b) and id_b != id_a
            and 'none connected' in st.stdout and f"anyone in this room can ask to use this computer's terminal as {user}." in st.stdout,
            st.stdout + st.stderr,
        )
        check('agent: its --room applies to that run only', 'code' not in json.load(open(os.path.join(ENV_B['URLETC_TERM_HOME'], 'agent.json'))))
        ans = control_status(ENV_B)
        check(
            'options: by default it asks first, has no password and never turns off on its own',
            ans.get('ask') is True and ans.get('password') is None and ans.get('idle') == 0 and not ans.get('waiting'),
            str(ans)[:300],
        )
        ons = [cli('ask', 'on', env=env) for env in (ENV_A, ENV_B)]
        check(
            'ask on: it is on on both computers, in status and saved',
            all(r.returncode == 0 for r in ons) and all(control_status(env).get('ask') is True and agent_json(env).get('ask') is True for env in (ENV_A, ENV_B)),
            ' | '.join((r.stdout + r.stderr)[-200:] for r in ons),
        )

        # A setting saved by a running agent used to turn --no-lan on for its next start.
        check('ask on: saving it leaves local addresses shared', agent_json(ENV_A).get('noLan') is False, str(agent_json(ENV_A).get('noLan')))

        # ---------- Tools > Shells, and a terminal in a tab ----------
        d1, shells = in_room(browser, CODE, 'shells')
        both = wait_for(lambda: (lambda x: x if x and len(x) == 2 else None)(rows(shells)), CONNECT_TIMEOUT)
        check(
            'shells: Tools > Shells lists the computers in the room by name, with OS, code and Asks first',
            both == [('alpha-pc', f'Linux · {id_a[:8]}', {'asks'}), ('bravo-pc', f'Linux · {id_b[:8]}', {'asks'})] and f'Computers in {CODE.upper()}' in shells.inner_text(),
            f'{both} | {safe(lambda: shells.inner_text())[:300]}',
        )
        check(
            'shells: the Download App link sits in the card, hidden while computers are listed',
            shells.locator('.shell-get a[href="/#/t/download"]').count() == 1 and not shells.locator('.shell-get').is_visible(),
            safe(lambda: shells.locator('.shell-get').get_attribute('class')),
        )
        shells.get_by_role('button', name='Copy link to bravo-pc').click()
        check("shells: Copy link copies that computer's link by agent id", bool(wait_for(lambda: link(CODE, id_b) in d1.evaluate('window.__copied'), 10)), str(d1.evaluate('window.__copied')))
        t1 = open_from(shells, id_a, d1.context)
        code1 = wait_for(lambda: waiting_as(t1, 'alpha-pc'), CONNECT_TIMEOUT)
        # At once, as a click meant for something else would come.
        early = cli('allow', code1, env=ENV_A) if code1 else None
        check('ask: Open on a computer that asks first says who has to allow it and how this device shows there', bool(code1), f'{status(t1)} | {note(t1)}')
        check('ask: the agent lists that device as waiting', bool(code1) and bool(wait_for(lambda: waiting(ENV_A) == [code1], 15)), str(control_status(ENV_A).get('waiting')))
        check('ask: a yes sooner than 3 seconds after the question is refused, and the question stays',
              bool(early) and early.returncode != 0 and 'Too soon' in early.stdout + early.stderr and waiting(ENV_A) == [code1], early and f'{early.returncode} {early.stdout}{early.stderr}')
        # Kept, it would run the moment the yes came, before anyone there saw it.
        type_in(t1, 'echo EARLY-$((2*3))')
        # As the tab shows it, in capitals, once the question has been there 3 s (ALLOW_AFTER_MS).
        time.sleep(3)
        r = cli('allow', code1.upper(), env=ENV_A)
        check(
            'ask: allow, given the code as the tab shows it, lets the device in and the tab gets its terminal',
            r.returncode == 0 and connected(t1, 'alpha-pc') == code1 and not waiting(ENV_A),
            f'{r.returncode} {r.stdout}{r.stderr} | {status(t1)} | {note(t1)}',
        )
        check('browser: Open gives a terminal in a tab of its own, which names this device', bool(code1) and device(t1, 'alpha-pc') == code1, f'{status(t1)} | {note(t1)}')
        check('browser: the address bar keeps only #/shell', t1.evaluate('location.hash') == '#/shell', t1.evaluate('location.hash'))
        type_in(t1, 'echo SUM-$((6*7))')
        check('browser: typed input runs and its output comes back', bool(wait_for(lambda: 'SUM-42' in screen(t1), 15)), screen(t1)[-300:])
        check('ask: what was typed while the question was open never ran', 'EARLY-6' not in screen(t1), screen(t1)[-300:])
        type_in(t1, 'printf "[%s|%s|%s|%s|%s]\\n" "$SSH_AUTH_SOCK" "$DISPLAY" "$FAKE_API_TOKEN" "$TERM" "$PWD"')
        check('browser: the shell starts at home, with no ssh-agent, display or token variables', bool(wait_for(lambda: f"[|||xterm-256color|{ENV_A['HOME']}]" in screen(t1), 10)), screen(t1)[-300:])
        check(
            'browser: xterm renders under the production CSP with no violation or error',
            t1.evaluate('window.__csp.length') == 0 and not app_errors(t1) and 'monospace' in t1.evaluate("getComputedStyle(document.querySelector('.xterm-rows')).fontFamily"),
            f'{t1.evaluate("window.__csp")} {app_errors(t1)[:3]}',
        )
        pid_a = shell_pid(t1, 'PIDA')
        t1.reload()
        back = wait_for(lambda: device(t1, 'alpha-pc') == code1 and 'SUM-42' in screen(t1), CONNECT_TIMEOUT)
        check('reload: the same device reconnects and the shell output is replayed', bool(back), f'{status(t1)} | {screen(t1)[-200:]}')
        pid_b = shell_pid(t1, 'PIDB')
        check('reload: it is the same shell', bool(pid_a) and pid_a == pid_b, f'{pid_a} {pid_b}')
        check('ask: a device already allowed reattaches without a new question', bool(back) and not waiting(ENV_A), str(control_status(ENV_A).get('waiting')))
        # After the reload checks, which look for earlier output in what is replayed.
        type_in(t1, 'seq 1 300')
        wait_for(lambda: re.search(r'^300$', screen(t1), re.M), 15)
        check('browser: the terminal fits the page, so nothing scrolls but its own scrollback', scrollers(t1.locator('.term-view')) == [], str(scrollers(t1.locator('.term-view'))))
        # Typed in a device's own shell, a yes or asking turned off would be that device letting
        # in whom it likes: the command shows the agent its pid, which belongs to that shell.
        here = f"URLETC_TERM_HOME={shlex.quote(ENV_A['URLETC_TERM_HOME'])} node {shlex.quote(AGENT)}"
        mine = spawn('run', '-', '--lan', '--', 'echo MINE', stdin=link(CODE, id_a) + '\n')
        code_m = wait_for(lambda: (lambda w: w[0] if len(w) == 1 else '')(waiting(ENV_A)), CONNECT_TIMEOUT)
        time.sleep(3)
        type_in(t1, f'{here} allow {code_m} terminal; echo "ALLOW-RC-$?"; {here} ask off; echo "ASKOFF-RC-$?"')
        said = wait_for(lambda: (lambda t: t if re.search(r'ASKOFF-RC-\d', t) else '')(screen(t1)), 30) or screen(t1)
        check(
            "ask: allow and ask off typed in a device's shell are refused, and the question stays",
            bool(code_m) and 'ALLOW-RC-1' in said and 'ASKOFF-RC-1' in said and said.count('Not from a shell') == 2 and waiting(ENV_A) == [code_m] and control_status(ENV_A).get('ask') is True,
            f'{code_m} {said[-600:]!r} | {waiting(ENV_A)} {control_status(ENV_A).get("ask")}',
        )
        r = cli('allow', code_m, env=ENV_A) if code_m else None
        rc, out, err = mine.result(60)
        check('ask: the same allow from a terminal of that computer lets it in', bool(r) and r.returncode == 0 and rc == 0 and ''.join(line for _, line in out).strip() == 'MINE', f'{r and r.stdout + r.stderr} {rc} {out} {err[-300:]}')

        # ---------- deny, a command that waits, and asking turned off ----------
        td = open_from(shells, id_b, d1.context)
        code_d = wait_for(lambda: waiting_as(td, 'bravo-pc'), CONNECT_TIMEOUT)
        r = cli('deny', code_d, env=ENV_B) if code_d else None
        check(
            'ask: deny ends that tab, which shows the reason as the agent gives it',
            bool(code_d) and r.returncode == 0 and bool(wait_for(lambda: status(td) == 'Ended' and note(td) == 'Someone at that computer said no.', 20)),
            f'{code_d} {r and (r.stdout + r.stderr)} | {status(td)} | {note(td)}',
        )
        td.close()
        ask_run = spawn('run', '-', '--lan', '--', 'echo ALLOWED', stdin=link(CODE, id_b) + '\n')
        code_r = wait_for(lambda: (lambda w: w[0] if len(w) == 1 else '')(waiting(ENV_B)), CONNECT_TIMEOUT)
        check(
            'ask: run waits, saying on stderr who has to allow it and how this device shows there',
            bool(code_r) and bool(wait_for(lambda: code_r in ask_run.err().lower() and 'bravo-pc' in ask_run.err(), 10)),
            f'{code_r} {ask_run.err()[-300:]!r}',
        )
        time.sleep(3)
        r = cli('allow', code_r, env=ENV_B) if code_r else None
        rc, out, err = ask_run.result(60)
        check('ask: once allowed the command runs and run exits 0', bool(r) and r.returncode == 0 and rc == 0 and ''.join(line for _, line in out).strip() == 'ALLOWED', f'{rc} {out} {err[-300:]}')
        # Each run is a device of its own. Three questions in a row not allowed, the first because
        # its device left before the answer, and the agent stops putting them on that person's
        # screen for a while.
        for i in range(3):
            q_run = spawn('run', '-', '--lan', '--', 'echo NO', stdin=link(CODE, id_b) + '\n')
            code_q = wait_for(lambda: (lambda w: w[0] if len(w) == 1 else '')(waiting(ENV_B)), CONNECT_TIMEOUT)
            if i == 0:
                q_run.kill()
                closed = wait_for(lambda: not waiting(ENV_B), CONNECT_TIMEOUT)
                check('ask: a question goes when its device leaves', bool(code_q) and bool(closed), str(waiting(ENV_B)))
                continue
            if code_q:
                cli('deny', code_q, env=ENV_B)
            q_run.result(60)
        q_run = spawn('run', '-', '--lan', '--', 'echo NO', stdin=link(CODE, id_b) + '\n')
        asked = wait_for(lambda: waiting(ENV_B) or q_run.poll() is not None, CONNECT_TIMEOUT)
        rc, out, err = q_run.result(60)
        check('ask: after three refusals in a row the next device is refused without a question', bool(asked) and rc != 0 and not out and not waiting(ENV_B), f'{rc} {out} {err[-300:]}')
        offs = [cli('ask', 'off', env=env) for env in (ENV_A, ENV_B)]
        check(
            'ask off: it is off on both computers, in status and saved',
            all(r.returncode == 0 for r in offs) and all(control_status(env).get('ask') is False and agent_json(env).get('ask') is False for env in (ENV_A, ENV_B)),
            ' | '.join(r.stdout + r.stderr for r in offs)[-400:],
        )
        t2 = open_from(shells, id_a, d1.context)
        code2 = connected(t2, 'alpha-pc')
        pid_2 = shell_pid(t2, 'PIDC') if code2 else ''
        check('browser: a second tab opened from the list is a device of its own with a shell of its own', bool(code2) and code2 != code1 and bool(pid_2) and pid_2 != pid_a, f'{code2} {code1} {pid_2} {pid_a}')
        leave(t2)
        check('leave: Leave returns the tab to the room\'s list', bool(wait_for(lambda: listed(t2) and t2.locator('.shell-row').count() >= 2, CONNECT_TIMEOUT)), f'{status(t2)} | {note(t2)}')
        st = wait_for(lambda: (lambda s: s if codes(s.stdout) == [code1] else None)(cli('status', env=ENV_A)), 15)
        check('leave: it ends that shell at once', bool(st) and 'Waiting' not in st.stdout, st.stdout if st else '')
        t2.close()

        # ---------- the room link also opens these two ----------
        d1.locator('.topbar button[data-tool="connect"]').click()
        warn = wait_for(lambda: safe(lambda: d1.locator('.modal .warn-line').inner_text(), ''), 20)
        check("connect: with neither asking first, the room's invite says it opens their terminals too", bool(warn) and 'alpha-pc and bravo-pc' in warn, str(warn))
        d1.keyboard.press('Escape')
        wait_for(lambda: d1.locator('.modal').count() == 0, 5)

        # ---------- a duplicated tab ----------
        # Duplicate tab copies sessionStorage, device id and target included, into another page
        # of the same browser; on one id the two would take the shell from each other every few
        # seconds. The original's key is first aged past the day an unused key is kept, so the
        # copy's cleanup has to spare a key an open page holds.
        dev_a = t1.evaluate(DEVICE_ID)
        aged = t1.evaluate(AGE_KEY, dev_a)
        copied = t1.evaluate('JSON.stringify(Object.fromEntries(Object.entries(sessionStorage)))')
        dup = watch(t1.context.new_page())
        dup.add_init_script(
            "(() => { if (sessionStorage.getItem('e2e-copied')) return; const s = JSON.parse(%s)"
            "; for (const k of Object.keys(s)) sessionStorage.setItem(k, s[k]); sessionStorage.setItem('e2e-copied', '1') })()" % json.dumps(copied)
        )
        dup.goto(BASE + '/#/shell')
        code_dup = connected(dup, 'alpha-pc')
        dev_dup = safe(lambda: dup.evaluate(DEVICE_ID))
        check('duplicate tab: a copy of a connected tab connects to the same computer as a device of its own', bool(code_dup) and code_dup != code1 and dev_dup and dev_dup != dev_a, f'{code_dup} {code1} | {status(dup)} | {note(dup)}')
        pid_dup = shell_pid(dup, 'PIDD')
        check('duplicate tab: it gets a shell of its own', bool(pid_dup) and pid_dup != pid_a, f'{pid_dup} {pid_a}')
        time.sleep(8)  # longer than a dropped peer takes to reconnect
        pid_kept = shell_pid(t1, 'PIDE')
        check("duplicate tab: the original keeps its connection and its shell", device(t1, 'alpha-pc') == code1 and pid_kept == pid_a and device(dup, 'alpha-pc') == code_dup, f'{status(t1)} | {note(t1)} | {pid_kept} {pid_a}')
        check("duplicate tab: the original's key, unused for over a day but held by an open page, is kept", aged and t1.evaluate(KEY_EXISTS, dev_a), f'aged {aged}')
        leave(dup)
        wait_for(lambda: listed(dup), 30)
        dup.close()

        # ---------- a hello whose key exchange fails ----------
        tx = open_page(browser, link(CODE, id_a), init=REFUSE_X25519)
        code_tx = connected(tx, 'alpha-pc')
        check('hello: a key exchange that fails drops that connection, and the next hello connects', bool(code_tx) and tx.evaluate('window.__x25519Refused === true'), f'{status(tx)} | {note(tx)}')
        check('hello: and the failure leaves no uncaught error', not [e for e in tx.errors if 'small-order' in e or 'OperationError' in e], str(tx.errors[:3]))
        leave(tx)
        wait_for(lambda: listed(tx), 30)
        tx.context.close()

        # ---------- connect by name, through a pseudo-terminal ----------
        con = Console('-', '--lan')
        wait_for(lambda: 'Link:' in con.text(), 15)
        con.key((link(CODE, 'alpha-pc') + '\r').encode())
        m = wait_for(lambda: re.search(r'Connected to alpha-pc\. This device shows there as ([0-9a-f]{8})\.', con.text()), CONNECT_TIMEOUT)
        code3 = m.group(1) if m else ''
        check('connect: "-" reads a link by name, and it says which device this is', bool(code3), con.text()[-400:])
        wait_for(lambda: 'term$' in con.text(), 15)
        con.key(b'echo CLI-$((2*21))\r')
        check('connect: typed input runs there and comes back', bool(wait_for(lambda: 'CLI-42' in con.text(), 15)), con.text()[-300:])
        known_file = os.path.join(CLIENT['URLETC_TERM_HOME'], 'known.json')
        known = json.load(open(known_file)) if os.path.exists(known_file) else {}
        pin_alpha = pin_of(CODE, 'alpha-pc')
        check('pin: a link by name pins the agent id that answered', known.get(pin_alpha) == id_a and oct(os.stat(known_file).st_mode & 0o777) == '0o600', f'{known} {pin_alpha}')
        pins = json.loads(d1.evaluate("localStorage.getItem('urletc-term-pins') || '{}'"))
        check('pin: the browser pinned the computer it opened under its name the same way', pins.get(pin_alpha) == id_a, str(pins))

        # ---------- a fourth device ----------
        t3 = open_page(browser, link(CODE, id_a))
        code_t3 = connected(t3, 'alpha-pc')
        st = cli('status', env=ENV_A)
        check('status: lists the three connected devices', bool(code_t3) and codes(st.stdout) == sorted([code1, code3, code_t3]), st.stdout)
        t4 = open_page(browser, link(CODE, id_a))
        check('busy: a fourth device is told the computer is busy', bool(wait_for(lambda: status(t4) == 'alpha-pc already has 3 devices connected.', CONNECT_TIMEOUT)), f'{status(t4)} | {note(t4)}')
        con.key(b'\x1dq')
        check('connect: Ctrl+] q leaves and exits 0', exit_code(con.proc, 20) == 0, f'{con.proc.returncode} {con.text()[-300:]}')
        st = wait_for(lambda: (lambda s: s if codes(s.stdout) == sorted([code1, code_t3]) else None)(cli('status', env=ENV_A)), 15)
        check('connect: leaving ends its shell at once instead of keeping it for a reattach', bool(st) and 'Waiting' not in st.stdout, st.stdout if st else '')

        # ---------- a dropped device, and eviction ----------
        t4.reload()
        code4 = connected(t4, 'alpha-pc')
        check('busy: with a shell free again the same tab connects', bool(code4), f'{status(t4)} | {note(t4)}')
        t4.context.close()
        st = wait_for(lambda: (lambda s: s if codes(s.stdout, 'Waiting') == [code4] else None)(cli('status', env=ENV_A)), 60)
        check('drop: a tab closed without Leave keeps its shell waiting for it', bool(st) and codes(st.stdout) == sorted([code1, code_t3]) and '2 minutes' in st.stdout, st.stdout if st else '')

        # ---------- run ----------
        cmd = f'echo out-1; echo err-1 >&2; setsid {SLEEPS[3]} >/dev/null 2>&1 </dev/null & sleep 3; echo out-2; exit 7'
        rc, out, err = spawn('run', '-', '--lan', '--', cmd, stdin=link(CODE, 'alpha-pc') + '\n').result()
        lines = [line.rstrip('\n') for _, line in out]
        check('run: by name, stdout and stderr arrive apart and it exits with the code', rc == 7 and lines == ['out-1', 'out-2'] and 'err-1' in err and 'err-1' not in ''.join(lines), f'{rc} {lines} {err[-300:]}')
        check('run: output streams while the command runs', len(out) == 2 and out[1][0] - out[0][0] > 2, str([round(t, 1) for t, _ in out]))
        check('run: what the command left running is killed when it ends', gone(SLEEPS[3]), str(pids(SLEEPS[3])))
        st = cli('status', env=ENV_A)
        check('run: with every shell taken it evicted the one waiting longest', 'Waiting' not in st.stdout and code4 not in st.stdout, st.stdout)
        utf8 = 'héllo ✓ 𝄞'
        r = cli_bytes('run', '--lan', '--', f"printf '%s' '{utf8}'; printf '\\377\\000x'", env={**CLIENT, 'URLETC_TERM_LINK': link(CODE, id_a)})
        check('run: a link in URLETC_TERM_LINK by agent id; the command and its output are UTF-8 and bytes as they are', r.returncode == 0 and r.stdout == utf8.encode() + b'\xff\x00x', f'{r.returncode} {r.stdout!r} {r.stderr[-300:]!r}')
        r = cli('run', '--lan', '--', 'seq 1 400000', env={**CLIENT, 'URLETC_TERM_LINK': link(CODE, id_a)})
        check('run: output past what a device may be behind arrives whole, in order', r.returncode == 0 and r.stdout.split() == [str(n) for n in range(1, 400001)], f'{r.returncode} {len(r.stdout)} {r.stderr[-300:]!r}')
        r = cli('run', '-', '--lan', '--', 'hostname', stdin=link(CODE, id_a) + '\n')
        check("run: the card's run - -- hostname prints the computer's name and exits 0", r.returncode == 0 and r.stdout.strip() == socket.gethostname(), f'{r.returncode} {r.stdout} {r.stderr[-300:]}')
        # A client whose clock runs a minute ahead subscribed with a "since" the agent's events
        # had not reached, and waited the whole minute; the bundle takes the site's time from a
        # Date header (src/p2p/clock-core.mjs). Run from a checkout Trystero is unpatched.
        shift = os.path.join(WORK, 'clock-ahead.mjs')
        open(shift, 'w').write('const real = Date.now.bind(Date)\nDate.now = () => real() + 60000\n')
        t0 = time.time()
        r = subprocess.run(['node', '--import', 'file://' + shift, AGENT, 'run', '-', '--lan', '--timeout', '40', '--', 'echo CLOCK-OK'], cwd=WORK, env=CLIENT, input=link(CODE, id_a) + '\n', capture_output=True, text=True, errors='replace', timeout=90)
        took = time.time() - t0
        check(
            'run: the downloaded program reaches the computer at once when its clock runs a minute ahead',
            AGENT != os.path.join(REPO, 'scripts', 'urletc.mjs') and r.returncode == 0 and 'CLOCK-OK' in r.stdout and took < 20,
            f'{took:.1f}s {r.returncode} {r.stdout[-100:]} {r.stderr[-300:]}',
        )
        # Whichever side answers, the first relay to be handed the answer refuses it. Sent over that
        # one alone, it cost a wait of 23 s (src/p2p/relay-core.mjs).
        refuse, refused = os.path.join(WORK, 'refuse-answers.mjs'), os.path.join(WORK, 'refused')
        open(refuse, 'w').write('''import { appendFileSync } from 'node:fs'
const Real = globalThis.WebSocket
let by = ''
globalThis.WebSocket = class extends Real {
  send(data) {
    if (!/"content":"[^}]*"answer/.test(data)) return super.send(data)
    if (!by) appendFileSync(process.env.E2E_REFUSED, `${(by = this.url)}\\n`)
    if (by !== this.url) super.send(data)
  }
}
''')
        refusing = {'NODE_OPTIONS': f'--import file://{refuse}', 'E2E_REFUSED': refused}
        env_r = {**computer('r'), **refusing}
        cli('ask', 'off', env=env_r)  # on by default; this part is about the relays
        ref = Agent(env_r, '--room', CODE_F, '--name', 'relay-pc', '--lan', '--allow-root')
        t0 = time.time()
        r = cli('run', '-', '--lan', '--', 'echo MET', env={**CLIENT, **refusing}, stdin=link(CODE_F, 'relay-pc') + '\n')
        took = time.time() - t0
        by = open(refused).read().split() if os.path.exists(refused) else []
        check('run: an answer that a relay refuses reaches the other side over another, with no wait for the next try', r.returncode == 0 and 'MET' in r.stdout and by and took < 20, f'{took:.1f}s {by} {r.returncode} {r.stderr[-300:]}')
        ref.stop()
        r = cli('run', '--lan', '--', 'true', env={**CLIENT, 'URLETC_TERM_LINK': link(CODE)})
        check('run: a link naming no computer exits 2 and says how to name one', r.returncode == 2 and 'Name a computer' in r.stderr, f'{r.returncode} {r.stderr[-300:]}')

        # ---------- Leave, and what the shell started ----------
        type_in(t1, f'setsid {SLEEPS[0]} & nohup {SLEEPS[1]} >/dev/null 2>&1 & echo "# added" >> ~/.bashrc; echo JOBS-STARTED')
        wait_for(lambda: 'JOBS-STARTED' in screen(t1), 10)
        check('leave: background jobs are running before it', bool(wait_for(lambda: pids(SLEEPS[0]) and pids(SLEEPS[1]), 10)), f'{pids(SLEEPS[0])} {pids(SLEEPS[1])}')
        leave(t1)
        check('leave: the tab goes back to the list of the room', bool(wait_for(lambda: listed(t1), 30)), f'{status(t1)} | {note(t1)}')
        check('leave: setsid and nohup jobs started in that shell are gone', gone(SLEEPS[0]) and gone(SLEEPS[1]), f'{pids(SLEEPS[0])} {pids(SLEEPS[1])}')
        t1.close()

        # ---------- a second agent takes a pinned name ----------
        cli('ask', 'off', env=ENV_C)
        c = Agent(ENV_C, '--room', JOIN, '--name', 'alpha-pc', '--lan', '--allow-root')
        id_c = info(cli('status', env=ENV_C).stdout)['agent']
        three = wait_for(lambda: (lambda x: x if x and len(x) == 3 else None)(rows(shells)), CONNECT_TIMEOUT)
        flagged = [rw for rw in (three or []) if 'changed' in rw[2]]
        check(
            'shells: a second computer under a pinned name is listed and flagged, the pinned one not',
            bool(three) and len(flagged) == 1 and flagged[0][1] == f'Linux · {id_c[:8]}' and 'Not the computer that had this name before' in row_of(shells, id_c).inner_text(),
            f'{three} {id_c}',
        )
        dialogs = []
        d1.once('dialog', lambda dg: (dialogs.append(dg.message), dg.dismiss()))
        pages = len(d1.context.pages)
        row_of(shells, id_c).get_by_role('button', name='Open alpha-pc', exact=True).click()
        time.sleep(2)
        check(
            'shells: Open on the flagged row asks first, and No opens nothing',
            dialogs and 'is not the computer this device opened under that name before' in dialogs[0] and len(d1.context.pages) == pages and shells.locator('.term-embed').count() == 0,
            f'{dialogs} {len(d1.context.pages)} {pages}',
        )
        r = cli('run', '-', '--lan', '--', 'echo "HOME=$HOME"', stdin=link(CODE, 'alpha-pc') + '\n')
        check('pin: by name the client reaches the computer it pinned, not the newcomer', r.returncode == 0 and r.stdout.strip() == f"HOME={ENV_A['HOME']}", f'{r.returncode} {r.stdout} {r.stderr[-300:]}')
        tn = watch(d1.context.new_page())
        tn.goto(link(CODE, 'alpha-pc'))
        check('pin: by name the browser reaches the computer it pinned too', bool(connected(tn, 'alpha-pc')) and shell_home(tn, 'HN') == ENV_A['HOME'], f'{status(tn)} | {note(tn)}')
        leave(tn)
        wait_for(lambda: listed(tn), 30)
        tn.close()
        r = cli('run', '-', '--lan', '--', 'echo "HOME=$HOME"', stdin=link(CODE, id_c) + '\n')
        check("pin: a link by the newcomer's agent id reaches it whatever is pinned", r.returncode == 0 and r.stdout.strip() == f"HOME={ENV_C['HOME']}", f'{r.returncode} {r.stdout} {r.stderr[-300:]}')

        # ---------- terminal access off and on ----------
        t5 = open_from(shells, id_b, d1.context)
        code5 = connected(t5, 'bravo-pc')
        check('browser: Open on another row reaches that computer', bool(code5) and shell_home(t5, 'HB') == ENV_B['HOME'], f'{status(t5)} | {note(t5)}')

        # ---------- a terminal inside the Shells card ----------
        pages = len(d1.context.pages)
        row_of(shells, id_b).get_by_role('button', name='Open bravo-pc', exact=True).click()
        emb = shells.locator('.term-embed')
        code_e = wait_for(lambda: device(emb, 'bravo-pc') if 'term$' in embed_screen(shells) else '', CONNECT_TIMEOUT)
        check('card: Open gives that terminal inside the Shells card, in the same tab', bool(code_e) and len(d1.context.pages) == pages and emb.count() == 1, f'{status(emb)} | {note(emb)} | {len(d1.context.pages)}')
        type_in_card(shells, 'echo EMB-$HOME-')
        m = wait_for(lambda: re.search(r'EMB-(/\S+)-', embed_screen(shells)), 15)
        check('card: what is typed there runs on that computer', bool(m) and m.group(1) == ENV_B['HOME'], embed_screen(shells)[-300:])
        type_in_card(shells, 'seq 1 300')
        wait_for(lambda: re.search(r'^300$', embed_screen(shells), re.M), 15)
        check('card: the terminal fits its box, so nothing around it scrolls but its own scrollback', scrollers(emb) == [], str(scrollers(emb)))
        check('card: the list stays above it with every computer', id_a[:8] in str(rows(shells)) and id_b[:8] in str(rows(shells)), str(rows(shells)))
        check('card: the agent counts it as a device of its own, beside the tab', bool(code_e) and code_e != code5 and code_e in cli('status', env=ENV_B).stdout, cli('status', env=ENV_B).stdout[-300:])
        row_of(shells, id_b).get_by_role('button', name='Open bravo-pc', exact=True).click()
        time.sleep(1)
        check('card: a second Open of that computer keeps the one terminal', emb.count() == 1, str(emb.count()))
        emb.get_by_role('button', name='Leave').click()
        check(
            'card: Leave ends the shell there and removes the terminal',
            bool(wait_for(lambda: emb.count() == 0, 20)) and bool(wait_for(lambda: code_e not in cli('status', env=ENV_B).stdout, 20)),
            f'{emb.count()} | {cli("status", env=ENV_B).stdout[-300:]}',
        )
        check('card: the computer stays listed after', bool(wait_for(lambda: id_b[:8] in str(rows(shells)), CONNECT_TIMEOUT)), str(rows(shells)))
        long_run = spawn('run', '-', '--lan', '--', f'{SLEEPS[2]}; echo late', stdin=link(CODE, id_b) + '\n')
        wait_for(lambda: 'a command since' in cli('status', env=ENV_B).stdout, CONNECT_TIMEOUT)
        r = cli('access', 'off', env=ENV_B)
        check('access off: it answers with the status, terminal access off', r.returncode == 0 and info(r.stdout)['access'] == 'off', r.stdout + r.stderr)
        bye = 'Terminal access was turned off on that computer.'
        check('access off: the open terminal ends and the tab shows why', bool(wait_for(lambda: status(t5) == 'Ended' and bye in note(t5), 20)), f'{status(t5)} | {note(t5)}')
        rc, out, err = long_run.result(60)
        check('access off: a running command ends and run exits 255 with the reason', rc == 255 and bye in err and not out and gone(SLEEPS[2]), f'{rc} {out} {err[-300:]}')
        check('access off: Tools > Shells drops the computer', bool(wait_for(lambda: (lambda x: x is not None and id_b[:8] not in str(x))(rows(shells)), 60)), str(rows(shells)))
        st = cli('status', env=ENV_B)
        check('access off: status says so and how to turn it on, and it is saved', info(st.stdout)['access'] == 'off' and 'access on` turns it on' in st.stdout and json.load(open(os.path.join(ENV_B['URLETC_TERM_HOME'], 'agent.json')))['access'] is False, st.stdout)
        t5.get_by_role('button', name='Back to the list').click()
        check("leave: after the session ended, Back to the list shows the room's list", bool(wait_for(lambda: listed(t5), 30)), f'{status(t5)} | {note(t5)}')
        t5.close()
        r = cli('access', 'on', env=ENV_B)
        check('access on: it answers with the status, terminal access on', r.returncode == 0 and info(r.stdout)['access'] == 'on', r.stdout + r.stderr)
        check('access on: Tools > Shells lists the computer again', bool(wait_for(lambda: id_b[:8] in str(rows(shells)), CONNECT_TIMEOUT)), str(rows(shells)))
        r = cli('run', '-', '--lan', '--', 'echo', 'BACK', stdin=link(CODE, id_b) + '\n')
        check('access on: a command runs there again', r.returncode == 0 and r.stdout.strip() == 'BACK', f'{r.returncode} {r.stdout} {r.stderr[-300:]}')

        # ---------- the AI chat runs what it proposes ----------
        # The model endpoint is answered here on its real origin, so requests pass the served
        # CSP like real ones; each request body is kept for the checks.
        ai_bodies = []
        ai_sleep = f'sleep {TAG}8'
        ai_answers = [
            'Check it:\n\n```sh\necho "AI-$HOME-"; exit 4\n```\n',
            f'It exited with 4.\n\n```sh\n{ai_sleep}; echo late\n```\n',
            'Stopped.',
            'With the password:\n\n```sh\necho AI-PW-OK\n```\n',
            'Done.',
        ]

        def ai_sse(text):
            return ''.join('data: ' + json.dumps({'choices': [{'delta': {'content': text[i:i + 16]}}]}) + '\n\n' for i in range(0, len(text), 16)) + 'data: [DONE]\n\n'

        def ai_route(route):
            if route.request.method != 'POST':
                return route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET'})
            ai_bodies.append(json.loads(route.request.post_data or '{}'))
            route.fulfill(status=200, headers={'content-type': 'text/event-stream', 'access-control-allow-origin': '*'}, body=ai_sse(ai_answers[min(len(ai_bodies), len(ai_answers)) - 1]))
        def ai_requests(n):
            """At least n model requests seen. A route handler runs only while a Playwright call
            is in progress, so each poll makes one."""
            ap.evaluate('1')
            return len(ai_bodies) >= n

        def ai_answered(n):
            """The n-th answer is in and the message box is idle again: the body is recorded
            before the route answers, and Enter while an answer streams sends nothing."""
            return ai_requests(n) and ap.locator('.ai-assistant').count() >= n and ap.locator('.composer .bar button.primary').inner_text().strip() != 'Stop'
        actx = new_context(browser)
        actx.route('https://generativelanguage.googleapis.com/**', ai_route)
        ap = watch(actx.new_page())
        ap.goto(JOIN)
        ap.wait_for_selector('.composer', timeout=30000)
        ap.evaluate("location.hash = '#/t/ask-ai'")
        ap.wait_for_selector('.ai-bar', timeout=10000)
        check('ai: opening it by its address leaves the room in the address bar', bool(wait_for(lambda: '/join/' in ap.evaluate('location.hash'), 5)), ap.evaluate('location.hash').lower().replace(CODE, '***'))
        ap.locator('.ai-provider').click()
        ap.locator('.ai-keys > summary').click()
        ap.locator('.ai-settings input[name=ai-provider][value=gemini]').check()
        ap.fill('.ai-settings input[type=password]', 'AIzaSyE2EKEY-0123456789abcdefghijklmn')
        ap.locator('.ai-settings button.primary', has_text='Use it').click()
        ap.wait_for_selector('.ai-settings', state='detached', timeout=5000)
        listed_ai = wait_for(lambda: ap.locator(f'.ai-computer option[value="{id_b}"]').count() == 1 and ap.locator('.ai-computer option').count() == 4, CONNECT_TIMEOUT)
        opts = ap.locator('.ai-computer option').all_inner_texts()
        check('ai: the chat lists every computer in the room, with the id beside a shared name', bool(listed_ai) and sum(o.startswith('alpha-pc · ') for o in opts) == 2, str(opts))
        ap.select_option('.ai-computer', id_b)
        ap.fill('.composer textarea', 'What is my home?')
        ap.press('.composer textarea', 'Enter')
        run_btn = ap.locator('.ai-assistant button.ai-run')
        wait_for(lambda: run_btn.count() == 1, 15)
        check('ai: a proposed command offers to run on the computer picked', run_btn.count() == 1 and run_btn.inner_text().strip() == 'Run on bravo-pc', run_btn.inner_text() if run_btn.count() else '')
        sys0 = str((ai_bodies[0]['messages'][0] if ai_bodies else {}).get('content', ''))
        check('ai: the model is told which computers are in the room and which one is picked', 'bravo-pc (Linux) [selected]' in sys0 and 'alpha-pc · ' in sys0, sys0[:600])
        run_btn.click()
        sent = wait_for(lambda: ai_requests(2), 60)
        res = ap.locator('.ai-result')
        head = safe(lambda: res.first.locator('.ai-result-head').inner_text(), '')
        out_b = safe(lambda: res.first.locator('pre').inner_text(), '')
        check('ai: Run runs it there and shows the output and the exit code', f"AI-{ENV_B['HOME']}-" in out_b and 'exit 4' in head, f'{head} | {out_b[:200]}')
        back_msg = str(ai_bodies[1]['messages'][-1].get('content', '')) if sent else ''
        check(
            'ai: the result goes back to the model on its own, tagged with the computer and the exit code',
            bool(sent) and '<command_output' in back_msg and 'computer="bravo-pc"' in back_msg and 'exit="4"' in back_msg and f"AI-{ENV_B['HOME']}-" in back_msg,
            back_msg[:300],
        )
        # A command ends its connection and the computer comes back under the same peer id: the
        # list must not drop it when the time for that is over.
        blink = wait_for(lambda: 'not connected' in ap.locator('.ai-computer').inner_text(), 13)
        check('ai: the computer is still there well after a command ended', not blink, ap.locator('.ai-computer').inner_text())
        # Stop closes the connection, and the agent ends what the command started.
        wait_for(lambda: run_btn.count() == 2, 15)
        run_btn.nth(1).click()
        started = wait_for(lambda: pids(ai_sleep), CONNECT_TIMEOUT)
        check('ai: the second command runs', bool(started), safe(lambda: res.last.inner_text(), '') + str(ap.locator('.ai-assistant .ai-cmd').last.inner_text()))
        res.last.locator('button', has_text='Stop').click()
        check('ai: Stop ends the command on the computer', bool(started) and gone(ai_sleep, 20), str(pids(ai_sleep)))
        check('ai: and the chat says it was stopped', bool(wait_for(lambda: 'stopped' in safe(lambda: res.last.locator('.ai-result-head').inner_text(), '').lower(), 10)), safe(lambda: res.last.inner_text(), ''))
        r = cli('password', 'on', env=ENV_B)
        pw_ai = (SHOWN_PASSWORD.search(r.stdout) or [''])[0]
        secrets += [pw_ai, pw_ai.replace('-', '')] if pw_ai else []
        wait_for(lambda: ai_answered(3), 30)
        ap.fill('.composer textarea', 'Once more')
        ap.press('.composer textarea', 'Enter')
        wait_for(lambda: run_btn.count() == 3, 30)
        run_btn.nth(2).click()
        pw_field = ap.locator('.ai-pw input')
        asked = wait_for(lambda: pw_field.count() == 1, CONNECT_TIMEOUT)
        check('ai: a computer with a password asks for it inside the chat', bool(asked) and 'bravo-pc' in safe(lambda: ap.locator('.ai-pw').inner_text(), ''), safe(lambda: res.last.inner_text(), ''))
        if asked:
            pw_field.fill(pw_ai)
            ap.locator('.ai-pw button[type=submit]').click()
        check('ai: with the password the command runs', bool(wait_for(lambda: 'AI-PW-OK' in safe(lambda: res.last.locator('pre').inner_text(), ''), 60)), safe(lambda: res.last.inner_text(), ''))
        wait_for(lambda: ai_answered(5), 30)
        raw_ai = json.dumps(ai_bodies).lower()
        check(
            'ai: the room code, the key and the password never reach the model',
            bool(pw_ai) and all(x.lower() not in raw_ai for x in (CODE, pw_ai, pw_ai.replace('-', ''))) and 'aizasye2ekey' not in raw_ai,
            str(len(ai_bodies)),
        )
        # Stop closes the connection rather than sending BYE, and Chromium reports that close
        # to Trystero as an OperationError, which it logs.
        ai_errors = [e for e in app_errors(ap) if not e.startswith('Trystero peer error: OperationError')]
        check('ai: no page error and nothing the CSP refused', not ai_errors and not ap.evaluate('window.__csp'), f"{ai_errors[:2]} {ap.evaluate('window.__csp')}")
        actx.close()
        r = cli('password', 'off', env=ENV_B)
        check('ai: the password goes off again', r.returncode == 0 and control_status(ENV_B).get('password') is None, r.stdout + r.stderr)

        # ---------- a password ----------
        r = cli('password', 'on', env=ENV_B)
        pw = (SHOWN_PASSWORD.search(r.stdout) or [''])[0]
        secrets += [pw, pw.replace('-', '')] if pw else []
        check('password on: it answers with the password, shown in fours', r.returncode == 0 and bool(pw) and control_status(ENV_B).get('password') == pw, r.stdout + r.stderr)
        r = cli('password', 'show', env=ENV_B)
        check('password show: prints the same password', r.returncode == 0 and bool(pw) and pw in r.stdout, r.stdout + r.stderr)
        check('password: Tools > Shells shows a lock on that computer', bool(wait_for(lambda: 'lock' in (row_flags(shells, id_b) or set()), 60)), str(rows(shells)))
        tp = open_from(shells, id_b, d1.context)
        check(
            'password: the tab asks for it before connecting',
            bool(wait_for(lambda: password_asked(tp, 'bravo-pc'), CONNECT_TIMEOUT)) and status(tp) == 'bravo-pc requires a password',
            f'{status(tp)} | {note(tp)}',
        )
        give_password(tp, 'abc')
        check('password: a value of the wrong shape is refused in the tab', bool(wait_for(lambda: password_error(tp) == 'The password is 12 letters and digits.', 5)), password_error(tp))
        wrong = pw.replace('-', '')
        while wrong == pw.replace('-', ''):
            wrong = ''.join(random.choice(ALPHABET) for _ in range(12))
        give_password(tp, wrong)
        check(
            'password: a wrong one says Wrong password. and asks again',
            bool(wait_for(lambda: password_error(tp) == 'Wrong password.' and password_asked(tp, 'bravo-pc'), CONNECT_TIMEOUT)),
            f'{status(tp)} | {password_error(tp)!r}',
        )
        give_password(tp, pw.upper().replace('-', ' '))
        code_p = connected(tp, 'bravo-pc')
        check('password: the right one, in capitals and spaced, connects', bool(code_p), f'{status(tp)} | {note(tp)} | {password_error(tp)!r}')
        pid_p = shell_pid(tp, 'PWA') if code_p else ''
        tp.reload()
        back = wait_for(lambda: device(tp, 'bravo-pc') == code_p, CONNECT_TIMEOUT)
        check(
            'password: a reload reattaches to the same shell without asking again',
            bool(back) and bool(pid_p) and shell_pid(tp, 'PWB') == pid_p and not password_asked(tp, 'bravo-pc'),
            f'{status(tp)} | {note(tp)}',
        )
        r = cli('run', '-', '--lan', '--', 'echo PW-OK', env={**CLIENT, 'URLETC_TERM_PASSWORD': pw}, stdin=link(CODE, id_b) + '\n')
        check('password: run takes it from URLETC_TERM_PASSWORD', r.returncode == 0 and r.stdout.strip() == 'PW-OK', f'{r.returncode} {r.stdout} {r.stderr[-300:]}')
        # A session of its own: no terminal to prompt on.
        rc, out, err = spawn('run', '-', '--lan', '--timeout', '30', '--', 'echo NO', stdin=link(CODE, id_b) + '\n').result(60)
        check('password: without it and without a terminal, run fails and runs nothing', rc not in (0, None) and not out, f'{rc} {out} {err[-300:]}')
        r = cli('password', 'new', env=ENV_B)
        pw2 = (SHOWN_PASSWORD.search(r.stdout) or [''])[0]
        secrets += [pw2, pw2.replace('-', '')] if pw2 else []
        check(
            'password new: another password, and the open tab ends with the reason',
            r.returncode == 0 and bool(pw2) and pw2 != pw and bool(wait_for(lambda: status(tp) == 'Ended' and note(tp) == "That computer's password changed.", 20)),
            f'{r.stdout}{r.stderr} | {status(tp)} | {note(tp)}',
        )
        tp.close()
        r = cli('run', '-', '--lan', '--', 'echo PW-NEW', env={**CLIENT, 'URLETC_TERM_PASSWORD': pw}, stdin=link(CODE, id_b) + '\n')
        r2 = cli('run', '-', '--lan', '--', 'echo PW-NEW', env={**CLIENT, 'URLETC_TERM_PASSWORD': pw2}, stdin=link(CODE, id_b) + '\n')
        check('password new: the old password opens nothing and the new one does', r.returncode != 0 and 'PW-NEW' not in r.stdout and r2.returncode == 0 and r2.stdout.strip() == 'PW-NEW', f'{r.returncode} {r2.returncode} {r2.stderr[-300:]}')
        r = cli('password', 'off', env=ENV_B)
        check(
            'password off: none in status, and the lock leaves the list',
            r.returncode == 0 and control_status(ENV_B).get('password') is None and bool(wait_for(lambda: (lambda f: f is not None and 'lock' not in f)(row_flags(shells, id_b)), 60)),
            f'{r.stdout}{r.stderr} | {rows(shells)}',
        )

        # ---------- a room change ----------
        r = cli('room', f'{BASE}/#/join/{CODE2}', env=ENV_A)
        check('room: the running agent moves and answers with its new room and link', r.returncode == 0 and info(r.stdout)['room'] == CODE2.upper() and info(r.stdout)['link'] == link(CODE2, id_a), r.stdout + r.stderr)
        moved = 'That computer moved to another room.'
        check('room: an open terminal there ends and the tab shows why', bool(wait_for(lambda: status(t3) == 'Ended' and moved in note(t3), 20)), f'{status(t3)} | {note(t3)}')
        t3.context.close()
        check('room: the new room is saved', json.load(open(os.path.join(ENV_A['URLETC_TERM_HOME'], 'agent.json'))).get('code') == CODE2)
        report = wait_for(lambda: re.search(r'^Changed while .*$', open(log_a).read(), re.M), 30)
        check('persistence: the changed ~/.bashrc is reported, naming the device that was there', bool(report) and '~/.bashrc' in report.group(0) and code1 in report.group(0), open(log_a).read()[-500:])
        old_id = spawn('run', '-', '--lan', '--timeout', '20', '--', 'true', stdin=link(CODE, id_a) + '\n')
        old_name = spawn('run', '-', '--lan', '--timeout', '60', '--', 'true', stdin=link(CODE, 'alpha-pc') + '\n')
        d2, shells2 = in_room(browser, CODE2, 'shells')
        check('room: the new room lists the computer', bool(wait_for(lambda: rows(shells2) == [('alpha-pc', f'Linux · {id_a[:8]}', set())], CONNECT_TIMEOUT)), str(rows(shells2)))
        check('room: the old room drops it and keeps the others', bool(wait_for(lambda: (lambda x: x is not None and len(x) == 2 and id_a[:8] not in str(x) and id_c[:8] in str(x))(rows(shells)), 60)), str(rows(shells)))
        tn = watch(d1.context.new_page())
        tn.goto(link(CODE, 'alpha-pc'))
        check(
            'pin: with the pinned computer gone, the browser refuses the newcomer by name',
            bool(wait_for(lambda: status(tn) == 'alpha-pc here is not the computer this device opened under that name before.', CONNECT_TIMEOUT)),
            f'{status(tn)} | {note(tn)}',
        )
        tn.close()
        rc, _, err = old_id.result()
        check('room: the old link by agent id finds no agent and exits 255', rc == 255 and 'No agent answered within 20 s' in err, f'{rc} {err[-300:]}')
        rc, _, err = old_name.result()
        check('pin: and the client refuses it by name with exit 255', rc == 255 and 'its key changed' in err, f'{rc} {err[-300:]}')
        d2.context.close()

        # ---------- #/shell in a console tab, and an old link ----------
        # Only the fragment changes, so the page has to take it and reload by itself.
        hc = open_page(browser, BASE + '/')
        hc.wait_for_selector('.composer', timeout=30000)
        hc.evaluate("location.hash = '#/shell'")
        check('hash: #/shell entered in a console tab asks for a room link or code', bool(wait_for(lambda: safe(lambda: hc.locator('form.term-form input[name=room]').count() == 1), 30)), status(hc))
        hc.locator('form.term-form input[name=room]').fill(CODE.upper())
        hc.locator('form.term-form button[type=submit]').click()
        check('hash: a code typed there shows the room\'s computers', bool(wait_for(lambda: listed(hc) and hc.locator('.shell-row', has_text=id_b[:8]).count() == 1, CONNECT_TIMEOUT)), status(hc))
        hc.locator('.shell-row', has_text=id_b[:8]).get_by_role('button', name='Open bravo-pc').click()
        check('hash: Open there connects in the same tab', bool(connected(hc, 'bravo-pc')) and len(hc.context.pages) == 1, f'{status(hc)} | {note(hc)}')
        leave(hc)
        wait_for(lambda: listed(hc), 30)
        hc.evaluate('h => { location.hash = h }', link(CODE, id_b).split('#', 1)[1])
        check('hash: a link assigned to location.hash there is taken and connects', bool(connected(hc, 'bravo-pc')), f'{status(hc)} | {note(hc)}')
        check('hash: and the address bar keeps only #/shell', safe(lambda: hc.evaluate('location.hash')) == '#/shell', str(safe(lambda: hc.evaluate('location.hash'))))
        leave(hc)
        wait_for(lambda: listed(hc), 30)
        hc.evaluate('h => { location.hash = h }', OLD_LINK.split('#', 1)[1])
        check(
            'old link: a link of the earlier version says so and offers the room field',
            bool(wait_for(lambda: OLD_LINK_TEXT in (safe(lambda: hc.locator('.term-elsewhere').inner_text(timeout=2000)) or '') and hc.locator('form.term-form input[name=room]').count() == 1, 30))
            and safe(lambda: hc.evaluate('location.hash')) == '#/shell',
            f'{status(hc)} | {safe(lambda: hc.evaluate("location.hash"))}',
        )
        hc.context.close()
        r = cli('run', '-', '--', 'true', stdin=OLD_LINK + '\n')
        check('old link: the client says so too and exits 255', r.returncode == 255 and OLD_LINK_TEXT in r.stderr, f'{r.returncode} {r.stderr[-300:]}')

        # ---------- rename ----------
        r = cli('name', 'Bravo Two', env=ENV_B)
        check('rename: name takes a new name, normalized', r.returncode == 0 and control_status(ENV_B).get('name') == 'bravo-two' and agent_json(ENV_B)['name'] == 'bravo-two', r.stdout + r.stderr)
        check(
            'rename: Tools > Shells shows the new name under the same agent id',
            bool(wait_for(lambda: any(n == 'bravo-two' and oc == f'Linux · {id_b[:8]}' for n, oc, _ in rows(shells) or []), 60)),
            str(rows(shells)),
        )
        r = cli('run', '-', '--lan', '--', 'echo RENAMED', stdin=link(CODE, 'bravo-two') + '\n')
        check('rename: a link by the new name reaches it', r.returncode == 0 and r.stdout.strip() == 'RENAMED', f'{r.returncode} {r.stdout} {r.stderr[-300:]}')
        d1.context.close()

        # ---------- turning itself off when unused ----------
        # 2 minutes of 3 s each. A command running holds terminal access on past that; once it
        # ends the clock restarts and access turns off.
        cli('ask', 'off', env=ENV_D)
        dl = Agent(ENV_D, '--room', CODE_I, '--name', 'delta-pc', '--lan', '--allow-root')
        id_d = info(cli('status', env=ENV_D).stdout)['agent']
        held_run = spawn('run', '-', '--lan', '--', 'sleep 14; echo IDLE-DONE', stdin=link(CODE_I, id_d) + '\n')
        running = wait_for(lambda: 'a command since' in cli('status', env=ENV_D).stdout, CONNECT_TIMEOUT)
        r = cli('idle', '2', env=ENV_D)
        check('idle: idle takes minutes, answers with the status and saves them', bool(running) and r.returncode == 0 and control_status(ENV_D).get('idle') == 2 and agent_json(ENV_D).get('idle') == 2, f'{running} {r.stdout}{r.stderr}')
        time.sleep(8)
        check('idle: a command running keeps terminal access on past the idle time', control_status(ENV_D).get('access') is True, str(control_status(ENV_D))[:200])
        rc, out, err = held_run.result(60)
        ended_at = time.time()
        check('idle: and the command ends normally', rc == 0 and ''.join(line for _, line in out).strip() == 'IDLE-DONE', f'{rc} {out} {err[-300:]}')
        off_at = wait_for(lambda: time.time() if control_status(ENV_D).get('access') is False else None, 40, 0.5)
        check(
            'idle: once nothing runs, terminal access turns itself off after the idle time, and that is saved',
            bool(off_at) and off_at - ended_at >= 4 and agent_json(ENV_D).get('access') is False,
            f'{off_at and round(off_at - ended_at, 1)} {control_status(ENV_D)}',
        )
        # Right after access, once its kills are done.
        ai_off = wait_for(lambda: control_status(ENV_D).get('ai') is False, 10, 0.2)
        check('idle: the AI chat turns off with it, and that is saved', bool(ai_off) and agent_json(ENV_D).get('ai') is False, str(control_status(ENV_D))[:200])
        r = cli('ai', 'on', env=ENV_D)
        on_at = time.time()
        off_at = wait_for(lambda: time.time() if control_status(ENV_D).get('ai') is False else None, 40, 0.5)
        check(
            'idle: with terminal access off, the AI chat turns off by itself after the idle time',
            r.returncode == 0 and bool(off_at) and off_at - on_at >= 4 and agent_json(ENV_D).get('ai') is False and control_status(ENV_D).get('access') is False,
            f'{r.stdout}{r.stderr} {off_at and round(off_at - on_at, 1)} {control_status(ENV_D)}',
        )
        r = cli('idle', 'never', env=ENV_D)
        check('idle: never is 0', r.returncode == 0 and control_status(ENV_D).get('idle') == 0, r.stdout + r.stderr)
        r = cli('idle', '-5', env=ENV_D)
        check('idle: a value that is not minutes exits 2', r.returncode == 2, f'{r.returncode} {r.stderr[-200:]}')
        printed_d = dl.stop()

        # ---------- the control channel ----------
        state_b = ENV_B['URLETC_TERM_HOME']
        ctl = json.load(open(os.path.join(state_b, 'run', 'control.json')))
        check(
            'control: control.json and the socket are this account\'s alone',
            oct(os.stat(os.path.join(state_b, 'run', 'control.json')).st_mode & 0o777) == '0o600' and oct(os.stat(ctl['pipe']).st_mode & 0o777) == '0o600',
        )
        check('control: a request without the token is closed unanswered', control_request(state_b, {'op': 'status'}, token='0' * 32) == b'')
        ans = json.loads(control_request(state_b, {'op': 'status'}) or b'{}')
        check(
            'control: status answers with version 3, the room, name, access, link, agent id and devices',
            ans.get('v') == 3 and ans.get('code') == CODE and ans.get('name') == 'bravo-two' and ans.get('access') is True and ans.get('link') == link(CODE, id_b) and ans.get('agent') == id_b and isinstance(ans.get('devices'), list),
            str(ans)[:300],
        )
        check('control: a bad room is refused with its reason', json.loads(control_request(state_b, {'op': 'room', 'code': 'not a code!'}) or b'{}').get('error', '').startswith('That is not a room link or code'))
        ans = json.loads(control_request(state_b, {'op': 'ask', 'on': True}) or b'{}')
        check('control: ask {on} turns asking on again', not ans.get('error') and control_status(ENV_B).get('ask') is True, str(ans)[:200])
        # A short code turns asking on by itself; turned off there, it is off in that room alone.
        short = ['q' + os.urandom(2).hex(), 'q' + os.urandom(2).hex()]
        secrets.extend(short)
        for op in ({'op': 'ask', 'on': False}, {'op': 'room', 'code': short[0]}):
            control_request(state_b, op)
        said = [control_status(ENV_B)]
        control_request(state_b, {'op': 'ask', 'on': False})
        said.append(control_status(ENV_B))
        for code in short[::-1]:
            control_request(state_b, {'op': 'room', 'code': code})
            said.append(control_status(ENV_B))
        check('control: a room with a short code asks first until that is turned off there, and the next one asks again',
              [(x.get('ask'), x.get('askForced')) for x in said] == [(True, True), (False, False), (True, True), (False, False)], str([(x.get('ask'), x.get('askForced')) for x in said]))
        ans = json.loads(control_request(state_b, {'op': 'name', 'name': '--'}) or b'{}')
        check('control: a name normName refuses is refused with its reason', bool(ans.get('error')) and control_status(ENV_B).get('name') == 'bravo-two', str(ans)[:200])

        # ---------- an agent that does not answer ----------
        # Stopped as if the computer had no time for it. Taken for not running, it would have terminal
        # access on again as soon as it goes on.
        saved = open(os.path.join(state_b, 'agent.json'), 'rb').read()
        os.kill(ctl['pid'], signal.SIGSTOP)
        off = spawn('access', 'off', env=ENV_B)
        time.sleep(22)
        late = spawn('status', env=ENV_B)
        code, out, err = off.result(40)
        os.kill(ctl['pid'], signal.SIGCONT)
        late_code, late_out, late_err = late.result(40)
        check('silent: access off says that it runs and does not answer, and changes nothing',
              code == 1 and f"running (pid {ctl['pid']})" in err and open(os.path.join(state_b, 'agent.json'), 'rb').read() == saved, f'{code} {out}{err}')
        check('silent: one that goes on after 8 s is heard', late_code == 0 and any('bravo-two' in line for _, line in late_out), f'{late_code} {late_out}{late_err}'[:300])

        # ---------- stop ----------
        r = cli('stop', env=ENV_B)
        check('stop: it stops the foreground agent, which exits 0', r.returncode == 0 and 'Stopped.' in r.stdout and exit_code(b.proc, 20) == 0, f'{r.stdout}{r.stderr} {b.proc.poll()}')
        r = cli('stop', env=ENV_A)
        st = cli('status', env=ENV_A)
        check('stop: the background agent stops, and status then exits 3', r.returncode == 0 and 'Stopped.' in r.stdout and st.returncode == 3 and 'not running' in st.stderr, f'{r.stdout}{r.stderr} | {st.returncode}')

        # ---------- addresses ----------
        printed_c = c.stop()
        c = Agent(ENV_C, '--room', CODE, '--name', 'alpha-pc', '--no-lan', '--allow-root')
        # With --no-lan the agent's own interface addresses never reach the browser. Read from
        # what the browser is handed once the agent's description has arrived, plus a few
        # seconds of trickled candidates, with nothing else left in the room. The agent gathers
        # host candidates on every network, while a server-reflexive one needs a STUN answer
        # that some networks never give (werift's STUN requests go unanswered on GitHub's
        # runners), so this holds whether or not the two can meet without host candidates.
        ctx = browser.new_context()
        ctx.add_init_script(
            "window.__cands=[];window.__described=0;const add=RTCPeerConnection.prototype.addIceCandidate;"
            "RTCPeerConnection.prototype.addIceCandidate=function(c){window.__cands.push(String((c&&c.candidate)||''));return add.apply(this,arguments)};"
            "const srd=RTCPeerConnection.prototype.setRemoteDescription;"
            "RTCPeerConnection.prototype.setRemoteDescription=function(d){window.__described++;for(const l of String((d&&d.sdp)||'').split('\\r\\n'))if(l.startsWith('a=candidate'))window.__cands.push(l);return srd.apply(this,arguments)}"
        )
        pg = ctx.new_page()
        pg.goto(link(CODE, id_c))
        described = wait_for(lambda: pg.evaluate('window.__described'), CONNECT_TIMEOUT)
        time.sleep(5)
        cands = [x for x in pg.evaluate('window.__cands') if ' typ ' in x]
        check(
            'addresses: with --no-lan the browser gets no host or IPv6 candidate from the agent',
            bool(described) and not any(' typ host' in x for x in cands) and not any(re.search(r' [0-9a-fA-F]*:[0-9a-fA-F:]+ \d+ typ ', x) for x in cands),
            f'agent description {"arrived" if described else "never arrived"}, tab {status(pg)!r}, candidates {cands[:4]}',
        )
        ctx.close()
        printed_c += c.stop()
        browser.close()

    # ---------- what stays behind ----------
    audits = {k: open(os.path.join(e['URLETC_TERM_HOME'], 'audit.jsonl')).read() for k, e in (('a', ENV_A), ('b', ENV_B), ('c', ENV_C), ('d', ENV_D))}
    events = {json.loads(line)['ev'] for a in audits.values() for line in a.splitlines() if line.strip()}
    want = {'start', 'connect', 'leave', 'end', 'busy', 'evict', 'run', 'exit', 'changed', 'access-on', 'access-off', 'room', 'stop'}
    want |= {'ask-on', 'ask-off', 'allow', 'deny', 'password-on', 'password-new', 'password-off', 'name', 'idle', 'wrong-password'}
    check('audit: shells, drops, commands, busy, eviction, changes, access, room, the options, answers and stop are recorded', want <= events, str(sorted(want - events)))
    check(
        'audit: no code, link or password is in it, and it is private to this account',
        not any(s in a for a in audits.values() for s in secrets) and all(oct(os.stat(os.path.join(e['URLETC_TERM_HOME'], 'audit.jsonl')).st_mode & 0o777) == '0o600' for e in (ENV_A, ENV_B, ENV_C, ENV_D)),
        str([s for a in audits.values() for s in secrets if s in a]),
    )
    check('audit: no command text or output is in it', not any(w in a for a in audits.values() for w in ('out-1', 'SUM-', 'BACK', 'HOME=', 'late')))
    printed = open(log_a).read() + b.text() + printed_c + printed_d
    check('agent: it never printed a code, a link or a password', not any(s in printed for s in secrets), printed[-300:])
    check('end: script(1) wrote no typescript file', not glob.glob(os.path.join(WORK, '**', 'typescript'), recursive=True))
except Exception:
    import traceback
    check('the run itself completes', False, traceback.format_exc()[-1500:])
finally:
    for home in homes:
        subprocess.run(['node', AGENT, 'stop'], cwd=WORK, env={**BASE_ENV, 'HOME': WORK, 'URLETC_TERM_HOME': home}, capture_output=True, timeout=60)
    for pr in procs:
        if pr.poll() is None:
            pr.kill()
    for s in SLEEPS:
        for pid in pids(s):
            try:
                os.kill(int(pid), signal.SIGKILL)
            except OSError:
                pass
    shutil.rmtree(WORK, ignore_errors=True)

print(f'\n=== term: {len(passed)} passed, {len(failed)} failed ===')
for f in failed:
    print('  FAIL', f)
    # Job logs need a signed-in account to read, while annotations are public through the
    # check-runs API, so on Actions each failure is also raised as one.
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e-term check failed::' + f.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
