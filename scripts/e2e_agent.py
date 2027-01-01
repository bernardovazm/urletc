"""What e2e-control.py, e2e-sound.py and e2e-mic.py share: an agent on this host that takes requests as a Windows
computer does and writes what it would do there to a file (URLETC_TERM_CONTROL_FILE), and pages of
the build, one of which shares a stand-in for a monitor."""
import glob
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time

BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
AGENT = os.path.join(REPO, 'scripts', 'urletc.mjs')
CONNECT = 90  # seconds; third-party relays are slow before they are wrong
passed, failed = [], []


def check(name, cond, extra=''):
    (passed if cond else failed).append(f'{name}{": " + extra if extra and not cond else ""}')
    print(('PASS' if cond else 'FAIL'), name, extra if not cond else '', flush=True)


def poll(fn, timeout, page):
    """fn() until it is true, with the page's events handled meanwhile."""
    end = time.time() + timeout
    val = fn()
    while not val and time.time() < end:
        page.wait_for_timeout(150)
        val = fn()
    return val


def namespace():
    if os.environ.get('E2E_NS'):
        return os.environ['E2E_NS']
    for f in glob.glob(os.path.join(REPO, 'dist', 'assets', 'session-*.js')):
        m = re.search(r'`urletc-([A-Za-z0-9]+)`', open(f, encoding='utf-8').read())
        if m:
            return m.group(1)
    return ''


class Computer:
    """An agent named desk in a room of its own."""

    def __init__(self):
        self.work = tempfile.mkdtemp(prefix='urletc-control-')
        self.wrote = os.path.join(self.work, 'inputs')
        open(self.wrote, 'w').close()
        self.code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
        self.env = {
            'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'SHELL': '/bin/bash', 'LANG': 'C.UTF-8', 'HOME': self.work, 'URLETC_ORIGIN': BASE,
            'URLETC_NS': namespace(), 'URLETC_TERM_HOME': os.path.join(self.work, 'state'), 'URLETC_TERM_CONTROL_FILE': self.wrote,
        }
        # Asking is on by default; the suites turn it on where asking is what they check.
        self.cli('ask', 'off')
        self.start()

    def start(self):
        self.agent = subprocess.Popen(['node', AGENT, 'agent', '--no-tray', '--room', self.code, '--name', 'desk', '--allow-root'], cwd=self.work,
                                      env=self.env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT, start_new_session=True)

    def cli(self, *args):
        return subprocess.run(['node', AGENT, *args], cwd=self.work, env=self.env, capture_output=True, text=True, timeout=60)

    def lines(self, start=0):
        return open(self.wrote).read().splitlines()[start:]

    def audit(self):
        return open(os.path.join(self.work, 'state', 'audit.jsonl')).read().splitlines()

    def close(self):
        self.cli('stop')
        if self.agent.poll() is None:
            os.killpg(self.agent.pid, signal.SIGKILL)
        shutil.rmtree(self.work, ignore_errors=True)


# The monitor: a picture whose settings say so, as Chromium's do. `__surface` changes what is shared,
# and with `__tone` it comes with that tone as its sound, as the ticked box of the picker has it.
MONITOR = """
  window.__surface = 'monitor'
  navigator.mediaDevices.getDisplayMedia = async () => {
    if (window.__refuse) throw new DOMException('', 'NotAllowedError')
    const c = document.createElement('canvas'); c.width = window.__width ?? 1280; c.height = 720
    const g = c.getContext('2d')
    setInterval(() => { g.fillStyle = '#204060'; g.fillRect(0, 0, 1280, 720); g.fillStyle = '#fff'; g.fillRect((Date.now() / 20) % 1200, 0, 40, 720) }, 100)
    const s = c.captureStream(12), t = s.getVideoTracks()[0], settings = t.getSettings.bind(t)
    t.getSettings = () => ({ ...settings(), displaySurface: window.__surface })
    Object.defineProperty(t, 'label', { get: () => 'screen:0:0' })
    if (window.__tone) {
      const ctx = new AudioContext({ sampleRate: 48000 }), o = new OscillatorNode(ctx, { frequency: window.__tone }), d = ctx.createMediaStreamDestination()
      o.connect(new GainNode(ctx, { gain: 0.3 })).connect(d); o.start(); void ctx.resume()
      s.addTrack(d.stream.getAudioTracks()[0])
    }
    return s
  }
"""
COVER_OFF = "setInterval(() => window.dispatchEvent(new CustomEvent('wt:cover-video', { detail: false })), 500)"


# What a page shows and has open, for a check on a picture that never came: `was` keeps the connections.
KEEP_PCS = """(() => { const R = window.RTCPeerConnection; const was = (window.__was = [])
  window.RTCPeerConnection = class extends R { constructor(...a) { super(...a); was.push(this) } } })();"""
STANDS = """() => ({
  tiles: [...document.querySelectorAll('.stage-tile')].map((e) => [e.className, e.querySelector('.tile-name')?.textContent, e.querySelector('video')?.readyState].join(' ')),
  open: window.__was.filter((p) => p.connectionState !== 'closed' && p.remoteDescription).map((p) => [p.connectionState, p.signalingState,
    ...p.getTransceivers().map((t) => [t.mid, t.receiver.track.kind, t.sender.track ? 'sends' : '', t.direction, t.currentDirection, t.receiver.track.muted ? 'muted' : ''].join('/'))].join(' ')),
})"""


def count_refusals(pg):
    """How often each relay refused what the page sent, for a check that failed to say."""
    pg.refusals = {}

    def said(m):
        if 'relay failure from' in m.text:
            what = m.text.split('relay failure from', 1)[1].strip()[:80]
            pg.refusals[what] = pg.refusals.get(what, 0) + 1
    pg.on('console', said)


def page_of(browser, code, init=COVER_OFF):
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860}, locale='en-US')
    ctx.add_init_script(KEEP_PCS + init)
    pg = ctx.new_page()
    pg.errors = []
    pg.on('pageerror', lambda e: pg.errors.append(str(e)))
    count_refusals(pg)
    pg.goto(f'{BASE}/#/join/{code}')
    pg.wait_for_selector('.composer', timeout=30000)
    return pg


def share(pg):
    pg.locator('.composer .bar button[title^="Share your screen"]').click()


def report(suite):
    print(f'\n=== {suite}: {len(passed)} passed, {len(failed)} failed ===')
    for f in failed:
        print('  FAIL', f)
        # Job logs need an account to read, while annotations are public through the check-runs API.
        if os.environ.get('GITHUB_ACTIONS'):
            print(f'::error title=e2e-{suite} check failed::' + f.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
    sys.exit(1 if failed else 0)
