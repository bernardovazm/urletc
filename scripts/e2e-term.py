"""E2E: terminal share (ARCHITECTURE 5.8) between the host agent and real browser contexts.

The agent is the single file the build serves (scripts/urletc-term.mjs bundled), downloaded
through the console card as a person would. It runs on a pseudo-terminal of its own, as it
would in a terminal window, so the host side is driven the way a person drives it: keys on its console,
including the Ctrl+] prefix. It runs with a throwaway HOME, state and runtime directory, so
the persistence check edits a scratch ~/.bashrc and `stop` reaches only this run's agents.
Rendezvous goes through the real relays under this build's namespace (VITE_RENDEZVOUS_NS),
which the agent is given as URLETC_NS. --lan is on because agent and browser share one host.

Asserted: a watch link shows the shell read-only and survives a reload; the viewer cap; a
control link types, is single-use and reconnects only its pinned tab; host approval and
refusal; pausing remote typing and stopping the share from the console; the shell's
allow-listed environment; that ending kills setsid and nohup jobs, writes no typescript
file and reports a changed ~/.bashrc; and that the view loads under the production CSP with
no violation; and that the console card downloads the program the build serves, which is
what every run here uses, and shows only commands it accepts; and that Windows is offered
urletc-term.exe from the latest release first, with the Node way behind it.
"""
import fcntl
import glob
import hashlib
import os
import pty
import re
import shutil
import signal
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
AGENT = os.path.join(REPO, 'scripts', 'urletc-term.mjs')
CONNECT_TIMEOUT = 90  # seconds; third-party relays are slow before they are wrong
PREFIX = b'\x1d'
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
WORK = tempfile.mkdtemp(prefix='urletc-term-e2e-')
HOME = os.path.join(WORK, 'home')
os.makedirs(HOME)
open(os.path.join(HOME, '.bash_profile'), 'w').write("PS1='term$ '\n")
open(os.path.join(HOME, '.bashrc'), 'w').write('# scratch rc for the terminal share e2e\n')
ENV = {
    'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
    'HOME': HOME,
    'SHELL': '/bin/bash',
    'LANG': 'C.UTF-8',
    'XDG_STATE_HOME': os.path.join(WORK, 'state'),
    'XDG_RUNTIME_DIR': os.path.join(WORK, 'run'),
    'URLETC_ORIGIN': BASE,
    'URLETC_NS': NS,
    # Must not reach the shared shell.
    'SSH_AUTH_SOCK': '/tmp/e2e-agent.sock',
    'DISPLAY': ':93',
    'FAKE_API_TOKEN': 'tok-must-not-leak',
}
os.makedirs(ENV['XDG_RUNTIME_DIR'], mode=0o700)


class Agent:
    def __init__(self, *args, lan=True):
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
        argv = ['node', AGENT, 'share', *(['--lan'] if lan else []), *args]
        self.proc = subprocess.Popen(argv, cwd=WORK, env=ENV, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        self.buf = b''
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        self.links = {}
        self.want = ('watch', 'control') if '--control' in args else ('watch',)
        found = wait_for(lambda: self._links(), 20)
        if not found:
            raise RuntimeError(f'agent printed no link: {self.text()[-800:]}')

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

    def _links(self):
        t = self.text()
        for kind in self.want:
            m = re.search(r'(https?://\S+#/' + kind + r'/[A-Za-z0-9_-]{43})', t)
            if m:
                self.links[kind] = m.group(1)
        return all(k in self.links for k in self.want)

    def has(self, s):
        return s in self.text()

    def key(self, b):
        os.write(self.master, b)

    def stop(self, timeout=15):
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        time.sleep(0.3)
        return self.text()


def open_link(browser, url):
    ctx = browser.new_context()
    ctx.add_init_script("window.__csp=[];document.addEventListener('securitypolicyviolation',e=>window.__csp.push(e.violatedDirective))")
    pg = ctx.new_page()
    pg.errors = []
    pg.on('console', lambda m: pg.errors.append(m.text) if m.type == 'error' else None)
    pg.on('pageerror', lambda e: pg.errors.append(str(e)))
    pg.goto(url)
    return pg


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


def session_pids(marker_word):
    out = subprocess.run(['pgrep', '-f', marker_word], capture_output=True, text=True).stdout.split()
    return [p for p in out if p.strip()]


print(f'> terminal share against {BASE}, namespace {NS or "(release)"}', flush=True)
check('setup: the served build has a test namespace', bool(NS), 'run against an e2e.sh build so the agent meets only this run')

with sync_playwright() as p:
    browser = p.chromium.launch()

    # ---------- the program, downloaded through the console card ----------
    # What a person runs is the single file the build serves, fetched the way the card offers
    # it, so every run below uses that download and not the checkout's script.
    pg = open_link(browser, BASE + '/#/t/term-share')
    card = pg.locator('details.card[data-tool="term-share"]')
    # Commands behind the card's closed More options have no rendered text, so every command
    # is read as text content.
    cmds = [t.strip() for t in card.locator('pre').all_text_contents()] if wait_for(lambda: card.locator('pre').count() >= 4, 30) else []
    served = urllib.request.urlopen(BASE + '/urletc-term.mjs', timeout=30).read()
    got = b''
    try:
        with pg.expect_download(timeout=30000) as dl:
            card.locator('a.term-download').click()
        path = os.path.join(WORK, dl.value.suggested_filename)
        dl.value.save_as(path)
        got = open(path, 'rb').read()
    except Exception as e:
        path = ''
        print('download failed:', str(e)[:200])
    check('card: Download saves urletc-term.mjs, byte for byte the file this origin serves', path.endswith('/urletc-term.mjs') and got == served and len(got) > 100_000, f'{path} {len(got)} vs {len(served)}')
    shown = card.locator('.term-sha').inner_text().strip() if card.locator('.term-sha').count() else ''
    check('card: the SHA-256 it shows is the served file\'s', shown == hashlib.sha256(served).hexdigest(), shown)
    check('card: the terminal alternative fetches that same URL', f'curl -fsSLO {BASE}/urletc-term.mjs' in cmds, str(cmds[:1]))
    check('card: on Linux it asks for nothing else', not card.locator('.term-elsewhere').count())
    check('card: Linux is not offered the Windows program', not card.locator('a.term-exe').count())
    check('card: it renders under the production CSP with no error', not pg.evaluate('window.__csp') and not pg.errors, str(pg.evaluate('window.__csp'))[:120] + ' ' + str(pg.errors[:2])[:200])
    shown_cmds = [t.strip() for t in card.locator('pre').all_inner_texts()]
    pg.context.close()
    if path and got == served:
        AGENT = path
    usage = subprocess.run(['node', AGENT, '--help'], cwd=WORK, env=ENV, capture_output=True, text=True, timeout=30)
    help_text = usage.stdout + usage.stderr
    check('download: it runs on its own, outside any checkout, and names the commit it was built from', AGENT == path and re.search(r'built from https://github\.com/\S+/commit/[0-9a-f]{7,}', help_text) is not None, help_text[-200:])
    accepted = set(re.findall(r'--[a-z][a-z-]*|\b(?:share|screen|stop)\b', help_text))
    words = [w for c in cmds if c.startswith('node urletc-term.mjs ') for w in c.split()[2:]]
    check('card: it lists the commands that share a terminal or the screen, give control and stop', {'share', 'screen', 'stop', '--control'} <= set(words), str(cmds))
    check('card: and the bare command that opens the menu, shown without opening anything', 'node urletc-term.mjs' in shown_cmds, str(shown_cmds))
    check('card: every subcommand and flag it shows is one the program accepts', bool(words) and set(words) <= accepted, str(sorted(set(words) - accepted)))
    # Windows gets the exe first, from the latest release, and the Node way behind it with the
    # download command its PowerShell runs; another system is told where the steps belong
    # instead of being offered a file it cannot run. Commands behind a closed <details> have
    # no rendered text, so they are read as text content.
    EXE_URL = 'https://github.com/bernardovazm/urletc/releases/latest/download/urletc-term.exe'

    def card_as(platform):
        ctx = browser.new_context()
        ctx.add_init_script("Object.defineProperty(Navigator.prototype,'platform',{get:()=>'%s'});Object.defineProperty(Navigator.prototype,'userAgentData',{get:()=>undefined})" % platform)
        pg = ctx.new_page()
        pg.goto(BASE + '/#/t/term-share')
        card = pg.locator('details.card[data-tool="term-share"]')
        wait_for(lambda: card.locator('pre').count() >= 4, 20)
        out = {
            'cmds': [t.strip() for t in card.locator('pre').all_text_contents()],
            'note': card.locator('.term-elsewhere').all_inner_texts(),
            'exe': card.locator('a.term-exe').get_attribute('href') if card.locator('a.term-exe').count() == 1 else None,
            'exe_first': card.locator('a.term-download').first.get_attribute('href') if card.locator('a.term-download').count() else None,
            'mjs': card.locator(f'a.term-download[href="{BASE}/urletc-term.mjs"]').count(),
            'text': card.inner_text(),
        }
        ctx.close()
        return out
    win = card_as('Win32')
    check('card: on Windows the first download is the exe from the latest release', win['exe'] == EXE_URL and win['exe_first'] == EXE_URL and not win['note'], str(win['exe']))
    check('card: and it names the SmartScreen prompt and the buttons that get past it', all(w in win['text'] for w in ('Windows protected your PC', 'More info', 'Run anyway')), win['text'][:300])
    check('card: the prompt-free way downloads the same exe with curl.exe and runs it', f'curl.exe -fsSLo urletc-term.exe {EXE_URL}' in win['cmds'] and '.\\urletc-term.exe' in win['cmds'], str(win['cmds']))
    check('card: the Node way on Windows fetches with curl.exe, which PowerShell does not alias', f'curl.exe -fsSLO {BASE}/urletc-term.mjs' in win['cmds'] and win['mjs'] == 1 and not any(c.startswith('curl -') for c in win['cmds']), str(win['cmds']))
    mac = card_as('MacIntel')
    check('card: a device that is neither is told to run the steps on the computer to share', len(mac['note']) == 1 and 'neither Windows nor Linux' in mac['note'][0], str(mac['note']))
    check('card: and it shows both ways, the exe and the single file', mac['exe'] == EXE_URL and mac['mjs'] == 1, f"{mac['exe']} {mac['mjs']}")

    # ---------- watch ----------
    a = Agent('--viewers', '1', '--name', 'e2e-host')
    v = open_link(browser, a.links['watch'])
    check('watch: the viewer connects and shows the shell', bool(wait_for(lambda: status(v) == 'Watching' and 'term$' in screen(v), CONNECT_TIMEOUT)), f'{status(v)} | {note(v)}')
    check('watch: the address bar keeps only #/watch, not the key', v.evaluate('location.hash') == '#/watch', v.evaluate('location.hash'))
    check(
        'watch: xterm renders under the production CSP with no violation or error',
        v.evaluate('window.__csp.length') == 0 and not v.errors and 'monospace' in v.evaluate("getComputedStyle(document.querySelector('.xterm-rows')).fontFamily"),
        f'{v.evaluate("window.__csp")} {v.errors[:3]}',
    )
    check('watch: the header names the host and the session code', 'e2e-host' in v.locator('.term-meta').inner_text() and re.search(r'session [0-9a-f]{4}-', v.locator('.term-meta').inner_text()) is not None)
    v.locator('.xterm-helper-textarea').focus()
    v.keyboard.type('echo VIEWERTYPED')
    v.keyboard.press('Enter')
    time.sleep(1.5)
    check('watch: typing in a viewer reaches nothing', not a.has('VIEWERTYPED'))
    a.key(b'echo HOSTTYPED-$((40+2))\r')
    check('watch: what the host types and its output reach the viewer', bool(wait_for(lambda: 'HOSTTYPED-42' in screen(v), 15)), screen(v)[-300:])
    v.reload()
    check('watch: a reload reconnects the same tab', bool(wait_for(lambda: status(v) == 'Watching' and 'HOSTTYPED-42' in screen(v), CONNECT_TIMEOUT)), f'{status(v)} | {note(v)}')
    v2 = open_link(browser, a.links['watch'])
    check(
        'watch: a device past --viewers is refused',
        bool(wait_for(lambda: status(v2) == 'Ended' and 'viewers' in note(v2), CONNECT_TIMEOUT)),
        f'{status(v2)} | {note(v2)}',
    )
    a.key(PREFIX + b'k')
    check('watch: Ctrl+] k stops sharing and tells the viewer', bool(wait_for(lambda: status(v) == 'Ended' and 'stopped sharing' in note(v), 15)), f'{status(v)} | {note(v)}')
    check('watch: the shell stays open on the host after k', a.proc.poll() is None and a.has('stays open here'))
    a.stop()
    v.context.close()
    v2.context.close()

    # ---------- control, no approval ----------
    a = Agent('--control', '--no-approve', '--allow-root')
    c = open_link(browser, a.links['control'])
    check('control: the device is admitted and can type', bool(wait_for(lambda: status(c) == 'Controlling', CONNECT_TIMEOUT)), f'{status(c)} | {note(c)}')
    type_in(c, 'echo SUM-$((6*7))')
    check('control: typed input runs and its output comes back', bool(wait_for(lambda: 'SUM-42' in screen(c), 15)), screen(c)[-300:])
    check('control: the host console shows what the controller ran', bool(wait_for(lambda: a.has('SUM-42'), 5)))
    type_in(c, 'printf "[%s|%s|%s|%s]\\n" "$SSH_AUTH_SOCK" "$DISPLAY" "$FAKE_API_TOKEN" "$TERM"')
    check('control: the shell gets no ssh-agent, display or token variables', bool(wait_for(lambda: '[|||xterm-256color]' in screen(c), 10)), screen(c)[-300:])
    c2 = open_link(browser, a.links['control'])
    check(
        'control: the link is single-use, a second device is refused',
        bool(wait_for(lambda: status(c2) == 'Ended' and 'already used' in note(c2), CONNECT_TIMEOUT)),
        f'{status(c2)} | {note(c2)}',
    )
    c.reload()
    check('control: the pinned tab reconnects after a reload', bool(wait_for(lambda: status(c) == 'Controlling', CONNECT_TIMEOUT)), f'{status(c)} | {note(c)}')
    a.key(PREFIX + b'v')
    check('control: Ctrl+] v pauses remote typing and the tab says so', bool(wait_for(lambda: 'paused' in status(c), 10)), status(c))
    type_in(c, 'echo FROZEN-TYPED')
    time.sleep(1.5)
    check('control: input sent while paused does not run', 'FROZEN-TYPED' not in a.text())
    a.key(PREFIX + b'v')
    wait_for(lambda: status(c) == 'Controlling', 10)
    type_in(c, 'setsid sleep 7341 & nohup sleep 7342 >/dev/null 2>&1 & echo "# added" >> ~/.bashrc; echo JOBS-STARTED')
    wait_for(lambda: 'JOBS-STARTED' in screen(c), 10)
    check('control: background jobs are running before the end', len(session_pids('sleep 734[12]')) == 2, str(session_pids('sleep 734[12]')))
    out = a.stop()
    check('end: setsid and nohup jobs started in the shell are gone', bool(wait_for(lambda: not session_pids('sleep 734[12]'), 5)), str(session_pids('sleep 734[12]')))
    check('end: the tab is told the session ended', bool(wait_for(lambda: status(c) == 'Ended', 10)), f'{status(c)} | {note(c)}')
    check('end: the changed ~/.bashrc is reported', 'Changed while control was shared' in out and '~/.bashrc' in out, out[-500:])
    check('end: script(1) wrote no typescript file', not os.path.exists(os.path.join(WORK, 'typescript')))
    audit = open(os.path.join(ENV['XDG_STATE_HOME'], 'urletc', 'term', 'audit.jsonl')).read()
    link_keys = [u.rsplit('/', 1)[1] for u in a.links.values()]
    check('end: the audit log records joins and never a link key', '"ev":"join"' in audit and not any(k in audit for k in link_keys))
    check('end: the audit log is private to this account', oct(os.stat(os.path.join(ENV['XDG_STATE_HOME'], 'urletc', 'term', 'audit.jsonl')).st_mode & 0o777) == '0o600')
    c.context.close()
    c2.context.close()

    # ---------- control, host approval ----------
    a = Agent('--control', '--allow-root')
    c = open_link(browser, a.links['control'])
    check('approve: the device waits for the host', bool(wait_for(lambda: status(c) == 'Waiting for the host', CONNECT_TIMEOUT)), f'{status(c)} | {note(c)}')
    check('approve: the host console asks, and says to allow only someone known', bool(wait_for(lambda: a.has('wants to type in this terminal') and a.has('Only allow someone you know'), 5)))
    asked_dev = re.search(r'Device ([0-9a-f]{8}) wants to type', a.text())
    check('approve: the tab shows the same device code the host is asked about', bool(asked_dev) and asked_dev.group(1) in note(c), f'{asked_dev and asked_dev.group(1)} | {note(c)}')
    a.key(PREFIX + b'y')
    check('approve: Ctrl+] y lets it type', bool(wait_for(lambda: status(c) == 'Controlling', 10)), status(c))
    a.stop()
    c.context.close()

    a = Agent('--control', '--allow-root')
    c = open_link(browser, a.links['control'])
    wait_for(lambda: status(c) == 'Waiting for the host', CONNECT_TIMEOUT)
    a.key(PREFIX + b'n')
    check('approve: Ctrl+] n refuses it and the tab says why', bool(wait_for(lambda: status(c) == 'Ended' and 'did not let' in note(c), 10)), f'{status(c)} | {note(c)}')
    a.stop()
    c.context.close()

    # ---------- addresses ----------
    # Without --lan the agent's own interface addresses never reach the browser. Read from
    # what the browser is handed once the agent's description has arrived, plus a few seconds
    # of trickled candidates. The agent gathers host candidates on every network, while a
    # server-reflexive one needs a STUN answer that some networks never give (werift's STUN
    # requests go unanswered on GitHub's runners), so this holds whether or not the two can
    # meet without host candidates.
    a = Agent(lan=False)
    ctx = browser.new_context()
    ctx.add_init_script(
        "window.__cands=[];window.__described=0;const add=RTCPeerConnection.prototype.addIceCandidate;"
        "RTCPeerConnection.prototype.addIceCandidate=function(c){window.__cands.push(String((c&&c.candidate)||''));return add.apply(this,arguments)};"
        "const srd=RTCPeerConnection.prototype.setRemoteDescription;"
        "RTCPeerConnection.prototype.setRemoteDescription=function(d){window.__described++;for(const l of String((d&&d.sdp)||'').split('\\r\\n'))if(l.startsWith('a=candidate'))window.__cands.push(l);return srd.apply(this,arguments)}"
    )
    pg = ctx.new_page()
    pg.goto(a.links['watch'])
    described = wait_for(lambda: pg.evaluate('window.__described'), CONNECT_TIMEOUT)
    time.sleep(5)
    got = [c for c in pg.evaluate('window.__cands') if ' typ ' in c]
    check(
        'addresses: without --lan the browser gets no host or IPv6 candidate from the agent',
        bool(described) and not any(' typ host' in c for c in got) and not any(re.search(r' [0-9a-fA-F]*:[0-9a-fA-F:]+ \d+ typ ', c) for c in got),
        f'agent description {"arrived" if described else "never arrived"}, tab {status(pg)!r}, candidates {got[:4]}',
    )
    a.stop()
    ctx.close()

    browser.close()

# ---------- refusals before anything starts ----------
groups = subprocess.run(['id', '-Gn'], capture_output=True, text=True).stdout.split()
root_equiv = os.getuid() == 0 or subprocess.run(['sudo', '-n', 'true'], capture_output=True).returncode == 0 or any(g in groups for g in ('docker', 'lxd', 'incus', 'libvirt', 'disk'))
r = subprocess.run(['node', AGENT, 'share', '--control'], cwd=WORK, env=ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
if root_equiv:
    check('root: --control on a root-equivalent account is refused without --allow-root', r.returncode == 2 and 'Not sharing control' in r.stderr, r.stderr[-300:])
else:
    print('SKIP root: this account cannot become root without a password')
    subprocess.run(['node', AGENT, 'stop'], cwd=WORK, env=ENV, capture_output=True)
r = subprocess.run(['node', AGENT, 'share', '--ttl', '30h'], cwd=WORK, env=ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
check('args: a time limit past 24 h is refused', r.returncode == 2 and '--ttl' in r.stderr, r.stderr[-200:])

shutil.rmtree(WORK, ignore_errors=True)
print(f'\n=== term: {len(passed)} passed, {len(failed)} failed ===')
for f in failed:
    print('  FAIL', f)
    # Job logs need a signed-in account to read, while annotations are public through the
    # check-runs API, so on Actions each failure is also raised as one.
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e-term check failed::' + f.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
