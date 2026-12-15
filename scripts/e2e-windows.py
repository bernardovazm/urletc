"""E2E: terminal access on Windows (ARCHITECTURE 5.8), run by the windows job in CI.

Two agents in turn: dist/urletc.mjs, the single file the build serves, under Node, and
urletc.exe (E2E_EXE, scripts/term-exe.mjs). Both compile the C# helper and tray they
carry with Add-Type. Each runs as `agent --no-tray` with URLETC_TERM_HOME pointing at a
scratch folder, and the clients are the single file under Node on the same runner, with a
state folder of their own. Rendezvous goes through the real relays under E2E_NS.

Asserted for each agent: agent.json is tied to this computer's MachineGuid; `run` gets stdout
and stderr apart and in UTF-8, the exit code of `exit`, of a native program and of a failing
cmdlet, errors and progress as text and never CLIXML, quotes and backslashes over two lines as
typed, and the allow-listed environment; what a command or a shell started dies with its job
object; `connect` on a pseudo console of its own opens PowerShell in the home folder and leaves
with Ctrl+] q; a new file in the Startup folder is reported, and so is the Run value urletc,
under its own Start with Windows label, whether a device writes the agent's own command there
or other data; `stop`. Before them, the persistence snapshot of the Run key on reg.exe's output
on this computer: a value named urletc in any case, of any type, with empty or non-ASCII data,
is in the Start with Windows entry and never in the rest of the key, and another value is in
the rest. Then the exe started the way a double-click starts it, with the tray: status answers
once the tray is up, the window shows the values and its Copy link button copies the link,
closing the window through UI Automation hides it and keeps the agent, and a second start shows
it again; a WM_CLOSE from another program to the icon's hidden window, and taskkill without /F,
end the tray, and the agent ends with it. On an account Windows elevates without asking (this
runner's), start without allowRoot asks once in a Windows dialog titled urletc, from the exe and
from Node: No ends it with exit 4, nothing printed and no agent, Yes saves allowRoot and starts
the agent, and a later start does not ask; the exe's `agent` with its tray asks the same, and its
Yes saves allowRoot but not the run's --room; `agent --no-tray`, with nobody to ask, still
refuses.
Also the name Windows shows for the exe.
"""
import ctypes
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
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
user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.PostMessageW.restype = wintypes.BOOL
kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
kernel32.WaitForSingleObject.restype = wintypes.DWORD
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
WM_CLOSE = 0x0010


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
BASE_ENV = {**os.environ, 'URLETC_NS': NS, 'FAKE_API_TOKEN': 'tok-must-not-leak'}
CLIENT = {**BASE_ENV, 'URLETC_TERM_HOME': os.path.join(WORK, 'client')}
STARTUP = os.path.join(os.environ['APPDATA'], 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
AGENTS = []


def home_env(name):
    return {**BASE_ENV, 'URLETC_TERM_HOME': os.path.join(WORK, name)}


def ps(command):
    return subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', command], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60).stdout


def pings():
    return ps("Get-CimInstance Win32_Process -Filter \"Name='PING.EXE'\" | ForEach-Object CommandLine")


def tray_pids():
    # The query runs in a powershell.exe whose own command line holds the pattern.
    out = ps("Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*UrletcTray*' } | ForEach-Object ProcessId")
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


def node_self():
    """process.execPath and the script path an agent under Node started as [NODE, AGENT] holds:
    Node takes the main module's real path."""
    js = 'console.log(JSON.stringify([process.execPath, require("fs").realpathSync(require("path").resolve(process.argv[1]))]))'
    return json.loads(subprocess.run([NODE, '-e', js, AGENT], capture_output=True, text=True, timeout=60).stdout)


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


def run(link, command, timeout=150):
    """`run` against `link`, which it reads from standard input: (code, stdout, stderr) as text."""
    r = cli('run', '-', '--lan', '--', command, env=CLIENT, stdin=(link + '\n').encode(), timeout=timeout)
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
    def field(label, pattern=r'\S+'):
        m = re.search(r'^' + label + r'\s+(' + pattern + r')\s*$', text, re.M)
        return m.group(1) if m else ''
    return {'room': field('Room'), 'name': field('Name'), 'shown': field('Password'), 'link': field('Link'), 'agent': field('Agent id', '[0-9a-f]{16}')}


def plain(t):
    """Pseudo console output as text: ConPTY draws runs of spaces as cursor moves."""
    t = re.sub(r'\x1b\[(\d*)C', lambda m: ' ' * int(m.group(1) or 1), t)
    t = re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', t)
    return re.sub(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b[=>()][0-9A-Za-z]?', '', t)


class Agent:
    """`agent --no-tray` in the foreground."""

    def __init__(self, argv, env):
        AGENTS.append(self)
        self.env = env
        self.proc = subprocess.Popen([*argv, 'agent', '--no-tray', '--lan', '--allow-root'], cwd=WORK, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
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


# The tray's window through UI Automation: every element as a line of control type, name and
# value, then the action asked for. WinForms on .NET Framework reaches UI Automation through
# MSAA, so a read-only TextBox can come as a Pane named by its text, and a Button without
# InvokePattern; 'copy' then sends BM_CLICK, which ButtonBase handles with PerformClick.
UIA = r'''
param([int]$procId, [string]$action)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [Windows.Automation.AutomationElement]
$byPid = New-Object Windows.Automation.PropertyCondition($A::ProcessIdProperty, $procId)
foreach ($w in $A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $byPid)) {
  "window`t$($w.Current.Name)`t$($w.Current.IsOffscreen)"
  foreach ($e in $w.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)) {
    [object]$vp = $null
    $value = ''
    if ($e.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { $value = $vp.Current.Value }
    "$($e.Current.ControlType.ProgrammaticName)`t$($e.Current.Name)`t$value"
  }
  if ($action -eq 'copy') {
    Add-Type -Namespace E2e -Name User32 -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr w, IntPtr l);'
    $byName = New-Object Windows.Automation.PropertyCondition($A::NameProperty, 'Copy link')
    $clicked = 'no'
    foreach ($b in $w.FindAll([Windows.Automation.TreeScope]::Descendants, $byName)) {
      [object]$ip = $null
      if ($b.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $ip.Invoke(); $clicked = 'invoke'; break }
      if ($b.Current.NativeWindowHandle) { [void][E2e.User32]::SendMessage([IntPtr]$b.Current.NativeWindowHandle, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero); $clicked = 'bm_click'; break }
    }
    "clicked`t$clicked"
    Start-Sleep -Milliseconds 800
    "clipboard`t$(Get-Clipboard -Raw)"
  }
  if ($action -eq 'close') { $w.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close() }
}
'''


def tray_window(pid, action=''):
    """Whether the tray's window is shown, the names and values of its elements, and the
    clipboard after 'copy'. 'close' closes the window through UI Automation, which posts it
    WM_SYSCOMMAND SC_CLOSE as its X button does."""
    f = os.path.join(WORK, 'uia.ps1')
    open(f, 'w', encoding='utf-8-sig').write(UIA)
    out = subprocess.run([POWERSHELL, '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', f, str(pid), action], capture_output=True, timeout=60)
    lines = [line.split('\t') for line in out.stdout.decode('utf-8', 'replace').splitlines()]
    windows = [x for x in lines if x[0] == 'window' and len(x) == 3]
    return {
        'visible': any(x[1] == 'urletc' and x[2] == 'False' for x in windows),
        'names': [x[1] for x in lines if len(x) == 3 and x[0] != 'window'],
        'values': [x[2] for x in lines if len(x) == 3 and x[0] != 'window' and x[2]],
        'clipboard': next((x[1] for x in lines if x[0] == 'clipboard' and len(x) > 1), ''),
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


def saved_config(env):
    """agent.json in the state folder of `env`, or {} while there is none."""
    try:
        return json.load(open(os.path.join(env['URLETC_TERM_HOME'], 'agent.json'), encoding='utf-8'))
    except (OSError, ValueError):
        return {}


def asks(label, argv, full):
    """start's question on this administrator account, for the program `argv`: No, and with
    `full` also Yes, a later start, and the agent run directly with its tray."""
    env = home_env(f'ask-{label}')

    def allow_root():
        return saved_config(env).get('allowRoot')

    s = Start(argv, env)
    q = wait_for(lambda: (lambda d: d if d['count'] > 0 else None)(question()), 60) or question()
    check(
        f'ask {label}: start shows one dialog titled urletc that explains and asks, with Yes and No',
        q['count'] == 1 and 'could take over this whole computer, not just this account.' in q['text'] and 'Start anyway?' in q['text'] and {'Yes', 'No'} <= set(q['buttons']) and 'Cancel' not in q['buttons'],
        f"{q['count']} {q['text'][-300:]!r} {q['buttons']} | {q['raw'][-300:]} | {s.text()[-300:]}",
    )
    check(f'ask {label}: and nothing in the console before or during it', s.proc.poll() is None and s.text() == '', f'{s.proc.poll()} {s.text()[-300:]!r}')
    pressed = question('No')['pressed']
    code = s.wait(30)
    check(
        f'ask {label}: No ends start with exit 4 and prints nothing',
        code == 4 and s.text() == '' and question()['count'] == 0,
        f'{code} {pressed} {s.text()[-300:]!r}',
    )
    check(f'ask {label}: and no agent runs and allowRoot is not saved', cli('status', env=env).returncode == 3 and not allow_root(), str(allow_root()))
    if not full:
        return
    s = Start(argv, env)
    q = wait_for(lambda: (lambda d: d if d['count'] == 1 else None)(question()), 60) or question()
    pressed = question('Yes')['pressed'] if q['count'] == 1 else ''
    code = s.wait(180)
    out = s.text()
    check(
        f'ask {label}: Yes saves allowRoot and starts the agent, and start returns 0 with no "did not start" or Press Enter',
        code == 0 and cli('status', env=env).returncode == 0 and allow_root() is True and 'did not start' not in out and 'Press Enter' not in out,
        f'{code} {pressed} {allow_root()} {out[-300:]!r}',
    )
    cli('stop', env=env, timeout=60)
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
    # to that run only, so Yes adds allowRoot to agent.json and leaves the saved room alone.
    env = home_env(f'ask-{label}-agent')
    room = f'e2e-{random.randrange(16 ** 8):08x}'
    a = Start([*argv, 'agent', '--room', room], env)
    q = wait_for(lambda: (lambda d: d if d['count'] > 0 else None)(question()), 60) or question()
    check(
        f'ask {label}: agent with its tray asks the same question',
        q['count'] == 1 and 'could take over this whole computer, not just this account.' in q['text'] and 'Start anyway?' in q['text'] and {'Yes', 'No'} <= set(q['buttons']),
        f"{q['count']} {q['text'][-300:]!r} {q['buttons']} | {q['raw'][-300:]} | {a.text()[-300:]}",
    )
    pressed = question('No')['pressed']
    code = a.wait(30)
    before = saved_config(env)
    check(
        f'ask {label}: No ends the agent with exit 4, nothing printed and allowRoot not saved',
        code == 4 and a.text() == '' and not before.get('allowRoot') and cli('status', env=env).returncode == 3,
        f'{code} {pressed} {before.get("allowRoot")} {a.text()[-300:]!r}',
    )
    a = Start([*argv, 'agent', '--room', room], env)
    q = wait_for(lambda: (lambda d: d if d['count'] == 1 else None)(question()), 60) or question()
    pressed = question('Yes')['pressed'] if q['count'] == 1 else ''
    up = wait_for(lambda: cli('status', env=env).returncode == 0, 120)
    v = info(cli('status', env=env).stdout.decode('utf-8', 'replace'))
    after = saved_config(env)
    check(
        f'ask {label}: Yes runs the agent in the room given for this run, saves allowRoot and keeps the saved room',
        bool(up) and v['room'] == room and after.get('allowRoot') is True and bool(before.get('room')) and after.get('room') == before.get('room') != room,
        f'{pressed} {up} {v["room"]} {before.get("room")} -> {after.get("room")} {after.get("allowRoot")} | {a.text()[-300:]!r}',
    )
    r = cli('stop', env=env, timeout=60)
    code = a.wait(30)
    check(f'ask {label}: and stop ends that agent with exit 0', r.returncode == 0 and code == 0, f'{r.returncode} {code} {a.text()[-300:]!r}')


def changed(a):
    return re.findall(r'^Changed while .*$', a.text(), re.M)


def reported(line):
    """The labels a 'Changed while ... connected: ...' line names."""
    return line.split(' connected: ', 1)[1].split(', ') if ' connected: ' in line else []


def suite(label, argv, own, own_label):
    """The agent `argv` as `agent --no-tray`, reached from Node on this runner; `own` is its
    Start with Windows command and `own_label` the report's label for it (OWN_RUN_LABEL)."""
    env = home_env(label)
    t0 = time.time()
    a = Agent(argv, env)
    print(f'  [{label}] agent up in {time.time() - t0:.1f} s', flush=True)
    st = cli('status', env=env)
    v = info(st.stdout.decode('utf-8', 'replace'))
    check(f'{label}: status prints the room, name, password, link and agent id', st.returncode == 0 and v['link'].endswith(f"/{v['agent']}") and v['room'] and v['shown'], (st.stdout + st.stderr).decode('utf-8', 'replace'))
    saved = json.load(open(os.path.join(env['URLETC_TERM_HOME'], 'agent.json')))
    check(f"{label}: agent.json is tied to this computer's MachineGuid", saved.get('machine') == machine_guid(), str(saved.get('machine')))
    link = v['link']

    t1 = time.time()
    text = 'héllo ✓ 日本'
    rc, out, err = run(link, f"[Console]::Error.WriteLine('err-{text}'); Write-Output 'out-{text}'; exit 7")
    print(f'  [{label}] first command answered in {time.time() - t1:.1f} s', flush=True)
    check(f'{label}: run gets stdout and stderr apart, in UTF-8, and the code of exit', rc == 7 and out.strip() == f'out-{text}' and f'err-{text}' in err and 'out-' not in err, f'{rc} {out!r} {err[-300:]!r}')
    rc, out, err = run(link, 'cmd.exe /c exit 3')
    check(f"{label}: a native program's exit code comes back", rc == 3, f'{rc} {out!r} {err[-300:]!r}')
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
    shown = wait_for(lambda: 'Connected to' in x.text() and 'PS ' in x.text(), CONNECT_TIMEOUT)
    check(f'{label}: connect opens Windows PowerShell on a pseudo console', bool(shown), x.text()[-500:])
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
        code = a.proc.wait(30)
    except subprocess.TimeoutExpired:
        code = None
    check(f'{label}: stop reaches the agent through its pipe and it exits 0', r.returncode == 0 and b'Stopped.' in r.stdout and code == 0, f'{r.stdout} {r.stderr} {code} | {a.text()[-300:]}')
    out_a = a.text()
    check(f'{label}: the agent never printed the password or the link', v['shown'] not in out_a and link not in out_a, out_a[-300:])


print(f'> Windows terminal access, namespace {NS or "(release)"}', flush=True)
check('setup: a test namespace', bool(NS))
carried = open(AGENT, encoding='utf-8').read() if os.path.exists(AGENT) else ''
check('setup: the agent is the single file the build serves, carrying the helper and the tray', 'UrletcHelper' in carried and 'UrletcTray' in carried)

try:
    own_node = own_run(node_self())
    own_label = run_key_snapshot(own_node)
    suite('node', [NODE, AGENT], own_node, own_label)

    if EXE:
        r = subprocess.run([EXE, '--help'], cwd=WORK, env={'SystemRoot': os.environ['SystemRoot']}, capture_output=True, text=True, timeout=60)
        check('exe: it runs with nothing installed and names itself and its commit', r.returncode == 0 and '.\\urletc.exe [start]' in r.stdout and re.search(r'built from https://github\.com/\S+/commit/[0-9a-f]{40}', r.stdout) is not None, (r.stdout + r.stderr)[-300:])
        # What Explorer, Task Manager and the firewall's prompt call it, as Windows reads it.
        vi = subprocess.run([POWERSHELL, '-NoProfile', '-Command', '$v = (Get-Item -LiteralPath $env:E2E_EXE_PATH).VersionInfo; "$($v.FileDescription)|$($v.ProductName)"'],
                            env={**os.environ, 'E2E_EXE_PATH': EXE}, capture_output=True, text=True, timeout=60)
        check('exe: Windows names it urletc, not Node.js', vi.stdout.strip() == 'urletc|urletc', (vi.stdout + vi.stderr)[-200:])
        suite('exe', [EXE], own_run([EXE]), own_label)

        # ---------- the exe with its tray ----------
        env = home_env('tray')
        t0 = time.time()
        code, out = start('--lan', '--allow-root', env=env)
        print(f'  [tray] start returned in {time.time() - t0:.1f} s', flush=True)
        st = cli('status', env=env)
        v = info(st.stdout.decode('utf-8', 'replace'))
        check('tray: start returns 0 once the agent and its tray are up, and status answers', code == 0 and st.returncode == 0 and bool(v['link']), f'{code} {out[-600:]} | {st.stdout[-300:]}')
        pids = wait_for(tray_pids, 15) or []
        check('tray: one Windows PowerShell runs the tray', len(pids) == 1, str(pids))
        pid = pids[0] if pids else 0
        w = wait_for(lambda: (lambda s: s if s['visible'] else None)(tray_window(pid)), 20) or tray_window(pid)
        check('tray: start opens its window', w['visible'], w['raw'])
        check(
            'tray: the window shows the room, name and password, and who is connected',
            {v['room'], v['name'], v['shown']} <= set(w['values']) | set(w['names']) and "This computer's terminal can be used from anywhere with:" in w['names'] and 'Nobody is connected.' in w['names'],
            f"{w['values']} {w['names']}",
        )
        check('tray: with Copy link and New password buttons', 'Copy link' in w['names'] and 'New password\u2026' in w['names'], str(w['names']))
        w = tray_window(pid, 'copy')
        check('tray: Copy link puts the link on the clipboard', w['clipboard'].strip() == v['link'], w['raw'])
        tray_window(pid, 'close')
        hidden = wait_for(lambda: not tray_window(pid)['visible'], 10)
        st = cli('status', env=env)
        check('tray: closing the window through UI Automation hides it and the agent keeps running', bool(hidden) and st.returncode == 0 and tray_pids() == [pid], f'{st.returncode} {tray_pids()}')
        code, out = start(env=env)
        check('tray: starting it again opens the window of the running agent', code == 0 and bool(wait_for(lambda: tray_window(pid)['visible'], 15)), f'{code} {out[-300:]}')
        audit_file = os.path.join(env['URLETC_TERM_HOME'], 'audit.jsonl')

        def tray_closed():
            """How often the agent recorded that it stopped because its tray ended."""
            try:
                return open(audit_file, encoding='utf-8').read().count('"why":"the tray closed"')
            except OSError:
                return 0

        def agent_ends(name, before):
            check(
                f'tray: {name}, the agent ends with it and records why',
                bool(wait_for(lambda: cli('status', env=env).returncode == 3, 30)) and tray_closed() > before,
                f'{tray_closed()} after {before}',
            )

        # The icon's hidden window is NotifyIcon's NativeWindow, the only top-level WinForms
        # window of class style 0 (the form's is CS_DBLCLKS, 8). Without the tray watching it,
        # DefWindowProc destroys it and the icon is gone while the tray and agent keep running.
        before = tray_closed()
        h = process(pid)
        icons = [x for x in top_windows(pid) if x[1].startswith('WindowsForms10.Window.0.')]
        for hwnd, _, _ in icons:
            user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
        ended = exits(h, 15 if icons else 0) and bool(icons)
        check("tray: a WM_CLOSE from another program to the icon's window ends the tray", len(icons) == 1 and ended, f'{icons} of {top_windows(pid)}')
        if ended:
            agent_ends("after the icon's window closed", before)
            code, out = start('--lan', '--allow-root', env=env)
            pids = wait_for(lambda: [p for p in tray_pids() if p != pid], 15) or []
            check('tray: a new start brings up a new agent and tray', code == 0 and len(pids) == 1 and cli('status', env=env).returncode == 0, f'{code} {pids} {out[-300:]}')
            pid = pids[0] if pids else 0
        # taskkill without /F posts WM_CLOSE to every top-level window of the process, as found
        # above; Task Manager's End task sends one to the window.
        before = tray_closed()
        h = process(pid)
        windows = top_windows(pid)
        r = subprocess.run([os.path.join(SYS32, 'taskkill.exe'), '/PID', str(pid)], capture_output=True, text=True, errors='replace', timeout=60)
        gone = exits(h, 15)
        check('tray: taskkill without /F ends the tray', r.returncode == 0 and gone, f'{r.returncode} {(r.stdout + r.stderr).strip()} | {windows}')
        agent_ends('after taskkill', before)
    else:
        check('exe: E2E_EXE names the exe to test', False)

    # ---------- an administrator account ----------
    # Whether this runner's account counts as administrator, read here independently of the
    # agent: an elevated token, or an administrator that UAC elevates without asking (GitHub's
    # runners have UAC off). The agent must reach the same verdict, also when Git for
    # Windows' whoami comes first on PATH, as it does under `shell: bash`.
    groups = subprocess.run([os.path.join(SYS32, 'whoami.exe'), '/groups', '/fo', 'csv', '/nh'], capture_output=True, text=True).stdout

    def policy(name):
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System') as k:
                return winreg.QueryValueEx(k, name)[0]
        except OSError:
            return None
    admin_like = '"S-1-16-12288"' in groups or ('"S-1-5-32-544"' in groups and (policy('EnableLUA') == 0 or policy('ConsentPromptBehaviorAdmin') == 0))
    print(f'  runner account counts as administrator: {admin_like}', flush=True)
    if admin_like:
        asks('node', [NODE, AGENT], False)
        if EXE:
            asks('exe', [EXE], True)
    else:
        print('SKIP ask: this account is not one Windows elevates without asking, so start never asks')
    env = home_env('refuse')
    proc = subprocess.Popen([NODE, AGENT, 'agent', '--no-tray'], cwd=WORK, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8', errors='replace')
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
        refused == admin_like,
        f'expected refusal {admin_like}, got {refused}: {(err or out)[-300:]}',
    )
except Exception:
    # The job log needs a signed-in account to read, so a crash goes out as an annotation
    # with what the agents printed.
    tails = ' || '.join(f'agent {i}: ' + a_.text()[-1200:] for i, a_ in enumerate(AGENTS))
    check('the run itself completes', False, traceback.format_exc()[-1500:] + ' || ' + tails)
finally:
    for name in ('node', 'exe', 'tray', 'refuse', 'ask-node', 'ask-exe', 'ask-exe-agent'):
        if os.path.isdir(os.path.join(WORK, name)):
            cli('stop', env=home_env(name), timeout=60)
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
