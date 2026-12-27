"""E2E: private messages and calls between two people of a room (ARCHITECTURE 5.10), between real
browser contexts over the real relays, under the build's namespace.

Asserted: a message and a file reach the one they are for and no other page of the room, neither its
feed nor what a later joiner is sent; what arrives says from whom and nothing of itself; a stranger's
file waits for a yes; what is pasted into the window stays there; a call rings, is answered and is
heard by that one alone, with the room's microphone silent and staying so afterwards; the camera is
covered until asked for; a screen shared with the room goes without this computer's sound during the
call, and what is private names nobody on it; a third caller hears that the line is busy; decline, a
ring taken back, and one answered in another tab; a message is told of in every tab; a blocked person
gets nothing through; and what is written to somebody away waits and goes when they are back.
"""
import random
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, COVER_OFF, MONITOR, check, poll, report, share

PCS = """
  window.__pcs = []
  const PC = window.RTCPeerConnection
  window.RTCPeerConnection = class extends PC { constructor(...a) { super(...a); window.__pcs.push(this) } }
  window.__mics = []
  const md = navigator.mediaDevices, get = md.getUserMedia.bind(md)
  md.getUserMedia = async (c) => { const s = await get(c); window.__mics.push(...s.getAudioTracks()); return s }
"""
# Live audio that arrives here, over all connections.
ARRIVES = """() => window.__pcs.filter((c) => c.connectionState === 'connected').flatMap((c) => c.getTransceivers())
  .filter((t) => t.receiver.track?.kind === 'audio' && /recv/.test(t.currentDirection ?? '') && !t.receiver.track.muted).length"""
# The loudest of what the elements under `where` play during `ms`, in dBFS. Null where there is none.
LOUD = """async ([where, ms]) => {
  const all = [...document.querySelectorAll(where)].filter((x) => x.srcObject?.getAudioTracks().some((t) => t.readyState === 'live'))
  if (!all.length) return null
  const ctx = (window.__ctx ??= new AudioContext())
  await ctx.resume()
  const an = new AnalyserNode(ctx, { fftSize: 2048 }), from = all.map((x) => new MediaStreamAudioSourceNode(ctx, { mediaStream: x.srcObject }))
  for (const s of from) s.connect(an)
  const f = new Float32Array(2048)
  let top = 0
  for (const end = performance.now() + ms; performance.now() < end; ) {
    await new Promise((r) => setTimeout(r, 30))
    an.getFloatTimeDomainData(f)
    top = Math.max(top, ...f.map(Math.abs))
  }
  for (const s of from) s.disconnect()
  return Math.round(20 * Math.log10(top + 1e-6))
}"""
PASTE = """(el) => {
  const d = new DataTransfer()
  d.items.add(new File(['x'], 'held.txt', { type: 'text/plain' }))
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }))
}"""

code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))


def enter(ctx, name=None):
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(f'{name}: {e}'))
    pg.goto(f'{BASE}/#/join/{code}')
    pg.wait_for_selector('.composer', timeout=30000)
    pg.evaluate("window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    if not pg.locator('.sidebar').is_visible():
        pg.locator('.topbar button.roster-toggle').click()
    if name:
        field = pg.locator('.sidebar input[aria-label="This device name"]')
        field.fill(name)
        field.press('Enter')
    return pg


def person(browser, name, init='', **kind):
    ctx = browser.new_context(**{'viewport': {'width': 1280, 'height': 860}, 'locale': 'en-US', 'permissions': ['clipboard-read', 'clipboard-write'], **kind})
    ctx.add_init_script(f'(() => {{{PCS}{init}}})()')
    return enter(ctx, name)


errors = []
row = lambda pg, name: pg.locator('.peer', has=pg.locator('.name', has_text=name)).first
private = lambda pg, name: row(pg, name).locator('button.private')
talk = lambda pg: pg.locator('.direct-talk')
notes = lambda pg: pg.locator('.direct-feed').inner_text()
everything = lambda pg: pg.evaluate("document.body.textContent + [...document.querySelectorAll('textarea,input')].map((x) => x.value).join(' ')")
ring = lambda pg: pg.locator('.direct-ring.on')
live = lambda pg: pg.locator('.direct-call:not(.hidden) button.danger', has_text='Hang up')
loud = lambda pg, where, ms=2500: pg.evaluate(LOUD, [where, ms])
sounds = lambda pg, where='audio', ms=1500: (loud(pg, where, ms) if loud(pg, where, 50) is not None else -120) > -40
silent = lambda pg, where='audio': (lambda x: x is None or x < -80)(loud(pg, where))


def write(pg, text):
    pg.locator('.direct-box textarea').fill(text)
    pg.locator('.direct-box textarea').press('Enter')


def open_mic(pg):
    """Its stand-in beeps, which voice isolation takes out."""
    pg.locator('.composer .bar button[title^="Share your microphone"]').click()
    poll(pg.locator('.composer .bar .mic-more').is_visible, 20, pg)
    pg.locator('.composer .bar .mic-more').click()
    pg.locator('.modal .mic-settings input[value=studio]').check()
    pg.keyboard.press('Escape')


with sync_playwright() as p:
    browser = p.chromium.launch(args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'])
    me, ana, cid = person(browser, 'moss', MONITOR + 'window.__tone = 500'), person(browser, 'ana', MONITOR), person(browser, 'cid', COVER_OFF)
    met = poll(lambda: all(private(a, b).count() for a, b in ((me, 'ana'), (me, 'cid'), (ana, 'moss'), (ana, 'cid'), (cid, 'moss'), (cid, 'ana'))), CONNECT, me)
    check('everybody in the room can be written to alone', met, str([x.locator('.peer').all_inner_texts() for x in (me, ana, cid)]))

    # --- messages ---
    me.locator('.composer textarea').fill('for the whole room')
    me.locator('.composer textarea').press('Enter')
    private(me, 'ana').click()
    box = me.locator('.direct-box textarea')
    check('the window says whom it goes to', poll(lambda: box.get_attribute('placeholder') == 'Only to ana', 10, me) and talk(me).locator('strong').first.inner_text() == 'ana')
    check('with nothing in it that needs a warning', me.locator('.direct-about').inner_text() == '', me.locator('.direct-about').inner_text())
    write(me, 'secret-one')
    check('it is delivered', poll(lambda: 'Delivered' in notes(me), 20, me), notes(me))
    told = ana.locator('.direct-toast')
    check('the other side is told from whom, and nothing of it', poll(lambda: told.count() == 1, 10, ana) and 'moss' in told.inner_text() and 'secret' not in everything(ana), everything(ana)[-200:])
    check('no window opens by itself', not talk(ana).is_visible())
    check('the row and the people button are marked', private(ana, 'moss').locator('.unread').inner_text() == '1' and ana.locator('.roster-toggle.news').count() == 1)
    told.locator('button').click()
    check('opened, it is there and read', poll(lambda: 'secret-one' in notes(ana), 10, ana) and poll(lambda: ana.locator('.unread').count() == 0, 5, ana))
    write(ana, 'secret-two')
    check('the answer comes back', poll(lambda: 'secret-two' in notes(me), 20, me), notes(me))
    check('the third in the room got what is for the room', poll(lambda: 'for the whole room' in everything(cid), 20, cid))
    check('and nothing of what is not', 'secret' not in everything(cid) and cid.locator('.direct-toast, .unread').count() == 0)
    check("nor is it in the room's feed of either", 'secret' not in me.locator('.feed').first.inner_text() and 'secret' not in ana.locator('.feed').first.inner_text())
    me.locator('.direct-note', has_text='secret-two').hover()
    me.locator('.direct-note', has_text='secret-two').locator('.direct-copy').click()
    me.wait_for_timeout(300)
    copied = me.evaluate('navigator.clipboard.readText()')
    me.evaluate("window.dispatchEvent(new Event('focus'))")
    me.wait_for_timeout(1500)
    check('copied, it makes no clipboard card', copied == 'secret-two' and 'secret' not in me.locator('.feed').first.inner_text(), copied)
    me.evaluate("navigator.clipboard.writeText('-')")  # every page here has the same clipboard

    # --- files ---
    box.evaluate(PASTE)
    check('what is pasted into the window stays in it', poll(lambda: me.locator('.direct-held').count() == 1, 5, me) and 'held.txt' not in me.locator('.composer').inner_text(), me.locator('.composer').inner_text())
    me.locator('.direct-box button[title="Send"]').click()
    got = lambda pg, name: pg.locator('.direct-file', has_text=name)
    check('a file from somebody written to comes at once', poll(lambda: got(ana, 'held.txt').locator('a[download]').count() == 1, 40, ana), notes(ana))
    private(cid, 'ana').click()
    cid.locator('.direct-box input[type=file]').set_input_files({'name': 'odd.bin', 'mimeType': 'application/octet-stream', 'buffer': b'z' * 3000})
    cid.locator('.direct-box button[title="Send"]').click()
    check("a stranger's file is announced", poll(lambda: 'cid' in ' '.join(told.all_inner_texts()), 30, ana), ana.locator('#toasts').inner_text())
    private(ana, 'cid').click()
    yes = got(ana, 'odd.bin').locator('button', has_text='Accept')
    check('and waits for a yes', poll(lambda: yes.count() == 1, 10, ana) and got(ana, 'odd.bin').locator('a').count() == 0, notes(ana))
    yes.click()
    check('then it comes', poll(lambda: got(ana, 'odd.bin').locator('a[download]').count() == 1, 40, ana), notes(ana))
    cid.locator('.direct-box input[type=file]').set_input_files({'name': 'no.bin', 'mimeType': 'application/octet-stream', 'buffer': b'z' * 3000})
    cid.locator('.direct-box button[title="Send"]').click()
    no = got(ana, 'no.bin').locator('button', has_text='Decline')
    poll(lambda: no.count() == 1, 30, ana)
    no.click()
    check('declined, the sender reads it at the file', poll(lambda: 'Declined' in cid.locator('.direct-note', has_text='no.bin').inner_text(), 20, cid), notes(cid))
    check('neither file is in the room', all('held.txt' not in x.locator('.feed').first.inner_text() and 'odd.bin' not in x.locator('.feed').first.inner_text() for x in (me, ana, cid)) and 'odd.bin' not in everything(me) and 'held.txt' not in everything(cid))

    # --- a call ---
    open_mic(me), open_mic(ana)
    roommic = me.locator('.composer .bar button.live-toggle').first
    ana.locator('.composer .bar button[title^="Stop sharing"]').click()
    check('the room hears the microphone of the room', poll(lambda: sounds(cid), CONNECT, cid), str(loud(cid, 'audio')))
    before = cid.evaluate(ARRIVES)
    call = me.locator('.direct-head button[title="Call"]')
    call.click()
    check('it rings at the other side', poll(lambda: ring(ana).is_visible(), 20, ana) and 'moss is calling you' in ring(ana).inner_text(), everything(ana)[-200:])
    check('and at nobody else', not ring(cid).is_visible() and 'calling' not in cid.locator('.direct').inner_text())
    check('nothing is sent while it rings', me.locator('.direct-media audio').count() == 0 and (loud(ana, '.direct-media audio', 300) is None))
    answer = ring(ana).locator('.direct-answer')
    poll(answer.is_enabled, 5, ana)
    answer.click()
    check('answered, it is on at both', poll(lambda: live(me).is_visible() and live(ana).is_visible(), 20, me))
    hears = lambda pg: poll(lambda: sounds(pg, '.direct-media audio'), 40, pg)
    check('both hear each other', hears(ana) and hears(me), str((loud(ana, '.direct-media audio'), loud(me, '.direct-media audio'))))
    check('the room does not hear it', silent(cid), str(loud(cid, 'audio')))
    check('and gets no stream of it', cid.evaluate(ARRIVES) <= before and cid.locator('.direct-media audio, .direct-media video').count() == 0, f'{before} {cid.evaluate(ARRIVES)}')
    dan = person(browser, 'dan', COVER_OFF)
    poll(lambda: private(dan, 'moss').count() and private(dan, 'ana').count(), CONNECT, dan)
    poll(lambda: 'for the whole room' in everything(dan), 30, dan)
    dan.wait_for_timeout(3000)
    heard, page = [loud(dan, 'audio', 1500) for _ in range(3)], everything(dan)
    check('who joins later gets neither the call nor the messages', 'secret' not in page and all(x is None or x < -80 for x in heard), str((heard, page.split('secret')[1:]))[:300])
    check("the microphone button is the call's meanwhile", 'private call' in (roommic.get_attribute('title') or ''), roommic.get_attribute('title'))
    roommic.click()
    ana.wait_for_timeout(500)
    check('muted there, the other side hears nothing', silent(ana, '.direct-media audio'))
    roommic.click()
    check('and hears again after', hears(ana))
    ana.evaluate("() => { const t = window.__mics.at(-1); t.stop(); t.dispatchEvent(new Event('ended')) }")
    off = ana.locator('.direct-call button[title="Unmute your microphone"]')
    check('an unplugged microphone shows as off and is said', poll(lambda: off.count() == 1, 10, ana) and 'Your microphone is gone' in ana.locator('#toasts').inner_text(), ana.locator('#toasts').inner_text())
    off.click()
    check('and another one takes its place at a press', hears(me) and me.locator('.direct-media audio').count() == 1)
    ana.locator('.direct-call button[title="Turn your camera on"]').click()
    cover = me.locator('.direct-cover')
    check('a camera is covered until asked for', poll(lambda: cover.count() == 1, 20, me) and me.locator('.direct-media video').count() == 0)
    cover.click()
    check('then it plays', poll(lambda: me.evaluate("(document.querySelector('.direct-media video')?.videoWidth ?? 0) > 0"), 20, me))
    check('and is on nobody else’s page', all(x.locator('video').count() == 0 for x in (cid, dan)))
    share(me)
    shown = lambda pg: pg.evaluate("[...document.querySelectorAll('video')].some((v) => v.videoWidth === 1280 && v.srcObject?.getAudioTracks().length)")
    check('a screen shared with the room meanwhile gets there', poll(lambda: shown(cid), CONNECT, cid))
    cid.wait_for_timeout(1500)
    check('without the sound of this computer, which has the other person in it', silent(cid, 'video'), str(loud(cid, 'video')))
    check('the window says that the room may see it', 'sharing your screen' in me.locator('.direct-about').inner_text())
    bar = me.locator('.direct-call').inner_text()
    check('and the call names nobody on it', '•••' in bar and 'ana' not in bar, bar)
    talk(me).locator('button[title="Close"]').click()
    private(ana, 'moss').click()
    write(ana, 'psst')
    note = me.locator('.direct-toast')
    check('and a message that comes is announced without a name', poll(lambda: note.count() == 1, 20, me) and note.locator('span').inner_text() == 'Something private came', str(note.all_inner_texts()))
    check('with the list of conversations closed and no mark on a row', not me.locator('.direct-row').first.is_visible() and me.locator('.peer .unread').count() == 0)
    note.locator('button').click()
    cid.locator('.direct-head button[title="Call"]').click()
    check('a third caller hears that it is busy', poll(lambda: 'ana is in another call' in notes(cid), 20, cid) and not ring(ana).is_visible(), notes(cid))
    live(ana).click()
    check('hung up, it is over at both and in the conversation', poll(lambda: not live(me).is_visible() and not live(ana).is_visible() and 'Call, ' in notes(me), 20, me), notes(me))
    check('the microphone of the room stays off', silent(cid) and roommic.get_attribute('title') == 'Unmute your microphone', roommic.get_attribute('title'))
    check('the sound of the screen comes back', poll(lambda: sounds(cid, 'video'), 15, cid), str(loud(cid, 'video')))
    roommic.click()
    check('until it is turned on', poll(lambda: sounds(cid), 15, cid))

    # --- no answer to be had ---
    private(ana, 'moss').click()
    recall = ana.locator('.direct-head button[title="Call"]')
    recall.click()
    poll(lambda: ring(me).is_visible(), 20, me)
    ring(me).locator('button', has_text='Decline').click()
    check('declined, the caller knows', poll(lambda: 'moss declined the call' in notes(ana), 20, ana), notes(ana))
    talk(ana).locator('button[title="Close"]').click()
    call.click()
    poll(lambda: ring(ana).is_visible(), 20, ana)
    me.locator('.direct-call button.danger').click()
    check('taken back, it is a missed call', poll(lambda: not ring(ana).is_visible() and 'Missed call from moss' in ' '.join(told.all_inner_texts()) and private(ana, 'moss').locator('.unread').count() == 1, 20, ana), ana.locator('#toasts').inner_text())

    # --- another tab of the same browser ---
    tab = enter(ana.context)
    poll(lambda: private(tab, 'moss').count(), CONNECT, tab)
    me.wait_for_timeout(1500)
    call.click()
    check('every tab rings', poll(lambda: ring(ana).is_visible() and ring(tab).is_visible(), 30, ana))
    poll(ring(tab).locator('.direct-answer').is_enabled, 5, tab)
    ring(tab).locator('.direct-answer').click()
    check('one answers and the other falls silent', poll(lambda: live(tab).is_visible() and not ring(ana).is_visible(), 20, tab) and not live(ana).is_visible())
    ana.locator('.composer .bar button[title^="Share your microphone"]').click()
    ana.wait_for_timeout(1000)
    check('whose microphone does not open for the room meanwhile', (loud(cid, 'audio') is not None) and ana.locator('.composer .bar button.live-toggle').first.is_hidden(), ana.locator('#toasts').inner_text())
    share(tab)
    poll(lambda: tab.locator('.composer .bar button[title^="Stop sharing"]').first.is_visible(), 10, tab)
    talk(ana).locator('button[title="Close"]').click() if talk(ana).is_visible() else None
    write(me, 'psst again')
    says = lambda: [pg.locator('.direct-toast').all_inner_texts() for pg in (ana, tab)]
    check('every tab tells of a message, and a screen shared in one hides names in all', poll(lambda: all('Something private came' in ' '.join(x) for x in says()), 20, ana) and 'moss' not in str(says()), str(says()))
    tab.close()
    check('the tab closed, the call is over', poll(lambda: not live(me).is_visible(), 30, me))

    # --- somebody not wanted ---
    private(ana, 'cid').click()
    ana.locator('.direct-head button[title="More"]').click()
    block = ana.locator('.direct-menu button', has_text='Block')
    block.click()
    ana.locator('.direct-menu button', has_text='Press again to block').click()
    check('blocking takes a second press and says so', poll(lambda: 'You blocked cid' in ana.locator('.direct-about').inner_text(), 10, ana), ana.locator('.direct-about').inner_text())
    write(cid, 'unwanted')
    cid.locator('.direct-box input[type=file]').set_input_files({'name': 'pushy.bin', 'mimeType': 'application/octet-stream', 'buffer': b'z' * 3000})
    cid.locator('.direct-box button[title="Send"]').click()
    cid.locator('.direct-head button[title="Call"]').click()
    ana.wait_for_timeout(4000)
    check('nothing of theirs gets through', 'unwanted' not in everything(ana) and 'pushy.bin' not in everything(ana) and not ring(ana).is_visible())
    check('and nothing tells them so', 'Declined' not in cid.locator('.direct-note', has_text='pushy.bin').inner_text() and 'declined' not in notes(cid), notes(cid))
    cid.locator('.direct-call button.danger').click()

    # --- a phone, whose microphone is opened anew for another profile ---
    eva = person(browser, 'eva', viewport={'width': 390, 'height': 800}, has_touch=True, is_mobile=True)
    poll(lambda: private(me, 'eva').count() and private(eva, 'moss').count(), CONNECT, me)
    private(me, 'eva').click()
    call.click()
    poll(lambda: ring(eva).is_visible(), 20, eva)
    poll(ring(eva).locator('.direct-answer').is_enabled, 5, eva)
    ring(eva).locator('.direct-answer').click()
    poll(lambda: live(me).is_visible(), 20, me)
    poll(lambda: me.locator('.direct-media audio').count() == 1, 30, me)
    playing = "document.querySelector('.direct-media audio')?.srcObject.id"
    was = me.evaluate(playing)
    eva.locator('.composer .bar .mic-more').evaluate('(b) => b.click()')
    for profile in ('studio', 'voice', 'studio'):
        n = eva.evaluate('window.__mics.length')
        eva.locator(f'.modal .mic-settings input[value={profile}]').check()
        poll(lambda: eva.evaluate('window.__mics.length') > n, 20, eva)
    check('a phone changes what is done to its microphone, and is heard on in the same place', hears(me) and me.evaluate(playing) == was and me.locator('.direct-media audio').count() == 1, str((was, me.evaluate(playing), loud(me, '.direct-media audio'))))
    check('with one microphone open', eva.evaluate("window.__mics.filter((t) => t.readyState === 'live').length") == 1)
    live(me).click()
    check('and none after the call', poll(lambda: eva.evaluate("window.__mics.filter((t) => t.readyState === 'live').length") == 0, 10, eva))
    eva.context.close()
    private(me, 'ana').click()

    # --- somebody away ---
    where = ana.context
    ana.close()
    check('away: the window says so', poll(lambda: 'in no room with you now' in me.locator('.direct-about').inner_text(), 60, me), me.locator('.direct-about').inner_text())
    write(me, 'for later')
    write(me, 'not after all')
    check('what is written waits', poll(lambda: notes(me).count('Waiting') == 2, 10, me), notes(me))
    me.locator('.direct-note', has_text='not after all').locator('button[title="Do not send it"]').click()
    ana = enter(where)
    check('and goes when they are back', poll(lambda: 'for later' in everything(ana) or private(ana, 'moss').locator('.unread').count() > 0, CONNECT, ana))
    private(ana, 'moss').click()
    check('without what was taken back', poll(lambda: 'for later' in notes(ana), 10, ana) and 'not after all' not in notes(ana), notes(ana))
    check('the conversation is still there', 'secret-one' in notes(ana) and 'secret-two' in notes(ana))
    ana.locator('.direct-head button[title="More"]').click()
    ana.locator('.direct-menu button', has_text='Delete this conversation here').click()
    ana.locator('.direct-menu button', has_text='Press again').click()
    check('deleted here, it is gone from the list', poll(lambda: ana.locator('.direct-row', has_text='moss').count() == 0 and not talk(ana).is_visible(), 10, ana))
    check('no script error on any page', not errors, str(errors)[:300])
    browser.close()
report('direct')
