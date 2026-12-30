"""E2E: the microphone on its way out (ARCHITECTURE 5.9), between real browser contexts over the real
relays, under the build's namespace.

Chromium's fake microphone plays a file made here: four seconds of a person speaking and four of a
fan with a keyboard over it, which is also under the voice. What the other side gets is measured where
it is played.

Asserted: voice isolation is what a computer starts with, keeps the voice and takes the noise out of
the pauses; each choice is heard at once on the same stream; the browser is asked for its own
processing only where it is the one to do it; mute, volume, stop and an unplugged microphone; muted
for some seconds or with rooms off, the device is let go; the
choice outlives a reload; without the model the browser's own reduction takes over and the page says
so; two presses open one; the device check records what the others would get; a phone starts with its own
processing and can have the other, with a camera that was off staying off; a microphone is sent
64 kbit/s, 128 with nothing taken out; and one stopped, unplugged or left without an answer while it
opens.
"""
import array
import io
import math
import os
import random
import tempfile
import time
import urllib.request
import wave
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, check, page_of, poll, report

RATE = 48000
SPEECH = 'https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav'


def microphone(path):
    """Speech and then none, in the same noise, to be played over and over."""
    with wave.open(io.BytesIO(urllib.request.urlopen(SPEECH, timeout=60).read())) as w:
        rate, raw = w.getframerate(), array.array('h', w.readframes(4 * w.getframerate()))
    speech = [raw[int(i * rate / RATE)] / 32768 for i in range(4 * RATE - 3)] + [0] * 3
    rnd, low, out = random.Random(7), 0.0, array.array('h')
    strokes = sorted(rnd.randrange(8 * RATE) for _ in range(56))
    typed = [0.0] * (8 * RATE)
    for at in strokes:
        for i in range(min(960, 8 * RATE - at)):
            typed[at + i] += 0.12 * rnd.uniform(-1, 1) * math.exp(-i / 190)
    for i in range(8 * RATE):
        low += 0.12 * (rnd.uniform(-1, 1) - low)
        out.append(int(32767 * max(-1, min(1, (speech[i] if i < 4 * RATE else 0) + 0.06 * low + typed[i]))))
    with wave.open(path, 'wb') as w:
        w.setnchannels(1), w.setsampwidth(2), w.setframerate(RATE)
        w.writeframes(out.tobytes())


# What was asked of the browser for each microphone, the tracks it gave, and the connections.
WATCH = """(() => {
  window.__asked = []; window.__mics = []; window.__pcs = []
  const md = navigator.mediaDevices, get = md.getUserMedia.bind(md)
  md.getUserMedia = async (c) => { const s = await get(c); window.__asked.push(c.audio); window.__mics.push(...s.getAudioTracks()); return s }
  const PC = window.RTCPeerConnection
  window.RTCPeerConnection = class extends PC { constructor(...a) { super(...a); window.__pcs.push(this) } }
})()"""
LIVE = "window.__mics.filter((t) => t.readyState === 'live').length"

# Loudness (dBFS, RMS) of what is played of the other's microphone, in 50 ms steps over `ms`: the
# quietest and the loudest fifth, or null where nothing is played.
HEAR = """async (ms) => {
  const a = [...document.querySelectorAll('audio')].find((x) => x.srcObject?.getAudioTracks().some((t) => t.readyState === 'live'))
  if (!a) return null
  const ctx = (window.__ctx ??= new AudioContext({ sampleRate: 48000 }))
  await ctx.resume()
  const src = new MediaStreamAudioSourceNode(ctx, { mediaStream: a.srcObject }), an = new AnalyserNode(ctx, { fftSize: 2048 })
  src.connect(an)
  const f = new Float32Array(2048), all = []
  for (const end = performance.now() + ms; performance.now() < end; ) {
    await new Promise((r) => setTimeout(r, 50))
    an.getFloatTimeDomainData(f)
    all.push(20 * Math.log10(Math.sqrt(f.reduce((s, x) => s + x * x, 0) / f.length) + 1e-6))
  }
  src.disconnect()
  all.sort((x, y) => x - y)
  return { quiet: Math.round(all[Math.floor(all.length / 5)]), loud: Math.round(all[Math.floor(all.length * 0.8)]), id: a.srcObject.id }
}"""

work = tempfile.mkdtemp(prefix='urletc-mic-')
source = os.path.join(work, 'mic.wav')
microphone(source)
code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
with sync_playwright() as p:
    browser = p.chromium.launch(args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', f'--use-file-for-fake-audio-capture={source}', '--autoplay-policy=no-user-gesture-required'])
    me, ana = page_of(browser, code, WATCH), page_of(browser, code)
    start = lambda pg: pg.locator('.composer .bar button[title^="Share your microphone"]').click()
    toggle = me.locator('.composer .bar button.live-toggle').first
    hears = lambda ms=9000: ana.evaluate(HEAR, ms)
    asked = lambda pg=me: pg.evaluate('window.__asked.at(-1)')
    poll(lambda: me.locator('.peer .dot.ok').count() >= 1, CONNECT, me)

    # --- what it starts with ---
    start(me)
    check('the other side gets a microphone', poll(lambda: hears(300), CONNECT, ana))
    ana.wait_for_timeout(2500)
    first = hears()
    check('voice isolation: the voice is there and the noise in its pauses is not', first['loud'] > -36 and first['quiet'] < -75, str(first))
    check("and the browser's own noise reduction is off ahead of it", asked().get('noiseSuppression') is False and asked().get('echoCancellation') is True and asked().get('autoGainControl') is True, str(asked()))
    bits = lambda: me.evaluate("window.__pcs.flatMap((c) => c.getSenders()).filter((s) => s.track?.kind === 'audio').map((s) => s.getParameters().encodings?.[0]?.maxBitrate)")
    check('it is sent 64 kbit/s', poll(lambda: bits() and set(bits()) == {64000}, 15, me), str(bits()))

    # --- the choices ---
    me.locator('.composer .bar .mic-more').click()
    box = me.locator('.modal .mic-settings')
    check('the choices open with Close in focus', poll(lambda: me.evaluate("document.activeElement.closest('.modal-head') && document.activeElement.getAttribute('aria-label') || document.activeElement.title") == 'Close', 5, me))
    pick = lambda name: box.locator(f'input[type=radio][value={name}]').check()
    check('the button beside it opens the choices, on this one', poll(lambda: box.locator('input[value=voice]').count() == 1, 5, me) and box.locator('input[value=voice]').is_checked())
    pick('studio')
    ana.wait_for_timeout(1500)
    raw = hears()
    check('studio: the noise is heard', raw['quiet'] > -52, str(raw))
    check('on the same stream', raw['id'] == first['id'], str((raw, first)))
    check('with nothing asked of the browser', [asked().get(k) for k in ('noiseSuppression', 'echoCancellation', 'autoGainControl')] == [False] * 3, str(asked()))
    check('and one microphone open', me.evaluate(LIVE) == 1, str(me.evaluate(LIVE)))
    check('and sent 128 kbit/s', poll(lambda: bits() and set(bits()) == {128000}, 15, me), str(bits()))
    pick('standard')
    check("standard: the browser's own", poll(lambda: asked().get('noiseSuppression') is True, 5, me), str(asked()))
    pick('custom')
    parts = box.locator('.mic-custom')
    check('custom shows its parts', poll(parts.is_visible, 3, me))
    parts.locator('.mic-noise').select_option('voice')
    parts.locator('.mic-echo').uncheck()
    check('custom: each part is asked for', poll(lambda: asked().get('echoCancellation') is False and asked().get('noiseSuppression') is False, 5, me), str(asked()))
    n = me.evaluate('window.__asked.length')
    parts.locator('.mic-volume').fill('0')
    ana.wait_for_timeout(1000)
    check('volume: at none, nothing is heard', hears(2000)['loud'] < -90, str(hears(300)))
    check('and the microphone was not opened again for it', me.evaluate('window.__asked.length') == n)
    parts.locator('.mic-volume').fill('100')
    pick('voice')
    me.keyboard.press('Escape')
    check('voice isolation again', poll(lambda: asked().get('echoCancellation') is True, 5, me) and poll(lambda: (hears() or {}).get('quiet', 0) < -62, 30, ana), str(hears()))

    # --- mute and stop ---
    toggle.click()
    ana.wait_for_timeout(800)
    check('muted: nothing is heard', hears(2000)['loud'] < -90)
    toggle.click()
    check('and again it is', poll(lambda: hears(5000)['loud'] > -36, 20, ana))
    stream, n = hears(300)['id'], me.evaluate('window.__asked.length')
    toggle.click()
    check('muted for some seconds, the microphone is let go', poll(lambda: me.evaluate(LIVE) == 0, 8, me) and toggle.is_visible(), str(me.evaluate(LIVE)))
    check('and nothing asks to write what it hears', me.locator('.mic-writes').count() == 0)
    toggle.click()
    check('and taken again after that, as it was, on the same stream', poll(lambda: hears(5000)['loud'] > -36, 20, ana) and hears(300)['id'] == stream and me.evaluate('window.__asked.length') == n + 1 and me.evaluate(LIVE) == 1 and asked().get('noiseSuppression') is False, str((hears(300), me.evaluate('window.__asked.length'), n)))
    toggle.click(), toggle.click()
    me.wait_for_timeout(4000)
    check('two quick presses leave it open', me.evaluate(LIVE) == 1 and me.evaluate('window.__asked.length') == n + 1)
    me.locator('.composer .bar button[title^="Stop sharing"]').click()
    check('stopped, the microphone is closed', poll(lambda: me.evaluate(LIVE) == 0, 3, me), str(me.evaluate(LIVE)))
    check('and the other side has none', poll(lambda: hears(100) is None, 15, ana))

    # --- unplugged ---
    start(me)
    poll(lambda: toggle.is_visible(), 10, me)
    me.wait_for_timeout(500)
    me.evaluate("() => { const t = window.__mics.at(-1); t.stop(); t.dispatchEvent(new Event('ended')) }")
    check('unplugged: its button is there to start again', poll(lambda: me.locator('.composer .bar button[title^="Share your microphone"]').is_visible(), 5, me))

    # --- kept, and changed from Settings ---
    me.evaluate("location.hash = '#/t/settings'")
    mine = me.locator('details.card[data-tool="settings"] .mic-settings')
    mine.locator('input[value=studio]').check()
    me.wait_for_timeout(400)
    me.reload()
    me.wait_for_selector('.composer', timeout=30000)
    me.evaluate("location.hash = '#/t/settings'")
    check('the choice outlives a reload', poll(lambda: mine.locator('input[value=studio]').count() == 1 and mine.locator('input[value=studio]').is_checked(), 10, me))
    mine.locator('input[value=voice]').check()
    me.wait_for_timeout(300)

    # --- the device check hears what the others would ---
    me.evaluate("location.hash = '#/t/device-check'")
    card = me.locator('details.card[data-tool="device-check"]')
    card.locator('button', has_text='Start test').click()
    check('device check: the microphone goes the same way, and keeps its name', poll(lambda: 'Live.' in card.inner_text(), 10, me) and asked().get('noiseSuppression') is False and 'Fake' in card.locator('.row.gap span').last.inner_text(), str(asked()))
    check('device check: the default one is first in the list, and picked', card.locator('select[title="Microphone"]').evaluate("e => [e.value, e.options[0].text, [...e.options].filter((o) => !o.text).length].join()") == ',Default microphone,0')
    card.locator('button', has_text='Stop').click()
    check('device check: and is closed', poll(lambda: me.evaluate(LIVE) == 0, 3, me))
    check('no page error', not me.errors, str(me.errors))
    me.context.close()

    # --- without the model ---
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860}, locale='en-US', service_workers='block')
    ctx.add_init_script(WATCH)
    ctx.route('**/assets/rnnoise-*.wasm', lambda r: r.abort())
    bad = ctx.new_page()
    bad.goto(f'{BASE}/#/join/{code}')
    bad.wait_for_selector('.composer', timeout=30000)
    poll(lambda: bad.locator('.peer .dot.ok').count() >= 1, CONNECT, bad)
    start(bad)
    check("without the model: the browser's own noise reduction", poll(lambda: (asked(bad) or {}).get('noiseSuppression') is True, 15, bad), str(asked(bad)))
    check('and the voice is heard', poll(lambda: (hears(5000) or {'loud': -99})['loud'] > -36, CONNECT, ana))
    bad.locator('.composer .bar .mic-more').click()
    check('and the choices say so', poll(lambda: bad.locator('.mic-trouble').is_visible(), 5, bad) and 'could not start' in bad.locator('.mic-trouble').inner_text())
    ctx.close()

    # --- no sound engine, a model that takes long, and two presses ---
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860}, locale='en-US', service_workers='block')
    ctx.add_init_script(WATCH)
    ctx.add_init_script("AudioContext.prototype.createMediaStreamSource = MediaStreamAudioSourceNode = function () { throw new DOMException('', 'InvalidStateError') }")
    ctx.route('**/assets/rnnoise-*.wasm', lambda r: (time.sleep(3), r.continue_()))
    bad = ctx.new_page()
    bad.goto(f'{BASE}/#/join/{code}')
    bad.wait_for_selector('.composer', timeout=30000)
    poll(lambda: bad.locator('.peer .dot.ok').count() >= 1, CONNECT, bad)
    twice = '''() => { const b = document.querySelector('.composer .bar button[title^="Share your microphone"]'); b.click(); b.click(); return b.getAttribute('aria-busy') }'''
    check('the button says that the microphone is opening', bad.evaluate(twice) == 'true')
    check("no sound engine: the browser's own noise reduction", poll(lambda: (asked(bad) or {}).get('noiseSuppression') is True, 15, bad), str(asked(bad)))
    check('and the voice is heard', poll(lambda: (hears(5000) or {'loud': -99})['loud'] > -36, CONNECT, ana))
    check('two presses open one microphone', bad.evaluate(LIVE) == 1 and bad.locator('button[aria-busy=true]').count() == 0, str(bad.evaluate(LIVE)))
    bad.locator('.composer .bar button[title^="Stop sharing"]').click()
    check('and it closes', poll(lambda: bad.evaluate(LIVE) == 0, 3, bad), str(bad.evaluate(LIVE)))
    ctx.close()

    # --- a phone ---
    ctx = browser.new_context(viewport={'width': 390, 'height': 800}, locale='en-US', has_touch=True, is_mobile=True)
    ctx.add_init_script(WATCH)
    phone = ctx.new_page()
    phone.goto(f'{BASE}/#/join/{code}')
    phone.wait_for_selector('.composer', timeout=30000)
    poll(lambda: phone.locator('.peer .dot.ok').count() >= 1, CONNECT, phone)
    start(phone)
    check('a phone starts with its own processing', poll(lambda: (asked(phone) or {}).get('noiseSuppression') is True, 10, phone), str(asked(phone)))
    check('and is heard', poll(lambda: (hears(5000) or {'loud': -99})['loud'] > -36, CONNECT, ana))
    phone.locator('.composer .bar button[title="Mute your microphone"]').click()
    check('muted there, it is let go too', poll(lambda: phone.evaluate(LIVE) == 0, 8, phone), str(phone.evaluate(LIVE)))
    phone.locator('.composer .bar button[title="Unmute your microphone"]').click()
    check('and taken again', poll(lambda: phone.evaluate(LIVE) == 1, 8, phone) and poll(lambda: (hears(5000) or {'loud': -99})['loud'] > -36, 30, ana), str((phone.evaluate(LIVE), hears(300))))
    phone.evaluate("location.hash = '#/t/settings'")
    phone.locator('.mic-settings input[value=voice]').check()
    check('and can have voice isolation while it is live', poll(lambda: asked(phone).get('noiseSuppression') is False, 10, phone) and poll(lambda: (hears() or {}).get('quiet', 0) < -62, 40, ana), str((asked(phone), hears())))
    check('with one microphone open', phone.evaluate(LIVE) == 1)
    phone.evaluate("location.hash = ''")
    if not phone.locator('.sidebar').is_visible():
        phone.locator('.topbar button.roster-toggle').click()
    # The first press asks, since something is live.
    phone.locator('.sidebar button.offline-toggle').click()
    phone.locator('.sidebar button.offline-toggle').click()
    check('rooms off, it is closed', poll(lambda: phone.evaluate(LIVE) == 0, 8, phone) and poll(lambda: 'What you were sharing has ended.' in phone.locator('.feed').first.inner_text(), 10, phone), str(phone.evaluate(LIVE)))
    ctx.close()

    # --- what happens while one opens, with nobody else there ---
    MIC, CAM = ('.composer .bar button[title^="Share your %s"]' % what for what in ('microphone', 'camera'))
    STOP = '.composer .bar button[title^="Stop sharing"]'

    # The model on its way for `ms`, held up in the page: a route's handler would hold up this script.
    SLOW = "(() => { const get = window.fetch; window.fetch = async (...a) => { if (String(a[0]).includes('rnnoise')) await new Promise((r) => setTimeout(r, %d)); return get(...a) } })()"

    def alone(*scripts, phone=False):
        size = dict(viewport={'width': 390, 'height': 800}, has_touch=True, is_mobile=True) if phone else dict(viewport={'width': 1280, 'height': 860})
        ctx = browser.new_context(locale='en-US', service_workers='block', **size)
        for script in (WATCH, *scripts):
            ctx.add_init_script(script)
        pg = ctx.new_page()
        pg.goto(BASE)
        pg.wait_for_selector('.composer', timeout=30000)
        return pg

    pg = alone(SLOW % 3000, phone=True)
    pg.locator(CAM).click()
    off = pg.locator('.composer .bar button[title="Turn your camera off"]')
    off.wait_for(timeout=10000)
    off.click()
    pg.locator('.composer .bar button[title="Mute your microphone"]').click()
    before = pg.evaluate('window.__asked.length')
    pg.evaluate("location.hash = '#/t/settings'")
    pg.locator('.mic-settings input[value=voice]').check()
    poll(lambda: pg.evaluate('window.__asked.length') > before, 10, pg)
    check('a phone says so while it opens the microphone again', pg.locator('button[aria-busy=true]').count() == 1)
    pg.locator(CAM).evaluate('b => b.click()')
    pg.locator(MIC).evaluate('b => b.click()')
    again = pg.locator('.composer .bar button[title="Turn your camera on"]')
    check('a camera that was off is off again', poll(lambda: again.is_visible(), 15, pg) and not off.is_visible())
    check('and muted', pg.locator('.composer .bar button[title="Unmute your microphone"]').is_visible())
    pg.wait_for_timeout(1000)
    check('and presses meanwhile open no second one', pg.evaluate(LIVE) == 1, str(pg.evaluate(LIVE)))
    pg.context.close()

    pg = alone("Object.defineProperty(Worklet.prototype, 'addModule', { value: () => new Promise(() => {}) })")
    pg.locator(MIC).click()
    check('a sound engine that never answers: the microphone goes out without it', poll(lambda: pg.locator(STOP).is_visible() and (asked(pg) or {}).get('noiseSuppression') is True, 12, pg), str(asked(pg)))
    pg.context.close()

    pg = alone(SLOW % 2500)
    pg.locator(MIC).click()
    poll(lambda: pg.evaluate(LIVE) == 1, 5, pg)
    check('a microphone that opens says so', pg.locator('button[aria-busy=true]').count() == 1)
    pg.locator(STOP).evaluate('b => b.click()')  # hidden while nothing is shared yet, and there beside a shared screen
    check('stopped while it opens, it is closed', poll(lambda: pg.locator('button[aria-busy=true]').count() == 0, 12, pg) and pg.evaluate(LIVE) == 0 and pg.locator(MIC).is_visible(), str(pg.evaluate(LIVE)))
    pg.context.close()

    pg = alone("""(() => { const add = Worklet.prototype.addModule
      Worklet.prototype.addModule = async function (...a) { await add.apply(this, a); const t = window.__mics.at(-1); if (window.__mics.length === 1) { t.stop(); t.dispatchEvent(new Event('ended')) } } })()""")
    pg.locator(MIC).click()
    check('unplugged while it opens, the one that is there is used', poll(lambda: pg.locator(STOP).is_visible(), 12, pg) and pg.evaluate(LIVE) == 1 and pg.evaluate('window.__mics.length') == 2, str(pg.evaluate(LIVE)))
    check('with its voice isolation', asked(pg).get('noiseSuppression') is False, str(asked(pg)))
    pg.context.close()
    browser.close()
report('mic')
