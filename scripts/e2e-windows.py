"""E2E: terminal and screen share on Windows (ARCHITECTURE 5.8), run by the windows job in CI.

The agent is dist/urletc-term.mjs, the single file the build serves, so the C# helper it
compiles with Add-Type comes from the copy carried inside it. It runs without a console of
its own (no Ctrl+] keys here; scripts/e2e-term.py covers those on Linux), with LOCALAPPDATA
pointed at a scratch folder so `stop` reaches only this run's agents. The screen half shows
a borderless full-screen WinForms window that paints known colours and writes every mouse
and key event it receives to a file, so what the browser shows and what a controller's
input does are both read back from outside the agent.

Asserted: a control link runs PowerShell on a pseudo console and gets its output; the shell
gets the allow-listed environment; `stop` ends the share through its named pipe, takes down
what the shell started (its job object) and reports a changed Startup folder; an elevated
window refuses --control without --allow-root; and for the screen, the canvas has the
desktop's size and pixels, a click lands on the same pixel, the wheel scrolls, keys arrive
by physical key with Shift, a watch link's input reaches nothing, and `stop` ends it.
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from playwright.sync_api import sync_playwright

# Actions pipes stdout with the ANSI code page on Windows; the agent's text is UTF-8.
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
AGENT = os.path.join(REPO, 'dist', 'urletc-term.mjs')
NS = os.environ.get('E2E_NS', '')
CONNECT_TIMEOUT = 120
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


WORK = tempfile.mkdtemp(prefix='urletc-win-e2e-')
ENV = {
    **os.environ,
    'LOCALAPPDATA': os.path.join(WORK, 'local'),
    'URLETC_ORIGIN': BASE,
    'URLETC_NS': NS,
    # Must not reach the shared shell.
    'FAKE_API_TOKEN': 'tok-must-not-leak',
}
os.makedirs(ENV['LOCALAPPDATA'])
STARTUP = os.path.join(os.environ['APPDATA'], 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'urletc-e2e.txt')


AGENTS = []


class Agent:
    def __init__(self, cmd, *args):
        AGENTS.append(self)
        self.proc = subprocess.Popen(['node', AGENT, cmd, '--lan', *args], cwd=WORK, env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.buf = b''
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        self.links = {}
        self.want = ('watch', 'control') if '--control' in args else ('watch',)
        if not wait_for(self._links, 60):
            raise RuntimeError(f'agent printed no link: {self.text()[-1500:]}')

    def _read(self):
        while True:
            b = self.proc.stdout.read1(65536)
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
        return all(k in self.links for k in self.want) or self.proc.poll() is not None

    def end(self, timeout=20):
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        return self.text()


def stop_all():
    return subprocess.run(['node', AGENT, 'stop'], cwd=WORK, env=ENV, capture_output=True, text=True, timeout=60)


def open_link(browser, url):
    ctx = browser.new_context(viewport={'width': 1280, 'height': 900})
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


def screen_text(pg):
    try:
        return pg.evaluate("[...document.querySelectorAll('.xterm-rows > div')].map(d => d.textContent).join('\\n')")
    except Exception:
        return ''


def type_in(pg, text):
    pg.locator('.xterm-helper-textarea').focus()
    pg.keyboard.type(text)
    pg.keyboard.press('Enter')


def ps(command):
    return subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command], capture_output=True, text=True, timeout=60).stdout


def pings():
    return ps("Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | ForEach-Object CommandLine")


FORM = r'''
param([string]$log)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$w = New-Object IO.StreamWriter($log, $true); $w.AutoFlush = $true
$red = New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb(0xC0, 0x30, 0x30))
$green = New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb(0x20, 0xC0, 0x40))
$clicks = New-Object Collections.ArrayList
$f = New-Object Windows.Forms.Form
$f.FormBorderStyle = 'None'; $f.StartPosition = 'Manual'; $f.TopMost = $true; $f.KeyPreview = $true
$f.Bounds = [Windows.Forms.SystemInformation]::VirtualScreen
$f.BackColor = [Drawing.Color]::FromArgb(0x20, 0x60, 0xC0)
$f.add_Paint({ param($s, $e)
  $e.Graphics.FillRectangle($red, 0, 0, [int]($s.ClientSize.Width / 2), $s.ClientSize.Height)
  foreach ($c in $clicks) { $e.Graphics.FillRectangle($green, $c.X - 24, $c.Y - 24, 48, 48) } })
$f.add_MouseDown({ param($s, $e)
  $p = [Windows.Forms.Cursor]::Position
  $w.WriteLine("click $($e.Button) $($p.X) $($p.Y)")
  if ($e.Button -eq 'Left') { [void]$clicks.Add($e.Location); $s.Invalidate() } })
$f.add_MouseWheel({ param($s, $e) $w.WriteLine("wheel $($e.Delta)") })
$f.add_KeyDown({ param($s, $e) $w.WriteLine("down $($e.KeyCode)") })
$f.add_KeyUp({ param($s, $e) $w.WriteLine("up $($e.KeyCode)") })
$f.add_Shown({ $v = [Windows.Forms.SystemInformation]::VirtualScreen; $f.Activate(); $w.WriteLine("ready $($v.Width) $($v.Height)") })
[Windows.Forms.Application]::Run($f)
'''

print(f'> Windows terminal and screen share against {BASE}, namespace {NS or "(release)"}', flush=True)
check('setup: the served build has a test namespace', bool(NS))
check('setup: the agent is the single file the build serves, carrying the helper', os.path.exists(AGENT) and 'UrletcHelper' in open(AGENT, encoding='utf-8').read())

try:
    with sync_playwright() as p:
        browser = p.chromium.launch()

        # ---------- terminal ----------
        t0 = time.time()
        a = Agent('share', '--control', '--no-approve', '--allow-root')
        check('term: the agent starts its shell and prints both links', 'control' in a.links and a.proc.poll() is None, a.text()[-800:])
        c = open_link(browser, a.links['control'])
        shown = wait_for(lambda: status(c) == 'Controlling' and 'PS ' in screen_text(c), CONNECT_TIMEOUT)
        check('term: the control link shows Windows PowerShell on a pseudo console', bool(shown), f'{status(c)} | {note(c)} | {screen_text(c)[-300:]}')
        print(f'  prompt in the tab {time.time() - t0:.1f} s after the agent started', flush=True)
        type_in(c, 'echo "SUM-$(6*7)"')
        # The first command of a session is slow on a fresh runner (module loading, the
        # antivirus scanning PowerShell), so it gets a minute.
        t1 = time.time()
        ran = wait_for(lambda: 'SUM-42' in screen_text(c), 60)
        check('term: typed input runs and its output comes back', bool(ran), screen_text(c)[-300:])
        print(f'  first command answered in {time.time() - t1:.1f} s', flush=True)
        check('term: the view loads under the production CSP with no violation or error', c.evaluate('window.__csp.length') == 0 and not c.errors, f'{c.evaluate("window.__csp")} {c.errors[:3]}')
        type_in(c, 'echo "[$env:FAKE_API_TOKEN|$env:TERM|$($env:URLETC_TERM.Length)]"')
        check('term: the shell gets its own TERM and marker and no token variables', bool(wait_for(lambda: '[|xterm-256color|24]' in screen_text(c), 20)), screen_text(c)[-300:])
        type_in(c, "Start-Process -WindowStyle Hidden ping.exe -ArgumentList '-n','7341','127.0.0.1'; New-Item -ItemType File -Force '" + STARTUP + "' | Out-Null; echo JOB-STARTED")
        wait_for(lambda: 'JOB-STARTED' in screen_text(c), 20)
        check('term: a process the shell started is running before the end', bool(wait_for(lambda: '7341' in pings(), 15)), pings())
        r = stop_all()
        out = a.end()
        check('stop: stop reaches the share through its pipe and it ends', 'Stopped 1 share' in r.stdout + r.stderr and a.proc.returncode == 0, f'{r.stdout}{r.stderr} | {out[-300:]}')
        check('stop: the tab is told the session ended', bool(wait_for(lambda: status(c) == 'Ended', 15)), f'{status(c)} | {note(c)}')
        check('stop: what the shell started is gone with its job object', bool(wait_for(lambda: '7341' not in pings(), 15)), pings())
        check('stop: the changed Startup folder is reported', 'Changed while control was shared' in out and 'Startup folder' in out, out[-500:])
        c.context.close()
        try:
            os.remove(STARTUP)
        except OSError:
            pass

        # ---------- screen ----------
        log = os.path.join(WORK, 'events.log')
        open(log, 'w').close()
        form_file = os.path.join(WORK, 'form.ps1')
        open(form_file, 'w', encoding='utf-8').write(FORM)
        form = subprocess.Popen(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', form_file, log])
        events = lambda: open(log, encoding='utf-8', errors='replace').read().splitlines()
        ready = wait_for(lambda: [l for l in events() if l.startswith('ready ')], 30)
        check('screen: the test window is up', bool(ready), str(form.poll()))
        W, H = (int(x) for x in ready[0].split()[1:]) if ready else (1024, 768)
        a = Agent('screen', '--control', '--no-approve', '--allow-root')
        c = open_link(browser, a.links['control'])
        check('screen: the device is admitted and the page turns into a screen view', bool(wait_for(lambda: status(c) == 'Controlling' and c.locator('.screen-canvas').count() == 1, CONNECT_TIMEOUT)), f'{status(c)} | {note(c)}')

        def pixel(pg, x, y):
            try:
                return tuple(pg.evaluate(f"[...document.querySelector('.screen-canvas').getContext('2d').getImageData({x},{y},1,1).data].slice(0,3)"))
            except Exception:
                return None

        def size(pg):
            try:
                return tuple(pg.evaluate("(c => [c.width, c.height])(document.querySelector('.screen-canvas'))"))
            except Exception:
                return None

        def at(pg, x, y):
            r = pg.evaluate("(r => [r.left, r.top, r.width, r.height])(document.querySelector('.screen-canvas').getBoundingClientRect())")
            return r[0] + (x + 0.5) * r[2] / W, r[1] + (y + 0.5) * r[3] / H

        near = lambda a_, b_, tol=6: a_ is not None and all(abs(x - y) <= tol for x, y in zip(a_, b_))
        drawn = wait_for(lambda: size(c) == (W, H) and near(pixel(c, W // 4, H // 2), RED) and near(pixel(c, 3 * W // 4, H // 2), BLUE), 60)
        check('screen: the canvas has the desktop size and its pixels', bool(drawn), f'{size(c)} vs {(W, H)}, {pixel(c, W // 4, H // 2)} {pixel(c, 3 * W // 4, H // 2)}')
        cx, cy = 3 * W // 4, H // 3
        c.mouse.click(*at(c, cx, cy))
        got = wait_for(lambda: [l for l in events() if l.startswith('click Left')], 15)
        pos = tuple(int(x) for x in got[-1].split()[2:]) if got else None
        check('screen: a click lands on the same desktop pixel', near(pos, (cx, cy), 2), str(got))
        check('screen: what the click drew reaches the canvas', bool(wait_for(lambda: near(pixel(c, cx, cy), GREEN), 15)), str(pixel(c, cx, cy)))
        c.mouse.move(*at(c, W // 4, H // 4))
        c.mouse.wheel(0, 300)
        check('screen: the wheel scrolls in notches', bool(wait_for(lambda: sum(int(l.split()[1]) for l in events() if l.startswith('wheel ')) == -360, 15)), str([l for l in events() if l.startswith('wheel')]))
        n = len(events())
        c.keyboard.type('hi')
        c.keyboard.press('Shift+KeyA')
        want = ['down H', 'up H', 'down I', 'up I', 'down ShiftKey', 'down A', 'up A', 'up ShiftKey']
        check('screen: keys arrive by physical key, with Shift', bool(wait_for(lambda: events()[n:] == want, 15)), str(events()[n:]))
        v = open_link(browser, a.links['watch'])
        check('screen: a watch link sees the same desktop', bool(wait_for(lambda: status(v) == 'Watching' and near(pixel(v, cx, cy), GREEN), CONNECT_TIMEOUT)), f'{status(v)} | {note(v)}')
        n = len(events())
        v.mouse.click(*at(v, W // 4, 2 * H // 3))
        v.keyboard.type('zz')
        time.sleep(2)
        check('screen: its clicks and keys reach nothing', events()[n:] == [], str(events()[n:]))
        r = stop_all()
        a.end()
        check('screen: stop ends it and the viewer is told', 'Stopped 1 share' in r.stdout + r.stderr and bool(wait_for(lambda: status(v) == 'Ended', 15)), f'{r.stdout}{r.stderr} | {status(v)}')
        form.kill()
        browser.close()

    # ---------- refusals ----------
    # Whether this runner's account counts as administrator, read here independently of the
    # agent: an elevated token, or an administrator that UAC elevates without asking (GitHub's
    # runners have UAC off). The agent must reach the same verdict, also when Git for
    # Windows' whoami comes first on PATH, as it does under `shell: bash`.
    import winreg
    groups = subprocess.run([os.path.join(os.environ['SystemRoot'], 'System32', 'whoami.exe'), '/groups', '/fo', 'csv', '/nh'], capture_output=True, text=True).stdout

    def policy(name):
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System') as k:
                return winreg.QueryValueEx(k, name)[0]
        except OSError:
            return None
    admin_like = '"S-1-16-12288"' in groups or ('"S-1-5-32-544"' in groups and (policy('EnableLUA') == 0 or policy('ConsentPromptBehaviorAdmin') == 0))
    print(f'  runner account counts as administrator: {admin_like}', flush=True)
    proc = subprocess.Popen(['node', AGENT, 'share', '--control'], cwd=WORK, env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
    try:
        out, err = proc.communicate(timeout=60)
        refused = proc.returncode == 2 and 'Not sharing control' in err
    except subprocess.TimeoutExpired:
        stop_all()
        proc.kill()
        out, err = proc.communicate()
        refused = False
    check(
        'refuse: --control without --allow-root is refused exactly when the account counts as administrator',
        refused == admin_like,
        f'expected refusal {admin_like}, got {refused}: {(err or out)[-300:]}',
    )
except Exception:
    # The job log needs a signed-in account to read, so a crash goes out as an annotation
    # with what the agents printed.
    tails = ' || '.join(f'agent {i}: ' + a_.text()[-1200:] for i, a_ in enumerate(AGENTS))
    check('the run itself completes', False, traceback.format_exc()[-1500:] + ' || ' + tails)
finally:
    stop_all()
    shutil.rmtree(WORK, ignore_errors=True)

print(f'\n=== windows: {len(passed)} passed, {len(failed)} failed ===')
for f in failed:
    print('  FAIL', f)
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e-windows check failed::' + f.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
