"""E2E: the sound of a computer whose whole screen is shared, without the programs its person leaves
out (ARCHITECTURE 5.8), between urletc and real browser contexts over the real relays, under the
build's namespace.

The agent has a tone at each ear, 440 Hz left and 660 Hz right, in place of a computer's sound, and
the browser's own capture is one of 1000 Hz, which stands for everything with Discord in it.

Asserted: a share with sound is handed to the program without a press, in stereo, with Discord left
out; what was captured is never heard once the program is known here; the list leaves a program out
and says why others are; voices of the room leave the browser out, until they are muted; mute, going
back to the browser's sound and leaving programs out again; a share without sound gets it later; with
asking on it waits for `allow`; a program that went is waited for; rooms joined anew never let what
was captured through, and bring the share back also on a page just opened; a mute made by hand
outlives the program's arrival; a command from the page to its own computer goes first, also while
the sound starts; and the end of the share ends the capture.
"""
import json
import re
import time
from playwright.sync_api import sync_playwright
from e2e_agent import CONNECT, MONITOR, STANDS, Computer, check, page_of, poll, report, share

# Decibels of each tone at each ear of what a viewer gets, over the second that follows, or null
# where the share has no sound.
HEAR = """async (hz) => {
  const track = document.querySelector('.stage-tile.kind-screen video')?.srcObject?.getAudioTracks()[0]
  if (!track) return null
  const ctx = (window.__ctx ??= new AudioContext({ sampleRate: 48000 }))
  await ctx.resume()
  const src = new MediaStreamAudioSourceNode(ctx, { mediaStream: new MediaStream([track]) }), split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 })
  src.connect(split)
  const ears = [0, 1].map((i) => { const a = new AnalyserNode(ctx, { fftSize: 8192, smoothingTimeConstant: 0 }); split.connect(a, i); return a })
  await new Promise((r) => setTimeout(r, 1000))
  const all = ears.map((a) => { const f = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(f)
    return hz.map((h) => Math.round(Math.max(-120, ...f.slice(Math.round((h * 8192) / 48000) - 3, Math.round((h * 8192) / 48000) + 4)))) })
  src.disconnect()
  return all
}"""

# A page that makes the offers, which the lower of two ids does (Trystero draws them from Math.random as
# it loads), and whose rooms take longer to leave one after the other (each waits 99 ms).
LEAD_SLOW = """(() => { const r = Math.random, T = window.setTimeout; let n = 0; window.__lead = true
  Math.random = () => (window.__lead ? 0.00001 : r())
  window.setTimeout = (f, ms, ...a) => T(f, ms === 99 ? 99 + 200 * n++ : ms, ...a) })();"""

desk = Computer()
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'])
        sharer, ana = page_of(browser, desk.code, MONITOR + 'window.__tone = 1000'), page_of(browser, desk.code)
        tile = lambda pg: pg.locator('.stage-tile.kind-screen')
        bar = sharer.locator('.tile-bar')
        says = lambda: bar.locator('.share-pcsound').inner_text() if bar.locator('.share-pcsound').count() else ''
        press = lambda name: bar.get_by_role('button', name=name, exact=True).click()
        offers = lambda name: bar.get_by_role('button', name=name, exact=True).count() == 1
        asked = lambda start=0: [json.loads(line[6:]) for line in desk.lines(start) if line.startswith('sound {')]

        def hears(pg):
            """Which of the three tones the viewer gets, as 'program', 'browser', 'both' or ''."""
            v = pg.evaluate(HEAR, [440, 660, 1000])
            if not v:
                return 'no sound'
            (l440, l660, l1000), (r440, r660, r1000) = v
            pg.levels = v
            mine, own = l440 > -60 and r660 > -60 and l660 < l440 - 20 and r440 < r660 - 20, max(l1000, r1000) > -60
            return 'both' if mine and own else 'program' if mine else 'browser' if own else 'one ear' if max(l440, r440, l660, r660) > -60 else ''

        share(sharer)
        check('the viewer gets the shared screen', poll(lambda: tile(ana).count() == 1, CONNECT, ana))
        first = poll(lambda: asked(), CONNECT, sharer)
        check('the program is asked for the sound with no press, without Discord', first and first[0] == {'out': ['discord.exe', 'discordptb.exe', 'discordcanary.exe'], 'voices': False}, str(first))
        check('viewer: it hears the program, an ear each, and nothing the browser captured', poll(lambda: hears(ana) == 'program', 20, ana), str(getattr(ana, 'levels', None)))
        check('it is told once where the choice is', sharer.locator('.sys', has_text='chooses what viewers hear').count() == 1)
        check('viewer: the tile says that it has sound', 'sound' in tile(ana).locator('.tile-name').inner_text() and tile(ana).locator('.tile-mute').count() == 1)

        # --- the list ---
        press('Programs')
        menu = sharer.locator('.sound-menu')
        rows = lambda: menu.locator('.sound-app').evaluate_all("l => l.map((r) => [r.querySelector('.sound-app-name span').textContent, r.querySelector('input').checked])")
        check('list: Discord is left out and the other program is heard', rows() == [['Discord', False], ['osu!', True]], str(rows()))
        n = len(desk.lines())
        menu.get_by_label('osu!').uncheck()
        check('list: unticked, a program is left out at once', poll(lambda: asked(n) and 'osu!.exe' in asked(n)[-1]['out'], 5, sharer), str(asked(n)))
        menu.get_by_label('osu!').check()
        check('list: and ticked it is heard again', poll(lambda: 'osu!.exe' not in asked(n)[-1]['out'], 5, sharer), str(asked(n)))
        sharer.keyboard.press('Escape')
        check('list: Escape closes it onto its button', menu.count() == 0 and sharer.evaluate("document.activeElement.classList.contains('share-programs')"))

        # --- the voices of the room ---
        n = len(desk.lines())
        ana.locator('.composer .bar button[title*="microphone"]').first.click()
        check('voices: what the page plays of the room leaves the browser out', poll(lambda: asked(n) and asked(n)[-1]['voices'], 30, sharer), str(asked(n)))
        sharer.evaluate("document.querySelectorAll('audio').forEach((a) => (a.muted = true))")
        check('voices: muted here, it is heard again', poll(lambda: not asked(n)[-1]['voices'], 5, sharer), str(asked(n)))
        sharer.evaluate("document.querySelectorAll('audio').forEach((a) => (a.muted = false))")

        # --- mute, and the browser's own ---
        press('Viewers hear it')
        check('muted, the viewer hears nothing', poll(lambda: hears(ana) == '', 10, ana), str(ana.levels))
        press('Muted for viewers')
        check('and hears it again', poll(lambda: hears(ana) == 'program', 10, ana), str(ana.levels))
        n = len(desk.lines())
        press('Programs')
        menu.get_by_role('button', name="Use the browser's sound").click()
        check("the browser's sound can be had instead", poll(lambda: hears(ana) == 'browser', 10, ana), str(ana.levels))
        check('which ends the capture', poll(lambda: desk.lines(n)[-1:] == ['sound end'], 10, sharer), str(desk.lines(n)))
        press('Leave programs out')
        check('and the program again', poll(lambda: hears(ana) == 'program', 30, ana), str(ana.levels))

        # --- the rooms joined anew ---
        n, heard = len(desk.lines()), set()
        sharer.evaluate("document.querySelector('.refresh-rooms').click()")
        check('rooms refreshed: the program is asked again by itself', poll(lambda: heard.add(hears(ana)) or asked(n), CONNECT, ana), says())
        check('and the viewer hears it, and never what the browser captured', poll(lambda: heard.add(hears(ana)) or 'program' in list(heard) and hears(ana) == 'program', 30, ana) and not heard & {'browser', 'both'}, str(heard))

        # --- what else this page asks of its computer ---
        sharer.evaluate("location.hash = '#/t/shells'")
        sharer.locator('.shell-row', has_text='desk').get_by_role('button', name='Open desk', exact=True).click(timeout=CONNECT * 1000)
        check('a terminal here waits for the sound, and says how to have it at once', poll(lambda: sharer.get_by_text('In a tab of its own it opens at once.').count() == 1, 30, sharer) and hears(ana) == 'program', str(ana.levels))
        sharer.get_by_role('button', name='Leave', exact=True).click()
        answers = ['Look:\n\n```sh\necho SOUND-$((40 + 2))\n```\n', 'And:\n\n```sh\necho SECOND-$((40 + 3))\n```\n', 'Done.']

        def model(route):
            if route.request.method != 'POST':
                return route.fulfill(status=204, headers={'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET'})
            text = answers.pop(0) if answers else ''
            route.fulfill(status=200, headers={'content-type': 'text/event-stream', 'access-control-allow-origin': '*'}, body='data: ' + json.dumps({'choices': [{'delta': {'content': text}}]}) + '\n\ndata: [DONE]\n\n')
        sharer.context.route('https://generativelanguage.googleapis.com/**', model)
        sharer.evaluate("location.hash = '#/t/ask-ai'")
        sharer.locator('.ai-provider').click()
        sharer.locator('.ai-keys > summary').click()
        sharer.locator('.ai-settings input[name=ai-provider][value=gemini]').check()
        sharer.fill('.ai-settings input[type=password]', 'AIzaSyE2EKEY-0123456789abcdefghijklmn')
        sharer.locator('.ai-settings button.primary', has_text='Use it').click()
        sharer.wait_for_selector('.ai-settings', state='detached', timeout=5000)
        poll(lambda: sharer.locator('.ai-computer option', has_text='desk').count() == 1, 30, sharer)
        n = len(desk.lines())
        sharer.fill('.composer textarea', 'Say something')
        sharer.press('.composer textarea', 'Enter')
        sharer.locator('.ai-assistant button.ai-run').last.click(timeout=20000)
        check('a command here goes before the sound', poll(lambda: 'SOUND-42' in ''.join(sharer.locator('.ai-result').all_inner_texts()), 40, sharer), str(sharer.locator('.ai-result').all_inner_texts()))
        # The answer to it asks for another, pressed while the sound is only starting again.
        poll(lambda: 'Starting the sound' in says(), 20, sharer)
        sharer.locator('.ai-assistant button.ai-run').last.click(timeout=20000)
        check('and so does one while the sound starts', poll(lambda: 'SECOND-43' in ''.join(sharer.locator('.ai-result').all_inner_texts()), 40, sharer), str((says(), sharer.locator('.ai-result').all_inner_texts())))
        n = len(desk.lines())
        check('which goes on after it', poll(lambda: asked(n), 40, sharer) and poll(lambda: hears(ana) == 'program', 20, ana), str((says(), ana.levels)))

        # --- a program that went ---
        n = len(desk.lines())
        desk.cli('stop')
        check('it stopped: the bar says what it waits for and the viewer hears nothing', poll(lambda: 'Connecting to urletc' in says(), 20, sharer) and hears(ana) == '', str((says(), ana.levels)))
        desk.start()
        check('started again, it goes on by itself', poll(lambda: asked(n), CONNECT, sharer) and poll(lambda: hears(ana) == 'program', 20, ana), str((says(), ana.levels)))

        # --- the end ---
        n = len(desk.lines())
        bar.locator('.share-stop').click()
        check('the end of the share ends the capture', poll(lambda: desk.lines(n)[-1:] == ['sound end'], 10, sharer), str(desk.lines(n)))
        poll(lambda: tile(ana).count() == 0, 15, ana)

        # --- in a browser that never had the program: muted by hand before it is there ---
        desk.cli('stop')
        cleo = page_of(browser, desk.code, MONITOR + 'window.__tone = 1000')
        share(cleo)
        theirs = lambda name: cleo.locator('.tile-bar').get_by_role('button', name=name, exact=True)
        check('with no program the share has the sound of the browser', poll(lambda: tile(ana).count() == 1, CONNECT, ana) and poll(lambda: hears(ana) == 'browser', 20, ana), str(ana.levels))
        # Another screen in its place, which is another picture and another sound in what the viewer has.
        WHAT = "() => { const v = document.querySelector('.stage-tile.kind-screen video'); return [v.srcObject.id, v.srcObject.getTracks().length, v.videoWidth] }"
        change = cleo.locator('.tiles-head button.stage-change')
        was, streams = ana.evaluate(WHAT), cleo.evaluate("window.__was.length")
        cleo.evaluate('window.__width = 960, window.__tone = 440')
        change.click()
        check('changed for another screen, the viewer has its picture in the same place', poll(lambda: ana.evaluate(WHAT) == [was[0], 2, 960], 15, ana) and tile(ana).count() == 1, str((was, ana.evaluate(WHAT))))
        check('and its sound', poll(lambda: hears(ana) and ana.levels[0][0] > -60 and max(ana.levels[0][2], ana.levels[1][2]) < -60, 15, ana), str(ana.levels))
        cleo.evaluate('window.__refuse = true')
        change.click()
        check('closing the list of the browser leaves it as it is', poll(lambda: 'Nothing changed' in cleo.locator('#toasts').inner_text(), 5, cleo) and ana.evaluate(WHAT) == [was[0], 2, 960] and cleo.locator('.stage-tile.own-screen').count() == 1)
        cleo.evaluate('window.__refuse = false, window.__tone = 0')
        change.click()
        check('one without sound is silent, and says so', poll(lambda: hears(ana) in ('', 'no sound'), 10, ana) and poll(lambda: cleo.locator('.tile-bar .share-nosound').count() == 1, 5, cleo), str(ana.levels))
        cleo.evaluate('window.__tone = 1000')
        change.click()
        check('and the next one with sound is heard again', poll(lambda: hears(ana) == 'browser', 15, ana), str(ana.levels))
        theirs('Viewers hear it').click()
        n = len(desk.lines())
        desk.start()
        check('a mute made by hand stays as the program comes', poll(lambda: theirs('Leave programs out').get_attribute('title') and cleo.evaluate("!!document.querySelector('.share-fromprogram')"), 5, cleo) and not poll(lambda: asked(n), 45, cleo) and theirs('Muted for viewers').count() == 1 and hears(ana) == '', str((asked(n), ana.levels)))
        theirs('Muted for viewers').click()
        check('taken back, the program carries the sound', poll(lambda: asked(n), CONNECT, cleo) and poll(lambda: hears(ana) == 'program', 30, ana), str(ana.levels))
        cleo.evaluate("window.__surface = 'window'")
        change.click()
        check('changed for a window, its own sound is heard and the program ends', poll(lambda: hears(ana) == 'browser', 20, ana) and desk.lines(n)[-1:] == ['sound end'], str((ana.levels, desk.lines(n))))
        n = len(desk.lines())
        cleo.evaluate("window.__surface = 'monitor'")
        change.click()
        check('and for the whole screen again, the program carries it', poll(lambda: asked(n), CONNECT, cleo) and poll(lambda: hears(ana) == 'program', 30, ana), str(ana.levels))
        cleo.locator('.tile-bar .share-stop').click()
        poll(lambda: tile(ana).count() == 0, 15, ana)

        # --- rooms joined anew within a minute of opening the page, before the computer's own is left ---
        dana = page_of(browser, desk.code, LEAD_SLOW + MONITOR)
        dana.evaluate("window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
        share(dana)
        check('a page just opened shares its screen', poll(lambda: tile(ana).count() == 1, CONNECT, ana), str([(x.locator('.feed').inner_text()[-300:], x.refusals, x.evaluate(STANDS)) for x in (dana, ana, cleo, sharer)]))
        dana.wait_for_timeout(3000)
        dana.evaluate("window.__lead = false; document.querySelector('.refresh-rooms').click()")
        check('its rooms refreshed: the share goes', poll(lambda: tile(ana).count() == 0, 20, ana))
        # A pair whose offer or answer the relays refused is tried again after 23 s; the offers of closed
        # connections, which this is about, lasted 57 s.
        check('and is back before a minute is over', poll(lambda: tile(ana).count() == 1, 45, ana), str([(x.locator('.feed').inner_text()[-300:], x.refusals) for x in (dana, ana)]))
        dana.context.close()
        poll(lambda: tile(ana).count() == 0, 30, ana)

        # --- a share without sound, with asking on ---
        desk.cli('ask', 'on')
        sharer.evaluate('window.__tone = 0')
        share(sharer)
        check('without the box ticked nothing starts', poll(lambda: tile(ana).count() == 1, 30, ana) and poll(lambda: offers("Share this computer's sound"), 30, sharer) and hears(ana) == 'no sound')
        check('viewer: and there is nothing to mute', not tile(ana).locator('.tile-mute').is_visible())
        eve = page_of(browser, desk.code)
        poll(lambda: tile(eve).count() == 1, CONNECT, eve)
        name = eve.locator('.sidebar input[aria-label="This device name"]').input_value()
        their = f'''[...document.querySelectorAll('.peer')].find((r) => r.querySelector('.name')?.textContent === {json.dumps(name)})?.querySelector'''
        sharer.evaluate(f"() => {their}('button.cut').click()")
        check('viewer: disconnected, the share is gone', poll(lambda: tile(eve).count() == 0, 15, eve))
        press("Share this computer's sound")
        waits = poll(lambda: re.search(r'Allow device (\w{8})', says()), CONNECT, sharer)
        check('asking: it waits, and names this device', waits, says())
        time.sleep(3)  # a yes counts 3 s after the question (ALLOW_AFTER_MS)
        desk.cli('allow', waits.group(1).lower() if waits else '')
        check('viewer: allowed, a share without sound gets it', poll(lambda: hears(ana) == 'program', 30, ana), str(getattr(ana, 'levels', None)))
        check('viewer: with its mute button', 'sound' in tile(ana).locator('.tile-name').inner_text() and tile(ana).locator('.tile-mute').evaluate("b => !b.classList.contains('hidden')"))
        for _ in range(2):  # something is live, so it asks once more
            sharer.evaluate(f"() => {their}('button.connect').click()")
        check('viewer: connected again, it is back with the sound it got meanwhile', poll(lambda: tile(eve).count() == 1, 20, eve) and poll(lambda: hears(eve) == 'program', 20, eve), str(getattr(eve, 'levels', None)))
        late = page_of(browser, desk.code)
        check('a viewer who comes later hears it too', poll(lambda: tile(late).count() == 1, CONNECT, late) and poll(lambda: hears(late) == 'program', 20, late), str(getattr(late, 'levels', None)))
        check('status: it says so', 'the sound of this computer since' in desk.cli('status').stdout)

        # --- another tab in place of the screen ---
        n = len(desk.lines())
        sharer.evaluate("window.__surface = 'browser'")
        check('a tab in place of the screen ends it', poll(lambda: desk.lines(n)[-1:] == ['sound end'], 15, sharer), str(desk.lines(n)))
        errors = [pg.errors for pg in (sharer, ana, cleo, eve, late)]
        check('no page error', not any(errors), str(errors)[:600])
        check('audit: each capture and its end are there', {'sound', 'sound-end'} <= {json.loads(line)['ev'] for line in desk.audit()})
        browser.close()
except Exception:
    import traceback
    check('the run itself completes', False, traceback.format_exc()[-1500:])
finally:
    desk.close()
report('sound')
