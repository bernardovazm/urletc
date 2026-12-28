"""E2E: private messages and calls between people of a room (ARCHITECTURE 5.10), between real browser
contexts over the real relays, under the build's namespace.

Asserted: the one message box is for everybody until people are chosen for it, and a message or a file
reaches those and no other page of the room, neither its feed nor what a later joiner is sent; what
arrives is in the feed, marked with who got it; what was typed for some is not sent to more of them
without a question, and neither is what may be the answer to a private message; the choice is kept over
a reload; the microphone and a screen can be for chosen people too; somebody nearby can be written to
and not called; a stranger's file waits for a yes; a call rings, is answered and is heard by that one
alone, with the room's microphone silent and staying so afterwards; the camera is covered until asked
for; a screen shared with the room goes without this computer's sound during the call, and what is
private names nobody on it; a third caller hears that the line is busy; decline, a ring taken back, and
one answered in another tab; a blocked person gets nothing through; and what is written to somebody
away waits and goes when they are back.
"""
import random
import sys
import traceback
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, COVER_OFF, MONITOR, check, count_refusals, poll, report, share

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
# What the page plays itself from now on, through no element: its contexts, and how loud they are.
TAP = """() => {
  const connect = AudioNode.prototype.connect
  window.__tap = []
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to === this.context.destination) {
      const an = new AnalyserNode(this.context, { fftSize: 2048 })
      connect.call(this, an)
      window.__tap.push(an)
    }
    return connect.call(this, to, ...rest)
  }
}"""
TAPPED = """() => window.__tap.filter((an) => an.context.state === 'running').map((an) => {
  const f = new Float32Array(2048)
  an.getFloatTimeDomainData(f)
  return Math.round(20 * Math.log10(Math.max(...f.map(Math.abs)) + 1e-6))
})"""
PASTE = """(el) => {
  const d = new DataTransfer()
  d.items.add(new File(['x'], 'held.txt', { type: 'text/plain' }))
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }))
}"""

code = ''


def enter(ctx, name=None, path=None, nearby=False):
    pg = ctx.new_page()
    pg.on('pageerror', lambda e: errors.append(f'{name}: {e}'))
    count_refusals(pg)
    pg.goto(f'{BASE}/{path or f"#/join/{code}"}')
    pg.wait_for_selector('.composer', timeout=30000)
    if not nearby:
        pg.evaluate("window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    if not pg.locator('.sidebar').is_visible():
        pg.locator('.topbar button.roster-toggle').click()
    if name:
        field = pg.locator('.sidebar input[aria-label="This device name"]')
        field.fill(name)
        field.press('Enter')
    return pg


def person(browser, name, init='', path=None, nearby=False, **kind):
    ctx = browser.new_context(**{'viewport': {'width': 1280, 'height': 860}, 'locale': 'en-US', 'permissions': ['clipboard-read', 'clipboard-write'], **kind})
    ctx.add_init_script(f'(() => {{{PCS}{init}}})()')
    return enter(ctx, name, path, nearby)


errors = []
row = lambda pg, name: pg.locator('.peer', has=pg.locator('.name', has_text=name)).first
private = lambda pg, name: row(pg, name).locator('button.private')
box = lambda pg: pg.locator('.composer textarea')
bar = lambda pg: pg.locator('.to-bar')
warned = lambda pg: ' '.join(pg.locator('.to-warn').all_inner_texts())
cards = lambda pg, text='': pg.locator('.feed-item > [data-private]', has_text=text)
item = lambda pg, text: pg.locator('.feed-item', has=pg.locator('[data-private]', has_text=text))
notes = lambda pg: '\n'.join(pg.locator('.feed-item > [data-private]').all_inner_texts())
everything = lambda pg: pg.evaluate("document.body.textContent + [...document.querySelectorAll('textarea,input')].map((x) => x.value).join(' ')")
# What a page has of the room, without what is private on it.
room = lambda pg: pg.evaluate("[...document.querySelectorAll('.feed-item > :not([data-private])')].map((x) => x.textContent).join('\\n')")
ring = lambda pg: pg.locator('.direct-ring.on')
live = lambda pg: pg.locator('.direct-call:not(.hidden) button.danger', has_text='Hang up')
loud = lambda pg, where, ms=2500: pg.evaluate(LOUD, [where, ms])
sounds = lambda pg, where='audio', ms=1500: (loud(pg, where, ms) if loud(pg, where, 50) is not None else -120) > -40
hears = lambda pg: poll(lambda: sounds(pg, '.direct-media audio'), 40, pg)
silent = lambda pg, where='audio': (lambda x: x is None or x < -80)(loud(pg, where))
MIC = '.composer .bar button[title^="Share your microphone"], .composer .bar button[title^="Speak only"]'
stop_all = lambda pg: pg.locator('.composer .bar button[title^="Stop sharing"]').first.click()
file = lambda name: {'name': name, 'mimeType': 'application/octet-stream', 'buffer': b'z' * 3000}


def write(pg, text):
    box(pg).fill(text)
    box(pg).press('Enter')


def only(pg, name):
    if private(pg, name).get_attribute('aria-pressed') != 'true':
        private(pg, name).click()
    poll(lambda: private(pg, name).get_attribute('aria-pressed') == 'true', 5, pg)


def everyone(pg):
    if pg.locator('.to-all').count():
        pg.locator('.to-all').click()


def attach(pg, name):
    pg.locator('.composer-wrap input[type=file]').first.set_input_files(file(name))


def look_away(pg, on):
    """Whether anybody looks at the page: every page of a headless browser says so by itself."""
    pg.evaluate("(on) => { document.hasFocus = () => !on; window.dispatchEvent(new Event('focus')) }", on)


def open_mic(pg):
    """Its stand-in beeps, which voice isolation takes out."""
    pg.locator(MIC).click()
    poll(pg.locator('.composer .bar .mic-more').is_visible, 20, pg)
    pg.locator('.composer .bar .mic-more').click()
    pg.locator('.modal .mic-settings input[value=studio]').check()
    pg.keyboard.press('Escape')


def trio(browser):
    """Three people in a room of their own, after a word to everybody."""
    global code
    code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
    all3 = person(browser, 'moss', MONITOR + 'window.__tone = 500'), person(browser, 'ana', MONITOR), person(browser, 'cid', COVER_OFF)
    me, ana, cid = all3
    met = poll(lambda: all(private(a, b).count() for a in all3 for b in ('moss', 'ana', 'cid') if a is not all3[('moss', 'ana', 'cid').index(b)]), CONNECT, me)
    check('everybody in the room can be written to alone', met, str([(x.locator('.peer').all_inner_texts(), x.locator('.feed').inner_text()[-300:], x.refusals) for x in all3]))
    write(me, 'for the whole room')
    return all3


def acquaint(me, ana):
    """What came before between two of them."""
    only(me, 'ana'), only(ana, 'moss')
    write(me, 'secret-one')
    poll(lambda: cards(ana, 'secret-one').count() == 1, 20, ana)
    write(ana, 'secret-two')
    poll(lambda: cards(me, 'secret-two').count() == 1, 20, me)
    everyone(me), everyone(ana)


def messages(browser):
    """Messages and files, and whom the box is for."""
    me, ana, cid = trio(browser)
    to = me.locator('.to-btn')
    check('the button beside Send says that everyone gets it', to.is_visible() and to.inner_text().strip() == 'Everyone' and not bar(me).is_visible(), to.inner_text())
    look_away(ana, True)
    only(me, 'ana')
    check('one person chosen, the box says whom it is for', poll(lambda: box(me).get_attribute('placeholder') == 'Only to ana', 10, me)
          and 'Only ana' in to.get_attribute('aria-label') and bar(me).locator('strong').all_inner_texts() == ['ana'], bar(me).inner_text())
    check('with nothing in it that needs a warning', warned(me) == '', warned(me))
    check('there is one box to write in', me.locator('textarea:visible').count() == 1)
    write(me, 'secret-one')
    check('it is delivered', poll(lambda: 'Delivered' in cards(me, 'secret-one').inner_text(), 20, me), notes(me))
    check('it is in the feed of the other, marked with who got it', poll(lambda: cards(ana, 'secret-one').count() == 1, 20, ana) and 'moss' in notes(ana) and 'only to you' in notes(ana), notes(ana))
    check('unseen, the row and the people button are marked', poll(lambda: private(ana, 'moss').locator('.unread').count() == 1, 5, ana) and private(ana, 'moss').locator('.unread').inner_text() == '1'
          and ana.locator('.roster-toggle.news').count() == 1)
    look_away(ana, False)
    check('looked at, it is read', poll(lambda: ana.locator('.unread').count() == 0, 5, ana))
    check('nobody was chosen there by its coming', ana.locator('.to-btn').inner_text().strip() == 'Everyone' and not bar(ana).is_visible())
    write(ana, 'secret-two')
    ask = ana.locator('.to-ask')
    check('what may be the answer is not sent to everyone without a question', poll(ask.is_visible, 5, ana) and 'private, from moss' in ask.inner_text() and box(ana).input_value() == 'secret-two', bar(ana).inner_text())
    check('whose safer answer has the focus', ana.evaluate("document.activeElement.textContent") == 'Send only to moss', ana.evaluate('document.activeElement.textContent'))
    ana.keyboard.press('Enter')
    check('the answer comes back', poll(lambda: cards(me, 'secret-two').count() == 1, 20, me), notes(me))
    check('and the box stays with that one', box(ana).get_attribute('placeholder') == 'Only to moss' and box(ana).input_value() == '')
    check('the third in the room got what is for the room', poll(lambda: 'for the whole room' in everything(cid), 20, cid))
    check('and nothing of what is not', 'secret' not in everything(cid) and cid.locator('[data-private], .unread').count() == 0)
    cards(me, 'secret-two').hover()
    item(me, 'secret-two').locator('button.copy').click()
    me.wait_for_timeout(300)
    copied = me.evaluate('navigator.clipboard.readText()')
    me.evaluate("window.dispatchEvent(new Event('focus'))")
    me.wait_for_timeout(1500)
    check('copied, it makes no clipboard card', copied == 'secret-two' and 'secret' not in room(me), copied)
    me.evaluate("navigator.clipboard.writeText('-')")  # every page here has the same clipboard

    box(me).fill('typed for ana')
    everyone(me)
    box(me).press('Enter')
    check('what was typed for one is not sent to all without a question', poll(me.locator('.to-ask').is_visible, 5, me) and 'written for ana alone' in me.locator('.to-ask').inner_text(), bar(me).inner_text())
    me.keyboard.press('Escape')
    check('Escape leaves it in the box, unsent', not me.locator('.to-ask').is_visible() and box(me).input_value() == 'typed for ana')
    box(me).press('Enter')
    me.locator('.to-less').click()
    check('the safer answer sends it to that one', poll(lambda: cards(ana, 'typed for ana').count() == 1, 20, ana) and 'typed for ana' not in room(ana))
    to.click()
    menu = me.locator('.to-menu')
    pick = lambda name: menu.locator('button', has_text=name)
    check('the menu lists everyone and each of them', menu.is_visible() and [x.split('\n')[0] for x in menu.locator('button').all_inner_texts()] == ['Everyone here', 'ana', 'cid']
          and pick('ana').get_attribute('aria-checked') == 'true', str(menu.locator('button').all_inner_texts()))
    pick('cid').click()
    check('several can be chosen', poll(lambda: 'Only 2 people' in to.get_attribute('aria-label'), 5, me) and pick('cid').get_attribute('aria-checked') == 'true' and bar(me).locator('strong').all_inner_texts() == ['ana', 'cid'], bar(me).inner_text())
    me.keyboard.press('Escape')
    check('Escape closes it and goes back to the box', not menu.is_visible() and me.evaluate("document.activeElement.tagName") == 'TEXTAREA')
    dan = person(browser, 'dan', COVER_OFF)
    poll(lambda: private(dan, 'moss').count() and private(me, 'dan').count(), CONNECT, dan)
    write(me, 'for the two')
    check('both get it, and each reads who else did', poll(lambda: cards(ana, 'for the two').count() == 1 and cards(cid, 'for the two').count() == 1, 20, ana)
          and 'only to you and cid' in cards(ana, 'for the two').inner_text() and 'only to you and ana' in cards(cid, 'for the two').inner_text(), notes(ana) + notes(cid))
    check('sent once and delivered to both', poll(lambda: cards(me, 'for the two').inner_text().count('Delivered') == 1 and 'Sending' not in cards(me, 'for the two').inner_text(), 20, me) and cards(me, 'for the two').count() == 1, notes(me))
    cards(cid, 'for the two').locator('button', has_text='Answer in private').click()
    check('an answer goes to all of them', cid.locator('.to-bar strong').all_inner_texts() == ['moss', 'ana'], bar(cid).inner_text())
    everyone(cid)
    attach(me, 'two.bin')
    check('what is attached for some has no card in the feed', poll(lambda: me.locator('.tray-item').count() == 1, 5, me) and 'two.bin' not in room(me))
    me.locator('.composer button.primary').click()
    check('a file goes to each of them and stands once here', poll(lambda: 'two.bin' in notes(ana) and 'two.bin' in notes(cid), 40, ana) and cards(me, 'two.bin').count() == 1, notes(ana) + notes(cid))
    check('of a file taken at once too, each reads who else got it', poll(lambda: 'only to you and cid' in cards(ana, 'two.bin').inner_text(), 10, ana), notes(ana))
    seen = me.locator('.msg[data-note]', has_text='for the two').get_attribute('data-note')
    cid.evaluate("(id) => { const own = crypto.randomUUID; crypto.randomUUID = () => { crypto.randomUUID = own; return id } }", seen)
    only(cid, 'moss')
    write(cid, 'posing as it')
    check('an answer under the id of a message takes the place of none', poll(lambda: cards(me, 'posing as it').count() == 1, 20, me) and cards(me, 'for the two').count() == 1
          and cards(me, 'posing as it').get_attribute('data-note') == seen, notes(me))
    everyone(cid)
    dan.wait_for_timeout(1000)
    check('nobody else in the room has any of it', not any(x in everything(dan) for x in ('secret', 'typed for ana', 'for the two', 'two.bin')))
    me.evaluate("location.hash = '#/t/ask-ai'")
    aimed = lambda pg: box(pg).get_attribute('placeholder') == 'Only to ana'
    poll(lambda: 'AI' in box(me).get_attribute('placeholder'), 15, me)
    only(me, 'ana')
    check('one person chosen, the AI is asked nothing', poll(lambda: aimed(me), 5, me), box(me).get_attribute('placeholder'))
    me.evaluate("location.hash = '#/'")
    me.reload()
    me.wait_for_selector('.composer', timeout=30000)
    write(me, 'right after a reload')
    check('the choice holds over a reload, for what is typed at once too', poll(lambda: cards(ana, 'right after a reload').count() == 1, CONNECT, ana) and all('right after' not in everything(x) for x in (cid, dan)))
    fold = me.locator('details[data-private]')
    check('and the conversation from before is there, folded', poll(lambda: fold.count() == 1, 10, me) and 'Earlier with ana' in fold.inner_text() and not fold.locator('.msg').first.is_visible() and 'secret-one' in fold.inner_html(), notes(me))
    fold.locator('summary').click()
    check('until it is opened', fold.locator('.msg', has_text='secret-one').is_visible())
    me.wait_for_timeout(3000)
    check('nor does the AI, on from before, take the box for the room', aimed(me), box(me).get_attribute('placeholder'))
    look_away(me, True)
    write(ana, 'while you were out')
    poll(lambda: me.locator('.roster-toggle.news').count() == 1, 20, me)
    me.evaluate("sessionStorage.removeItem('urletc-to')")
    me.add_init_script("document.hasFocus = () => !!window.__back")
    me.reload()
    me.wait_for_selector('.composer', timeout=30000)
    check('what was not read is marked after a reload too', poll(lambda: me.locator('.roster-toggle.news').count() == 1 and not bar(me).is_visible(), 10, me))
    poll(lambda: private(me, 'ana').count(), CONNECT, me)
    me.evaluate('window.__back = true')
    only(me, 'ana')
    check('and is open once that one is chosen', poll(lambda: fold.locator('.msg', has_text='while you were out').is_visible(), 10, me) and poll(lambda: me.locator('.roster-toggle.news').count() == 0, 5, me), notes(me))
    poll(lambda: private(me, 'cid').count() and private(me, 'dan').count(), CONNECT, me)
    dan.context.close()

    box(me).evaluate(PASTE)
    check('what is pasted for one stays over the box', poll(lambda: me.locator('.tray-item').count() == 1, 5, me) and 'held.txt' not in room(me))
    me.locator('.composer button.primary').click()
    got = lambda pg, name: cards(pg, name).locator('.direct-file')
    check('a file from somebody written to comes at once', poll(lambda: got(ana, 'held.txt').locator('a[download]').count() == 1, 40, ana), notes(ana))
    only(cid, 'ana')
    attach(cid, 'odd.bin')
    cid.locator('.composer button.primary').click()
    yes = got(ana, 'odd.bin').locator('button', has_text='Accept')
    check("a stranger's file waits for a yes", poll(lambda: yes.count() == 1, 30, ana) and got(ana, 'odd.bin').locator('a').count() == 0, notes(ana))
    yes.click()
    check('then it comes', poll(lambda: got(ana, 'odd.bin').locator('a[download]').count() == 1, 40, ana), notes(ana))
    attach(cid, 'no.bin')
    cid.locator('.composer button.primary').click()
    no = got(ana, 'no.bin').locator('button', has_text='Decline')
    poll(lambda: no.count() == 1, 30, ana)
    no.click()
    check('declined, the sender reads it at the file', poll(lambda: 'Declined' in cards(cid, 'no.bin').inner_text(), 20, cid), notes(cid))
    check('neither file is in the room', all('held.txt' not in room(x) and 'odd.bin' not in room(x) for x in (me, ana, cid)) and 'odd.bin' not in everything(me) and 'held.txt' not in everything(cid))

def heard(browser):
    """Who hears the microphone and sees a screen."""
    me, ana, cid = trio(browser)
    everyone(me)
    open_mic(me)
    roommic = me.locator('.composer .bar button.live-toggle').first
    check('the room hears the microphone of the room', poll(lambda: sounds(cid) and sounds(ana), CONNECT, cid), str(loud(cid, 'audio')))
    only(me, 'ana')
    me.locator('.to-voice').click()
    check('one press and only the chosen one hears it', poll(lambda: silent(cid), 10, cid) and sounds(ana), str((loud(cid, 'audio'), loud(ana, 'audio'))))
    check('which is said here', 'Your voice goes only to ana' in bar(me).inner_text(), bar(me).inner_text())
    check('and there', poll(lambda: row(ana, 'moss').locator('.only-mark').count() == 1, 10, ana) and 'only to some of you' in notes(ana) and row(cid, 'moss').locator('.only-mark').count() == 0, notes(ana)[-200:])
    stage = ana.context.new_page()
    stage.goto(f'{BASE}/#/stage/{code}')
    stage.wait_for_timeout(9000)
    check('nor does the stage of that one, which others may be watching', silent(stage), str(loud(stage, 'audio')))
    stage.close()
    only(me, 'cid')
    me.locator('.to-voice').click()
    check('for another one then, the first hears nothing and reads why', poll(lambda: silent(ana) and sounds(cid), 10, ana) and 'moss speaks only to others now' in notes(ana) and 'to everyone' not in notes(ana)
          and row(ana, 'moss').locator('.only-mark').count() == 0, notes(ana)[-200:])
    only(me, 'ana')
    me.locator('.to-voice').click()
    poll(lambda: silent(cid), 10, cid)
    everyone(me)
    check('the box being for everyone again does not make the voice so', me.locator('.to-heard').is_visible() and silent(cid))
    eli = person(browser, 'eli', COVER_OFF)
    poll(lambda: private(eli, 'moss').count(), CONNECT, eli)
    eli.wait_for_timeout(3000)
    check('nor does somebody who comes later hear it', silent(eli), str(loud(eli, 'audio')))
    me.locator('.to-heard button').click()
    check('a press lets everyone hear it again', poll(lambda: sounds(cid) and sounds(eli), 20, cid) and not me.locator('.to-heard').is_visible(), str((loud(cid, 'audio'), loud(eli, 'audio'))))
    shown = lambda pg: pg.evaluate("[...document.querySelectorAll('video')].some((v) => v.videoWidth === 1280 && v.srcObject?.active)")
    only(me, 'cid')
    me.locator('.composer .bar button[title="Share your screen only with cid"]').click()
    check('a screen for one gets to that one', poll(lambda: shown(cid), CONNECT, cid))
    me.wait_for_timeout(3000)
    check('and to nobody else', not any(x.locator('video').count() or x.locator('.stage-tile', has_text='screen').count() for x in (ana, eli)), str(ana.locator('.stage-tile').all_inner_texts()))
    fay = person(browser, 'fay', COVER_OFF)
    poll(lambda: private(fay, 'moss').count(), CONNECT, fay)
    fay.wait_for_timeout(4000)
    check('nor to somebody who comes later', not fay.locator('video').count(), fay.locator('.tiles-region').inner_text())
    me.locator('.topbar button.screen-share').click()
    check('stopped, it is gone there', poll(lambda: not cid.locator('video').count(), 15, cid))
    roommic.click()
    me.locator('.composer .bar button[title="Show your camera only to cid"]').click()
    check('with the microphone of the room off, a camera for one is heard by that one', poll(lambda: cid.locator('video').count() == 1, CONNECT, cid) and roommic.get_attribute('title') == 'Mute your microphone')
    roommic.click(), roommic.click()
    me.wait_for_timeout(1500)
    check('and turning its sound off and on does not open the microphone of the room', silent(ana) and roommic.get_attribute('title') == 'Mute your microphone', str(loud(ana, 'audio')))
    stop_all(me)
    if roommic.is_visible():
        stop_all(me)
    for x in (eli, fay):
        x.context.close()
    open_mic(me)
    check('a microphone turned on while the box is for one is for that one', poll(lambda: sounds(cid), CONNECT, cid) and silent(ana) and 'only to cid' in bar(me).inner_text(), str((loud(cid, 'audio'), loud(ana, 'audio'))))
    stop_all(me)
    everyone(me)
    open_mic(me)
    check('stopped and started, the microphone is for the room again', poll(lambda: sounds(cid), CONNECT, cid) and sounds(ana), str((loud(cid, 'audio'), loud(ana, 'audio'))))


def calls(browser):
    """A call, one that is not answered, and one in another tab."""
    me, ana, cid = trio(browser)
    acquaint(me, ana)
    open_mic(me), open_mic(ana)
    stop_all(ana)
    roommic = me.locator('.composer .bar button.live-toggle').first
    check('the room hears the microphone', poll(lambda: sounds(cid), CONNECT, cid), str(loud(cid, 'audio')))
    before = cid.evaluate(ARRIVES)
    call = me.locator('.to-call')
    only(me, 'ana')
    ana.evaluate(TAP)
    call.click()
    check('it rings at the other side', poll(lambda: ring(ana).is_visible(), 20, ana) and 'moss is calling you' in ring(ana).inner_text(), everything(ana)[-200:])
    check('and at nobody else', not ring(cid).is_visible() and 'calling' not in everything(cid))
    check('nothing is sent while it rings', me.locator('.direct-media audio').count() == 0 and (loud(ana, '.direct-media audio', 300) is None))
    ringtone = lambda: max(ana.evaluate(TAPPED) or [-120])
    check('with a ringtone, not too loud', poll(lambda: -30 < ringtone() < -5, 5, ana), str(ana.evaluate(TAPPED)))
    ana.wait_for_timeout(3500)
    check('that goes on', poll(lambda: ringtone() > -30, 4, ana), str(ana.evaluate(TAPPED)))
    answer = ring(ana).locator('.direct-answer')
    poll(answer.is_enabled, 5, ana)
    answer.click()
    check('answered, it is on at both', poll(lambda: live(me).is_visible() and live(ana).is_visible(), 20, me))
    check('and the ringtone is over', poll(lambda: not ana.evaluate(TAPPED), 3, ana), str(ana.evaluate(TAPPED)))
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
    everyone(me)
    share(me)
    shown = lambda pg: pg.evaluate("[...document.querySelectorAll('video')].some((v) => v.videoWidth === 1280 && v.srcObject?.getAudioTracks().length)")
    check('a screen shared with the room meanwhile gets there', poll(lambda: shown(cid), CONNECT, cid))
    cid.wait_for_timeout(1500)
    check('without the sound of this computer, which has the other person in it', silent(cid, 'video'), str(loud(cid, 'video')))
    names = me.locator('.direct-call').inner_text()
    check('the call names nobody on it', '•••' in names and 'ana' not in names, names)
    check('and what is private in the feed is covered', cards(me, 'right after a reload').count() == 0 and 'secret' not in me.locator('.feed').first.inner_text() and cards(me, 'A private message').count() > 0, notes(me))
    only(ana, 'moss')
    write(ana, 'psst')
    check('as is a message that comes', poll(lambda: cards(me, 'A private message').count() > 2, 20, me) and 'psst' not in everything(me) and 'psst' not in me.locator('.feed').first.inner_text(), notes(me))
    check('with no mark on a row', me.locator('.peer .unread').count() == 0)
    cards(me).last.locator('button', has_text='Show').click()
    check('until it is asked for', poll(lambda: cards(me, 'psst').count() == 1, 5, me), notes(me))
    only(me, 'ana')
    check('a box for one says that the room may see it', 'sharing your screen' in warned(me), warned(me))
    only(cid, 'ana')
    cid.locator('.to-call').click()
    check('a third caller hears that it is busy', poll(lambda: 'ana is in another call' in notes(cid), 20, cid) and not ring(ana).is_visible(), notes(cid))
    live(ana).click()
    check('hung up, it is over at both and in the feed', poll(lambda: not live(me).is_visible() and not live(ana).is_visible() and 'Call with moss, ' in notes(ana), 20, me), notes(ana))
    check('the microphone of the room stays off', silent(cid) and roommic.get_attribute('title') == 'Unmute your microphone', roommic.get_attribute('title'))
    check('the sound of the screen comes back', poll(lambda: sounds(cid, 'video'), 15, cid), str(loud(cid, 'video')))
    roommic.click()
    check('until it is turned on', poll(lambda: sounds(cid), 15, cid))

    recall = ana.locator('.to-call')
    recall.click()
    poll(lambda: ring(me).is_visible(), 20, me)
    ring(me).locator('button', has_text='Decline').click()
    check('declined, the caller knows', poll(lambda: 'moss declined the call' in notes(ana), 20, ana), notes(ana))
    look_away(ana, True)
    call.click()
    poll(lambda: ring(ana).is_visible(), 20, ana)
    me.locator('.direct-call button.danger').click()
    check('taken back, it is a missed call', poll(lambda: not ring(ana).is_visible() and 'Missed call from moss' in notes(ana) and private(ana, 'moss').locator('.unread').count() == 1, 20, ana), notes(ana))
    look_away(ana, False)

    tab = enter(ana.context)
    poll(lambda: private(tab, 'moss').count(), CONNECT, tab)
    me.wait_for_timeout(1500)
    call.click()
    check('every tab rings', poll(lambda: ring(ana).is_visible() and ring(tab).is_visible(), 30, ana))
    poll(ring(tab).locator('.direct-answer').is_enabled, 5, tab)
    ring(tab).locator('.direct-answer').click()
    check('one answers and the other falls silent', poll(lambda: live(tab).is_visible() and not ring(ana).is_visible(), 20, tab) and not live(ana).is_visible())
    ana.locator(MIC).click()
    ana.wait_for_timeout(1000)
    check('whose microphone does not open for the room meanwhile', (loud(cid, 'audio') is not None) and ana.locator('.composer .bar button.live-toggle').first.is_hidden(), ana.locator('#toasts').inner_text())
    share(tab)
    poll(lambda: tab.locator('.composer .bar button[title^="Stop sharing"]').first.is_visible(), 10, tab)
    write(me, 'psst again')
    covered = lambda pg: cards(pg, 'A private message').count() > 0 and 'psst again' not in pg.locator('.feed').first.inner_text()
    check('a screen shared in one tab covers what comes in all', poll(lambda: covered(ana) and covered(tab), 20, ana), notes(ana) + notes(tab))
    tab.close()
    check('the tab closed, the call is over', poll(lambda: not live(me).is_visible(), 30, me))

def others(browser):
    """Somebody not wanted, a phone, somebody away, and somebody nearby."""
    me, ana, cid = trio(browser)
    acquaint(me, ana)
    call = me.locator('.to-call')
    only(ana, 'cid')
    ana.locator('.to-more-menu').click()
    ana.locator('.direct-menu button', has_text='Block').click()
    ana.locator('.direct-menu button', has_text='Press again to block').click()
    check('blocking takes a second press and says so', poll(lambda: 'You blocked cid' in warned(ana), 10, ana), warned(ana))
    everyone(ana)
    only(cid, 'ana')
    write(cid, 'unwanted')
    attach(cid, 'pushy.bin')
    cid.locator('.composer button.primary').click()
    cid.locator('.to-call').click()
    ana.wait_for_timeout(4000)
    check('nothing of theirs gets through', 'unwanted' not in everything(ana) and 'pushy.bin' not in everything(ana) and not ring(ana).is_visible())
    check('and nothing tells them so', 'Declined' not in cards(cid, 'pushy.bin').inner_text() and 'declined' not in notes(cid), notes(cid))
    cid.locator('.direct-call button.danger').click()

    eva = person(browser, 'eva', viewport={'width': 390, 'height': 800}, has_touch=True, is_mobile=True)
    poll(lambda: private(me, 'eva').count() and private(eva, 'moss').count(), CONNECT, me)
    private(eva, 'moss').click()
    check('chosen on a phone, the list makes way for the box', poll(lambda: not eva.locator('.sidebar').is_visible() and bar(eva).is_visible(), 5, eva))
    check('which fits its screen', eva.evaluate('document.documentElement.scrollWidth <= innerWidth && document.querySelector(".composer .bar button.primary").getBoundingClientRect().right <= innerWidth'))
    only(me, 'eva')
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

    only(me, 'ana')
    where = ana.context
    ana.close()
    check('away: the box says so, and is for that one still', poll(lambda: 'in no room with you now' in warned(me), 60, me) and box(me).get_attribute('placeholder') == 'Only to ana', warned(me))
    write(me, 'for later')
    write(me, 'not after all')
    waits = me.locator('[data-private]', has_text='Waiting')
    check('what is written waits', poll(lambda: waits.count() == 2, 10, me), notes(me))
    cards(me, 'not after all').locator('button[title="Do not send it"]').click()
    check('with the person in the list of those not here', me.locator('.direct-row', has_text='ana').count() == 1 and me.locator('.direct-row', has_text='cid').count() == 0)
    ana = enter(where)
    poll(lambda: private(ana, 'moss').count(), CONNECT, ana)
    check('and goes when they are back', poll(lambda: cards(ana, 'for later').count() > 0, CONNECT, ana), notes(ana))
    check('without what was taken back', 'not after all' not in everything(ana), notes(ana))
    only(ana, 'moss')
    check('the conversation is still there', poll(lambda: 'secret-one' in everything(ana) and 'secret-two' in everything(ana), 10, ana), notes(ana))
    ana.locator('.to-more-menu').click()
    ana.locator('.direct-menu button', has_text='Delete this conversation here').click()
    ana.locator('.direct-menu button', has_text='Press again').click()
    check('deleted here, it is gone from the page and the box is for everyone', poll(lambda: ana.locator('[data-private]').count() == 0 and not bar(ana).is_visible(), 10, ana), notes(ana))

    many, them = person(browser, 'ian'), person(browser, 'jon')
    poll(lambda: private(many, 'jon').count() and private(them, 'ian').count(), CONNECT, many)
    acquaint_two = [(many, 'jon'), (them, 'ian')]
    for pg, name in acquaint_two:
        only(pg, name)
        write(pg, 'hello')
    poll(lambda: cards(many, 'hello').count() == 2 and cards(them, 'hello').count() == 2, 20, many)
    many.locator('.composer-wrap input[type=file]').first.set_input_files([{**file(f'n{i}.bin'), 'buffer': b'z' * 1_500_000} for i in range(20)])
    poll(lambda: many.locator('.tray-item').count() == 20, 10, many)
    many.locator('.composer button.primary').click()
    files = them.locator('.msg[data-private]', has=them.locator('.direct-file'))
    poll(lambda: files.count() == 20, 60, them)
    for _ in range(20):
        yes = files.locator('button', has_text='Accept')
        if yes.count():
            yes.first.click()
            them.wait_for_timeout(300)
    check('of twenty files at once none is lost', poll(lambda: files.locator('a[download]').count() == 20, 60, them), f"{files.count()} {files.locator('a[download]').count()}")
    many.context.close(), them.context.close()

    gus, hal = person(browser, 'gus', path='#/', nearby=True), person(browser, 'hal', path='#/', nearby=True)
    if check('somebody nearby can be written to', poll(lambda: private(gus, 'hal').count() and private(hal, 'gus').count(), CONNECT, gus), str(gus.locator('.sidebar').inner_text())) is None:
        only(gus, 'hal')
        write(gus, 'across the table')
        check('and gets it', poll(lambda: cards(hal, 'across the table').count() == 1, 30, hal), notes(hal))
        check('but cannot be called', gus.locator('.to-call').count() == 0)
        gus.locator(MIC).click()
        check('nor hear or see this device', poll(lambda: 'nearby, can get messages and files' in gus.locator('#toasts').inner_text(), 5, gus) and gus.locator('.composer .bar button.live-toggle').first.is_hidden(), gus.locator('#toasts').inner_text())


PARTS = {'messages': messages, 'heard': heard, 'calls': calls, 'others': others}
with sync_playwright() as p:
    for part in sys.argv[1:] or PARTS:
        # Each has a browser of its own, so that any of them can run alone.
        browser = p.chromium.launch(args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'])
        try:
            PARTS[part](browser)
        except Exception:
            # What failed before it is often why, and only what is reported can be read of a CI run.
            check(f'{part}: runs to its end', False, traceback.format_exc()[-1500:])
        browser.close()
    check('no script error on any page', not errors, str(errors)[:300])
report('direct')
