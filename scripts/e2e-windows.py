"""E2E: terminal access on Windows (ARCHITECTURE 5.8), run by the windows job in CI.

Two agents in turn: dist/urletc.mjs, the single file the build serves, under Node, and
urletc.exe (E2E_EXE, scripts/term-exe.mjs). Both compile the C# helper and tray they
carry with Add-Type. Each runs as `agent --no-tray --room <code>` with URLETC_TERM_HOME
pointing at a scratch folder, and the clients are the single file under Node on the same
runner, with a state folder of their own. Rendezvous goes through the real relays under E2E_NS,
and URLETC_ORIGIN gives every link a test origin.

Asserted for each agent: status prints the room, name, terminal access, link and agent id, and
agent's --room is not saved; agent.json is tied to this computer's MachineGuid; `run` reaches it
by agent id and by name, gets stdout and stderr apart and in UTF-8, the exit code of `exit`, of a
native program and of a failing cmdlet, errors and progress as text and never CLIXML, quotes and
backslashes over two lines as typed, 4 MB of output whole, and the allow-listed environment; what
a command or a shell started dies with its job object; `connect` on a pseudo console of its own opens PowerShell in
the home folder and leaves with Ctrl+] q; a new file in the Startup folder is reported, and so is
the Run value urletc, under its own Start with Windows label, whether a device writes the
agent's own command there or other data; `stop`, which leaves no helper behind, the one kept
compiled included; the agent never prints the room's code. Before them, the persistence
snapshot of the Run key on reg.exe's output on this computer, and the client's refusals of a
link without a computer and of an earlier version's link.

Then the exe as a person starts it, with its tray. start --room asks the administrator question
on this runner's account and shows nothing else: the tray runs with its icon window and no
window is visible; the Run value urletc of another file is taken over; access off (run then
exits 255) and on, and room changes through `room -` and `start --room`, all saved and kept
across restarts; a start with nothing to change opens the Details window, with the agent id and
relays, and its X hides it; a new install asks before each use; with ask on, a device's run opens
the tray's question, which takes no focus, says the account could do anything, and has Deny and an
Allow that counts down from 3 and takes no press until then, while the tray stays up, and Allow
lets it in; status exits 3 with no agent; a WM_CLOSE to
the icon's hidden window and taskkill without /F end the tray and the agent; the audit log names
no room code. A fresh start
takes the room of an <origin>/#/shell/<code> link on the clipboard, while an ordinary #/join/
link there is left alone and the Join window opens instead: SC_CLOSE hides it, a second start
shows it again, an entry that is no room keeps it open with the reason, and the room's link
joins. The release before shell rooms, started and answering its question, is replaced by
start --room of this exe, which keeps its agent id and allowRoot and takes over its Run value.
On an account Windows elevates without asking, start without allowRoot asks once in a Windows
dialog titled urletc, from the exe and from Node: No ends it with exit 4, nothing printed and no
agent, Yes saves allowRoot and starts the agent, and a later start does not ask; the exe's
`agent` with its tray asks the same, and its Yes saves allowRoot but not the run's --room;
`agent --no-tray`, with nobody to ask, still refuses, and without a room exits 2.
Also the name Windows shows for the exe, and the exe opened as Explorer opens it: no console
window, and a start that fails gives its reason in a box titled urletc. And the AI chat: a
question goes through the extension in Chrome and in Edge, which the exe starts with no window
and ends when the chat is turned off.
"""
import ctypes
import hashlib
import json
import os
import random
import re
import shutil
import string
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
import winreg
from ctypes import wintypes

# Actions pipes stdout with the ANSI code page on Windows; the agent's text is UTF-8.
sys.stdout.reconfigure(encoding='utf-8', errors='replace')

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
AGENT = os.path.join(REPO, 'dist', 'urletc.mjs')
EXE = os.path.abspath(os.environ['E2E_EXE']) if os.environ.get('E2E_EXE') else ''
NS = os.environ.get('E2E_NS', '')
NODE = shutil.which('node') or 'node'
SYS32 = os.path.join(os.environ['SystemRoot'], 'System32')
POWERSHELL = os.path.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
RUN_KEY = r'HKCU\Software\Microsoft\Windows\CurrentVersion\Run'
RUN_PATH = r'Software\Microsoft\Windows\CurrentVersion\Run'
CONNECT_TIMEOUT = 120
# The agents' URLETC_ORIGIN: the links they print and the clipboard link start takes.
ORIGIN = 'https://e2e.urletc.invalid'
NOT_A_ROOM = 'That is not a room link or code.'
# The release before shell rooms (terminal access v2), which start of this version replaces.
OLD_EXE_URL = 'https://github.com/bernardovazm/urletc/releases/download/urletc-ee054fcfee69/urletc.exe'
OLD_EXE_SHA256 = 'e6421e83dc487f53e2ef5ba596c29aa48811a3724de0d74376b9deadf3cb448e'
passed, failed = [], []


def check(name, cond, extra=''):
    (passed if cond else failed).append(f'{name}{": " + extra if extra and not cond else ""}')
    print(('PASS' if cond else 'FAIL'), name, extra if not cond else '', flush=True)


def wait_for(fn, timeout, step=0.5):
    deadline = time.time() + timeout
    val = None
    while time.time() < deadline:
        val = fn()
        if val:
            return val
        time.sleep(step)
    return val


user32 = ctypes.WinDLL('user32', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
user32.EnumChildWindows.argtypes = [wintypes.HWND, WNDENUMPROC, wintypes.LPARAM]
user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPWSTR]
user32.SendMessageW.restype = ctypes.c_ssize_t
kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
kernel32.WaitForSingleObject.restype = wintypes.DWORD
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
WM_CLOSE = 0x0010


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [('dx', wintypes.LONG), ('dy', wintypes.LONG), ('mouseData', wintypes.DWORD), ('dwFlags', wintypes.DWORD), ('time', wintypes.DWORD), ('dwExtraInfo', ctypes.c_size_t)]


class INPUT(ctypes.Structure):
    class _U(ctypes.Union):
        _fields_ = [('mi', MOUSEINPUT), ('pad', ctypes.c_byte * 32)]
    _anonymous_ = ('u',)
    _fields_ = [('type', wintypes.DWORD), ('u', _U)]


user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wintypes.UINT
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]


# What urletc's screen control puts in dwExtraInfo of the input it sends (scripts/term-win.cs).
CONTROL_MARK = 0x75726C65


def click(hwnd, extra=0):
    """A left click in the middle of window `hwnd` made with SendInput, as a remote desktop program
    makes it, or urletc's screen control with `extra` CONTROL_MARK."""
    r = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(r))
    user32.SetCursorPos((r.left + r.right) // 2, (r.top + r.bottom) // 2)
    presses = (INPUT * 2)()
    for i, flags in enumerate((0x2, 0x4)):  # MOUSEEVENTF_LEFTDOWN, LEFTUP
        presses[i].type = 0
        presses[i].mi.dwFlags = flags
        presses[i].mi.dwExtraInfo = extra
    return user32.SendInput(2, presses, ctypes.sizeof(INPUT)) == 2


def top_windows(pid):
    """The top-level windows of process `pid` as EnumWindows lists them, which is how taskkill
    finds them: (hwnd, class, title)."""
    found = []

    def each(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if pid and owner.value == pid:
            cls, title = ctypes.create_unicode_buffer(256), ctypes.create_unicode_buffer(256)
            user32.GetClassNameW(hwnd, cls, 256)
            user32.GetWindowTextW(hwnd, title, 256)
            found.append((hwnd, cls.value, title.value))
        return True

    user32.EnumWindows(WNDENUMPROC(each), 0)
    return found


def shown(*pids):
    """The visible top-level windows of the processes `pids`."""
    return [w for p in pids if p for w in top_windows(p) if user32.IsWindowVisible(w[0])]


def child_texts(hwnd):
    """The child windows of `hwnd` as (hwnd, text). WM_GETTEXT, which Windows carries across
    processes, reads a WinForms control's text; GetWindowText does not ask another process."""
    found = []

    def each(child, _):
        text = ctypes.create_unicode_buffer(1024)
        user32.SendMessageW(child, 0x000D, 1024, text)  # WM_GETTEXT
        found.append((child, text.value))
        return True

    user32.EnumChildWindows(hwnd, WNDENUMPROC(each), 0)
    return found


def icon_windows(pid):
    """NotifyIcon's hidden window in the tray `pid`: the only top-level WinForms window of class
    style 0 (the Join window's is CS_DBLCLKS, 8). It exists while the icon is up."""
    return [x for x in top_windows(pid) if x[1].startswith('WindowsForms10.Window.0.')]


def process(pid):
    """A handle to wait for process `pid` with, opened before whatever should end it: once it
    has ended and its parent let go of it, the pid no longer opens."""
    return kernel32.OpenProcess(0x00100000, False, pid) if pid else None  # SYNCHRONIZE


def exits(h, timeout):
    """Whether the process behind handle `h` ends within `timeout` seconds; closes `h`."""
    if not h:
        return False
    try:
        return kernel32.WaitForSingleObject(h, int(timeout * 1000)) == 0
    finally:
        kernel32.CloseHandle(h)


WORK = tempfile.mkdtemp(prefix='urletc-win-e2e-')
BASE_ENV = {**os.environ, 'URLETC_NS': NS, 'URLETC_ORIGIN': ORIGIN, 'FAKE_API_TOKEN': 'tok-must-not-leak'}
CLIENT = {**BASE_ENV, 'URLETC_TERM_HOME': os.path.join(WORK, 'client')}
STARTUP = os.path.join(os.environ['APPDATA'], 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
AGENTS = []


def home_env(name):
    return {**BASE_ENV, 'URLETC_TERM_HOME': os.path.join(WORK, name)}


def new_code():
    """A room's join code nobody else uses: lowercase letters and digits, as normCode keeps them."""
    return 'e2e' + ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(10))


def link_of(code, computer):
    """The link status prints and a device opens: the room's code, then an agent id or a name."""
    return f'{ORIGIN}/#/shell/{code}/{computer}'


def ps(command, env=None):
    return subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', command], env=env, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60).stdout


def pings():
    return ps("Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | ForEach-Object CommandLine")


def tray_pids(env=None):
    """The Windows PowerShell processes running a tray; with `env`, those of its state folder,
    where the tray's source file lies, so its path is in their command line."""
    # The query runs in a powershell.exe whose own command line holds the pattern.
    mine = ' -and $_.CommandLine.Contains($env:E2E_HOME)' if env else ''
    out = ps(
        "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*UrletcTray*'" + mine + ' } | ForEach-Object ProcessId',
        env={**os.environ, 'E2E_HOME': env['URLETC_TERM_HOME']} if env else None,
    )
    return [int(x) for x in out.split()]


def helper_pids(env):
    """The Windows PowerShell processes running a helper of the agent with state folder `env`'s:
    its source file lies there, so the path is in their command line."""
    out = ps(
        "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*UrletcHelper*' -and $_.CommandLine.Contains($env:E2E_HOME) } | ForEach-Object ProcessId",
        env={**os.environ, 'E2E_HOME': env['URLETC_TERM_HOME']},
    )
    return [int(x) for x in out.split()]


def machine_guid():
    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Microsoft\Cryptography', 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as k:
        return winreg.QueryValueEx(k, 'MachineGuid')[0]


def drop_run_value(name='urletc'):
    subprocess.run([os.path.join(SYS32, 'reg.exe'), 'delete', RUN_KEY, '/v', name, '/f'], capture_output=True)


def set_run_value(kind, data, name='urletc'):
    # A fresh runner has no Run key at all.
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_PATH, 0, winreg.KEY_SET_VALUE) as k:
        winreg.SetValueEx(k, name, 0, kind, data)


def run_value():
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_PATH, 0, winreg.KEY_READ) as k:
            return winreg.QueryValueEx(k, 'urletc')[0]
    except OSError:
        return None


def ps_quote(s):
    return "'" + s.replace("'", "''") + "'"


def set_run_ps(data):
    """PowerShell that sets the Run value urletc to `data` as REG_SZ. The registry provider takes
    the text as it is, where reg.exe /d would get it through Windows PowerShell's quoting of
    native arguments, which drops the double quotes inside."""
    return f"New-ItemProperty -Force -Path 'HKCU:\\{RUN_PATH}' -Name urletc -PropertyType String -Value {ps_quote(data)} | Out-Null"


def own_run(argv):
    """The agent's own Start with Windows command (autostartCommand in scripts/urletc.mjs):
    every argument in double quotes, joined by spaces, then start --hidden."""
    return ' '.join(f'"{a}"' for a in argv) + ' start --hidden'


def runs_exe(value):
    """Whether the Run value urletc is this exe's own command; the path in it is the exe's
    process.execPath, whose case Windows may give differently."""
    return isinstance(value, str) and value.lower() == own_run([EXE]).lower()


def node_self():
    """process.execPath and the script path an agent under Node started as [NODE, AGENT] holds:
    Node takes the main module's real path."""
    js = 'console.log(JSON.stringify([process.execPath, require("fs").realpathSync(require("path").resolve(process.argv[1]))]))'
    return json.loads(subprocess.run([NODE, '-e', js, AGENT], capture_output=True, text=True, timeout=60).stdout)


def set_clipboard(text):
    """Puts `text` on the clipboard with Set-Clipboard, as a person's copy does; returns what
    Get-Clipboard reads back."""
    return subprocess.run(
        [POWERSHELL, '-NoProfile', '-NonInteractive', '-STA', '-Command', 'Set-Clipboard -Value $env:E2E_CLIP; Get-Clipboard -Raw'],
        env={**os.environ, 'E2E_CLIP': text}, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60,
    ).stdout.strip()


# windowsPersistence (scripts/term-win.mjs) on this computer with the digest left out, so each
# entry is the text it digests: the Run key without its value urletc, and that value alone.
RUN_PARTS = r'''
import { pathToFileURL } from 'node:url'
const [file, key] = process.argv.slice(2)
const win = await import(pathToFileURL(file).href)
const snap = new Map()
await win.windowsPersistence(snap, () => {}, (s) => s)
process.stdout.write(JSON.stringify({ label: win.OWN_RUN_LABEL, rest: snap.get(key), own: snap.get(win.OWN_RUN_LABEL) }))
'''
OWN_LINE = re.compile(r'^ {4}urletc {4}', re.I | re.M)
OTHER_VALUE = 'urletc-e2e'


def run_key_parts():
    f = os.path.join(WORK, 'run-parts.mjs')
    open(f, 'w', encoding='utf-8').write(RUN_PARTS)
    r = subprocess.run([NODE, f, os.path.join(REPO, 'scripts', 'term-win.mjs'), RUN_KEY], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=120)
    try:
        return json.loads(r.stdout)
    except ValueError:
        raise RuntimeError(f'windowsPersistence did not run: {(r.stdout + r.stderr)[-500:]}')


def run_key_snapshot(own):
    """The persistence snapshot of the Run key on what reg.exe prints here: a value named urletc,
    in any case, of any type, with any data, empty or not ASCII, is the Start with Windows entry
    and never part of the rest of the key; another value is. Returns OWN_RUN_LABEL, or None when
    windowsPersistence could not run."""
    try:
        winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN_PATH, 0, winreg.KEY_READ).Close()
        drop_run_value()
        drop_run_value(OTHER_VALUE)
        base = run_key_parts()
        check('run key: with no value urletc the Start with Windows entry is absent', base['own'] == 'absent' and not OWN_LINE.search(base['rest']), json.dumps(base)[-400:])
        away = 'C:\\Users\\Jo\u00e3o\\x.exe'
        for name, write, expect in [
            ("the agent's own command as REG_SZ", lambda: set_run_value(winreg.REG_SZ, own), own),
            ('the own command as REG_EXPAND_SZ', lambda: set_run_value(winreg.REG_EXPAND_SZ, own), own),
            ('a REG_MULTI_SZ', lambda: set_run_value(winreg.REG_MULTI_SZ, [own, 'x']), [own, 'x']),
            ('an empty REG_SZ', lambda: set_run_value(winreg.REG_SZ, ''), ''),
            ('a REG_DWORD', lambda: set_run_value(winreg.REG_DWORD, 1), 1),
            ('the name in capitals', lambda: set_run_value(winreg.REG_SZ, 'x', 'URLETC'), 'x'),
            ('a non-ASCII path written by New-ItemProperty', lambda: ps(set_run_ps(away)), away),
        ]:
            drop_run_value()
            write()
            p = run_key_parts()
            check(
                f'run key: {name} is in the Start with Windows entry and not in the rest of the key',
                run_value() == expect and p['rest'] == base['rest'] and len(OWN_LINE.findall(p['own'])) == 1,
                f"{run_value()!r} | {p['own'][-300:]!r} | rest {base['rest'][-200:]!r} -> {p['rest'][-200:]!r}",
            )
        drop_run_value()
        set_run_value(winreg.REG_SZ, 'C:\\e2e.exe', OTHER_VALUE)
        p = run_key_parts()
        check(
            f'run key: another value, {OTHER_VALUE}, is in the rest of the key',
            p['rest'] != base['rest'] and OTHER_VALUE in p['rest'] and p['own'] == 'absent',
            json.dumps(p)[-400:],
        )
        return base['label']
    except Exception:
        check('run key: windowsPersistence runs here', False, traceback.format_exc()[-800:])
        return None
    finally:
        drop_run_value()
        drop_run_value(OTHER_VALUE)


def cli(*args, env, stdin=b'', timeout=150):
    """The single file under Node, as bytes: the clients and the commands that talk to an agent."""
    return subprocess.run([NODE, AGENT, *args], cwd=WORK, env=env, input=stdin, capture_output=True, timeout=timeout)


def ask_off(env):
    """Asking is on by default: turned off for the checks about something else."""
    r = cli('ask', 'off', env=env, timeout=90)
    return r.returncode == 0 and saved_config(env).get('ask') is False


def press_allow(hwnd):
    """The question window `hwnd`: its texts, Allow's text at first and whether it was off then,
    whether a press then left the window up, and Allow's text once on; then whether BM_CLICK,
    posted and sent, and a click marked as screen control's left it up once on, and whether a
    click made with SendInput is what presses it."""
    parts = child_texts(hwnd)
    allow = [h for h, t in parts if t.startswith('Allow')]
    got = {'parts': [t for _, t in parts], 'ok': len(allow) == 1, 'focus': user32.GetForegroundWindow() == hwnd}
    if not got['ok']:
        return got
    b = allow[0]
    got['first'] = next(t for h, t in parts if h == b)
    got['was_off'] = not user32.IsWindowEnabled(b)
    user32.PostMessageW(b, 0x00F5, 0, 0)  # BM_CLICK while it counts down
    time.sleep(0.5)
    got['still'] = bool(user32.IsWindowVisible(hwnd))
    wait_for(lambda: user32.IsWindowEnabled(b), 10)
    got['came'] = next((t for h, t in child_texts(hwnd) if h == b), '')
    user32.PostMessageW(b, 0x00F5, 0, 0)
    user32.SendMessageW(b, 0x00F5, 0, None)
    click(b, CONTROL_MARK)
    time.sleep(1)
    got['bm_click_up'] = bool(user32.IsWindowVisible(hwnd))
    got['clicked'] = click(b)
    return got


def refused_bm_click(got):
    """BM_CLICK on Allow and screen control's click, once on, left the question up, and a click then took it."""
    return bool(got.get('bm_click_up') and got.get('clicked'))


def counted_down(got):
    """Allow showed its seconds and took no press until it came on as Allow, and the window took no focus."""
    return bool(got.get('was_off') and re.fullmatch(r'Allow \([123]\)', got.get('first', '')) and got.get('still') and got.get('came') == 'Allow' and not got.get('focus'))


def run(link, command, wait=0, timeout=150):
    """`run` against `link`, which it reads from standard input, with --timeout `wait` seconds
    when given: (code, stdout, stderr) as text."""
    r = cli('run', '-', '--lan', *(['--timeout', str(wait)] if wait else []), '--', command, env=CLIENT, stdin=(link + '\n').encode(), timeout=timeout)
    return r.returncode, r.stdout.decode('utf-8', 'replace'), r.stderr.decode('utf-8', 'replace')


def start(*args, env):
    """`start` of the exe: (code, output). Its output goes through a file, since the agent it
    starts in the background inherits the inheritable handles start holds, and a pipe would stay
    open as long as the agent runs."""
    out = os.path.join(WORK, f'start-{time.time_ns()}.txt')
    with open(out, 'wb') as f:
        r = subprocess.run([EXE, *args], cwd=WORK, env=env, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, timeout=120)
    return r.returncode, open(out, encoding='utf-8', errors='replace').read()


def info(text):
    """status (printInfo) as fields; room is the code in capitals, or 'none'. An earlier
    version's status has Room, Name, Link and Agent id too."""
    def field(label, pattern=r'\S+'):
        m = re.search(r'^' + label + r'\s+(' + pattern + r')', text, re.M)
        return m.group(1) if m else ''
    return {
        'room': field('Room'),
        'name': field('Name'),
        'access': field('Terminal access', 'on|off'),
        'ask': field('Ask first', 'on|off'),
        'link': field('Link'),
        'agent': field('Agent id', '[0-9a-f]{16}'),
        'version': field('Version'),
    }


def status(env):
    """`status` as (exit code, fields, text)."""
    r = cli('status', env=env)
    text = (r.stdout + r.stderr).decode('utf-8', 'replace')
    return r.returncode, info(r.stdout.decode('utf-8', 'replace')), text


def plain(t):
    """Pseudo console output as text: ConPTY draws runs of spaces as cursor moves."""
    t = re.sub(r'\x1b\[(\d*)C', lambda m: ' ' * int(m.group(1) or 1), t)
    t = re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', t)
    return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b[=>()][0-9A-Za-z]?', '', t)


class Agent:
    """`agent --no-tray --room <code>` in the foreground."""

    def __init__(self, argv, env, code):
        AGENTS.append(self)
        self.env = env
        self.proc = subprocess.Popen([*argv, 'agent', '--no-tray', '--lan', '--allow-root', '--room', code], cwd=WORK, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.buf = b''
        self.lock = threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        if not wait_for(lambda: 'is running as' in self.text() or self.proc.poll() is not None, 90) or self.proc.poll() is not None:
            raise RuntimeError(f'the agent did not start: {self.text()[-1500:]}')

    def _read(self):
        for b in iter(lambda: self.proc.stdout.read1(65536), b''):
            with self.lock:
                self.buf += b

    def text(self):
        with self.lock:
            return self.buf.decode('utf-8', 'replace')


class Console:
    """A program on a pseudo console of its own, as in a console window."""

    def __init__(self, argv, env):
        from winpty import PtyProcess
        self.buf = ''
        self.lock = threading.Lock()
        self.proc = PtyProcess.spawn(argv, cwd=WORK, env=env, dimensions=(50, 200))
        AGENTS.append(self)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        while True:
            try:
                t = self.proc.read(65536)
            except Exception:
                return
            with self.lock:
                self.buf += t

    def text(self):
        with self.lock:
            return plain(self.buf)

    def key(self, s):
        self.proc.write(s)


# The tray's Join window (scripts/term-tray.cs) through UI Automation: the action asked for,
# then every element of the tray's windows as a line of control type, name and value. WinForms
# on .NET Framework reaches UI Automation through MSAA: a Button comes without InvokePattern and
# is pressed with BM_CLICK, which ButtonBase handles with PerformClick. The TextBox is found by
# its control type, or else by its accessible name, and filled through ValuePattern; when that
# is missing or leaves the text unchanged, WM_SETTEXT sets it, which raises TextChanged as typing
# does. 'close' uses WindowPattern.Close, which posts WM_SYSCOMMAND SC_CLOSE as the X button does.
JOIN_UIA = r'''
param([int]$procId, [string]$action, [string]$text)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace E2e -Name User32 -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr w, IntPtr l); [DllImport("user32.dll", EntryPoint = "SendMessageW", CharSet = CharSet.Unicode)] public static extern IntPtr SendText(IntPtr hWnd, int msg, IntPtr w, string l);'
# The form's EDIT child windows straight from Win32: UI Automation, reaching WinForms through
# MSAA, need not list a TextBox as an Edit, or name it.
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
namespace E2e { public static class Children {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  public static IntPtr[] Edits(IntPtr parent) {
    List<IntPtr> found = new List<IntPtr>();
    EnumChildWindows(parent, delegate (IntPtr h, IntPtr l) {
      StringBuilder c = new StringBuilder(256); GetClassName(h, c, 256);
      if (c.ToString().ToUpperInvariant().Contains("EDIT")) found.Add(h);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
} }
"@
$A = [Windows.Automation.AutomationElement]
$below = [Windows.Automation.TreeScope]::Descendants
$byPid = New-Object Windows.Automation.PropertyCondition($A::ProcessIdProperty, $procId)
function Get-TrayWindows { @($A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $byPid)) }
$form = @(Get-TrayWindows | Where-Object { $_.Current.Name -eq 'urletc' })[0]
if ($form -and $action -eq 'close') {
  $form.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close()
  Start-Sleep -Milliseconds 800
}
if ($form -and $action -eq 'join') {
  $isEdit = New-Object Windows.Automation.PropertyCondition($A::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
  $box = @($form.FindAll($below, $isEdit))[0]
  if (-not $box) { $box = @($form.FindAll($below, (New-Object Windows.Automation.PropertyCondition($A::NameProperty, 'Room link or code'))))[0] }
  $typed = 'none'
  if ($box) {
    $typed = $box.Current.ControlType.ProgrammaticName
    [object]$vp = $null
    if ($box.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      try { $vp.SetValue($text); $typed += '+value' } catch { $typed += '+value failed' }
    }
    $h = [IntPtr]$box.Current.NativeWindowHandle
    $now = ''
    if ($vp) { try { $now = $vp.Current.Value } catch { } }
    if ($now -cne $text -and $h -ne [IntPtr]::Zero) { [void][E2e.User32]::SendText($h, 0x000C, [IntPtr]::Zero, $text); $typed += '+wm_settext' }
  }
  else {
    $edit = @([E2e.Children]::Edits([IntPtr]$form.Current.NativeWindowHandle))[0]
    if ($edit) { [void][E2e.User32]::SendText($edit, 0x000C, [IntPtr]::Zero, $text); $typed = 'win32+wm_settext' }
  }
  "typed`t$typed"
  $clicked = 'none'
  foreach ($b in $form.FindAll($below, (New-Object Windows.Automation.PropertyCondition($A::NameProperty, 'Join')))) {
    [object]$ip = $null
    if ($b.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); $clicked = 'invoke'; break }
    if ($b.Current.NativeWindowHandle) { [void][E2e.User32]::SendMessage([IntPtr]$b.Current.NativeWindowHandle, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero); $clicked = 'bm_click'; break }
  }
  "clicked`t$clicked"
  Start-Sleep -Milliseconds 800
}
foreach ($w in Get-TrayWindows) {
  "window`t$($w.Current.Name)`t$($w.Current.IsOffscreen)"
  "edits`t$(@([E2e.Children]::Edits([IntPtr]$w.Current.NativeWindowHandle)).Count)"
  foreach ($e in $w.FindAll($below, [Windows.Automation.Condition]::TrueCondition)) {
    [object]$vp = $null
    $value = ''
    if ($e.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { $value = $vp.Current.Value }
    "$($e.Current.ControlType.ProgrammaticName)`t$($e.Current.Name -replace '[\r\n]+', ' ')`t$value"
  }
}
'''


def join_window(pid, action='', text=''):
    """Whether the Join window of the tray `pid` is shown and the names of its elements, after
    `action`: 'close', or 'join', which enters `text` and presses Join."""
    f = os.path.join(WORK, 'join.ps1')
    open(f, 'w', encoding='utf-8-sig').write(JOIN_UIA)
    out = subprocess.run([POWERSHELL, '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', f, str(pid), action, text], capture_output=True, timeout=90)
    lines = [line.split('\t') for line in out.stdout.decode('utf-8', 'replace').splitlines()]
    windows = [x for x in lines if x[0] == 'window' and len(x) == 3]
    elements = [x for x in lines if len(x) == 3 and x[0].startswith('ControlType.')]
    return {
        'visible': any(x[1] == 'urletc' and x[2] == 'False' for x in windows),
        'names': [x[1] for x in elements],
        'box': any(x[0] == 'ControlType.Edit' or x[1] == 'Room link or code' for x in elements) or any(x[0] == 'edits' and len(x) == 2 and x[1] not in ('', '0') for x in lines),
        'typed': next((x[1] for x in lines if x[0] == 'typed' and len(x) == 2), ''),
        'clicked': next((x[1] for x in lines if x[0] == 'clicked' and len(x) == 2), ''),
        'raw': (out.stdout + out.stderr).decode('utf-8', 'replace')[-600:],
    }


# start's question (ask in scripts/term-win.mjs): the top-level dialogs titled urletc, their
# text and buttons, then the button asked for pressed. On the runner UI Automation reports the
# MessageBox's buttons and text as ControlType.Pane, without InvokePattern, so elements are
# matched by name whatever their type; a button is pressed with Invoke when offered, else
# BM_CLICK, and if the dialog is still there, WM_COMMAND with IDYES (6) or IDNO (7), which is
# how a MessageBox learns which button ended it.
QUESTION_UIA = r'''
param([string]$press)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace E2e -Name Dialog -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr w, IntPtr l); [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);'
$A = [Windows.Automation.AutomationElement]
$all = [Windows.Automation.Condition]::TrueCondition
$below = [Windows.Automation.TreeScope]::Descendants
$byTitle = New-Object Windows.Automation.PropertyCondition($A::NameProperty, 'urletc')
$found = @($A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $byTitle) | Where-Object { $_.Current.ClassName -eq '#32770' })
"count`t$($found.Count)"
foreach ($w in $found) {
  foreach ($e in $w.FindAll($below, $all)) { "$($e.Current.ControlType.ProgrammaticName)`t$($e.Current.Name -replace '[\r\n]+', ' ')" }
}
if ($press -and $found.Count -eq 1) {
  $w = $found[0]
  $dialog = [IntPtr]$w.Current.NativeWindowHandle
  $byName = New-Object Windows.Automation.PropertyCondition($A::NameProperty, $press)
  $b = @($w.FindAll($below, $byName))[0]
  $id = @{ Yes = 6; No = 7 }[$press]
  $how = 'none'
  $hwnd = [IntPtr]::Zero
  if ($b) {
    $hwnd = [IntPtr]$b.Current.NativeWindowHandle
    [object]$ip = $null
    if ($b.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); $how = 'invoke' }
    elseif ($hwnd -ne [IntPtr]::Zero) { [void][E2e.Dialog]::SendMessage($hwnd, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero); $how = 'bm_click' }
    Start-Sleep -Milliseconds 1500
  }
  if ([E2e.Dialog]::IsWindow($dialog) -and $id) {
    [void][E2e.Dialog]::SendMessage($dialog, 0x111, [IntPtr]$id, $hwnd)
    $how += '+wm_command'
  }
  "pressed`t$how"
}
'''


def question(press=''):
    """start's dialogs as UI Automation sees them: how many, the names of their elements, and how
    `press` ('Yes' or 'No') was pressed."""
    f = os.path.join(WORK, 'question.ps1')
    open(f, 'w', encoding='utf-8-sig').write(QUESTION_UIA)
    out = subprocess.run([POWERSHELL, '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', f, press], capture_output=True, timeout=60)
    lines = [line.split('\t') for line in out.stdout.decode('utf-8', 'replace').splitlines()]
    return {
        'count': next((int(x[1]) for x in lines if x[0] == 'count' and len(x) == 2), -1),
        'buttons': [x[1] for x in lines if len(x) == 2 and x[0].startswith('ControlType.') and x[1] in ('Yes', 'No', 'Cancel', 'OK')],
        'text': ' '.join(x[1] for x in lines if len(x) == 2 and x[0].startswith('ControlType.')),
        'pressed': next((x[1] for x in lines if x[0] == 'pressed' and len(x) == 2), ''),
        'raw': (out.stdout + out.stderr).decode('utf-8', 'replace')[-600:],
    }


class Start:
    """`start` of `argv` in the background, output to a file as in start(), while its question is
    answered."""

    def __init__(self, argv, env):
        self.out = os.path.join(WORK, f'start-{time.time_ns()}.txt')
        with open(self.out, 'wb') as f:
            self.proc = subprocess.Popen(argv, cwd=WORK, env=env, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT)
        AGENTS.append(self)

    def wait(self, timeout):
        try:
            return self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            return None

    def text(self):
        return open(self.out, encoding='utf-8', errors='replace').read()


def start_answering(argv, env, timeout=180):
    """`start` of `argv` with Yes pressed on its question whenever one shows: (exit code, or None
    when it did not end within `timeout` seconds, output, the first question's text or '')."""
    s = Start(argv, env)
    asked = ''
    deadline = time.time() + timeout
    while s.proc.poll() is None and time.time() < deadline:
        q = question()
        if q['count'] == 1:
            asked = asked or q['text'] or '(no text)'
            question('Yes')
        time.sleep(1)
    code = s.wait(5)
    if code is None:
        s.proc.kill()
    return code, s.text(), asked


def saved_config(env):
    """agent.json in the state folder of `env`, or {} while there is none."""
    try:
        return json.load(open(os.path.join(env['URLETC_TERM_HOME'], 'agent.json'), encoding='utf-8'))
    except (OSError, ValueError):
        return {}


def config_text(c):
    """agent.json for a check's detail, which CI publishes: without the agent's private key."""
    return json.dumps({k: ('<key>' if k == 'key' else v) for k, v in c.items()})


def agent_pid(env):
    """The pid of the agent serving the control channel of `env`'s state folder, or 0."""
    try:
        return int(json.load(open(os.path.join(env['URLETC_TERM_HOME'], 'run', 'control.json'), encoding='utf-8'))['pid'])
    except (OSError, ValueError, KeyError, TypeError):
        return 0


def asks(label, argv, full):
    """start's question on this administrator account, for the program `argv`: No, and with
    `full` also Yes, a later start, and the agent run directly with its tray."""
    env = home_env(f'ask-{label}')
    code = new_code()

    def allow_root():
        return saved_config(env).get('allowRoot')

    s = Start([*argv, '--room', code], env)
    q = wait_for(lambda: (lambda d: d if d['count'] > 0 else None)(question()), 60) or question()
    check(
        f'ask {label}: start shows one dialog titled urletc that explains and asks, with Yes and No',
        q['count'] == 1 and 'could take over this whole computer, not just this account.' in q['text'] and 'Start anyway?' in q['text'] and {'Yes', 'No'} <= set(q['buttons']) and 'Cancel' not in q['buttons'],
        f"{q['count']} {q['text'][-300:]!r} {q['buttons']} | {q['raw'][-300:]} | {s.text()[-300:]}",
    )
    check(f'ask {label}: and nothing in the console before or during it', s.proc.poll() is None and s.text() == '', f'{s.proc.poll()} {s.text()[-300:]!r}')
    pressed = question('No')['pressed']
    rc = s.wait(30)
    check(
        f'ask {label}: No ends start with exit 4 and prints nothing',
        rc == 4 and s.text() == '' and question()['count'] == 0,
        f'{rc} {pressed} {s.text()[-300:]!r}',
    )
    check(f'ask {label}: and no agent runs and allowRoot is not saved', cli('status', env=env).returncode == 3 and not allow_root(), str(allow_root()))
    if not full:
        return
    s = Start([*argv, '--room', code], env)
    q = wait_for(lambda: (lambda d: d if d['count'] == 1 else None)(question()), 60) or question()
    pressed = question('Yes')['pressed'] if q['count'] == 1 else ''
    rc = s.wait(180)
    out = s.text()
    st, v, _ = status(env)
    check(
        f'ask {label}: Yes saves allowRoot and starts the agent in the room given, and start returns 0 with no "did not start" or Press Enter',
        rc == 0 and st == 0 and v['room'] == code.upper() and allow_root() is True and 'did not start' not in out and 'Press Enter' not in out,
        f'{rc} {pressed} {st} {v["room"]} {allow_root()} {out[-300:]!r}',
    )
    cli('stop', env=env, timeout=60)
    # The room that start saved, so this one gives none.
    s = Start(argv, env)
    seen = 0
    deadline = time.time() + 180
    while s.proc.poll() is None and time.time() < deadline:
        n = question()['count']
        seen = max(seen, n)
        if n:
            question('No')
        time.sleep(1)
    check(f'ask {label}: a later start does not ask again', s.wait(5) == 0 and seen == 0 and cli('status', env=env).returncode == 0, f'{s.proc.poll()} {seen} {s.text()[-300:]!r}')
    cli('stop', env=env, timeout=60)

    # `agent` with its tray asks the same question, before anything else. Its --room applies
    # to that run only, so Yes adds allowRoot to agent.json and saves no room.
    env = home_env(f'ask-{label}-agent')
    room = new_code()
    a = Start([*argv, 'agent', '--room', room], env)
    q = wait_for(lambda: (lambda d: d if d['count'] > 0 else None)(question()), 60) or question()
    check(
        f'ask {label}: agent with its tray asks the same question',
        q['count'] == 1 and 'could take over this whole computer, not just this account.' in q['text'] and 'Start anyway?' in q['text'] and {'Yes', 'No'} <= set(q['buttons']),
        f"{q['count']} {q['text'][-300:]!r} {q['buttons']} | {q['raw'][-300:]} | {a.text()[-300:]}",
    )
    pressed = question('No')['pressed']
    rc = a.wait(30)
    before = saved_config(env)
    check(
        f'ask {label}: No ends the agent with exit 4, nothing printed and allowRoot not saved',
        rc == 4 and a.text() == '' and not before.get('allowRoot') and cli('status', env=env).returncode == 3,
        f'{rc} {pressed} {before.get("allowRoot")} {a.text()[-300:]!r}',
    )
    a = Start([*argv, 'agent', '--room', room], env)
    q = wait_for(lambda: (lambda d: d if d['count'] == 1 else None)(question()), 60) or question()
    pressed = question('Yes')['pressed'] if q['count'] == 1 else ''
    up = wait_for(lambda: cli('status', env=env).returncode == 0, 120)
    _, v, _ = status(env)
    after = saved_config(env)
    check(
        f'ask {label}: Yes runs the agent in the room given for this run, saves allowRoot and no room',
        bool(up) and v['room'] == room.upper() and after.get('allowRoot') is True and 'code' not in before and 'code' not in after,
        f'{pressed} {up} {v["room"]} {before.get("code")} -> {after.get("code")} {after.get("allowRoot")} | {a.text()[-300:]!r}',
    )
    r = cli('stop', env=env, timeout=60)
    rc = a.wait(30)
    check(f'ask {label}: and stop ends that agent with exit 0', r.returncode == 0 and rc == 0, f'{r.returncode} {rc} {a.text()[-300:]!r}')


def changed(a):
    return re.findall(r'^Changed while .*$', a.text(), re.M)


def reported(line):
    """The labels a 'Changed while ... connected: ...' line names."""
    return line.split(' connected: ', 1)[1].split(', ') if ' connected: ' in line else []


def suite(label, argv, own, own_label):
    """The agent `argv` as `agent --no-tray`, reached from Node on this runner; `own` is its
    Start with Windows command and `own_label` the report's label for it (OWN_RUN_LABEL)."""
    env = home_env(label)
    code = new_code()
    t0 = time.time()
    a = Agent(argv, env, code)
    print(f'  [{label}] agent up in {time.time() - t0:.1f} s', flush=True)
    st, v, text = status(env)
    check(
        f'{label}: status prints the room, name, terminal access, ask first (on by default), link, agent id and version',
        st == 0 and v['room'] == code.upper() and bool(v['name']) and v['access'] == 'on' and v['ask'] == 'on' and v['link'] == link_of(code, v['agent'])
        and re.fullmatch(r'[0-9a-f]{7}', v['version']) is not None,
        text[-500:],
    )
    saved = saved_config(env)
    check(f"{label}: agent.json is tied to this computer's MachineGuid", saved.get('machine') == machine_guid(), str(saved.get('machine')))
    check(f"{label}: agent's --room applies to that run only", saved.get('v') == 3 and 'code' not in saved, config_text(saved)[-300:])
    check(f'{label}: ask off, for the checks that follow', ask_off(env))
    link = v['link']

    t1 = time.time()
    text = 'héllo ✓ 日本'
    rc, out, err = run(link, f"[Console]::Error.WriteLine('err-{text}'); Write-Output 'out-{text}'; exit 7")
    print(f'  [{label}] first command answered in {time.time() - t1:.1f} s', flush=True)
    check(f'{label}: run gets stdout and stderr apart, in UTF-8, and the code of exit', rc == 7 and out.strip() == f'out-{text}' and f'err-{text}' in err and 'out-' not in err, f'{rc} {out!r} {err[-300:]!r}')
    rc, out, err = run(link_of(code, v['name']), "Write-Output 'by-name'")
    check(f'{label}: run reaches it by its name in the room', rc == 0 and out.strip() == 'by-name', f'{rc} {out!r} {err[-300:]!r}')
    rc, out, err = run(link, "[pscustomobject]@{First=1}; [pscustomobject]@{Second='shown'}; cmd.exe /c echo third")
    check(f'{label}: objects of a later statement are printed too, in order', rc == 0 and re.search(r'First.*Second.*shown.*third', out, re.S) is not None, f'{rc} {out!r} {err[-300:]!r}')
    rc, out, err = run(link, 'cmd.exe /c exit 3')
    check(f"{label}: a native program's exit code comes back", rc == 3, f'{rc} {out!r} {err[-300:]!r}')
    # Twice what a device may be behind before it is dropped, a line at a time.
    t1 = time.time()
    rc, out, err = run(link, "[Console]::Out.Write((('x' * 99) + \"`n\") * 40000)")
    check(f'{label}: 4 MB of output arrives whole, its program waiting for the channel', rc == 0 and out.count('x' * 99) == 40000, f"{rc} {len(out)} characters {err[-300:]!r}")
    print(f'  [{label}] 4 MB in {time.time() - t1:.1f} s', flush=True)
    rc, out, err = run(link, "Get-Item 'C:\\nope-urletc-e2e'")
    check(f'{label}: a failing cmdlet exits 1 with its error as text on stderr', rc == 1 and 'nope-urletc-e2e' in err and 'CLIXML' not in err, f'{rc} {out!r} {err[-300:]!r}')
    tricky = 'q"\\" \\\\x"y %PATH% ^&|<> \\'
    rc, out, err = run(link, "$s = 'q\"\\\" \\\\' + \"x`\"y\" + ' %PATH% ^&|<> \\'\nWrite-Output $s")
    check(f'{label}: quotes, backslashes and cmd.exe characters reach PowerShell as typed, over two lines', rc == 0 and out.rstrip('\r\n') == tricky, f'{rc} {out!r} {err[-300:]!r}')
    n = random.randint(7000, 7999)
    rc, out, err = run(link, f"Start-Process -WindowStyle Hidden ping.exe -ArgumentList '-n','{n}','127.0.0.1'; Write-Output \"[$env:FAKE_API_TOKEN|$env:TERM|$($env:URLETC_TERM.Length)]\"")
    check(f'{label}: a command gets its own TERM and marker and no token variables', rc == 0 and out.strip() == '[|xterm-256color|24]', f'{rc} {out!r} {err[-300:]!r}')
    check(f'{label}: what a command started is gone with its job object', bool(wait_for(lambda: f' {n} ' not in f' {pings()} ', 15)), pings())

    x = Console([NODE, AGENT, 'connect', '--lan'], {**CLIENT, 'URLETC_TERM_LINK': link})
    shown_ = wait_for(lambda: 'Connected to' in x.text() and 'PS ' in x.text(), CONNECT_TIMEOUT)
    check(f'{label}: connect opens Windows PowerShell on a pseudo console', bool(shown_), x.text()[-500:])
    x.key('echo "AT-$((Get-Location).Path)"\r')
    home = os.environ['USERPROFILE']
    at_home = re.compile(r'AT-' + re.escape(home) + r'\s*$', re.M)
    check(f'{label}: the shell starts in the home folder', bool(wait_for(lambda: at_home.search(x.text()), 60)), x.text()[-300:])
    n = random.randint(8000, 8999)
    marker = os.path.join(STARTUP, f'urletc-e2e-{label}.txt')
    x.key(
        f"New-Item -ItemType File -Force '{marker}' | Out-Null; {set_run_ps(own)}; "
        f"Start-Process -WindowStyle Hidden ping.exe -ArgumentList '-n','{n}','127.0.0.1'; echo \"JOBS-$(40+2)\"\r"
    )
    wait_for(lambda: 'JOBS-42' in x.text(), 30)
    check(f'{label}: a process the shell started is running', bool(wait_for(lambda: f' {n} ' in f' {pings()} ', 15)), pings())
    x.key('\x1dq')
    check(f'{label}: Ctrl+] q leaves and connect exits 0', bool(wait_for(lambda: not x.proc.isalive(), 30)) and x.proc.exitstatus == 0, f'{x.proc.exitstatus} {x.text()[-300:]}')
    check(f'{label}: what the shell started is gone with its job object', bool(wait_for(lambda: f' {n} ' not in f' {pings()} ', 15)), pings())
    # A command before may have had a report of its own, so the shell's is the one naming the file.
    line = wait_for(lambda: next((x for x in changed(a) if 'Startup folder' in x), ''), 90)
    check(f'{label}: the new Startup file is reported', bool(line), a.text()[-500:])
    check(f"{label}: and so is the agent's own command written to the Run value urletc, as Start with Windows", bool(own_label) and own_label in reported(line), f'{own_label} | {line}')
    try:
        os.remove(marker)
    except OSError:
        pass
    seen = len(changed(a))
    rc, out, err = run(link, set_run_ps('e2e'))
    line = wait_for(lambda: next((x for x in changed(a)[seen:] if own_label and own_label in reported(x)), ''), 90)
    check(f'{label}: other data written to the Run value urletc is reported as Start with Windows', rc == 0 and bool(line), f'{rc} {err[-300:]!r} | {a.text()[-500:]}')
    check(f'{label}: a command that loads a module writes no progress records', 'CLIXML' not in err and '<Objs' not in err, err[-300:])
    drop_run_value()

    r = cli('stop', env=env, timeout=60)
    try:
        rc = a.proc.wait(30)
    except subprocess.TimeoutExpired:
        rc = None
    check(f'{label}: stop reaches the agent through its pipe and it exits 0', r.returncode == 0 and b'Stopped.' in r.stdout and rc == 0, f'{r.stdout} {r.stderr} {rc} | {a.text()[-300:]}')
    check(f'{label}: and no helper is left, the one kept compiled for the next request included', bool(wait_for(lambda: not helper_pids(env), 15)), str(helper_pids(env)))
    out_a = a.text()
    check(f"{label}: the agent never printed the room's code or the link", code not in out_a and link not in out_a, out_a[-300:])


def client_refusals():
    """What `run` refuses before it looks for any agent."""
    r = cli('run', f'{ORIGIN}/#/shell/{new_code()}', '--', 'Write-Output x', env=CLIENT, timeout=60)
    check('client: a link without a computer exits 2 and asks for one', r.returncode == 2 and b'Name a computer' in r.stderr, f'{r.returncode} {r.stderr[-300:]!r}')
    r = cli('run', 'https://urletc.vercel.app/#/shell/e2e-room/pc/abcd-efgh-ijkl', '--', 'Write-Output x', env=CLIENT, timeout=60)
    check("client: an earlier version's link exits 255 and says it no longer works", r.returncode == 255 and b'earlier version of urletc' in r.stderr, f'{r.returncode} {r.stderr[-300:]!r}')


def tray_suite():
    """The exe as a person starts it: start with its question and tray, then the commands that
    act on the running agent, restarts, and the ways the tray is ended from outside."""
    env = home_env('tray')
    code = new_code()
    st, _, text = status(env)
    check('tray: status exits 3 while no agent runs', st == 3 and 'urletc is not running.' in text, f'{st} {text[-200:]!r}')
    # Another copy's Start with Windows command, which the agent takes over at its start.
    set_run_value(winreg.REG_SZ, own_run(['C:\\urletc-e2e-elsewhere\\urletc.exe']))
    t0 = time.time()
    rc, out, asked = start_answering([EXE, '--room', code, '--lan'], env)
    print(f'  [tray] start returned in {time.time() - t0:.1f} s', flush=True)
    check(
        'tray: start --room asks its one question first on this administrator account' if ADMIN_LIKE else 'tray: start --room asks nothing on this account',
        bool(asked) == ADMIN_LIKE and (not asked or 'Start anyway?' in asked),
        f'{asked[-200:]!r} {out[-300:]!r}',
    )
    st, v, text = status(env)
    check(
        'tray: start returns 0 once the agent is up in the room given, with terminal access on, and status exits 0',
        rc == 0 and st == 0 and v['room'] == code.upper() and v['access'] == 'on' and v['link'] == link_of(code, v['agent']),
        f'{rc} {out[-300:]!r} | {text[-400:]!r}',
    )
    check('tray: start saves the room it was given', saved_config(env).get('code') == code, config_text(saved_config(env))[-300:])
    pids = wait_for(lambda: tray_pids(env), 15) or []
    check('tray: one Windows PowerShell runs the tray', len(pids) == 1, str(pids))
    pid = pids[0] if pids else 0
    apid = agent_pid(env)
    check("tray: the icon is up: the tray holds NotifyIcon's window", len(icon_windows(pid)) == 1, str(top_windows(pid)))
    time.sleep(2)
    seen, j = shown(pid, apid), join_window(pid)
    check(
        'tray: and no window shows, of the tray or the agent, once the question is answered',
        bool(apid) and not seen and not j['visible'] and question()['count'] == 0,
        f'{apid} {seen} | {j["raw"]}',
    )
    check('tray: the Run value urletc of another file now starts this exe', runs_exe(run_value()), f'{run_value()!r}')
    check('tray: a new install asks before each use', v['ask'] == 'on', text[-300:])
    check('tray: ask off, for the checks that follow', ask_off(env))

    rc, out, err = run(v['link'], "Write-Output 'tray-by-id'")
    check('tray: run from the CLI reaches it by agent id', rc == 0 and out.strip() == 'tray-by-id', f'{rc} {out!r} {err[-300:]!r}')
    rc, out, err = run(link_of(code, v['name']), "Write-Output 'tray-by-name'")
    check('tray: and by its name', rc == 0 and out.strip() == 'tray-by-name', f'{rc} {out!r} {err[-300:]!r}')

    # ---------- terminal access ----------
    r = cli('access', 'off', env=env, timeout=90)
    m = info(r.stdout.decode('utf-8', 'replace'))
    check('tray: access off answers with terminal access off and saves it', r.returncode == 0 and m['access'] == 'off' and saved_config(env).get('access') is False, f'{r.returncode} {(r.stdout + r.stderr)[-300:]!r}')
    rc, out, err = run(v['link'], "Write-Output 'off'", wait=20)
    check('tray: with access off, run is told so and exits 255', rc == 255 and 'Terminal access is off on that computer.' in err, f'{rc} {out!r} {err[-300:]!r}')
    r = cli('stop', env=env, timeout=60)
    rc, out = start('--hidden', env=env)
    st, s, text = status(env)
    check(
        'tray: access off survives a restart (stop, start --hidden), as do the room and the agent id',
        r.returncode == 0 and rc == 0 and st == 0 and s['access'] == 'off' and s['room'] == code.upper() and s['agent'] == v['agent'],
        f'{r.returncode} {rc} {out[-300:]!r} | {text[-400:]!r}',
    )
    r = cli('access', 'on', env=env, timeout=90)
    m = info(r.stdout.decode('utf-8', 'replace'))
    check('tray: access on answers with terminal access on and saves it', r.returncode == 0 and m['access'] == 'on' and saved_config(env).get('access') is True, f'{r.returncode} {(r.stdout + r.stderr)[-300:]!r}')
    rc, out, err = run(v['link'], "Write-Output 'on-again'")
    check('tray: and run reaches the agent again', rc == 0 and out.strip() == 'on-again', f'{rc} {out!r} {err[-300:]!r}')

    # ---------- room changes ----------
    code2 = new_code()
    r = cli('room', '-', env=env, stdin=f'{ORIGIN}/#/shell/{code2}\n'.encode(), timeout=90)
    m = info(r.stdout.decode('utf-8', 'replace'))
    check(
        'tray: room - moves the agent to the room of the link on standard input and saves it',
        r.returncode == 0 and m['room'] == code2.upper() and m['link'] == link_of(code2, v['agent']) and saved_config(env).get('code') == code2,
        f'{r.returncode} {(r.stdout + r.stderr)[-400:]!r}',
    )
    rc, out, err = run(link_of(code2, v['agent']), "Write-Output 'moved'")
    check('tray: run reaches it in the new room', rc == 0 and out.strip() == 'moved', f'{rc} {out!r} {err[-300:]!r}')
    rc, out, err = run(v['link'], "Write-Output 'stale'", wait=20)
    check('tray: and finds no agent in the room it left (exit 255)', rc == 255, f'{rc} {out!r} {err[-300:]!r}')
    r = cli('room', f'{ORIGIN}/#/r/{code2}', env=env)
    check("tray: room refuses a persistent room's #/r/ link with exit 2 and the reason", r.returncode == 2 and b'not a room link or code' in r.stderr, f'{r.returncode} {r.stderr[-300:]!r}')
    pids = wait_for(lambda: tray_pids(env), 30) or []
    pid = pids[0] if pids else 0
    apid = agent_pid(env)
    code3 = new_code()
    rc, out = start('--room', code3, env=env)
    time.sleep(2)
    _, s, text = status(env)
    seen, j = shown(pid, apid), join_window(pid)
    check(
        'tray: start --room on the running agent moves it there and saves it, and shows no window',
        rc == 0 and s['room'] == code3.upper() and saved_config(env).get('code') == code3 and not seen and not j['visible'],
        f'{rc} {out[-300:]!r} | {text[-300:]!r} | {seen} {j["raw"][-200:]}',
    )
    # A start with nothing to change, as a second launch of the exe, opens the Details window:
    # the state and what the agent can tell about being reached.
    rc, out = start(env=env)
    det = wait_for(lambda: [w for w in shown(pid) if w[2] == 'urletc \u00b7 details'], 15) or []
    names = [n for n in join_window(pid)['names'] if n] if det else []
    check(
        'tray: start on the running agent with nothing to change opens the Details window, with its agent id, relays and version',
        rc == 0 and len(det) == 1 and 'Relays' in names and s['agent'] in names and any(re.fullmatch(r'\d of \d connected', n) for n in names)
        and 'Version' in names and any(re.fullmatch(r'[0-9a-f]{7}', n) for n in names),
        f'{rc} {det} {out[-200:]!r} | {names[:40]}',
    )
    if det:
        user32.PostMessageW(det[0][0], 0x0112, 0xF060, 0)  # WM_SYSCOMMAND SC_CLOSE, the window's X
        check('tray: the X hides the Details window', bool(wait_for(lambda: not user32.IsWindowVisible(det[0][0]), 10)), str(top_windows(pid)))

    # A device that has to ask: the tray shows its question and stays up, and Allow lets it in.
    r = cli('ask', 'on', env=env, timeout=90)
    m = info(r.stdout.decode('utf-8', 'replace'))
    check('tray: ask on answers with ask first on and saves it', r.returncode == 0 and m['ask'] == 'on' and saved_config(env).get('ask') is True, f'{r.returncode} {(r.stdout + r.stderr)[-300:]!r}')
    asked = {}
    runner = threading.Thread(target=lambda: asked.update(r=run(link_of(code3, s['agent']), "Write-Output 'allowed'")), daemon=True)
    runner.start()
    question_windows = wait_for(lambda: [w for w in shown(pid) if w[2] == 'urletc'], 90) or []
    got = press_allow(question_windows[0][0]) if question_windows else {'ok': False, 'parts': []}
    parts = got['parts']
    check(
        'tray: a device asking opens one question with Deny and Allow, saying the account could do anything, and the tray stays up',
        len(question_windows) == 1 and got['ok'] and 'Deny' in parts and any('could do anything that account can' in t for t in parts) and tray_pids(env) == [pid],
        f'{question_windows} {parts} {tray_pids(env)} {shown(pid)}',
    )
    # A click or key meant for what was under it would otherwise land on Allow.
    check('tray: the question takes no focus, and Allow counts down from 3 seconds, taking no press until then', counted_down(got), str(got))
    # Another program could press it: BM_CLICK carries no input. Screen control keeps off the tray's
    # windows, and what it sends is refused should it not.
    check('tray: once on, Allow takes no BM_CLICK, posted or sent, nor a click of screen control, and the question stays until a click', refused_bm_click(got), str(got))
    runner.join(150)
    rc, out, err = asked.get('r', (-1, '', 'run did not end'))
    shown_as = re.search(r'shows there as (\w+)', err)
    check(
        "tray: Allow lets the run in, the question named the device by the code its run printed, and closes",
        rc == 0 and out.strip() == 'allowed' and bool(shown_as) and any(shown_as.group(1) in t for t in parts) and not [w for w in shown(pid) if w[2] == 'urletc'],
        f'{rc} {out!r} {err[-300:]!r} {parts}',
    )
    # Refused until the run's processes are ended, which can take a moment after it exits: a
    # program it started could be the one asking.
    r = wait_for(lambda: (lambda x: x if b'Not while a device' not in x.stdout + x.stderr else None)(cli('ask', 'off', env=env, timeout=90)), 15)
    check('tray: ask off turns it off again', bool(r) and r.returncode == 0 and saved_config(env).get('ask') is False, r and f'{r.returncode} {(r.stdout + r.stderr)[-300:]!r}')

    # ---------- the tray ended from outside ----------
    audit_file = os.path.join(env['URLETC_TERM_HOME'], 'audit.jsonl')

    def audit():
        try:
            return open(audit_file, encoding='utf-8').read()
        except OSError:
            return ''

    def tray_closed():
        """How often the agent recorded that it stopped because its tray ended."""
        return audit().count('"why":"the tray closed"')

    def agent_ends(name, before):
        check(
            f'tray: {name}, the agent ends with it and records why',
            bool(wait_for(lambda: cli('status', env=env).returncode == 3, 30)) and tray_closed() > before,
            f'{tray_closed()} after {before}',
        )

    # Without the tray watching NotifyIcon's window, DefWindowProc destroys it and the icon is
    # gone while the tray and agent keep running.
    before = tray_closed()
    h = process(pid)
    icons = icon_windows(pid)
    for hwnd, _, _ in icons:
        user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
    ended = exits(h, 15 if icons else 0) and bool(icons)
    check("tray: a WM_CLOSE from another program to the icon's window ends the tray", len(icons) == 1 and ended, f'{icons} of {top_windows(pid)}')
    if ended:
        agent_ends("after the icon's window closed", before)
        rc, out = start(env=env)
        pids = wait_for(lambda: [p for p in tray_pids(env) if p != pid], 15) or []
        st, s, text = status(env)
        check(
            'tray: a new start brings up a new agent and tray, in the saved room with terminal access on',
            rc == 0 and len(pids) == 1 and st == 0 and s['room'] == code3.upper() and s['access'] == 'on',
            f'{rc} {pids} {out[-300:]!r} | {text[-300:]!r}',
        )
        pid = pids[0] if pids else 0
    # taskkill without /F posts WM_CLOSE to every top-level window of the process, the hidden
    # Join window too; Task Manager's End task sends one to the window.
    before = tray_closed()
    h = process(pid)
    windows = top_windows(pid)
    r = subprocess.run([os.path.join(SYS32, 'taskkill.exe'), '/PID', str(pid)], capture_output=True, text=True, errors='replace', timeout=60)
    gone = exits(h, 15)
    check('tray: taskkill without /F ends the tray', r.returncode == 0 and gone, f'{r.returncode} {(r.stdout + r.stderr).strip()} | {windows}')
    agent_ends('after taskkill', before)
    log = audit()
    check(
        'tray: the audit log records access and room changes and never a room code',
        all(f'"ev":"{e}"' in log for e in ('access-off', 'access-on', 'room')) and not any(c in log for c in (code, code2, code3)),
        log[-400:],
    )
    drop_run_value()


def ask_ai(code, site, *over):
    """What the AI chat of room `code` answers a question for `site`: (events, output)."""
    r = subprocess.run([NODE, os.path.join(REPO, 'scripts', 'e2e-ai-ask.mjs'), code, site, 'Anyone there?', *over], cwd=WORK, env=CLIENT, stdin=subprocess.DEVNULL, capture_output=True, timeout=240)
    out = r.stdout.decode('utf-8', 'replace')
    return [json.loads(line) for line in out.splitlines()], (out + r.stderr.decode('utf-8', 'replace'))[-400:]


def ai_suite():
    """The AI chat answered by this computer: through Chrome, which Windows has registered, then
    Edge, each with a profile of its own and the extension the exe carries. The question names a
    site the extension does not know, which it answers by itself, so no chat site is opened."""
    edge = r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
    for name, exe, extra in (('Chrome', 'chrome.exe', {}), ('Edge', 'msedge.exe', {'URLETC_BROWSER': edge})):
        env = {**home_env('ai-' + name.lower()), **extra}
        code = new_code()

        def browsers():
            """The browser's main process for this profile: the one with no --type."""
            out = ps(
                f"Get-CimInstance Win32_Process -Filter \"Name='{exe}'\" | Where-Object {{ $_.CommandLine -notlike '*--type=*' -and $_.CommandLine.Contains($env:E2E_HOME) }} | ForEach-Object ProcessId",
                env={**os.environ, 'E2E_HOME': env['URLETC_TERM_HOME']},
            )
            return [int(x) for x in out.split()]

        rc, out = start('--room', code, '--lan', '--allow-root', env=env)
        ask_off(env)
        _, _, text = status(env)
        check(f'ai: status says {name} answers the AI chat, and it is not started before a question', rc == 0 and f'answered through {name}' in text and not browsers(), f'{rc} {out[-200:]!r} | {text[-400:]!r}')
        t0 = time.time()
        events, said = ask_ai(code, 'nowhere')
        print(f'  [ai] {name}: answered in {time.time() - t0:.1f} s', flush=True)
        check(f'ai: a question reaches the extension in {name}, and its answer comes back', [e.get('ev') for e in events] == ['state', 'error'] and events[1].get('code') == 'site', said)
        pids = browsers()
        check(f'ai: {name} shows no window for it', len(pids) == 1 and not shown(*pids), f'{pids} {shown(*pids)}')
        if name == 'Chrome':
            # With asking first on, the window that opens here says what the device may do, and
            # that is no terminal.
            cli('ask', 'on', env=env, timeout=90)
            answered = {}
            asker = threading.Thread(target=lambda: answered.update(r=ask_ai(code, 'nowhere')), daemon=True)
            asker.start()
            tray = tray_pids(env)
            question = wait_for(lambda: [w for w in shown(*tray) if w[2] == 'urletc'], 90) or []
            got = press_allow(question[0][0]) if question else {'ok': False, 'parts': []}
            asker.join(200)
            events, said = answered.get('r', ([], 'no answer'))
            check(
                'ai: asking first, a window here names the AI chat and no terminal, and Allow answers the question that waited',
                got['ok'] and counted_down(got) and refused_bm_click(got) and any('ask the AI chat' in t and 'does not open the terminal' in t for t in got['parts']) and [e.get('ev') for e in events] == ['state', 'wait', 'allowed', 'error'],
                f'{got} {said}',
            )
            cli('ask', 'off', env=env, timeout=90)
        # Cleared and started anew: Windows deletes no file a browser still holds.
        left = os.path.join(env['URLETC_TERM_HOME'], 'ai', 'profile', 'left-behind')
        with open(left, 'w') as f:
            f.write('x')
        events, said = ask_ai(code, 'nowhere', 'over')
        again = browsers()
        check(
            f'ai: {name} cleared and started anew answers with nothing left of the one before',
            [e.get('ev') for e in events] == ['state', 'error'] and events[1].get('code') == 'site' and not os.path.exists(left) and len(again) == 1 and again != pids,
            f'{said} {os.path.exists(left)} {pids} {again}',
        )
        r = cli('ai', 'off', env=env)
        check(f'ai: turned off, {name} ends', r.returncode == 0 and wait_for(lambda: not browsers(), 20) is True, f'{r.returncode} {browsers()}')
        cli('stop', env=env, timeout=60)
        for p in browsers():
            subprocess.run([os.path.join(SYS32, 'taskkill.exe'), '/F', '/T', '/PID', str(p)], capture_output=True, timeout=60)


def clipboard_suite():
    """A first start with the link Download App copies on the clipboard."""
    env = home_env('clip')
    code = new_code()
    link = f'{ORIGIN}/#/shell/{code}'
    drop_run_value()
    held = set_clipboard(link)
    rc, out = start('--lan', '--allow-root', env=env)
    st, v, text = status(env)
    check(
        'clipboard: start with no saved room joins the room of the <origin>/#/shell/<code> link on the clipboard and saves it',
        held == link and rc == 0 and st == 0 and v['room'] == code.upper() and saved_config(env).get('code') == code,
        f'{held!r} {rc} {out[-300:]!r} | {text[-300:]!r}',
    )
    ask_off(env)
    rc, out, err = run(v['link'], "Write-Output 'from-clipboard'")
    check('clipboard: and the agent answers in that room', rc == 0 and out.strip() == 'from-clipboard', f'{rc} {out!r} {err[-300:]!r}')
    check('clipboard: start writes no Run value urletc where there was none', run_value() is None, f'{run_value()!r}')
    r = cli('stop', env=env, timeout=60)
    check('clipboard: stop', r.returncode == 0, f'{r.returncode} {r.stderr[-200:]!r}')


def join_suite():
    """A first start with no room to be had: the Join window, filled through UI Automation."""
    env = home_env('join')
    code = new_code()
    invite = f'{ORIGIN}/#/join/{code}'
    held = set_clipboard(invite)
    rc, out = start('--lan', '--allow-root', env=env)
    st, v, text = status(env)
    check(
        'join: an ordinary #/join/ link on the clipboard is not taken, and the agent runs with no room',
        held == invite and rc == 0 and st == 0 and v['room'] == 'none' and not saved_config(env).get('code'),
        f'{held!r} {rc} {out[-300:]!r} | {text[-300:]!r}',
    )
    pids = wait_for(lambda: tray_pids(env), 15) or []
    pid = pids[0] if pids else 0
    w = wait_for(lambda: (lambda d: d if d['visible'] else None)(join_window(pid)), 30) or join_window(pid)
    check('join: start opens the Join window', w['visible'], w['raw'])
    check(
        "join: it asks for the room's link or code, with a text box, Join and Cancel",
        {'Join a room', "Paste the room's link or type its code.", 'Join', 'Cancel'} <= set(w['names']) and w['box'],
        f"{w['names']} | {w['raw'][-300:]}",
    )
    join_window(pid, 'close')
    hidden = wait_for(lambda: not join_window(pid)['visible'], 10)
    st, _, _ = status(env)
    check('join: closing it through UI Automation (SC_CLOSE) hides it and the agent keeps running', bool(hidden) and st == 0 and tray_pids(env) == [pid], f'{st} {tray_pids(env)}')
    rc, out = start(env=env)
    check('join: starting it again while it has no room shows the Join window again', rc == 0 and bool(wait_for(lambda: join_window(pid)['visible'], 15)), f'{rc} {out[-300:]!r}')
    w = join_window(pid, 'join', f'{ORIGIN}/#/r/{code}')
    _, v, _ = status(env)
    check(
        "join: a persistent room's #/r/ link keeps the window open with the reason under the box",
        w['visible'] and NOT_A_ROOM in w['names'] and v['room'] == 'none',
        f"{w['typed']} {w['clicked']} {w['names']} | {v['room']} | {w['raw'][-300:]}",
    )
    w = join_window(pid, 'join', invite)
    joined = wait_for(lambda: status(env)[1]['room'] == code.upper(), 60)
    check(
        "join: the room's invite link entered in the window joins it: the window hides and the room is saved",
        not w['visible'] and bool(joined) and saved_config(env).get('code') == code,
        f"{w['typed']} {w['clicked']} {w['visible']} {joined} {config_text(saved_config(env))[-200:]}",
    )
    _, v, _ = status(env)
    ask_off(env)
    rc, out, err = run(v['link'], "Write-Output 'joined'")
    check('join: and the agent answers in that room', rc == 0 and out.strip() == 'joined', f'{rc} {out!r} {err[-300:]!r}')
    r = cli('stop', env=env, timeout=60)
    check('join: stop', r.returncode == 0, f'{r.returncode} {r.stderr[-200:]!r}')


def download(url, dest):
    """Saves `url` at `dest`; returns its SHA-256."""
    h = hashlib.sha256()
    with urllib.request.urlopen(url, timeout=120) as r, open(dest, 'wb') as f:
        for chunk in iter(lambda: r.read(1 << 20), b''):
            h.update(chunk)
            f.write(chunk)
    return h.hexdigest()


def upgrade_suite():
    """The exe of the release before shell rooms running, with Start with Windows on, then
    start --room of this exe in the same state folder, as a re-download does."""
    folder = os.path.join(WORK, 'old')
    os.makedirs(folder, exist_ok=True)
    old = os.path.join(folder, 'urletc.exe')
    digest, error = '', None
    for attempt in range(2):
        try:
            digest = download(OLD_EXE_URL, old)
            break
        except Exception as e:
            error = e
            time.sleep(10)
    if not digest:
        check('upgrade: the earlier release downloads', False, repr(error)[-300:])
        return
    check('upgrade: the earlier release downloads with its published SHA-256', digest == OLD_EXE_SHA256, digest)
    if digest != OLD_EXE_SHA256:
        return
    env = home_env('upgrade')
    # What the earlier tray's Start with Windows writes.
    set_run_value(winreg.REG_SZ, own_run([old]))
    t0 = time.time()
    rc, out, asked = start_answering([old], env)
    print(f'  [upgrade] earlier start returned in {time.time() - t0:.1f} s', flush=True)
    r = subprocess.run([old, 'status'], cwd=WORK, env=env, capture_output=True, timeout=60)
    was = info(r.stdout.decode('utf-8', 'replace'))
    old_pid = agent_pid(env)
    old_trays = tray_pids(env)
    check(
        'upgrade: the earlier release starts' + (', asking its question on this account' if ADMIN_LIKE else ''),
        rc == 0 and r.returncode == 0 and bool(was['agent']) and bool(old_pid) and len(old_trays) == 1 and bool(asked) == ADMIN_LIKE,
        f'{rc} {asked[-120:]!r} {old_pid} {old_trays} {out[-300:]!r} | {r.stdout[-300:]!r}',
    )
    st, _, text = status(env)
    check('upgrade: status of this version says an earlier version runs', st == 0 and 'An earlier version of urletc is running' in text, text[-300:])
    agent_h = process(old_pid)
    tray_h = [process(p) for p in old_trays]
    code = new_code()
    t0 = time.time()
    rc, out, asked = start_answering([EXE, '--room', code, '--lan'], env)
    print(f'  [upgrade] start returned in {time.time() - t0:.1f} s', flush=True)
    agent_gone = exits(agent_h, 30)
    trays_gone = all([exits(h, 30) for h in tray_h]) and bool(tray_h)
    check('upgrade: start --room stops the earlier agent and its tray, and returns 0', rc == 0 and agent_gone and trays_gone, f'{rc} {agent_gone} {trays_gone} {out[-300:]!r}')
    saved = saved_config(env)
    check(
        'upgrade: without asking again: the yes given to the earlier version is kept',
        not asked and (saved.get('allowRoot') is True or not ADMIN_LIKE),
        f'{asked[-200:]!r} {saved.get("allowRoot")}',
    )
    st, v, text = status(env)
    check(
        'upgrade: the new agent runs in the room given, saved, with the agent id the earlier one had',
        st == 0 and v['room'] == code.upper() and v['agent'] == was['agent'] and saved.get('v') == 3 and saved.get('code') == code,
        f'{was["agent"]} | {text[-300:]!r} | {config_text(saved)[-200:]}',
    )
    check('upgrade: the Run value the earlier version wrote now starts this exe', runs_exe(run_value()), f'{run_value()!r}')
    check('upgrade: the new agent asks before each use, as the earlier agent.json predates that default', v['ask'] == 'on', text[-300:])
    check('upgrade: ask off, for the check that follows', ask_off(env))
    rc, out, err = run(v['link'], "Write-Output 'upgraded'")
    check('upgrade: and the new agent answers in that room', rc == 0 and out.strip() == 'upgraded', f'{rc} {out!r} {err[-300:]!r}')
    cli('stop', env=env, timeout=60)
    drop_run_value()


# Whether this runner's account counts as administrator, read here independently of the agent:
# an elevated token, or an administrator that UAC elevates without asking (GitHub's runners
# have UAC off). The agent must reach the same verdict, also when Git for Windows' whoami comes
# first on PATH, as it does under `shell: bash`.
GROUPS = subprocess.run([os.path.join(SYS32, 'whoami.exe'), '/groups', '/fo', 'csv', '/nh'], capture_output=True, text=True).stdout


CONSOLE_CLASSES = ('ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS', 'PseudoConsoleWindow')


def visible_windows():
    """Every visible top-level window: (hwnd, pid, class, title)."""
    found = []

    def each(hwnd, _):
        if user32.IsWindowVisible(hwnd):
            owner = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            cls, title = ctypes.create_unicode_buffer(256), ctypes.create_unicode_buffer(256)
            user32.GetClassNameW(hwnd, cls, 256)
            user32.GetWindowTextW(hwnd, title, 256)
            found.append((hwnd, owner.value, cls.value, title.value))
        return True

    user32.EnumWindows(WNDENUMPROC(each), 0)
    return found


def explorer_suite():
    """The exe opened the way Explorer opens it (ShellExecute, no console to inherit): Windows
    gives it no console window, as its manifest asks, and a start that fails says why in a box."""
    raw = open(EXE, 'rb').read()
    check('explorer: the manifest asks Windows for no console when Explorer opens it',
          b'<consoleAllocationPolicy xmlns="http://schemas.microsoft.com/SMI/2024/WindowsSettings">detached</consoleAllocationPolicy>' in raw)
    before = {w[0] for w in visible_windows()}
    consoles, boxes = [], []
    saved = os.environ.get('URLETC_TERM_HOME')
    os.environ['URLETC_TERM_HOME'] = os.path.join(WORK, 'explorer')
    try:
        os.startfile(EXE, 'open', '--room !!!', WORK)
    finally:
        if saved is None:
            os.environ.pop('URLETC_TERM_HOME', None)
        else:
            os.environ['URLETC_TERM_HOME'] = saved
    deadline = time.time() + 60
    while time.time() < deadline and not boxes:
        for w in visible_windows():
            if w[0] in before:
                continue
            if w[2] in CONSOLE_CLASSES and w not in consoles:
                consoles.append(w)
            if w[2] == '#32770' and w[3] == 'urletc':
                boxes.append(w)
        time.sleep(0.1)
    texts = [t for _, t in child_texts(boxes[0][0])] if boxes else []
    check('explorer: opened from Explorer, the exe makes no console window', not consoles, str(consoles))
    check('explorer: a start that fails there says why in a box titled urletc', any(t.startswith('That is not a room link or code') for t in texts), str(texts)[-300:])
    if boxes:
        # An OK-only message box gives its one button the id IDCANCEL, and ignores IDOK.
        user32.PostMessageW(boxes[0][0], 0x0111, 2, 0)  # WM_COMMAND IDCANCEL
        check('explorer: and OK closes it', bool(wait_for(lambda: not user32.IsWindowVisible(boxes[0][0]), 15)))
    # A box left open would count as a second dialog in every later question.
    for w in visible_windows():
        if w[2] == '#32770' and w[3] == 'urletc' and w[0] not in before:
            user32.PostMessageW(w[0], 0x0111, 2, 0)


def policy(name):
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System') as k:
            return winreg.QueryValueEx(k, name)[0]
    except OSError:
        return None


ADMIN_LIKE = '"S-1-16-12288"' in GROUPS or ('"S-1-5-32-544"' in GROUPS and (policy('EnableLUA') == 0 or policy('ConsentPromptBehaviorAdmin') == 0))

print(f'> Windows terminal access, namespace {NS or "(release)"}', flush=True)
print(f'  runner account counts as administrator: {ADMIN_LIKE}', flush=True)
check('setup: a test namespace', bool(NS))
carried = open(AGENT, encoding='utf-8').read() if os.path.exists(AGENT) else ''
check('setup: the agent is the single file the build serves, carrying the helper and the tray', 'UrletcHelper' in carried and 'UrletcTray' in carried)

try:
    own_node = own_run(node_self())
    own_label = run_key_snapshot(own_node)
    client_refusals()
    suite('node', [NODE, AGENT], own_node, own_label)

    if EXE:
        r = subprocess.run([EXE, '--help'], cwd=WORK, env={'SystemRoot': os.environ['SystemRoot']}, capture_output=True, text=True, timeout=60)
        check('exe: it runs with nothing installed and names itself and its commit', r.returncode == 0 and '.\\urletc.exe [start]' in r.stdout and re.search(r'built from https://github\.com/\S+/commit/[0-9a-f]{40}', r.stdout) is not None, (r.stdout + r.stderr)[-300:])
        # What Explorer, Task Manager and the firewall's prompt call it, as Windows reads it.
        vi = subprocess.run([POWERSHELL, '-NoProfile', '-Command', '$v = (Get-Item -LiteralPath $env:E2E_EXE_PATH).VersionInfo; "$($v.FileDescription)|$($v.ProductName)"'],
                            env={**os.environ, 'E2E_EXE_PATH': EXE}, capture_output=True, text=True, timeout=60)
        check('exe: Windows names it urletc, not Node.js', vi.stdout.strip() == 'urletc|urletc', (vi.stdout + vi.stderr)[-200:])
        suite('exe', [EXE], own_run([EXE]), own_label)
        explorer_suite()
        tray_suite()
        ai_suite()
        clipboard_suite()
        join_suite()
        upgrade_suite()
    else:
        check('exe: E2E_EXE names the exe to test', False)

    # ---------- an administrator account ----------
    if ADMIN_LIKE:
        asks('node', [NODE, AGENT], False)
        if EXE:
            asks('exe', [EXE], True)
    else:
        print('SKIP ask: this account is not one Windows elevates without asking, so start never asks')
    env = home_env('refuse')
    try:
        r = cli('agent', '--no-tray', env=env, timeout=60)
        check('refuse: agent --no-tray with no room exits 2 and says how to give one', r.returncode == 2 and b'No room:' in r.stderr and b'--room' in r.stderr, f'{r.returncode} {r.stderr[-300:]!r}')
    except subprocess.TimeoutExpired:
        check('refuse: agent --no-tray with no room exits 2 and says how to give one', False, 'it was still running after 60 s')
    proc = subprocess.Popen([NODE, AGENT, 'agent', '--no-tray', '--room', new_code()], cwd=WORK, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
    try:
        out, err = proc.communicate(timeout=60)
        refused = proc.returncode == 1 and 'did not start' in err
    except subprocess.TimeoutExpired:
        cli('stop', env=env)
        proc.kill()
        out, err = proc.communicate()
        refused = False
    check(
        'refuse: without --allow-root, agent --no-tray, with nobody to ask, does not start exactly when the account counts as administrator',
        refused == ADMIN_LIKE,
        f'expected refusal {ADMIN_LIKE}, got {refused}: {(err or out)[-300:]}',
    )
except Exception:
    # The job log needs a signed-in account to read, so a crash goes out as an annotation
    # with what the agents printed.
    tails = ' || '.join(f'agent {i}: ' + a_.text()[-1200:] for i, a_ in enumerate(AGENTS))
    check('the run itself completes', False, traceback.format_exc()[-1500:] + ' || ' + tails)
finally:
    for name in ('node', 'exe', 'tray', 'ai-chrome', 'ai-edge', 'clip', 'join', 'upgrade', 'refuse', 'ask-node', 'ask-exe', 'ask-node-agent', 'ask-exe-agent'):
        if os.path.isdir(os.path.join(WORK, name)):
            try:
                cli('stop', env=home_env(name), timeout=60)
            except subprocess.TimeoutExpired:
                pass
    # A question left open by a failed check.
    ps("Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*URLETC_QUESTION*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }")
    for a_ in AGENTS:
        try:
            if isinstance(a_, (Agent, Start)) and a_.proc.poll() is None:
                a_.proc.kill()
            elif isinstance(a_, Console) and a_.proc.isalive():
                a_.proc.terminate(force=True)
        except Exception:
            pass
    drop_run_value()
    drop_run_value(OTHER_VALUE)
    for f in os.listdir(STARTUP) if os.path.isdir(STARTUP) else []:
        if f.startswith('urletc-e2e-'):
            os.remove(os.path.join(STARTUP, f))
    shutil.rmtree(WORK, ignore_errors=True)

print(f'\n=== windows: {len(passed)} passed, {len(failed)} failed ===')
for f in failed:
    print('  FAIL', f)
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e-windows check failed::' + f.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
