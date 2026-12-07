"""E2E: screen share (ARCHITECTURE 5.8) between the host agent and real browser contexts.

The desktop is a private Xvfb display with one full-screen Tk window that paints known colours
and writes every button and key event it receives to a file, so what the browser shows and
what a controller's input does are both read back from outside the agent. The agent is the
checkout's scripts/urletc-term.mjs on a pseudo-terminal of its own (scripts/e2e-term.py
covers the served single file), with a throwaway HOME and runtime directory, and --lan
because agent and browser share one host.

Asserted: a control link draws the desktop pixel for pixel and shows where the pointer is; a
click lands on the same desktop pixel, the wheel scrolls, and keys arrive by physical key with
Shift; a change on the desktop reaches the canvas; pausing from the console stops input; a
watch link sees the desktop and its input reaches nothing; a key still held when the
controller's tab goes away is released on the host; `stop` ends it; the view loads under the
production CSP; with no command the console offers a menu whose screen share is approved,
paused, copied and ended with single keys; and a Wayland session or a missing display is
refused with the reason.
"""
import fcntl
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
from playwright.sync_api import sync_playwright

BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
AGENT = os.path.join(REPO, 'scripts', 'urletc-term.mjs')
CONNECT_TIMEOUT = 90
PREFIX = b'\x1d'
W, H = 800, 600
RED, BLUE, GREEN = (0xC0, 0x30, 0x30), (0x20, 0x60, 0xC0), (0x20, 0xC0, 0x40)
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
    if os.environ.get('E2E_NS'):
        return os.environ['E2E_NS']
    import glob
    for f in glob.glob(os.path.join(REPO, 'dist', 'assets', 'session-*.js')):
        m = re.search(r'`urletc-([A-Za-z0-9]+)`', open(f, encoding='utf-8').read())
        if m:
            return m.group(1)
    return ''


def free_display():
    for n in range(91, 140):
        if not os.path.exists(f'/tmp/.X11-unix/X{n}') and not os.path.exists(f'/tmp/.X{n}-lock'):
            return n
    raise RuntimeError('no free X display number')


TK_APP = r'''
import sys, tkinter as tk
log = open(sys.argv[1], 'a', buffering=1)
root = tk.Tk()
root.geometry('%dx%d+0+0')
root.overrideredirect(True)
c = tk.Canvas(root, width=%d, height=%d, highlightthickness=0, bg='#2060c0', cursor='none')
c.pack()
c.create_rectangle(0, 0, %d, %d, fill='#c03030', outline='')
def press(e):
    log.write(f'click {e.num} {e.x_root} {e.y_root}\n')
    if e.num == 1:
        c.create_rectangle(e.x - 24, e.y - 24, e.x + 24, e.y + 24, fill='#20c040', outline='')
c.bind('<ButtonPress>', press)
root.bind_all('<KeyPress>', lambda e: log.write(f'down {e.keysym}\n'))
root.bind_all('<KeyRelease>', lambda e: log.write(f'up {e.keysym}\n'))
def ready():
    c.focus_force()
    log.write('ready\n')
root.after(300, ready)
root.mainloop()
''' % (W, H, W, H, W // 2, H)

NS = namespace()
WORK = tempfile.mkdtemp(prefix='urletc-screen-e2e-')
HOME = os.path.join(WORK, 'home')
os.makedirs(HOME)
LOG = os.path.join(WORK, 'events.log')
open(LOG, 'w').close()
DISPLAY = f':{free_display()}'
ENV = {
    'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
    'HOME': HOME,
    'LANG': 'C.UTF-8',
    'XDG_STATE_HOME': os.path.join(WORK, 'state'),
    'XDG_RUNTIME_DIR': os.path.join(WORK, 'run'),
    'URLETC_ORIGIN': BASE,
    'URLETC_NS': NS,
    'DISPLAY': DISPLAY,
}
os.makedirs(ENV['XDG_RUNTIME_DIR'], mode=0o700)


def events():
    return open(LOG).read().splitlines()


def clicks():
    return [tuple(int(x) for x in l.split()[1:]) for l in events() if l.startswith('click ')]


class Agent:
    """The agent on a console of its own: `screen` with these options, or with menu=KEY no
    command at all, so it shows the menu, and KEY picks the share."""

    def __init__(self, *args, env=None, menu=None):
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
        argv = ['node', AGENT, *([] if menu else ['screen']), '--lan', *args]
        self.proc = subprocess.Popen(argv, cwd=WORK, env=env or ENV, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        self.buf = b''
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        self.links = {}
        self.want = ('watch', 'control') if '--control' in args or menu == '2' else ('watch',)
        if menu:
            if not wait_for(lambda: 'Press 1 to 4' in self.text(), 20):
                raise RuntimeError(f'agent showed no menu: {self.text()[-800:]}')
            self.menu = self.text()
            self.key(menu.encode())
        if not wait_for(self._links, 20):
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

    def key(self, b):
        os.write(self.master, b)

    def stop(self, timeout=15):
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        return self.text()


def open_link(browser, url):
    ctx = browser.new_context(viewport={'width': 1200, 'height': 900})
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


def pixel(pg, x, y):
    try:
        return tuple(pg.evaluate(f"[...document.querySelector('.screen-canvas').getContext('2d').getImageData({x},{y},1,1).data].slice(0,3)"))
    except Exception:
        return None


def canvas_size(pg):
    try:
        return tuple(pg.evaluate("(c => [c.width, c.height])(document.querySelector('.screen-canvas'))"))
    except Exception:
        return None


def client_point(pg, x, y):
    """The page position over desktop pixel (x, y) of the scaled canvas."""
    r = pg.evaluate("(r => [r.left, r.top, r.width, r.height])(document.querySelector('.screen-canvas').getBoundingClientRect())")
    return r[0] + (x + 0.5) * r[2] / W, r[1] + (y + 0.5) * r[3] / H


def near(a, b, tol=6):
    return a is not None and all(abs(p - q) <= tol for p, q in zip(a, b))


print(f'> screen share against {BASE}, namespace {NS or "(release)"}, display {DISPLAY}', flush=True)
check('setup: the served build has a test namespace', bool(NS), 'run against an e2e.sh build so the agent meets only this run')
xvfb = subprocess.Popen(['Xvfb', DISPLAY, '-screen', '0', f'{W}x{H}x24', '-nolisten', 'tcp', '-noreset'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
wait_for(lambda: os.path.exists(f'/tmp/.X11-unix/X{DISPLAY[1:]}'), 10)
tk = subprocess.Popen(['/usr/bin/python3', '-c', TK_APP, LOG], env={**ENV, 'HOME': HOME})
check('setup: the Tk test window is up on the Xvfb display', bool(wait_for(lambda: 'ready' in events(), 20)), str(tk.poll()))

try:
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # ---------- control ----------
        a = Agent('--control', '--no-approve', '--allow-root')
        c = open_link(browser, a.links['control'])
        check('control: the device is admitted', bool(wait_for(lambda: status(c) == 'Controlling', CONNECT_TIMEOUT)), f'{status(c)} | {note(c)}')
        check('control: the page turns into a screen view', c.locator('.term-bar strong').inner_text() == 'Screen' and c.locator('.screen-canvas').count() == 1 and not c.locator('.term-screen').is_visible())
        drawn = wait_for(lambda: canvas_size(c) == (W, H) and near(pixel(c, 100, 100), RED) and near(pixel(c, 700, 500), BLUE), 30)
        check('control: the canvas has the desktop size and its pixels', bool(drawn), f'{canvas_size(c)} {pixel(c, 100, 100)} {pixel(c, 700, 500)}')
        c.mouse.click(*client_point(c, 600, 300))
        got = wait_for(lambda: [k for k in clicks() if k[0] == 1], 10)
        check('control: a click lands on the same desktop pixel', bool(got) and near(got[-1][1:], (600, 300), 2), str(got))
        check('control: what the click drew on the desktop reaches the canvas', bool(wait_for(lambda: near(pixel(c, 600, 300), GREEN), 10)), str(pixel(c, 600, 300)))
        marker = c.evaluate("(m => [m.hidden, parseFloat(m.style.left), parseFloat(m.style.top)])(document.querySelector('.screen-pointer'))")
        check('control: the host pointer is marked where it is', not marker[0] and abs(marker[1] - 75) < 1 and abs(marker[2] - 50) < 1, str(marker))
        c.mouse.move(*client_point(c, 200, 200))
        c.mouse.wheel(0, 300)
        check('control: the wheel scrolls in notches', bool(wait_for(lambda: len([k for k in clicks() if k[0] == 5]) == 3, 10)), str(clicks()[-5:]))
        n = len(events())
        c.keyboard.type('hi')
        c.keyboard.press('Shift+KeyA')
        want = ['down h', 'up h', 'down i', 'up i', 'down Shift_L', 'down A', 'up A', 'up Shift_L']
        check('control: keys arrive by physical key, with Shift', bool(wait_for(lambda: events()[n:] == want, 10)), str(events()[n:]))
        check('control: the view loads under the production CSP with no violation or error', c.evaluate('window.__csp.length') == 0 and not c.errors, f'{c.evaluate("window.__csp")} {c.errors[:3]}')

        # ---------- watch ----------
        v = open_link(browser, a.links['watch'])
        check('watch: a viewer sees the same desktop', bool(wait_for(lambda: status(v) == 'Watching' and near(pixel(v, 600, 300), GREEN) and near(pixel(v, 100, 100), RED), CONNECT_TIMEOUT)), f'{status(v)} | {note(v)}')
        n = len(events())
        v.mouse.click(*client_point(v, 150, 450))
        v.keyboard.type('zz')
        time.sleep(1.5)
        check('watch: its clicks and keys reach nothing', events()[n:] == [], str(events()[n:]))

        # ---------- pause ----------
        a.key(PREFIX + b'v')
        check('pause: Ctrl+] v pauses control and the tab says so', bool(wait_for(lambda: 'paused' in status(c), 10)), status(c))
        n = len(events())
        c.mouse.click(*client_point(c, 300, 100))
        c.keyboard.type('q')
        time.sleep(1.5)
        check('pause: input while paused reaches nothing', events()[n:] == [], str(events()[n:]))
        a.key(PREFIX + b'v')
        wait_for(lambda: status(c) == 'Controlling', 10)

        # ---------- a key held as the tab goes ----------
        c.mouse.click(*client_point(c, 300, 500))
        c.keyboard.down('Shift')
        wait_for(lambda: events()[-1:] == ['down Shift_L'], 10)
        c.context.close()
        check('leave: a key still held when the tab goes is released on the host', bool(wait_for(lambda: 'up Shift_L' == events()[-1], 30)), str(events()[-3:]))
        r = subprocess.run(['node', AGENT, 'stop'], cwd=WORK, env=ENV, capture_output=True, text=True, timeout=30)
        check('stop: stop ends the screen share and the viewer is told', 'Stopped 1 share' in r.stdout + r.stderr and bool(wait_for(lambda: status(v) == 'Ended', 15)), f'{r.stdout}{r.stderr} | {status(v)}')
        a.stop()
        v.context.close()

        # ---------- the menu, and keys without the prefix ----------
        # What a double-click on the exe opens: no command, a menu, and a screen share whose
        # console takes single keys, since it has no shell to pass them to.
        a = Agent('--allow-root', menu='2')
        check('menu: no command on a console offers the four shares', all(f'  {i}  ' in a.menu for i in '1234') and 'Options: --lan --allow-root' in a.menu, a.menu[-600:])
        check('menu: 2 starts a screen share with a control link', 'urletc screen share' in a.text() and 'control' in a.links, a.text()[-400:])
        c = open_link(browser, a.links['control'])
        asked = wait_for(lambda: status(c) == 'Waiting for the host' and 'asks to USE THE MOUSE AND KEYBOARD' in a.text(), CONNECT_TIMEOUT)
        check('menu: the host is asked, and told to press Y or N alone', bool(asked) and 'Press Y to allow, N to refuse' in a.text(), f'{status(c)} | {a.text()[-500:]}')
        a.key(b'y')
        check('menu: Y alone lets the device in', bool(wait_for(lambda: status(c) == 'Controlling' and canvas_size(c) == (W, H), 15)), status(c))
        c.mouse.click(*client_point(c, 120, 520))
        got = wait_for(lambda: [k for k in clicks() if k[0] == 1 and near(k[1:], (120, 520), 2)], 10)
        check('menu: and its click lands', bool(got), str(clicks()[-3:]))
        said = len(a.text())
        a.key(b'https://urletc.vercel.app/#/watch/qyvnkc')
        time.sleep(1.5)
        check('menu: text pasted on the console is not read as keys', a.proc.poll() is None and status(c) == 'Controlling' and a.text()[said:].strip() == '', a.text()[said:][-300:])
        a.key(b'c')
        check('menu: C answers with the control link on the clipboard, or how to copy it by hand', bool(wait_for(lambda: 'control link is on the clipboard' in a.text() or 'select the control link above' in a.text(), 10)), a.text()[-300:])
        a.key(b'v')
        check('menu: V alone pauses control', bool(wait_for(lambda: 'paused' in status(c), 10)) and 'V resumes it' in a.text(), status(c))
        a.key(b'q')
        ended = wait_for(lambda: a.proc.poll() is not None, 20)
        check('menu: Q alone ends the session, the tab is told, and on Linux the program exits', ended and a.proc.returncode == 0 and bool(wait_for(lambda: status(c) == 'Ended', 15)), f'{a.proc.poll()} | {status(c)} | {a.text()[-300:]}')
        c.context.close()
        browser.close()

    m = Agent.__new__(Agent)
    m.master, slave = pty.openpty()
    m.proc = subprocess.Popen(['node', AGENT], cwd=WORK, env=ENV, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    m.buf, m.lock = b'', threading.Lock()
    threading.Thread(target=m._read, daemon=True).start()
    wait_for(lambda: 'Press 1 to 4' in m.text(), 20)
    m.key(b'9')
    time.sleep(0.5)
    m.key(b'q')
    quit_ok = wait_for(lambda: m.proc.poll() is not None, 10)
    check('menu: a key that is no choice starts nothing, and Q closes the menu', quit_ok and m.proc.returncode == 0 and 'Starting' not in m.text(), f'{m.proc.poll()} | {m.text()[-300:]}')

    # ---------- refusals ----------
    r = subprocess.run(['node', AGENT, 'screen'], cwd=WORK, env={**ENV, 'WAYLAND_DISPLAY': 'wayland-0', 'XDG_SESSION_TYPE': 'wayland'}, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    check('refuse: a Wayland session is refused, with how to get an Xorg one', r.returncode != 0 and 'Xorg' in r.stderr and 'watch' not in r.stdout, r.stderr[-300:])
    env = dict(ENV)
    del env['DISPLAY']
    r = subprocess.run(['node', AGENT, 'screen'], cwd=WORK, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    check('refuse: no display is refused, with the reason', r.returncode != 0 and 'DISPLAY' in r.stderr, r.stderr[-300:])
    r = subprocess.run(['node', AGENT, 'screen', '--', 'htop'], cwd=WORK, env=ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    check('args: a command after -- is refused for screen', r.returncode == 2 and '--' in r.stderr, r.stderr[-200:])
finally:
    for proc in (tk, xvfb):
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()
    shutil.rmtree(WORK, ignore_errors=True)

print(f'\n=== screen: {len(passed)} passed, {len(failed)} failed ===')
for f in failed:
    print('  FAIL', f)
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e-screen check failed::' + f.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
