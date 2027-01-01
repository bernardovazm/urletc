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
on the request waits for `allow`; the bar is dragged to a corner; a computer that stands still for half
a minute is controlled again once it goes on; leaving frees the computer for the next request on the same
connection; and terminal access and screen control are on and off apart from each other, the list and
who asks being told which.
"""
import json
import os
import re
import signal
import time
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, MONITOR, Computer, check, page_of, poll, report, share

desk = Computer()
cli, lines = desk.cli, desk.lines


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


try:
    with sync_playwright() as p:
        browser = p.chromium.launch(args=['--use-fake-ui-for-media-stream'])
        sharer, ana, bob = page_of(browser, desk.code, MONITOR), page_of(browser, desk.code), page_of(browser, desk.code)
        tile = lambda pg: pg.locator('.stage-tile.kind-screen')
        take = lambda pg: tile(pg).locator('.tile-control')
        bar = lambda pg: pg.locator('.control-bar')
        said = lambda pg: bar(pg).locator('.control-status').inner_text() if bar(pg).count() else ''
        share(sharer)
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
            # A picture whose first frame is still on its way has no size.
            at = poll(lambda: pg.evaluate("""([fx, fy]) => { const v = document.querySelector('.stage-tile.kind-screen video'), r = v.getBoundingClientRect()
              const k = Math.min(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight), z = r.width / v.offsetWidth
              const w = v.videoWidth * k * z, h = v.videoHeight * k * z
              return w > 0 && [r.left + r.width / 2 + (fx - 0.5) * w, r.top + r.height / 2 + (fy - 0.5) * h] }""", [fx, fy]), 10, pg)
            if not at:
                raise RuntimeError('no size: ' + str(pg.evaluate("[...document.querySelectorAll('.stage-tile video')].map((v) => [v.videoWidth, v.offsetWidth, v.readyState, v.paused, v.currentTime])")))
            return at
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

        # --- the bar, out of the way ---
        def corner(pg):
            pg.wait_for_timeout(300)  # it slides
            b, w = bar(pg).bounding_box(), tile(pg).bounding_box()
            return (round(b['x'] - w['x']), round(w['x'] + w['width'] - b['x'] - b['width']), round(w['y'] + w['height'] - b['y'] - b['height']))
        n = len(lines())
        w = tile(ana).bounding_box()
        ana.mouse.move(w['x'] + w['width'] / 2, w['y'] + 4)  # the strip that stays of it
        ana.wait_for_timeout(400)
        grip = bar(ana).locator('.dock-grip').bounding_box()
        ana.mouse.move(grip['x'] + 5, grip['y'] + 8)
        sent = len(lines())
        ana.mouse.down()
        ana.mouse.move(w['x'] + w['width'] * 0.75, w['y'] + w['height'] * 0.6, steps=6)
        ana.mouse.move(w['x'] + w['width'] - 180, w['y'] + w['height'] - 30, steps=4)
        ana.mouse.up()
        there = corner(ana)
        check('bar: dragged to a corner, it stays in it', there[1] <= 2 and there[2] <= 2 and there[0] > 100, str(there))
        check('bar: and the drag does nothing on that computer', not any(r[1] for r in records(sent) if r[0] == 1), str(records(sent)))
        bar(ana).locator('.dock-grip').focus()
        ana.keyboard.press('ArrowUp')
        ana.keyboard.press('ArrowLeft')
        ana.keyboard.press('ArrowLeft')
        there = corner(ana)
        check('bar: the arrow keys on its grip move it too', there[0] <= 2 and there[2] > 100, str(there))
        check('bar: and it is kept', ana.evaluate("localStorage.getItem('urletc-control-bar')") == 'top left' and not any(r[0] == 3 for r in records(n)), str(records(n)))
        ana.mouse.click(*aim(ana, 0.5, 0.5))

        # --- a computer that stands still, as one short of memory does, and goes on ---
        os.killpg(desk.agent.pid, signal.SIGSTOP)
        quiet = poll(lambda: said(ana) == 'desk is not answering. Control comes back when it does.', 45, ana)
        os.killpg(desk.agent.pid, signal.SIGCONT)
        t0 = time.time()
        check('a computer that stands still is waited for', quiet, said(ana))
        back = poll(lambda: said(ana) == 'You control desk', CONNECT, ana)
        n = len(lines())
        ana.mouse.move(*aim(ana, 0.3, 0.6))
        check('and controlled again once it goes on, with nobody pressing anything', back and poll(lambda: moves(n) and near(moves(n)[-1], 0.3, 0.6), 5, ana), f'{time.time() - t0:.1f} s {said(ana)}')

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
        time.sleep(3)  # a yes counts 3 s after the question (ALLOW_AFTER_MS)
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
        out = cli('access', 'off').stdout
        check('terminal access off, the terminal ends', poll(lambda: 'Terminal access was turned off on that computer.' in sharer.locator('body').inner_text(), 15, sharer))
        bob.mouse.move(*aim(bob, 0.45, 0.45))
        check('and the control goes on', poll(lambda: moves(n), 5, bob) and said(bob) == 'You control desk' and lines(n)[-1:] != ['end'], said(bob))
        check('status says which one is on', re.search(r'Terminal access +off', out) and re.search(r'Screen control +on', out) and "use this computer's mouse and keyboard as" in out, out)
        ana.evaluate("location.hash = '#/t/shells'")
        row = ana.locator('.shell-row', has_text='desk')
        check('the list says its terminal is off, with nothing to open', poll(lambda: row.count() and 'Terminal access is off there' in row.inner_text(), CONNECT, ana) and row.locator('button').count() == 0, row.inner_text() if row.count() else '')
        ran = cli('run', f'{BASE}/#/shell/{desk.code}/desk', '--', 'true')
        check('a command is refused, with the reason', ran.returncode == 255 and 'Terminal access is off on that computer.' in ran.stderr, ran.stderr[-300:])
        n = len(lines())
        cli('control', 'off')
        check('screen control off ends it', poll(lambda: said(bob) == 'Screen control was turned off on that computer.', 15, bob) and lines(n)[-1:] == ['end'], said(bob))
        cli('access', 'on')
        check('with the terminal alone on, its list opens it again', poll(lambda: row.count() and row.get_by_role('button', name='Open desk', exact=True).count(), CONNECT, ana))
        poll(lambda: not bar(bob).count() or bar(bob).locator('.control-stop').click(), 5, bob)
        press(bob)
        check('and who asks for the control hears that it is off there', poll(lambda: 'Screen control is off on desk.' in said(bob), 45, bob), said(bob))
        cli('access', 'off')
        cli('control', 'on')
        poll(lambda: not bar(bob).count() or bar(bob).locator('.control-stop').click(), 5, bob)
        back = lambda: said(bob) == 'You control desk' or (not bar(bob).count() and press(bob))
        check('on alone, it is had without the terminal', poll(back, CONNECT, bob), said(bob))
        cli('access', 'on')
        check('and stays when the terminal is on again', said(bob) == 'You control desk', said(bob))
        sharer.evaluate("window.__surface = 'window'")
        check('a window in place of the screen takes Control away', poll(lambda: 'not a whole screen' in said(bob), 15, bob) and take(ana).evaluate("b => b.classList.contains('hidden')"), said(bob))
        check('no page error', not (sharer.errors or ana.errors or bob.errors), str((sharer.errors, ana.errors, bob.errors))[:600])
        audit = [json.loads(line) for line in desk.audit()]
        check('audit: each control and its end are there, and nothing typed', {'control', 'control-end'} <= {a['ev'] for a in audit} and not any('2a' in str(a.get('input', '')) for a in audit))
        browser.close()
except Exception:
    import traceback
    check('the run itself completes', False, traceback.format_exc()[-1500:])
finally:
    desk.close()
report('control')
