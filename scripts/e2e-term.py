"""E2E: terminal access (ARCHITECTURE 5.8) between urletc and real browser contexts and
command-line clients.

The program is the single file the build serves, downloaded through the console card as a
person would. Its agent runs in the foreground (`agent --no-tray`) or in the background
(`start`), with URLETC_TERM_HOME pointing all its files at a scratch folder and a scratch
HOME whose ~/.bashrc the persistence check edits. The command-line clients (`connect`, `run`)
get a state folder of their own, so the agent keys they pin are theirs. Rendezvous goes
through the real relays under this build's namespace (VITE_RENDEZVOUS_NS), which every process
is given as URLETC_NS. --lan is on where only meeting on this host matters.

Asserted: the card serves and describes the file every run here uses, and the file's old URL
redirects to it; on an account that can become root without a password, start without a
terminal refuses and on one asks "Start anyway? [y/N]", n exits 4 with nothing started and y
saves allowRoot and starts the agent; a link opens a shell
in the browser that runs commands with the allow-listed environment; a reload reattaches to
the same shell and replays it; a duplicated tab becomes a device of its own and leaves the
original's shell and key alone; a hello whose key exchange fails drops only that connection;
the bare #/shell form connects, and a second device gets a shell of its own; `connect` works through a pseudo-terminal and leaves with Ctrl+] q; a fourth
device is told the computer is busy; a tab closed without Leave keeps its shell waiting, and a
new device evicts it; `run` streams stdout and stderr apart, exits with the command's code and
kills what the command left running; a wrong password, a changed agent key
and a link for another agent are refused with their messages; Leave ends that shell and what
it started; new-password cuts everyone off, reports a changed ~/.bashrc, and the old link stops
working; Leave after the session ended forgets the values; #/shell and a link assigned to
location.hash in a tab showing the console are taken and open the terminal; `start` and `stop`; no host candidates leave without --lan; and the audit log holds no
password or link.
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


NS = namespace()
WORK = tempfile.mkdtemp(prefix='urletc-e2e-')
HOME = os.path.join(WORK, 'home')
STATE = os.path.join(WORK, 'state')
os.makedirs(HOME)
open(os.path.join(HOME, '.bash_profile'), 'w').write("PS1='term$ '\n")
open(os.path.join(HOME, '.bashrc'), 'w').write('# scratch rc for the terminal e2e\n')
ENV = {
    'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
    'HOME': HOME,
    'SHELL': '/bin/bash',
    'LANG': 'C.UTF-8',
    'URLETC_TERM_HOME': STATE,
    'URLETC_ORIGIN': BASE,
    'URLETC_NS': NS,
    # Must not reach the shell.
    'SSH_AUTH_SOCK': '/tmp/e2e-agent.sock',
    'DISPLAY': ':93',
    'FAKE_API_TOKEN': 'tok-must-not-leak',
}
CLIENT = {**ENV, 'URLETC_TERM_HOME': os.path.join(WORK, 'client')}
# Process names unique to this run, so a leftover from another run never counts.
TAG = random.randint(10000, 99999)
SLEEPS = [f'sleep {TAG}{i}' for i in range(4)]
procs = []


def cli(*args, env=None, stdin='', timeout=150):
    return subprocess.run(['node', AGENT, *args], cwd=WORK, env=env or ENV, input=stdin, capture_output=True, text=True, errors='replace', timeout=timeout)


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
    return p


def info(text):
    """Room, name, password, link and agent id from what status, start and new-password print."""
    def field(label, pattern=r'\S+'):
        m = re.search(r'^' + label + r'\s+(' + pattern + r')\s*$', text, re.M)
        return m.group(1) if m else ''
    v = {'room': field('Room'), 'name': field('Name'), 'shown': field('Password'), 'link': field('Link'), 'agent': field('Agent id', '[0-9a-f]{16}')}
    v['password'] = v['shown'].replace('-', '')
    return v


def codes(text, line='Connected'):
    """Device codes on status's Connected or Waiting line."""
    m = re.search(r'^' + line + r' (.*)$', text, re.M)
    return sorted(re.findall(r'\b([0-9a-f]{8}) \(', m.group(1))) if m else []


def exit_code(proc, timeout):
    try:
        return proc.wait(timeout)
    except subprocess.TimeoutExpired:
        return None


def pids(pattern):
    out = subprocess.run(['pgrep', '-f', pattern], capture_output=True, text=True).stdout.split()
    return [p for p in out if p.strip()]


def new_key():
    js = "crypto.subtle.generateKey('Ed25519',true,['sign','verify']).then(async k=>process.stdout.write(Buffer.from(await crypto.subtle.exportKey('pkcs8',k.privateKey)).toString('base64')))"
    return subprocess.run(['node', '-e', js], capture_output=True, text=True, timeout=30).stdout.strip()


def agent_json(**changes):
    path = os.path.join(STATE, 'agent.json')
    c = json.load(open(path))
    c.update(changes)
    with open(path, 'w') as f:
        json.dump(c, f)
    return c


def pin_of(v):
    """core.pinKey of the values. It hashes the room id they derive, so the checkout's core
    computes it rather than a copy of the derivation here."""
    js = "import(process.argv[1]).then(async c => process.stdout.write(await c.pinKey(await c.deriveShellRoom(...process.argv.slice(2)))))"
    core = 'file://' + os.path.join(REPO, 'src', 'p2p', 'term-core.mjs')
    return subprocess.run(['node', '-e', js, core, v['room'], v['name'], v['password']], capture_output=True, text=True, timeout=30).stdout.strip()


def agent_id_of(b64u):
    raw = base64.urlsafe_b64decode(b64u + '=' * (-len(b64u) % 4))
    return hashlib.sha256(raw).hexdigest()[:16]


class Agent:
    """`agent --no-tray` in the foreground, as a service manager runs it."""

    def __init__(self, *args):
        self.proc = subprocess.Popen(['node', AGENT, 'agent', '--no-tray', *args], cwd=WORK, env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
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


def on_terminal(args, env, answer, timeout=90):
    """The program on a pseudo-terminal of its own, as typed in a terminal window: `answer` and
    Enter are typed once it asks "Start anyway? [y/N]". (exit code, everything the terminal
    showed, what it showed after the question), or None for the code when it did not end."""
    master, slave = pty.openpty()
    proc = subprocess.Popen(['node', AGENT, *args], cwd=WORK, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    procs.append(proc)
    os.close(slave)
    buf, after = b'', None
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
        if after is None and b'Start anyway? [y/N] ' in buf:
            after = len(buf)
            os.write(master, answer.encode() + b'\n')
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


def open_page(browser, url, init=''):
    ctx = browser.new_context()
    ctx.add_init_script("window.__csp=[];document.addEventListener('securitypolicyviolation',e=>window.__csp.push(e.violatedDirective))")
    if init:
        ctx.add_init_script(init)
    pg = watch(ctx.new_page())
    pg.goto(url)
    return pg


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


def device(pg, name):
    """This tab's device code once it is connected to `name`, else ''."""
    m = re.fullmatch(re.escape(name) + r' · this device shows there as ([0-9a-f]{8})', status(pg))
    return m.group(1) if m else ''


def shell_pid(pg, label):
    type_in(pg, f'echo {label}-$$')
    m = wait_for(lambda: re.search(label + r'-(\d+)', screen(pg)), 15)
    return m.group(1) if m else ''


def fill_form(pg, v, shown=False):
    form = pg.locator('form.term-form')
    form.wait_for(timeout=30000)
    form.locator('input[name=room]').fill(v['room'].upper())
    form.locator('input[name=name]').fill(v['name'])
    form.locator('input[name=password]').fill(v['shown'] if shown else v['password'])
    form.locator('button[type=submit]').click()


def gone(pattern, timeout=10):
    return bool(wait_for(lambda: not pids(pattern), timeout))


print(f'> terminal access against {BASE}, namespace {NS or "(release)"}', flush=True)
check('setup: the served build has a test namespace', bool(NS), 'run against an e2e.sh build so the agent meets only this run')
secrets = []

try:
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # ---------- the program, downloaded through the console card ----------
        # What a person runs is the single file the build serves, fetched the way the card
        # offers it, so every run below uses that download and not the checkout's script. The
        # card is opened by its former id, which links already out there carry.
        pg = open_page(browser, BASE + '/#/t/term-share')
        card = pg.locator('details.card[data-tool="download"]')
        opened = wait_for(lambda: card.count() == 1, 30)
        check(
            'card: #/t/term-share, the old link, opens Download at #/t/download',
            bool(opened) and pg.evaluate('location.hash') == '#/t/download' and 'Download' in card.locator('summary').first.inner_text(),
            f"{pg.evaluate('location.hash')} {card.count()}",
        )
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
                card.locator('a.term-download').click()
            path = os.path.join(WORK, dl.value.suggested_filename)
            dl.value.save_as(path)
            got = open(path, 'rb').read()
        except Exception as e:
            print('download failed:', str(e)[:200])
        check('card: Download saves urletc.mjs, byte for byte the file this origin serves', path.endswith('/urletc.mjs') and got == served and len(got) > 100_000, f'{path} {len(got)} vs {len(served)}')
        sha = (card.locator('.term-sha').text_content() or '').strip() if card.locator('.term-sha').count() else ''
        check("card: the SHA-256 it shows is the served file's", sha == hashlib.sha256(served).hexdigest(), sha)
        check('card: the terminal alternative fetches that same URL', f'curl -fsSLO {BASE}/urletc.mjs' in cmds, str(cmds[:3]))
        text = card.inner_text()
        check('card: on Linux it says what the program does, to run it and what it prints', "The urletc program gives this computer's terminal to any device that has its room, name and password." in text and 'Run it. It keeps running in the background and prints a room, name and password.' in text, text[:300])
        check(
            'card: the warning line names what the values give and what revokes a link',
            "Anyone with the room, name and password can use that computer's terminal. A link you open stays in that browser's history: New password revokes it." in text,
            text[-300:],
        )
        connect_btn = card.locator('a.term-connect')
        check('card: Connect to a computer opens the #/shell form in a tab of its own', connect_btn.count() == 1 and connect_btn.get_attribute('href') == '/#/shell' and connect_btn.get_attribute('target') == '_blank')
        check('card: on Linux it asks for nothing else and offers no Windows program', not card.locator('.term-elsewhere').count() and not card.locator('a.term-exe').count())
        check('card: it renders under the production CSP with no error', not pg.evaluate('window.__csp') and not pg.errors, str(pg.evaluate('window.__csp'))[:120] + ' ' + str(pg.errors[:2])[:200])
        pg.context.close()
        if path and got == served:
            AGENT = path
        usage = cli('--help', timeout=30)
        help_text = usage.stdout + usage.stderr
        check('download: it runs on its own, outside any checkout, and names the commit it was built from', AGENT == path and re.search(r'built from https://github\.com/\S+/commit/[0-9a-f]{7,}', help_text) is not None, help_text[-200:])
        commands = {'start', 'agent', 'status', 'new-password', 'stop', 'connect', 'run'}
        flags = set(re.findall(r'--[a-z][a-z-]*', help_text))
        shown_cmds = [c.split()[2:] for c in cmds if c.startswith('node urletc.mjs')]
        bad = [w for c in shown_cmds for i, w in enumerate(c) if (i == 0 and w not in commands) or (w.startswith('--') and len(w) > 2 and w not in flags)]
        check('card: the bare command and status, new-password, stop, connect and run are all shown', [] in shown_cmds and {c[0] for c in shown_cmds if c} >= {'status', 'new-password', 'stop', 'connect', 'run'}, str(cmds))
        check('card: every subcommand and flag it shows is one the program accepts', bool(shown_cmds) and not bad, str(bad))

        # Windows gets the exe first, from the latest release, and the Node way behind it with
        # the download command its PowerShell runs; another system is told where the steps
        # belong instead of being offered a file it cannot run.
        def card_as(platform):
            ctx = browser.new_context()
            ctx.add_init_script("Object.defineProperty(Navigator.prototype,'platform',{get:()=>'%s'});Object.defineProperty(Navigator.prototype,'userAgentData',{get:()=>undefined})" % platform)
            pg = ctx.new_page()
            pg.goto(BASE + '/#/t/download')
            card = pg.locator('details.card[data-tool="download"]')
            wait_for(lambda: card.locator('pre').count() >= 4, 20)
            out = {
                'cmds': [t.strip() for t in card.locator('pre').all_text_contents()],
                'note': card.locator('.term-elsewhere').all_inner_texts(),
                'exe': card.locator('a.term-exe').get_attribute('href') if card.locator('a.term-exe').count() == 1 else None,
                'exe_first': card.locator('a.term-download').first.get_attribute('href') if card.locator('a.term-download').count() else None,
                'mjs': card.locator(f'a.term-download[href="{BASE}/urletc.mjs"]').count(),
                'release': card.locator('a', has_text='SHA-256 and commit').get_attribute('href') if card.locator('a', has_text='SHA-256 and commit').count() == 1 else None,
                'text': card.inner_text(),
            }
            ctx.close()
            return out
        win = card_as('Win32')
        check('card: on Windows the first download is the exe from the latest release', win['exe'] == EXE_URL and win['exe_first'] == EXE_URL and not win['note'], str(win['exe']))
        check('card: and it names its size and where its SHA-256 and commit are', 'Windows 10 or 11 · 102 MB · SHA-256 and commit' in win['text'] and win['release'] == RELEASE_URL, f"{win['text'][:300]} {win['release']}")
        check('card: and it says to open it and where its icon goes', 'Open it. Its icon goes to the notification area with a room, name and password.' in win['text'], win['text'][:300])
        check('card: and it names the SmartScreen prompt and the buttons that get past it', all(w in win['text'] for w in ('Windows protected your PC', 'More info', 'Run anyway')), win['text'][:300])
        check('card: the prompt-free way downloads the same exe with curl.exe and runs it', f'curl.exe -fsSLo urletc.exe {EXE_URL}' in win['cmds'] and '.\\urletc.exe' in win['cmds'], str(win['cmds']))
        check('card: the Node way on Windows fetches with curl.exe, which PowerShell does not alias', f'curl.exe -fsSLO {BASE}/urletc.mjs' in win['cmds'] and win['mjs'] == 1 and not any(c.startswith('curl -') for c in win['cmds']), str(win['cmds']))
        mac = card_as('MacIntel')
        check('card: a device that is neither is told to get the program on the computer to reach', len(mac['note']) == 1 and 'neither Windows nor Linux' in mac['note'][0], str(mac['note']))
        check('card: and it shows both ways, the exe and the single file', mac['exe'] == EXE_URL and mac['mjs'] == 1, f"{mac['exe']} {mac['mjs']}")

        # ---------- refusal before anything starts ----------
        groups = subprocess.run(['id', '-Gn'], capture_output=True, text=True).stdout.split()
        root_equiv = os.getuid() == 0 or subprocess.run(['sudo', '-n', 'true'], capture_output=True).returncode == 0 or any(g in groups for g in ('docker', 'lxd', 'incus', 'libvirt', 'disk'))
        if root_equiv:
            r = cli('agent', '--no-tray', timeout=60)
            check('root: on a root-equivalent account the agent does not start without --allow-root', r.returncode == 1 and 'did not start' in r.stderr and '--allow-root' in r.stderr, (r.stdout + r.stderr)[-300:])
            # start on a terminal asks instead, once: No ends it with 4 and nothing more, a yes
            # is saved, and without a terminal it refuses before anything runs.
            asked = {**ENV, 'URLETC_TERM_HOME': os.path.join(WORK, 'asked')}
            asked_json = os.path.join(asked['URLETC_TERM_HOME'], 'agent.json')
            r = cli('start', env=asked, timeout=60)
            check(
                'root: without a terminal start refuses too, naming --allow-root, and starts nothing',
                r.returncode == 1 and 'did not start' in r.stderr and '--allow-root' in r.stderr and cli('status', env=asked).returncode == 3,
                (r.stdout + r.stderr)[-300:],
            )
            code, shown, after = on_terminal(['start'], asked, 'n')
            check(
                'root: on a terminal start explains and asks "Start anyway? [y/N]"',
                'could take over this whole computer, not just this account.' in shown and 'Start anyway? [y/N] ' in shown and 'did not start' not in shown,
                shown[-400:],
            )
            check(
                'root: n ends start with exit 4, nothing printed after the answer, no agent, and no allowRoot saved',
                code == 4 and after.strip() == 'n' and cli('status', env=asked).returncode == 3 and json.load(open(asked_json))['allowRoot'] is False,
                f'{code} {after!r}',
            )
            code, shown, after = on_terminal(['start'], asked, 'y')
            check(
                'root: y saves allowRoot and starts the agent, which prints its values',
                code == 0 and info(after)['link'] and cli('status', env=asked).returncode == 0 and json.load(open(asked_json))['allowRoot'] is True,
                f'{code} {after[-400:]!r}',
            )
            cli('stop', env=asked)
            code, shown, _ = on_terminal(['start'], asked, 'n')
            check('root: a later start does not ask again', code == 0 and 'Start anyway?' not in shown and info(shown)['link'], f'{code} {shown[-300:]!r}')
            cli('stop', env=asked)
        else:
            print('SKIP root: this account cannot become root without a password')

        # ---------- the agent, and a shell in the browser ----------
        a = Agent('--lan', '--allow-root')
        st = cli('status')
        v1 = info(st.stdout)
        secrets += [v1['password'], v1['shown'], v1['link']]
        check(
            'status: room, name, password, link and agent id, and nobody connected',
            st.returncode == 0 and len(v1['room']) == 8 and v1['name'] and len(v1['password']) == 12 and v1['agent']
            and v1['link'] == f"{BASE}/#/shell/{v1['room']}/{v1['name']}/{v1['password']}/{v1['agent']}" and 'Nobody is connected.' in st.stdout,
            st.stdout + st.stderr,
        )
        name = v1['name']
        t1 = open_page(browser, v1['link'])
        code1 = wait_for(lambda: device(t1, name) if 'term$' in screen(t1) else '', CONNECT_TIMEOUT)
        check('browser: the link opens a shell and the tab names this device', bool(code1), f'{status(t1)} | {note(t1)}')
        check('browser: the address bar keeps only #/shell', t1.evaluate('location.hash') == '#/shell', t1.evaluate('location.hash'))
        type_in(t1, 'echo SUM-$((6*7))')
        check('browser: typed input runs and its output comes back', bool(wait_for(lambda: 'SUM-42' in screen(t1), 15)), screen(t1)[-300:])
        type_in(t1, 'printf "[%s|%s|%s|%s|%s]\\n" "$SSH_AUTH_SOCK" "$DISPLAY" "$FAKE_API_TOKEN" "$TERM" "$PWD"')
        check('browser: the shell starts at home, with no ssh-agent, display or token variables', bool(wait_for(lambda: f'[|||xterm-256color|{HOME}]' in screen(t1), 10)), screen(t1)[-300:])
        check(
            'browser: xterm renders under the production CSP with no violation or error',
            t1.evaluate('window.__csp.length') == 0 and not t1.errors and 'monospace' in t1.evaluate("getComputedStyle(document.querySelector('.xterm-rows')).fontFamily"),
            f'{t1.evaluate("window.__csp")} {t1.errors[:3]}',
        )
        pid_a = shell_pid(t1, 'PIDA')
        t1.reload()
        back = wait_for(lambda: device(t1, name) == code1 and 'SUM-42' in screen(t1), CONNECT_TIMEOUT)
        check('reload: the same device reconnects and the shell output is replayed', bool(back), f'{status(t1)} | {screen(t1)[-200:]}')
        pid_b = shell_pid(t1, 'PIDB')
        check('reload: it is the same shell', bool(pid_a) and pid_a == pid_b, f'{pid_a} {pid_b}')

        # ---------- a duplicated tab ----------
        # Duplicate tab copies sessionStorage, device id included, into another page of the
        # same browser; on one id the two would take the shell from each other every few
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
        code_dup = wait_for(lambda: device(dup, name) if 'term$' in screen(dup) else '', CONNECT_TIMEOUT)
        dev_dup = safe(lambda: dup.evaluate(DEVICE_ID))
        check('duplicate tab: a copy of a connected tab connects with its values as a device of its own', bool(code_dup) and code_dup != code1 and dev_dup and dev_dup != dev_a, f'{code_dup} {code1} | {status(dup)} | {note(dup)}')
        pid_dup = shell_pid(dup, 'PIDD')
        check('duplicate tab: it gets a shell of its own', bool(pid_dup) and pid_dup != pid_a, f'{pid_dup} {pid_a}')
        time.sleep(8)  # longer than a dropped peer takes to reconnect
        pid_kept = shell_pid(t1, 'PIDE')
        check("duplicate tab: the original keeps its connection and its shell", device(t1, name) == code1 and pid_kept == pid_a and device(dup, name) == code_dup, f'{status(t1)} | {note(t1)} | {pid_kept} {pid_a}')
        check("duplicate tab: the original's key, unused for over a day but held by an open page, is kept", aged and t1.evaluate(KEY_EXISTS, dev_a), f'aged {aged}')
        dup.get_by_role('button', name='Leave').click()
        wait_for(lambda: status(dup) == 'Ended', 15)
        dup.close()

        # ---------- a hello whose key exchange fails ----------
        tx = open_page(browser, v1['link'], init=REFUSE_X25519)
        code_tx = wait_for(lambda: device(tx, name) if 'term$' in screen(tx) else '', CONNECT_TIMEOUT)
        check('hello: a key exchange that fails drops that connection, and the next hello connects', bool(code_tx) and tx.evaluate('window.__x25519Refused === true'), f'{status(tx)} | {note(tx)}')
        check('hello: and the failure leaves no uncaught error', not [e for e in tx.errors if 'small-order' in e or 'OperationError' in e], str(tx.errors[:3]))
        tx.get_by_role('button', name='Leave').click()
        wait_for(lambda: status(tx) == 'Ended', 15)
        tx.context.close()

        # ---------- the form, a second device ----------
        t2 = open_page(browser, BASE + '/#/shell')
        fill_form(t2, v1, shown=True)
        code2 = wait_for(lambda: device(t2, name) if 'term$' in screen(t2) else '', CONNECT_TIMEOUT)
        check('form: room, name and password typed into bare #/shell connect', bool(code2), f'{status(t2)} | {note(t2)}')
        check('form: nothing typed reaches the address bar', t2.evaluate('location.href').endswith('#/shell') and v1['password'] not in t2.evaluate('location.href'), t2.evaluate('location.href'))
        pid_2 = shell_pid(t2, 'PIDC')
        check('form: a second device gets a shell of its own', bool(pid_2) and pid_2 != pid_a and code2 != code1, f'{pid_2} {pid_a}')

        # ---------- connect, through a pseudo-terminal ----------
        con = Console('-', '--lan')
        wait_for(lambda: 'Link:' in con.text(), 15)
        con.key((v1['link'] + '\r').encode())
        m = wait_for(lambda: re.search(r'Connected to ' + re.escape(name) + r'\. This device shows there as ([0-9a-f]{8})\.', con.text()), CONNECT_TIMEOUT)
        code3 = m.group(1) if m else ''
        check('connect: "-" reads the link, and it says which device this is', bool(code3), con.text()[-400:])
        wait_for(lambda: 'term$' in con.text(), 15)
        con.key(b'echo CLI-$((2*21))\r')
        check('connect: typed input runs there and comes back', bool(wait_for(lambda: 'CLI-42' in con.text(), 15)), con.text()[-300:])
        st = cli('status')
        check('status: lists the three connected devices', codes(st.stdout) == sorted([code1, code2, code3]), st.stdout)

        # ---------- a fourth device ----------
        t3 = open_page(browser, v1['link'])
        check('busy: a fourth device is told the computer is busy', bool(wait_for(lambda: status(t3) == f'{name} already has 3 devices connected.', CONNECT_TIMEOUT)), f'{status(t3)} | {note(t3)}')
        con.key(b'\x1dq')
        check('connect: Ctrl+] q leaves and exits 0', exit_code(con.proc, 20) == 0, f'{con.proc.returncode} {con.text()[-300:]}')
        st = wait_for(lambda: (lambda s: s if codes(s.stdout) == sorted([code1, code2]) else None)(cli('status')), 15)
        check('connect: leaving ends its shell at once instead of keeping it for a reattach', bool(st) and 'Waiting' not in st.stdout, st.stdout if st else '')

        # ---------- a dropped device, and eviction ----------
        t3.reload()
        code4 = wait_for(lambda: device(t3, name) if 'term$' in screen(t3) else '', CONNECT_TIMEOUT)
        check('busy: with a shell free again the same tab connects', bool(code4), f'{status(t3)} | {note(t3)}')
        t3.context.close()
        st = wait_for(lambda: (lambda s: s if codes(s.stdout, 'Waiting  ') == [code4] else None)(cli('status')), 60)
        check('drop: a tab closed without Leave keeps its shell waiting for it', bool(st) and codes(st.stdout) == sorted([code1, code2]) and '2 minutes' in st.stdout, st.stdout if st else '')

        # ---------- run ----------
        cmd = f'echo out-1; echo err-1 >&2; setsid {SLEEPS[3]} >/dev/null 2>&1 </dev/null & sleep 3; echo out-2; exit 7'
        rc, out, err = spawn('run', '-', '--lan', '--', cmd, stdin=v1['link'] + '\n').result()
        lines = [line.rstrip('\n') for _, line in out]
        check('run: stdout and stderr arrive apart and it exits with the code', rc == 7 and lines == ['out-1', 'out-2'] and 'err-1' in err and 'err-1' not in ''.join(lines), f'{rc} {lines} {err[-300:]}')
        check('run: output streams while the command runs', len(out) == 2 and out[1][0] - out[0][0] > 2, str([round(t, 1) for t, _ in out]))
        check('run: what the command left running is killed when it ends', gone(SLEEPS[3]), str(pids(SLEEPS[3])))
        st = cli('status')
        check('run: with every shell taken it evicted the one waiting longest', 'Waiting' not in st.stdout and code4 not in st.stdout, st.stdout)
        r = cli('run', '-', '--lan', '--', 'hostname', env=CLIENT, stdin=v1['link'] + '\n')
        check("run: the card's run - -- hostname prints the computer's name and exits 0", r.returncode == 0 and r.stdout.strip() == socket.gethostname(), f'{r.returncode} {r.stdout} {r.stderr[-300:]}')
        wrong = {**CLIENT, 'URLETC_TERM_ROOM': v1['room'], 'URLETC_TERM_NAME': name, 'URLETC_TERM_PASSWORD': v1['password'][::-1]}
        r = cli('run', '--lan', '--timeout', '20', '--', 'true', env=wrong)
        check('run: a wrong password finds no agent and exits 255', r.returncode == 255 and 'No agent answered within 20 s' in r.stderr, f'{r.returncode} {r.stderr[-300:]}')

        # ---------- Leave, and what the shell started ----------
        type_in(t1, f'setsid {SLEEPS[0]} & nohup {SLEEPS[1]} >/dev/null 2>&1 & echo "# added" >> ~/.bashrc; echo JOBS-STARTED')
        wait_for(lambda: 'JOBS-STARTED' in screen(t1), 10)
        check('leave: background jobs are running before it', bool(wait_for(lambda: pids(SLEEPS[0]) and pids(SLEEPS[1]), 10)), f'{pids(SLEEPS[0])} {pids(SLEEPS[1])}')
        t1.get_by_role('button', name='Leave').click()
        check('leave: the tab says the shell there has ended', bool(wait_for(lambda: status(t1) == 'Ended' and 'shell there has ended' in note(t1), 15)), f'{status(t1)} | {note(t1)}')
        check('leave: setsid and nohup jobs started in that shell are gone', gone(SLEEPS[0]) and gone(SLEEPS[1]), f'{pids(SLEEPS[0])} {pids(SLEEPS[1])}')
        t1.reload()
        check('leave: a reload afterwards shows the form, not the old values', bool(wait_for(lambda: t1.locator('form.term-form').count() == 1, 30)), status(t1))
        t1.context.close()

        # ---------- new-password ----------
        r = cli('new-password')
        v2 = info(r.stdout)
        secrets += [v2['password'], v2['shown'], v2['link']]
        check(
            'new-password: same room, name and agent, a new password, printed',
            r.returncode == 0 and v2['room'] == v1['room'] and v2['name'] == name and v2['agent'] == v1['agent'] and len(v2['password']) == 12 and v2['password'] != v1['password'],
            r.stdout + r.stderr,
        )
        check('new-password: the connected tab is cut off and told why', bool(wait_for(lambda: status(t2) == 'Ended' and 'password was changed' in note(t2), 20)), f'{status(t2)} | {note(t2)}')
        report = wait_for(lambda: re.search(r'^Changed while .*$', a.text(), re.M), 30)
        check('new-password: the changed ~/.bashrc is reported, naming the device that was there', bool(report) and '~/.bashrc' in report.group(0) and code1 in report.group(0), a.text()[-500:])
        t2.get_by_role('button', name='Leave').click()
        check(
            'leave: after the session ended, Leave forgets the values and shows the empty form',
            bool(wait_for(lambda: safe(lambda: t2.locator('form.term-form').count() == 1), 30))
            and safe(lambda: t2.evaluate("sessionStorage.getItem('urletc-term-shell')"), '') is None
            and safe(lambda: t2.evaluate('location.hash')) == '#/shell',
            f'{status(t2)} | {safe(lambda: t2.evaluate("location.hash"))}',
        )
        t2.context.close()
        old = spawn('run', '-', '--lan', '--timeout', '20', '--', 'true', stdin=v1['link'] + '\n')
        t4 = open_page(browser, v1['link'])
        check('new-password: the old link finds nothing in the browser', bool(wait_for(lambda: status(t4).startswith('Still looking. urletc has to be running on that computer'), 45)), f'{status(t4)} | {note(t4)}')
        t4.context.close()
        rc, _, err = old.result()
        check('new-password: nor from the command line', rc == 255 and 'No agent answered' in err, f'{rc} {err[-300:]}')

        # ---------- pinned agent keys ----------
        typed = {**CLIENT, 'URLETC_TERM_ROOM': v2['room'], 'URLETC_TERM_NAME': name, 'URLETC_TERM_PASSWORD': v2['shown']}
        r = cli('run', '--lan', '--', 'echo', 'PINNED', env=typed)
        known_file = os.path.join(CLIENT['URLETC_TERM_HOME'], 'known.json')
        known = json.load(open(known_file)) if os.path.exists(known_file) else {}
        check(
            'pin: values without an agent id pin the key that answered',
            r.returncode == 0 and r.stdout.strip() == 'PINNED' and agent_id_of(known.get(pin_of(v2), '')) == v2['agent'] and oct(os.stat(known_file).st_mode & 0o777) == '0o600',
            f'{r.returncode} {r.stdout} {r.stderr[-200:]} {known}',
        )
        tk = open_page(browser, BASE + '/#/shell')
        fill_form(tk, v2)
        wait_for(lambda: device(tk, name), CONNECT_TIMEOUT)
        pins = json.loads(tk.evaluate("localStorage.getItem('urletc-term-pins') || '{}'"))
        check('pin: the browser pins it the same way', agent_id_of(pins.get(pin_of(v2), '')) == v2['agent'], f'{status(tk)} {pins}')
        tk.get_by_role('button', name='Leave').click()
        wait_for(lambda: status(tk) == 'Ended', 15)

        # ---------- a link opened in a tab showing the console ----------
        # Only the fragment changes, so the page has to take the link and reload by itself.
        hc = open_page(browser, BASE + '/')
        hc.wait_for_selector('.composer', timeout=30000)
        hc.evaluate("location.hash = '#/shell'")
        check('hash: #/shell entered in a console tab opens the terminal form', bool(wait_for(lambda: safe(lambda: hc.locator('form.term-form').count() == 1), 30)), status(hc))
        hc.evaluate('h => { location.hash = h }', v2['link'].split('#', 1)[1])
        code_hc = wait_for(lambda: device(hc, name) if 'term$' in screen(hc) else '', CONNECT_TIMEOUT)
        check('hash: a link assigned to location.hash there is taken and connects', bool(code_hc), f'{status(hc)} | {note(hc)}')
        check('hash: and the address bar keeps only #/shell', safe(lambda: hc.evaluate('location.hash')) == '#/shell', str(safe(lambda: hc.evaluate('location.hash'))))
        hc.get_by_role('button', name='Leave').click()
        wait_for(lambda: status(hc) == 'Ended', 15)
        hc.context.close()

        r = cli('stop')
        check('stop: it stops the agent, which exits 0', r.returncode == 0 and 'Stopped.' in r.stdout and exit_code(a.proc, 20) == 0, f'{r.stdout}{r.stderr} {a.proc.poll()}')
        out_a = a.text()
        check('agent: it never printed a password or a link', not any(s in out_a for s in secrets), out_a[-300:])

        # ---------- start, with another key ----------
        agent_json(key=new_key())
        r = cli('start', '--lan', '--allow-root')
        v3 = info(r.stdout)
        secrets += [v3['link']]
        check(
            'start: it starts the agent in the background and prints the same values with the new agent id',
            r.returncode == 0 and (v3['room'], v3['name'], v3['password']) == (v2['room'], name, v2['password']) and v3['agent'] and v3['agent'] != v2['agent'],
            r.stdout + r.stderr,
        )
        saved = json.load(open(os.path.join(STATE, 'agent.json')))
        log = os.path.join(STATE, 'agent.log')
        check('start: its options are saved and its log is private', saved['lan'] is True and saved['allowRoot'] is True and oct(os.stat(log).st_mode & 0o777) == '0o600', str({k: saved[k] for k in ('lan', 'allowRoot')}))
        r = cli('start')
        check('start: a second start finds it running and prints its values', r.returncode == 0 and info(r.stdout)['agent'] == v3['agent'], r.stdout + r.stderr)
        changed = spawn('run', '--lan', '--timeout', '40', '--', 'true', env=typed)
        other = spawn('run', '-', '--lan', '--timeout', '40', '--', 'true', stdin=re.sub(r'/[0-9a-f]{16}$', '/' + v2['agent'], v3['link']) + '\n')
        # Leave cleared the values, so a reload shows the form.
        tk.reload()
        fill_form(tk, v2)
        check(
            "pin: the browser refuses another computer's key for pinned values",
            bool(wait_for(lambda: status(tk).startswith('This is not the computer these values reached before: its key changed.'), CONNECT_TIMEOUT)),
            f'{status(tk)} | {note(tk)}',
        )
        tk.context.close()
        rc, _, err = changed.result()
        check('pin: so does the command line, with exit 255', rc == 255 and 'its key changed' in err, f'{rc} {err[-300:]}')
        r = cli('run', '-', '--lan', '--', 'echo', 'NEWKEY', env=CLIENT, stdin=v3['link'] + '\n')
        check('pin: a link naming the agent reaches it whatever is pinned', r.returncode == 0 and r.stdout.strip() == 'NEWKEY', f'{r.returncode} {r.stdout} {r.stderr[-200:]}')
        rc, _, err = other.result()
        check('pin: a link naming another agent is refused with exit 255', rc == 255 and 'not the one this link names' in err, f'{rc} {err[-300:]}')
        r = cli('stop')
        st = cli('status')
        check('stop: the background agent stops, and status then exits 3', r.returncode == 0 and 'Stopped.' in r.stdout and st.returncode == 3, f'{r.stdout}{r.stderr} | {st.returncode}')

        # ---------- addresses ----------
        # Without --lan the agent's own interface addresses never reach the browser. Read from
        # what the browser is handed once the agent's description has arrived, plus a few
        # seconds of trickled candidates. The agent gathers host candidates on every network,
        # while a server-reflexive one needs a STUN answer that some networks never give
        # (werift's STUN requests go unanswered on GitHub's runners), so this holds whether or
        # not the two can meet without host candidates.
        agent_json(lan=False)
        a = Agent('--allow-root')
        link = info(cli('status').stdout)['link']
        ctx = browser.new_context()
        ctx.add_init_script(
            "window.__cands=[];window.__described=0;const add=RTCPeerConnection.prototype.addIceCandidate;"
            "RTCPeerConnection.prototype.addIceCandidate=function(c){window.__cands.push(String((c&&c.candidate)||''));return add.apply(this,arguments)};"
            "const srd=RTCPeerConnection.prototype.setRemoteDescription;"
            "RTCPeerConnection.prototype.setRemoteDescription=function(d){window.__described++;for(const l of String((d&&d.sdp)||'').split('\\r\\n'))if(l.startsWith('a=candidate'))window.__cands.push(l);return srd.apply(this,arguments)}"
        )
        pg = ctx.new_page()
        pg.goto(link)
        described = wait_for(lambda: pg.evaluate('window.__described'), CONNECT_TIMEOUT)
        time.sleep(5)
        cands = [c for c in pg.evaluate('window.__cands') if ' typ ' in c]
        check(
            'addresses: without --lan the browser gets no host or IPv6 candidate from the agent',
            bool(described) and not any(' typ host' in c for c in cands) and not any(re.search(r' [0-9a-fA-F]*:[0-9a-fA-F:]+ \d+ typ ', c) for c in cands),
            f'agent description {"arrived" if described else "never arrived"}, tab {status(pg)!r}, candidates {cands[:4]}',
        )
        ctx.close()
        a.stop()
        browser.close()

    # ---------- what stays behind ----------
    audit_file = os.path.join(STATE, 'audit.jsonl')
    audit = open(audit_file).read()
    events = {json.loads(line)['ev'] for line in audit.splitlines() if line.strip()}
    want = {'start', 'connect', 'leave', 'end', 'busy', 'evict', 'run', 'exit', 'new-password', 'changed', 'stop'}
    check('audit: shells, drops, commands, busy, eviction, new-password and stop are recorded', want <= events, str(sorted(want - events)))
    check('audit: no password or link is in it, and it is private to this account', not any(s and s in audit for s in secrets) and oct(os.stat(audit_file).st_mode & 0o777) == '0o600')
    check('audit: no command text or output is in it', 'out-1' not in audit and 'PINNED' not in audit and 'SUM-' not in audit)
    check('end: script(1) wrote no typescript file', not glob.glob(os.path.join(WORK, '**', 'typescript'), recursive=True))
except Exception:
    import traceback
    check('the run itself completes', False, traceback.format_exc()[-1500:])
finally:
    for home in (STATE, os.path.join(WORK, 'asked')):
        subprocess.run(['node', AGENT, 'stop'], cwd=WORK, env={**ENV, 'URLETC_TERM_HOME': home}, capture_output=True, timeout=60)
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
