"""E2E: the mouse and keyboard of a computer whose whole screen is shared in a room (ARCHITECTURE
5.8), between urletc and real browser contexts over the real relays, under the build's namespace.

The agent runs on this host with URLETC_TERM_CONTROL_FILE, which has it take control requests as a
Windows computer does and write what it would do there to a file. One page of this host shares a
stand-in for a monitor, and two others watch it.

Asserted: the viewers get Control on a whole screen alone, found by the program and the sharing page
themselves; a press takes the pointer to the pixel it is over, also zoomed; buttons, the wheel and
keys go there and do nothing in the page, apart from a drag that began elsewhere and text on its way
to the chat; a second device is told the computer is taken; the sharing
page names who has the mouse and keyboard and takes them back, which holds for a minute; with asking
on the request waits for `allow`; leaving frees the computer for the next request on the same
connection; and turning terminal access off ends it.
"""
import glob
import json
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from playwright.sync_api import sync_playwright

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


WORK = tempfile.mkdtemp(prefix='urletc-control-')
INPUTS = os.path.join(WORK, 'inputs')
open(INPUTS, 'w').close()
CODE = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
ENV = {
    'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'SHELL': '/bin/bash', 'LANG': 'C.UTF-8', 'HOME': WORK,
    'URLETC_ORIGIN': BASE, 'URLETC_NS': namespace(), 'URLETC_TERM_HOME': os.path.join(WORK, 'state'), 'URLETC_TERM_CONTROL_FILE': INPUTS,
}


def cli(*args):
    return subprocess.run(['node', AGENT, *args], cwd=WORK, env=ENV, capture_output=True, text=True, timeout=60)


def lines(start=0):
    return open(INPUTS).read().splitlines()[start:]


def records(start=0):
    """What reached the computer, as (kind, byte, a, b), with a and b signed for the wheel."""
    out = []
    for line in lines(start):
        if not re.fullmatch(r'(?:[0-9a-f]{12})+', line):
            continue
        b = bytes.fromhex(line)
        for i in range(0, len(b), 6):
            signed = b[i] == 2
            out.append((b[i], b[i + 1], int.from_bytes(b[i + 2:i + 4], 'big', signed=signed), int.from_bytes(b[i + 4:i + 6], 'big', signed=signed)))
    return out


# The monitor: a picture whose settings say so, as Chromium's do. `__surface` changes what is shared.
MONITOR = """
  window.__surface = 'monitor'
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = document.createElement('canvas'); c.width = 1280; c.height = 720
    const g = c.getContext('2d')
    setInterval(() => { g.fillStyle = '#204060'; g.fillRect(0, 0, 1280, 720); g.fillStyle = '#fff'; g.fillRect((Date.now() / 20) % 1200, 0, 40, 720) }, 100)
    const s = c.captureStream(12), t = s.getVideoTracks()[0], settings = t.getSettings.bind(t)
    t.getSettings = () => ({ ...settings(), displaySurface: window.__surface })
    Object.defineProperty(t, 'label', { get: () => 'screen:0:0' })
    return s
  }
"""
COVER_OFF = "setInterval(() => window.dispatchEvent(new CustomEvent('wt:cover-video', { detail: false })), 500)"
agent = None
try:
    agent = subprocess.Popen(['node', AGENT, 'agent', '--no-tray', '--room', CODE, '--name', 'desk', '--allow-root'], cwd=WORK, env=ENV,
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(args=['--use-fake-ui-for-media-stream'])

        def page_of(name, init=COVER_OFF):
            ctx = browser.new_context(viewport={'width': 1280, 'height': 860}, locale='en-US')
            ctx.add_init_script(init)
            pg = ctx.new_page()
            pg.errors = []
            pg.on('pageerror', lambda e: pg.errors.append(str(e)))
            pg.goto(f'{BASE}/#/join/{CODE}')
            pg.wait_for_selector('.composer', timeout=30000)
            return pg

        sharer, ana, bob = page_of('sharer', MONITOR), page_of('ana'), page_of('bob')
        tile = lambda pg: pg.locator('.stage-tile.kind-screen')
        take = lambda pg: tile(pg).locator('.tile-control')
        bar = lambda pg: pg.locator('.control-bar')
        said = lambda pg: bar(pg).locator('.control-status').inner_text() if bar(pg).count() else ''
        sharer.locator('.composer .bar button[title^="Share your screen"]').click()
        ok = poll(lambda: tile(ana).count() == 1 and tile(bob).count() == 1, CONNECT, ana)
        check('both viewers get the shared screen', ok)
        check('a whole screen can be controlled', poll(lambda: take(ana).evaluate("b => !b.classList.contains('hidden')"), 20, ana))

        def press(pg):
            tile(pg).hover()
            take(pg).click()
        press(ana)
        on = poll(lambda: said(ana) == 'You control desk', CONNECT, ana)
        check('control: the computer is found with no question to the viewer', on, said(ana))
        check('control: the monitor is the one the browser numbered', lines()[:1] == ['screen 0'], str(lines()[:3]))
        check("control: the tile's own bar is out of the way", not tile(ana).locator('.tile-foot').is_visible())

        def aim(pg, fx, fy):
            """The window point over (fx, fy) of the picture, from what the browser says of the video."""
            return pg.evaluate("""([fx, fy]) => { const v = document.querySelector('.stage-tile.kind-screen video'), r = v.getBoundingClientRect()
              const k = Math.min(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight), z = r.width / v.offsetWidth
              const w = v.videoWidth * k * z, h = v.videoHeight * k * z
              return [r.left + r.width / 2 + (fx - 0.5) * w, r.top + r.height / 2 + (fy - 0.5) * h] }""", [fx, fy])
        near = lambda rec, fx, fy: abs(rec[2] / 65536 - fx) < 0.004 and abs(rec[3] / 65536 - fy) < 0.006
        moves = lambda start: [r for r in records(start) if r[0] == 1]
        for fx, fy in ((0.25, 0.3), (0.8, 0.9)):
            n = len(lines())
            ana.mouse.move(*aim(ana, fx, fy))
            check(f'pointer: over ({fx}, {fy}) of the picture it is there on the computer', poll(lambda: moves(n) and near(moves(n)[-1], fx, fy), 5, ana), str(moves(n)[-2:]))
        n = len(lines())
        ana.mouse.dblclick(*aim(ana, 0.5, 0.5))
        got = poll(lambda: [r[1] for r in moves(n)][-4:] == [1, 0, 1, 0] and moves(n), 5, ana)
        check('pointer: a double click is one there', got and near(got[-1], 0.5, 0.5), str(moves(n)))
        ana.mouse.click(*aim(ana, 0.5, 0.5), button='right')
        check('pointer: and a secondary click', poll(lambda: 2 in [r[1] for r in moves(n)] and moves(n)[-1][1] == 0, 5, ana), str(moves(n)))
        n = len(lines())
        box = ana.locator('.composer').bounding_box()
        ana.mouse.move(box['x'] + 5, box['y'] + 5)
        ana.mouse.down()
        ana.mouse.move(*aim(ana, 0.6, 0.6), steps=4)
        ana.wait_for_timeout(300)
        ana.mouse.up()
        check('pointer: held on its way in from elsewhere, it presses nothing there', moves(n) and not any(r[1] for r in moves(n)), str(moves(n)))
        ana.mouse.click(*aim(ana, 0.5, 0.5))
        poll(lambda: [r[1] for r in moves(n)][-2:] == [1, 0], 5, ana)
        n = len(lines())
        ana.mouse.wheel(0, 100)
        check('wheel: a notch down is one there', poll(lambda: [r for r in records(n) if r[0] == 2] == [(2, 0, 0, 120)], 5, ana), str(records(n)))
        n = len(lines())
        ana.keyboard.press('Shift+KeyA')
        ana.keyboard.press('Enter')
        ana.keyboard.press('f')
        want = [(3, 1, 0x2a, 0), (3, 1, 0x1e, 0), (3, 0, 0x1e, 0), (3, 0, 0x2a, 0), (3, 1, 0x1c, 0), (3, 0, 0x1c, 0), (3, 1, 0x21, 0), (3, 0, 0x21, 0)]
        check('keys: they go there as they are pressed', poll(lambda: [r for r in records(n) if r[0] == 3] == want, 5, ana), str(records(n)))
        check('keys: and do nothing here', ana.evaluate('!document.fullscreenElement') and ana.locator('.launcher.open').count() == 0)
        n = len(lines())
        ana.keyboard.down('KeyB')
        ana.evaluate("document.querySelector('.composer textarea, .composer input').focus()")
        check('keys: one held is let go when the focus leaves the picture', poll(lambda: (3, 0, 0x30, 0) in records(n), 5, ana), str(records(n)))
        ana.keyboard.up('KeyB')
        n = len(lines())
        ana.mouse.move(*aim(ana, 0.4, 0.4))
        ana.mouse.down()
        ana.wait_for_timeout(1300)
        check('pointer: a button held still keeps saying so', '' in lines(n), str(lines(n)))
        ana.mouse.up()

        # --- the computer has one pair of hands ---
        hands = lambda: sharer.locator('.share-hands').inner_text()
        check('sharer: its bar names who has the mouse and keyboard', poll(lambda: re.fullmatch(r'.+ \([0-9A-F]{8}\) has your mouse and keyboard', hands()), 10, sharer), hands())
        check('status: it says so too', 'the mouse and keyboard since' in cli('status').stdout)
        press(bob)
        check('a second device hears that the computer is taken', poll(lambda: said(bob) == 'Another device controls that computer.', CONNECT, bob), said(bob))
        n = len(lines())
        sharer.locator('.share-takeback').click()
        check('sharer: Stop control ends it, and the viewer hears why', poll(lambda: 'stopped the control' in said(ana), 10, ana) and lines(n)[-1:] == ['end'], str((said(ana), lines(n)[-3:])))
        check('sharer: and its bar is as before', poll(lambda: not hands() and not sharer.locator('.share-takeback').is_visible(), 5, sharer), hands())
        bar(ana).locator('button', has_text='Try again').click()
        check('the same device stays out for a minute', poll(lambda: 'It can be asked for again in a minute' in said(ana), CONNECT, ana) and lines()[-1] == 'end', said(ana))
        bar(ana).locator('.control-stop').click()
        check('closing the bar brings the tile back', bar(ana).count() == 0 and tile(ana).locator('.tile-foot').count() == 1)

        # --- asking first ---
        cli('ask', 'on')
        bar(bob).locator('button', has_text='Try again').click()
        waits = poll(lambda: re.search(r'Waiting for someone at desk to allow this device\. It shows there as (\w{8})', said(bob)), CONNECT, bob)
        check('asking: the request waits, and names this device', waits, said(bob))
        chat = bob.locator('.composer textarea, .composer input').first
        chat.click()
        bob.keyboard.type('please ')
        n = len(lines())
        cli('allow', waits.group(1).lower() if waits else '')
        check('asking: allowed, it starts', poll(lambda: said(bob) == 'You control desk', 20, bob), said(bob))
        bob.keyboard.type('allow')
        check('keys: what is being written in the chat as it starts stays there', chat.input_value() == 'please allow' and not any(r[0] == 3 for r in records(n)), str((chat.input_value(), records(n))))
        chat.fill('')
        bob.mouse.click(*aim(bob, 0.5, 0.5))
        n = len(lines())
        bob.keyboard.press('Control+Alt+Shift+KeyQ')
        check('the shortcut ends it here and there', poll(lambda: bar(bob).count() == 0 and lines(n)[-1:] == ['end'], 5, bob), str(lines(n)[-3:]))
        t0 = time.time()
        press(bob)
        again = poll(lambda: said(bob) == 'You control desk', 30, bob)
        check('the same connection serves the next request, with no new question', again and time.time() - t0 < 10, f'{time.time() - t0:.1f} s {said(bob)}')

        # --- a zoomed picture ---
        bar(bob).hover()
        bar(bob).locator('.control-stop').click()
        x, y = aim(bob, 0.3, 0.3)
        bob.mouse.move(x, y)
        bob.keyboard.down('Control')
        for _ in range(3):
            bob.mouse.wheel(0, -200)
        bob.keyboard.up('Control')
        press(bob)
        poll(lambda: said(bob) == 'You control desk', 30, bob)
        n = len(lines())
        bob.mouse.move(*aim(bob, 0.35, 0.32))
        zoomed = bob.evaluate("document.querySelector('.stage-tile.kind-screen video').style.transform")
        check('pointer: zoomed in, it is still where the picture shows it', 'scale' in zoomed and poll(lambda: moves(n) and near(moves(n)[-1], 0.35, 0.32), 5, bob), str((zoomed, moves(n)[-1:])))

        # --- a terminal of the sharing page to its own computer ---
        cli('ask', 'off')
        sharer.evaluate("location.hash = '#/t/shells'")
        sharer.locator('.shell-row', has_text='desk').get_by_role('button', name='Open desk', exact=True).click(timeout=CONNECT * 1000)
        opened = poll(lambda: sharer.locator('.xterm').count(), 30, sharer) and poll(lambda: 'the mouse and keyboard since' in cli('status').stdout, 5, sharer)
        bob.keyboard.press('Control+Alt+Shift+KeyQ')
        gone = poll(lambda: not hands(), 10, sharer)
        press(bob)
        check('sharer: with a terminal to its own computer open, it still hears who has the mouse and keyboard', opened and gone and poll(lambda: 'has your mouse and keyboard' in hands(), 30, sharer), str((opened, gone, hands())))
        poll(lambda: said(bob) == 'You control desk', 30, bob)

        # --- it ends with what it needs ---
        n = len(lines())
        cli('access', 'off')
        check('terminal access off ends it', poll(lambda: said(bob) == 'Terminal access was turned off on that computer.', 15, bob) and lines(n)[-1:] == ['end'], said(bob))
        cli('access', 'on')
        sharer.evaluate("window.__surface = 'window'")
        check('a window in place of the screen takes Control away', poll(lambda: 'not a whole screen' in said(bob), 15, bob) and take(ana).evaluate("b => b.classList.contains('hidden')"), said(bob))
        check('no page error', not (sharer.errors or ana.errors or bob.errors), str((sharer.errors, ana.errors, bob.errors))[:600])
        audit = [json.loads(line) for line in open(os.path.join(WORK, 'state', 'audit.jsonl'))]
        check('audit: each control and its end are there, and nothing typed', {'control', 'control-end'} <= {a['ev'] for a in audit} and not any('2a' in str(a.get('input', '')) for a in audit))
        browser.close()
except Exception:
    import traceback
    check('the run itself completes', False, traceback.format_exc()[-1500:])
finally:
    cli('stop')
    if agent and agent.poll() is None:
        os.killpg(agent.pid, signal.SIGKILL)
    shutil.rmtree(WORK, ignore_errors=True)

print(f'\n=== control: {len(passed)} passed, {len(failed)} failed ===')
for f in failed:
    print('  FAIL', f)
    # Job logs need an account to read, while annotations are public through the check-runs API.
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e-control check failed::' + f.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
