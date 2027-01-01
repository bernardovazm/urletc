"""E2E: who of a room a device is connected to, private messages and calls (ARCHITECTURE 5.10), between
real browser contexts over the real relays, under the build's namespace.

Asserted: the one message box is for whoever is connected; with only some connected a message or a file
reaches those and no other page of the room, neither its feed nor what a later joiner is sent; what
arrives is in the feed, marked with who got it; what was typed for some is not sent to more of them
without a question, and neither is what may be the answer to a private message, and answering it
disconnects nobody; the choice is kept over a reload; whoever is disconnected, by either side, stays in
the list, and between the two nothing passes either way, message, file, voice or screen, until one press
connects them again, two where something is live; somebody nearby can be written to and not called; a
stranger's file waits for a yes; a call rings, is answered and is heard by that one alone, with the
room's microphone silent and staying so afterwards; the camera is covered until asked for; a screen
shared with the room goes without this computer's sound during the call, and what is private names
nobody on it; a third caller hears that the line is busy; decline, a ring taken back, and one answered
in another tab; a blocked person gets nothing through; what is written to somebody away waits and
goes when they are back, or is left on the relays for them, where nobody else can read it or tell whose
it is, and is gone from there once they have it; and somebody whose computer slept is back once it is
awake. The relays the letters are left on are fakes.
"""
import base64
import os
import random
import re
import signal
import subprocess
import sys
import time
import traceback
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, COVER_OFF, MONITOR, check, count_refusals, poll, report, share
from e2e_fake_relays import FakeLogRelays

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
# Bytes of sound and pictures that arrived here so far.
BYTES = """async () => {
  let n = 0
  for (const c of window.__pcs) if (c.connectionState === 'connected') for (const r of (await c.getStats()).values()) if (r.type === 'inbound-rtp') n += r.bytesReceived
  return n
}"""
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
# How loud what a call plays is, in dBFS, by what its connection decodes. LOUD reads nothing any more
# once this side took an offer back, which happens when both start a source at the same moment:
# Chromium 159 goes on playing the sound in its element and gives it to nothing else.
PLAYED = """async () => {
  const on = [...document.querySelectorAll('.direct-media audio')].filter((x) => !x.paused && x.volume > 0 && !x.muted)
  const ids = on.flatMap((x) => x.srcObject?.getAudioTracks() ?? []).filter((t) => t.enabled && t.readyState === 'live').map((t) => t.id)
  const read = async () => {
    let energy = 0
    for (const c of window.__pcs) if (c.connectionState === 'connected') for (const r of (await c.getStats()).values()) if (r.type === 'inbound-rtp' && ids.includes(r.trackIdentifier)) energy += r.totalAudioEnergy ?? 0
    return [energy, performance.now()]
  }
  const [was, from] = await read()
  await new Promise((r) => setTimeout(r, 1500))
  const [is, to] = await read()
  return Math.round(10 * Math.log10(Math.max(0, is - was) / ((to - from) / 1000) + 1e-12))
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
KEY = """() => new Promise((done) => {
  const open = indexedDB.open('wt-keys')
  open.onsuccess = () => {
    const all = open.result.transaction('kv').objectStore('kv').getAll()
    all.onsuccess = async () => {
      const own = all.result.find((x) => x?.publicKey?.algorithm.name === 'Ed25519')
      const raw = own ? await crypto.subtle.exportKey('raw', own.publicKey) : []
      done([...new Uint8Array(raw)].map((x) => x.toString(16).padStart(2, '0')).join(''))
    }
  }
})"""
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
relays = FakeLogRelays()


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


def reload(pg):
    pg.reload()
    pg.wait_for_selector('.composer', timeout=30000)
    # The page has it on again, and another part that runs meanwhile is on this network too.
    pg.evaluate("window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")


def person(browser, name, init='', path=None, nearby=False, **kind):
    ctx = browser.new_context(**{'viewport': {'width': 1280, 'height': 860}, 'locale': 'en-US', 'permissions': ['clipboard-read', 'clipboard-write'], **kind})
    ctx.add_init_script(f'(() => {{{PCS}{init}}})()')
    relays.attach(ctx, name)
    ctx.route(re.compile(r'^https://cdn\.frankerfacez\.com/'), lambda r: r.fulfill(status=200, content_type='image/png', body=DOT))
    return enter(ctx, name, path, nearby)


errors = []
row = lambda pg, name: pg.locator('.peer', has=pg.locator('.name', has_text=name)).first
private = lambda pg, name: row(pg, name).locator('button.private')
# Somebody with a conversation is listed while away too, as after a reload until they are found again.
here = lambda pg, name: private(pg, name).count() and 'not here now' not in row(pg, name).inner_text()
box = lambda pg: pg.locator('.composer textarea')
bar = lambda pg: pg.locator('.to-bar')
ONLY = lambda *names: f"Talking only with {' and '.join(names)}"
said_to = lambda pg: ' '.join(pg.locator('.to-names').inner_text().split()) if pg.locator('.to-names').count() else ''
warned = lambda pg: ' '.join(pg.locator('.to-warn').all_inner_texts())
cards = lambda pg, text='': pg.locator('.feed-item > [data-private]', has_text=text)
apart = lambda pg: pg.locator('.pgroup.cut .peer .name').all_inner_texts()
connect = lambda pg, name: row(pg, name).locator('button.connect')
item = lambda pg, text: pg.locator('.feed-item', has=pg.locator('[data-private]', has_text=text))
notes = lambda pg: '\n'.join(pg.locator('.feed-item > [data-private]').all_inner_texts())
everything = lambda pg: pg.evaluate("document.body.textContent + [...document.querySelectorAll('textarea,input')].map((x) => x.value).join(' ')")
# What a page has of the room, without what is private on it.
room = lambda pg: pg.evaluate("[...document.querySelectorAll('.feed-item > :not([data-private])')].map((x) => x.textContent).join('\\n')")
ring = lambda pg: pg.locator('.direct-ring.on')
live = lambda pg: pg.locator('.direct-call:not(.hidden) button.danger', has_text='Hang up')
loud = lambda pg, where, ms=2500: pg.evaluate(LOUD, [where, ms])
sounds = lambda pg, where='audio', ms=1500: (loud(pg, where, ms) if loud(pg, where, 50) is not None else -120) > -40
def arrives(pg):
    """Whether any sound or picture of others gets to the page, played or not."""
    was = pg.evaluate(BYTES)
    pg.wait_for_timeout(2500)
    return pg.evaluate(BYTES) - was > 1500


# What each page says of a call, for a check of one that failed.
how = lambda *pages: str([(
    pg.locator('.direct-call').inner_text(), ring(pg).count(), pg.locator('#toasts').inner_text(), notes(pg)[-200:],
    pg.evaluate("window.__pcs.map((c) => c.connectionState).filter((s) => s !== 'new' && s !== 'closed')"), pg.refusals,
) for pg in pages])
# The connections of a page close as they do where the other side is not heard any more (closeWhenLost).
BREAK = """() => window.__pcs.filter((c) => c.connectionState === 'connected').map((c) => {
  c.close()
  c.onconnectionstatechange?.(new Event('connectionstatechange'))
}).length"""
plays = lambda pg: poll(lambda: pg.evaluate(PLAYED) > -45, 40, pg)
hears = lambda pg: poll(lambda: sounds(pg, '.direct-media audio'), 40, pg)
silent = lambda pg, where='audio': (lambda x: x is None or x < -80)(loud(pg, where))
MIC = '.composer .bar button[title^="Share your microphone"], .composer .bar button[title^="Speak only"]'
stop_all = lambda pg: pg.locator('.composer .bar button[title^="Stop sharing"]').first.click()
DOT = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==')
file = lambda name: {'name': name, 'mimeType': 'application/octet-stream', 'buffer': b'z' * 3000}


def write(pg, text):
    box(pg).fill(text)
    box(pg).press('Enter')


def twice(button):
    """A press, and the second one it asks for while something is live here."""
    button.click()
    if button.evaluate_all("(all) => all.some((b) => b.classList.contains('armed'))"):
        button.click()


def only(pg, name):
    if said_to(pg) != ONLY(name):
        twice(private(pg, name))
    poll(lambda: said_to(pg) == ONLY(name), 5, pg)


def everyone(pg):
    if pg.locator('.to-all').count():
        twice(pg.locator('.to-all'))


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
    check('with everybody connected nothing stands over the box', not bar(me).is_visible() and apart(me) == [], str(apart(me)))
    look_away(ana, True)
    only(me, 'ana')
    check('one person chosen, the box says whom it is for', said_to(me) == ONLY('ana') and box(me).get_attribute('placeholder') == 'Private message', bar(me).inner_text())
    check('and the others are listed as disconnected, a press from being back', apart(me) == ['cid'] and connect(me, 'cid').inner_text() == 'Connect', str(apart(me)))
    check('on their page too, with whose choice it was', poll(lambda: apart(cid) == ['moss'], 10, cid) and 'by them' in row(cid, 'moss').inner_text() and connect(cid, 'moss').count() == 0, cid.locator('.sidebar').inner_text()[-200:])
    check('with nothing in it that needs a warning', warned(me) == '', warned(me))
    check('there is one box to write in', me.locator('textarea:visible').count() == 1)
    write(me, 'secret-one')
    check('it is delivered', poll(lambda: 'Delivered' in cards(me, 'secret-one').inner_text(), 20, me), notes(me))
    check('it is in the feed of the other, marked with who got it', poll(lambda: cards(ana, 'secret-one').count() == 1, 20, ana) and 'moss' in notes(ana) and 'only to you' in notes(ana), notes(ana))
    check('unseen, the row and the people button are marked', poll(lambda: private(ana, 'moss').locator('.unread').count() == 1, 5, ana) and private(ana, 'moss').locator('.unread').inner_text() == '1'
          and ana.locator('.roster-toggle.news').count() == 1)
    look_away(ana, False)
    check('looked at, it is read', poll(lambda: ana.locator('.unread').count() == 0, 5, ana))
    check('nobody was disconnected there by its coming', apart(ana) == [] and not bar(ana).is_visible())
    write(me, 'psst KEKW')
    check('an emote in one is a picture', poll(lambda: cards(ana, 'psst').locator('.bubble .emote img').count() == 1, 20, ana) and cards(ana, 'psst').locator('.bubble').text_content() == 'psst KEKW')
    write(ana, 'secret-two')
    ask = ana.locator('.to-ask')
    check('what may be the answer is not sent to everyone without a question', poll(ask.is_visible, 5, ana) and 'private, with moss' in ask.inner_text() and box(ana).input_value() == 'secret-two', bar(ana).inner_text())
    check('whose safer answer has the focus', ana.evaluate("document.activeElement.textContent") == 'Send only to moss', ana.evaluate('document.activeElement.textContent'))
    ana.keyboard.press('Enter')
    check('the answer comes back', poll(lambda: cards(me, 'secret-two').count() == 1, 20, me), notes(me))
    check('and disconnects nobody', not bar(ana).is_visible() and apart(ana) == [] and box(ana).input_value() == '')
    check('the third in the room got what is for the room', poll(lambda: 'for the whole room' in everything(cid), 20, cid))
    check('and nothing of what is not', 'secret' not in everything(cid) and cid.locator('.msg[data-private], .unread').count() == 0)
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
    check('the safer answer sends it to that one', poll(lambda: cards(ana, 'typed for ana').count() == 1, 20, ana) and 'typed for ana' not in room(ana) and not bar(me).is_visible())
    only(me, 'ana')
    connect(me, 'cid').click()
    check('somebody more is connected at a press on their row', poll(lambda: said_to(me) == ONLY('ana', 'cid') and apart(me) == [], 5, me), bar(me).inner_text())
    dan = person(browser, 'dan', COVER_OFF)
    poll(lambda: private(dan, 'moss').count() and private(me, 'dan').count(), CONNECT, dan)
    write(me, 'for the two')
    check('who joins now is not connected', apart(me) == ['dan'] and poll(lambda: apart(dan) == ['moss'], 5, dan), str((apart(me), apart(dan))))
    check('both get it, and each reads who else did', poll(lambda: cards(ana, 'for the two').count() == 1 and cards(cid, 'for the two').count() == 1, 20, ana)
          and 'only to you and cid' in cards(ana, 'for the two').inner_text() and 'only to you and ana' in cards(cid, 'for the two').inner_text(), notes(ana) + notes(cid))
    check('sent once and delivered to both', poll(lambda: cards(me, 'for the two').inner_text().count('Delivered') == 1 and 'Sending' not in cards(me, 'for the two').inner_text(), 20, me) and cards(me, 'for the two').count() == 1, notes(me))
    cards(cid, 'for the two').locator('button', has_text='Talk only with moss and ana').click()
    check('an answer goes to all of them', said_to(cid) == ONLY('moss', 'ana') and apart(cid) == ['dan'], bar(cid).inner_text())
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
    everyone(me)
    me.evaluate("location.hash = '#/t/ask-ai'")
    aimed = lambda pg: said_to(pg) == ONLY('ana') and box(pg).get_attribute('placeholder') == 'Private message'
    poll(lambda: 'AI' in box(me).get_attribute('placeholder'), 15, me)
    only(me, 'ana')
    check('one person chosen, the AI is asked nothing', poll(lambda: aimed(me), 5, me), box(me).get_attribute('placeholder'))
    me.evaluate("location.hash = '#/'")
    reload(me)
    write(me, 'right after a reload')
    check('the choice holds over a reload, for what is typed at once too', poll(lambda: cards(ana, 'right after a reload').count() == 1, CONNECT, ana) and all('right after' not in everything(x) for x in (cid, dan)))
    fold = me.locator('details[data-private]')
    check('and the conversation from before is there, folded', poll(lambda: fold.count() == 1, 10, me) and 'Earlier with ana' in fold.inner_text() and not fold.locator('.msg').first.is_visible() and 'secret-one' in fold.inner_html(), notes(me))
    fold.locator('summary').click()
    check('until it is opened', fold.locator('.msg', has_text='secret-one').is_visible())
    me.wait_for_timeout(3000)
    check('nor does the AI, on from before, take the box for the room', aimed(me), box(me).get_attribute('placeholder'))
    look_away(me, True)
    only(ana, 'moss')
    write(ana, 'while you were out')
    poll(lambda: me.locator('.roster-toggle.news').count() == 1, 20, me)
    me.evaluate("sessionStorage.removeItem('urletc-to')")
    me.add_init_script("document.hasFocus = () => !!window.__back")
    reload(me)
    check('what was not read is marked after a reload too', poll(lambda: me.locator('.roster-toggle.news').count() == 1 and not bar(me).is_visible(), 10, me))
    poll(lambda: here(me, 'ana'), CONNECT, me)
    me.evaluate('window.__back = true')
    only(me, 'ana')
    check('and is open once that one is chosen', poll(lambda: fold.locator('.msg', has_text='while you were out').is_visible(), 10, me) and poll(lambda: me.locator('.roster-toggle.news').count() == 0, 5, me), notes(me))
    poll(lambda: here(me, 'cid') and here(me, 'dan'), CONNECT, me)
    dan.context.close()

    box(me).evaluate(PASTE)
    check('what is pasted for one stays over the box', poll(lambda: me.locator('.tray-item').count() == 1, 5, me) and 'held.txt' not in room(me))
    me.locator('.composer button.primary').click()
    got = lambda pg, name: cards(pg, name).locator('.direct-file')
    check('a file from somebody written to comes at once', poll(lambda: got(ana, 'held.txt').locator('a[download]').count() == 1, 40, ana), notes(ana))
    def picture(name):
        me.locator('.composer-wrap input[type=file]').first.set_input_files({'name': name, 'mimeType': 'image/png', 'buffer': DOT})
        poll(lambda: me.locator('.tray-item').count() == 1, 5, me)
        me.locator('.composer button.primary').click()
    picture('one.png')
    cover = cards(ana, 'one.png').locator('.pic-cover')
    check('the first picture of somebody new is covered here too, and not loaded', poll(lambda: cover.count() == 1, 40, ana) and cards(ana, 'one.png').locator('img').count() == 0 and me.locator('.pic-cover').count() == 0, notes(ana))
    write(me, 'did it get there?')
    poll(lambda: cards(ana, 'did it get there?').count() == 1, 20, ana)
    check('and stays so while the feed is drawn anew', cover.count() == 1)
    cover.locator('button', has_text='Show').click()
    check('until it is asked for', poll(lambda: cards(ana, 'one.png').locator('img').evaluate_all('(all) => all.length === 1 && all[0].naturalWidth === 1'), 5, ana) and cover.count() == 0)
    picture('two.png')
    check('the next one shows at once', poll(lambda: cards(ana, 'two.png').locator('img').count() == 1, 40, ana) and ana.locator('.pic-cover').count() == 0, notes(ana))
    everyone(ana)
    only(cid, 'ana')
    attach(cid, 'odd.bin')
    cid.locator('.composer button.primary').click()
    yes = got(ana, 'odd.bin').locator('button', has_text='Accept')
    check("a stranger's file waits for a yes", poll(lambda: yes.count() == 1, 30, ana) and got(ana, 'odd.bin').locator('a').count() == 0, notes(ana))
    yes.click()
    check('then it comes', poll(lambda: got(ana, 'odd.bin').locator('a[download]').count() == 1, 40, ana), notes(ana))
    # A link of somebody new shows nothing by itself either, and its site is not asked.
    asked = []
    ana.context.route('https://i.imgur.com/**', lambda r: (asked.append(r.request.url), r.fulfill(content_type='image/png', body=DOT)))
    write(cid, 'see https://i.imgur.com/e2e.png')
    hides = cards(ana, 'see https').locator('.pic-cover')
    check('what a link of somebody new leads to waits for a yes too', poll(lambda: hides.count() == 1, 20, ana) and not asked, str((notes(ana)[-300:], asked)))
    hides.locator('button', has_text='Show').click()
    check('and is then loaded', poll(lambda: cards(ana, 'see https').locator('.link-pic:not(.waits) img').count() == 1, 10, ana) and len(asked) == 1, str(asked))
    attach(cid, 'no.bin')
    cid.locator('.composer button.primary').click()
    no = got(ana, 'no.bin').locator('button', has_text='Decline')
    poll(lambda: no.count() == 1, 30, ana)
    no.click()
    check('declined, the sender reads it at the file', poll(lambda: 'Declined' in cards(cid, 'no.bin').inner_text(), 20, cid), notes(cid))
    check('neither file is in the room', all('held.txt' not in room(x) and 'odd.bin' not in room(x) for x in (me, ana, cid)) and 'odd.bin' not in everything(me) and 'held.txt' not in everything(cid))

def heard(browser):
    """Who hears the microphone and sees a screen, with only some connected and with one disconnected."""
    me, ana, cid = trio(browser)
    open_mic(me)
    check('the room hears the microphone', poll(lambda: sounds(cid) and sounds(ana), CONNECT, cid), str(loud(cid, 'audio')))
    only(me, 'ana')
    check('one press and only that one hears it', poll(lambda: silent(cid), 10, cid) and sounds(ana), str((loud(cid, 'audio'), loud(ana, 'audio'))))
    check('which is said there', poll(lambda: row(ana, 'moss').locator('.only-mark').count() == 1, 10, ana) and 'one of the few moss is connected to' in notes(ana), notes(ana)[-200:])
    check('and to the other', 'moss is not connected to you now' in notes(cid) and cid.locator('.stage-tile').count() == 0, notes(cid)[-200:])
    stage = ana.context.new_page()
    stage.goto(f'{BASE}/#/stage/{code}')
    stage.wait_for_timeout(9000)
    check('nor does the stage of that one, which others may be watching', silent(stage), str(loud(stage, 'audio')))
    stage.close()
    open_mic(cid)
    check('who is not connected is not heard here, and is by the others', poll(lambda: row(ana, 'cid').locator('.sound').count() == 1, CONNECT, ana) and not arrives(me) and row(me, 'cid').locator('.sound').count() == 0, row(me, 'cid').inner_text())
    connect(me, 'cid').click()
    check('to connect somebody who would hear it asks first', said_to(me) == ONLY('ana') and 'who then gets your voice' in me.locator('#toasts').inner_text() and connect(me, 'cid').inner_text() == 'Press again', me.locator('#toasts').inner_text())
    connect(me, 'cid').click()
    check('then both hear each other', poll(lambda: sounds(cid) and row(me, 'cid').locator('.sound').count() == 1, 15, cid) and arrives(me), str((loud(cid, 'audio'), arrives(me))))
    stop_all(cid)
    eli = person(browser, 'eli', COVER_OFF)
    poll(lambda: private(eli, 'moss').count(), CONNECT, eli)
    eli.wait_for_timeout(3000)
    check('somebody who comes later hears nothing', silent(eli), str(loud(eli, 'audio')))
    me.locator('.to-all').click()
    check('to connect everyone asks too', 'everyone gets your voice' in me.locator('.to-all').inner_text() and silent(eli), bar(me).inner_text())
    me.locator('.to-all').click()
    check('and then all hear it', poll(lambda: sounds(cid) and sounds(eli) and sounds(ana), 30, cid) and not bar(me).is_visible(), str((loud(cid, 'audio'), loud(eli, 'audio'))))
    # Of any size: a busy computer sends a smaller picture, and the screen is the only one here.
    shown = lambda pg: pg.evaluate("[...document.querySelectorAll('video')].some((v) => v.videoWidth > 100 && v.srcObject?.active)")
    sizes = lambda pg: pg.evaluate("[...document.querySelectorAll('video')].map((v) => [v.videoWidth, v.videoHeight, v.paused, v.readyState, !!v.srcObject?.active, v.srcObject?.getVideoTracks().map((t) => t.muted + t.readyState).join()].join(' '))")
    only(me, 'cid')
    me.locator('.composer .bar button[title="Share your screen only with cid"]').click()
    check('a screen gets to the one who is connected', poll(lambda: shown(cid), CONNECT, cid))
    me.wait_for_timeout(3000)
    check('and to nobody else', not any(x.locator('video').count() or x.locator('.stage-tile').count() for x in (ana, eli)), str(ana.locator('.stage-tile').all_inner_texts()))
    wide = lambda pg: pg.evaluate("[...document.querySelectorAll('video')].map((v) => [v.srcObject?.id, v.videoWidth / v.videoHeight > 1.5]).filter((x) => x[0])")
    was = wide(cid)
    me.evaluate('window.__width = 960')
    me.locator('.tiles-head button.stage-change').click()
    check('another screen takes its place in the same picture', poll(lambda: wide(cid) == [[was[0][0], False]], 20, cid) and not me.evaluate("[...document.querySelectorAll('.own-screen')].length > 1"), str((was, wide(cid), sizes(cid))))
    fay = person(browser, 'fay', COVER_OFF)
    poll(lambda: private(fay, 'moss').count(), CONNECT, fay)
    fay.wait_for_timeout(4000)
    check('nor to somebody who comes later', not fay.locator('video').count(), fay.locator('.tiles-region').inner_text())
    everyone(me)
    check('with everyone connected the one that is on gets to all', poll(lambda: shown(ana) and shown(eli) and shown(fay) and shown(cid), CONNECT, ana), str([sizes(x) for x in (ana, eli, fay, cid)]))
    row(me, 'ana').locator('button.cut').click()
    gone = lambda pg: not pg.locator('video').count() and silent(pg)
    check('one disconnected sees and hears nothing more', poll(lambda: gone(ana), 10, ana) and shown(cid) and sounds(cid), str((ana.locator('.stage-tile').all_inner_texts(), sizes(cid), loud(cid, 'audio'))))
    check('nor is any of it sent to them', not arrives(ana))
    check('which the list does not tell whoever watches this screen', not row(me, 'ana').is_visible())
    me.locator('.pgroup.cut summary').click()
    twice(connect(me, 'ana'))
    check('connected again, both are back', poll(lambda: shown(ana) and sounds(ana), 20, ana), str((shown(ana), loud(ana, 'audio'))))
    me.locator('.topbar button.screen-share').click()
    check('stopped, it is gone everywhere', poll(lambda: not cid.locator('video').count() and not ana.locator('video').count(), 15, cid))
    row(ana, 'moss').locator('button.cut').click()
    check('who disconnects from the other side hears nothing either', poll(lambda: silent(ana), 10, ana) and poll(lambda: apart(me) == ['ana'] and 'by them' in row(me, 'ana').inner_text(), 5, me), str(apart(me)))
    connect(ana, 'moss').click()
    check('and connects again at a press', poll(lambda: sounds(ana), 15, ana) and poll(lambda: apart(me) == [], 5, me), str(loud(ana, 'audio')))
    for x in (eli, fay):
        x.context.close()
    stop_all(me)
    only(me, 'cid')
    open_mic(me)
    check('a microphone turned on while one is connected is for that one', poll(lambda: sounds(cid), CONNECT, cid) and silent(ana), str((loud(cid, 'audio'), loud(ana, 'audio'))))
    stop_all(me)
    everyone(me)
    open_mic(me)
    check('stopped and started, it is for the room again', poll(lambda: sounds(cid), CONNECT, cid) and poll(lambda: sounds(ana), 20, ana), str((loud(cid, 'audio'), loud(ana, 'audio'))))


def apart_one(browser):
    """One person of the room disconnected, with the others as before."""
    me, ana, cid = trio(browser)
    row(me, 'cid').locator('button.cut').click()
    check('disconnected, they are in the list still, with a press to connect them', poll(lambda: apart(me) == ['cid'], 5, me) and connect(me, 'cid').is_visible() and not bar(me).is_visible(), str(apart(me)))
    check('and so is this device there', poll(lambda: apart(cid) == ['moss'], 10, cid), str(apart(cid)))
    write(me, 'without cid')
    write(cid, 'without moss')
    check('what each writes goes to the others', poll(lambda: 'without cid' in room(ana) and 'without moss' in room(ana), 20, ana) and 'Sent to ana' in me.locator('.msg.me', has_text='without cid').inner_text(), room(ana)[-200:])
    attach(me, 'part.bin')
    me.locator('.composer button.primary').click()
    check('and so does a file', poll(lambda: 'part.bin' in room(ana), 30, ana))
    ana.wait_for_timeout(1500)
    check('and neither gets the other’s', 'without cid' not in everything(cid) and 'part.bin' not in everything(cid) and 'without moss' not in everything(me))
    only(ana, 'cid')
    everyone(ana)
    check('the others choose for themselves', poll(lambda: apart(me) == ['cid'], 5, me) and apart(ana) == [], str((apart(me), apart(ana))))
    reload(me)
    poll(lambda: row(me, 'cid').count() and private(me, 'ana').count(), CONNECT, me)
    write(me, 'after a reload')
    check('it holds over a reload', poll(lambda: 'after a reload' in room(ana), 20, ana) and apart(me) == ['cid'] and 'after a reload' not in everything(cid), str(apart(me)))
    dan = person(browser, 'dan')
    check('who joins now is connected', poll(lambda: private(dan, 'moss').count() and private(me, 'dan').count(), CONNECT, me) and apart(me) == ['cid'] and apart(dan) == [], str(apart(me)))
    dan.context.close()
    poll(lambda: not row(me, 'dan').count(), CONNECT, me)
    private(cid, 'moss').click()
    check('who was disconnected is told that a message waits', poll(lambda: 'moss disconnected from you' in warned(cid), 5, cid), warned(cid))
    write(cid, 'when you are back')
    cid.wait_for_timeout(1500)
    check('and it does', 'Waits here until you are connected' in notes(cid) and 'when you are back' not in everything(me), notes(cid)[-200:])
    connect(me, 'cid').click()
    check('connected again, it goes', poll(lambda: cards(me, 'when you are back').count() == 1, 20, me) and apart(me) == [], notes(me))
    everyone(cid)
    write(me, 'all of us')
    me.locator('.to-more').click()  # the last word was private
    check('and the room is as before', poll(lambda: 'all of us' in room(cid) and 'all of us' in room(ana), 20, cid) and apart(cid) == [])
    row(me, 'cid').locator('button.cut').click()
    only(me, 'ana')
    row(me, 'ana').locator('button.cut').click()
    check('the last one disconnected too, nobody here is connected', poll(lambda: sorted(apart(me)) == ['ana', 'cid'], 5, me) and not bar(me).is_visible(), str(apart(me)))
    connect(me, 'ana').click()
    check('and one is back alone', poll(lambda: apart(me) == ['cid'], 5, me), str(apart(me)))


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
    me.locator('.direct-call button.danger').focus()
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
    check('the focus on Cancel goes on to Hang up', poll(lambda: me.evaluate('document.activeElement.textContent') == 'Hang up', 5, me), me.evaluate('document.activeElement.outerHTML')[:200])
    check('and the ringtone is over', poll(lambda: not ana.evaluate(TAPPED), 3, ana), str(ana.evaluate(TAPPED)))
    check('both hear each other', hears(ana) and hears(me), str((loud(ana, '.direct-media audio'), loud(me, '.direct-media audio'))))
    everyone(me)
    cid.wait_for_timeout(1500)
    check('the room does not hear it', apart(cid) == [] and silent(cid), str(loud(cid, 'audio')))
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
    off = ana.locator('.composer .bar button.live-toggle[title="Unmute your microphone in the private call"]')
    check('an unplugged microphone shows as off and is said', poll(lambda: off.count() == 1, 10, ana) and 'Your microphone is gone' in ana.locator('#toasts').inner_text(), ana.locator('#toasts').inner_text())
    off.click()
    check('and another one takes its place at a press', hears(me) and me.locator('.direct-media audio').count() == 1)
    ana.locator('.composer .bar button[title="Show your camera in the private call"]').click()
    cover = me.locator('.direct-cover')
    check('a camera is covered until asked for', poll(lambda: cover.count() == 1, 20, me) and me.locator('.direct-media video').count() == 0)
    cover.click()
    check('then it plays', poll(lambda: me.evaluate("(document.querySelector('.direct-media video')?.videoWidth ?? 0) > 0"), 20, me))
    check('and is on nobody else’s page', all(x.locator('video').count() == 0 for x in (cid, dan)))
    aside = me.locator('.to-aside')
    toward = lambda pg: pg.locator('.to-bar .to-row').inner_text().split('\n')[0]
    check('the box is for the one in the call, with the others about', toward(me) == 'What you send goes only to ana' and box(me).get_attribute('placeholder') == 'Private message', toward(me))
    write(me, 'between us')
    check('so what is written reaches that one alone', poll(lambda: 'between us' in notes(ana), 20, ana) and not any('between us' in everything(x) for x in (cid, dan)))
    me.locator('.topbar .screen-share').click()
    check('and so does a screen, from the top bar too', poll(lambda: ana.locator('.direct-cover', has_text='shares a screen').count() == 1, 20, ana) and not any(x.locator('.stage-tile').count() for x in (ana, cid, dan)))
    ana.locator('.direct-cover').click()
    check('which plays in their box', poll(lambda: ana.evaluate("(document.querySelector('.direct-media video')?.videoWidth ?? 0) > 0"), 20, ana))
    write(cid, 'only for you'), only(cid, 'moss')
    write(cid, 'psst from cid')
    check('while they watch it, a private message of somebody else is covered', poll(lambda: cards(me, 'A private message').count() > 0, 20, me) and 'psst from cid' not in me.locator('.feed').first.inner_text(), notes(me))
    everyone(cid)
    start = me.locator('.empty button', has_text='Share my screen')
    if start.is_visible():
        start.click()
        check('the start button does not stop it', me.locator('.composer .bar button[title="Stop showing your screen in the private call"]').count() == 1)
    me.locator('.composer .bar button[title="Stop showing your screen in the private call"]').click()
    check('until it is stopped', poll(lambda: ana.locator('.direct-media video').count() == 0, 20, ana))
    me.set_viewport_size({'width': 390, 'height': 780})
    me.evaluate("document.documentElement.classList.add('stage-max')")
    me.wait_for_timeout(300)
    at = live(me).bounding_box()
    check('Hang up stays on a phone beside an expanded stage', at and at['x'] >= 0 and at['x'] + at['width'] <= 390, str(at))
    me.evaluate("document.documentElement.classList.remove('stage-max')")
    me.set_viewport_size({'width': 1280, 'height': 860})
    me.locator('.topbar .tools-btn').click()
    if me.locator('.tool-more', has_text='Show more tools').count():
        me.locator('.tool-more').click()
    me.locator('.tool-item > button.tool-open', has_text='AI chat').click()
    check('the AI chat takes the box', poll(lambda: toward(me) == 'What you send is not only for ana', 5, me), toward(me))
    me.locator('.composer .ai-toggle').click()
    check('and gives it back to the call', poll(lambda: toward(me) == 'What you send goes only to ana', 5, me), toward(me))
    box(me).fill('typed for ana')
    aside.click()
    check('at a press it is for everybody, and the call goes on', toward(me) == 'What you send is not only for ana' and live(me).is_visible(), toward(me))
    box(me).press('Enter')
    check('what was typed for that one alone is asked about', me.locator('.to-ask').is_visible() and 'typed for ana' not in everything(cid), warned(me))
    me.locator('.to-less').click()
    check('and goes only there', poll(lambda: 'typed for ana' in notes(ana), 20, ana) and 'typed for ana' not in everything(cid))
    write(me, 'for all of you')
    check('the next one asks too, since the last was private', me.locator('.to-ask').is_visible() and 'for all of you' not in everything(cid), warned(me))
    me.locator('.to-more').click()
    check('and goes to everybody at a press', poll(lambda: 'for all of you' in room(cid) and 'for all of you' in room(dan), 20, cid))
    share(me)
    shown = lambda pg: pg.evaluate("[...document.querySelectorAll('video')].some((v) => v.videoWidth > 100 && v.srcObject?.getAudioTracks().length)")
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
    everyone(ana)
    only(me, 'ana')
    check('a box for one says that the room may see it', 'sharing your screen' in warned(me), warned(me))
    only(cid, 'ana')
    cid.locator('.to-call').click()
    check('a third caller hears that it is busy', poll(lambda: 'ana is in another call' in notes(cid), 20, cid) and not ring(ana).is_visible(), notes(cid))
    everyone(cid)
    everyone(me)
    live(ana).click()
    check('hung up, it is over at both and in the feed', poll(lambda: not live(me).is_visible() and not live(ana).is_visible() and 'Call with moss, ' in notes(ana), 20, me), notes(ana))
    check('the microphone of the room stays off', silent(cid) and roommic.get_attribute('title') == 'Unmute your microphone', roommic.get_attribute('title'))
    check('the sound of the screen comes back', poll(lambda: sounds(cid, 'video'), 15, cid), str(loud(cid, 'video')))
    roommic.click()
    check('until it is turned on', poll(lambda: sounds(cid), 15, cid))

    recall = ana.locator('.to-call')
    only(ana, 'moss')
    only(me, 'ana')
    recall.click()
    poll(lambda: ring(me).is_visible(), 20, me)
    ring(me).locator('button', has_text='Decline').click()
    declined = time.time()
    check('declined, the caller knows', poll(lambda: 'moss declined the call' in notes(ana), 20, ana), notes(ana))
    look_away(ana, True)
    call.click()
    poll(lambda: ring(ana).is_visible(), 20, ana)
    me.locator('.direct-call button.danger').click()
    check('taken back, it is a missed call', poll(lambda: not ring(ana).is_visible() and 'Missed call from moss' in notes(ana) and row(ana, 'moss').locator('.unread').count() == 1, 20, ana), notes(ana))
    look_away(ana, False)

    lines = lambda: me.evaluate("window.__pcs.filter((x) => x.connectionState === 'connected').length")
    before = lines()
    tab = enter(ana.context)
    met = poll(lambda: private(tab, 'moss').count() and lines() > before, CONNECT, tab)
    me.wait_for_timeout(1500)
    call.click()
    check('every tab rings', poll(lambda: ring(ana).is_visible() and ring(tab).is_visible(), 30, ana), str((met, before, lines(), ring(ana).count(), ring(tab).count(), notes(me)[-200:])))
    poll(ring(tab).locator('.direct-answer').is_enabled, 5, tab)
    ring(tab).locator('.direct-answer').click()
    check('one answers and the other falls silent', poll(lambda: live(tab).is_visible() and not ring(ana).is_visible(), 20, tab) and not live(ana).is_visible())
    ana.locator(MIC).click()
    ana.wait_for_timeout(1000)
    check('whose microphone does not open for the room meanwhile', ana.locator('.composer .bar button.live-toggle').first.is_hidden(), ana.locator('#toasts').inner_text())
    tab.locator('.to-aside').click()
    share(tab)
    poll(lambda: tab.locator('.composer .bar button[title^="Stop sharing"]').first.is_visible(), 10, tab)
    write(me, 'psst again')
    covered = lambda pg: cards(pg, 'A private message').count() > 0 and 'psst again' not in pg.locator('.feed').first.inner_text()
    check('a screen shared in one tab covers what comes in all', poll(lambda: covered(ana) and covered(tab), 20, ana), notes(ana) + notes(tab))
    ana.locator('.sidebar button.offline-toggle').click()
    ana.wait_for_timeout(800)
    check('going offline in the other tab asks before it ends the call', 'the call' in ana.locator('#toasts').inner_text() and live(tab).is_visible(), ana.locator('#toasts').inner_text())
    tab.close()
    check('the tab closed, the call is over', poll(lambda: not live(me).is_visible(), 30, me))

    # --- what was for the one in the call, once it is over ---
    everyone(me), everyone(ana)
    me.locator('.topbar .screen-share').click()
    poll(lambda: not me.evaluate("document.documentElement.classList.contains('stage-max')"), 10, me)
    stop_all(me)
    me.locator('.composer .bar button[title^="Share your camera"]').click()
    own = lambda: me.evaluate("[...document.querySelectorAll('.stage-tile video')].flatMap((v) => v.srcObject?.getVideoTracks() ?? []).map((t) => t.enabled)")
    poll(lambda: own() == [True], 20, me)
    box(me).fill('typed before it rang')
    def talk():
        only(ana, 'moss')
        ana.locator('.to-call').click()
        everyone(ana)
        poll(lambda: ring(me).is_visible(), CONNECT, me)
        poll(ring(me).locator('.direct-answer').is_enabled, 5, me)
        ring(me).locator('.direct-answer').click()
        return poll(lambda: live(me).is_visible(), CONNECT, me)
    def over():
        live(ana).click()
        poll(lambda: not live(me).is_visible(), 20, me)
    # A decline keeps the next rings of the same person quiet for 30 s (REST_MS in direct/call.ts).
    me.wait_for_timeout(max(0, declined + 32 - time.time()) * 1000)
    on = talk()
    check('the camera of the room goes off with the call', on and own() == [False], str(own()) + how(me, ana))
    aside.click()
    check('a text from before it can be made theirs', toward(me) == 'What you send goes only to ana', toward(me))
    over()
    check('and the camera stays off after it', own() == [False] and 'camera in the room' in me.locator('#toasts').inner_text(), me.locator('#toasts').inner_text())
    box(me).press('Enter')
    check('the call over, that text is asked about', me.locator('.to-ask').is_visible() and 'before it rang' not in everything(cid), warned(me))
    me.locator('.to-less').click()
    poll(lambda: 'before it rang' in notes(ana), 20, ana)
    talk()
    write(me, 'first half')
    poll(lambda: 'first half' in notes(ana), 20, ana)
    box(me).fill('second ha')
    over()
    talk()
    check('a text left from a call is theirs in the next one', toward(me) == 'What you send goes only to ana', toward(me))
    box(me).fill('')
    over()
    write(me, 'second half')
    check('and what is written right after a call is asked about', me.locator('.to-ask').is_visible() and 'second half' not in everything(cid), warned(me))
    me.locator('.to-more').click()
    check('and goes to the room at a press', poll(lambda: 'second half' in room(cid), 20, cid))

def breaks(browser):
    """The connection between two people breaks at each step of a call, and is back by itself."""
    global code
    code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
    me, ana = person(browser, 'moss', MONITOR), person(browser, 'ana', MONITOR)
    met = poll(lambda: private(me, 'ana').count() and private(ana, 'moss').count(), CONNECT, me)
    acquaint(me, ana)
    only(ana, 'moss')
    ana.locator('.to-call').click()
    poll(lambda: ring(me).is_visible(), 20, me)
    broke = ana.evaluate(BREAK)
    me.wait_for_timeout(1000)
    check('a connection that breaks while it rings: it rings on', met and broke == 1 and ring(me).is_visible() and 'Calling' in ana.locator('.direct-call').inner_text(), f'{broke} {how(me, ana)}')
    poll(ring(me).locator('.direct-answer').is_enabled, 5, me)
    broke = me.evaluate(BREAK)
    ring(me).locator('.direct-answer').click()
    both = lambda: live(me).is_visible() and live(ana).is_visible() and all('Private call with' in pg.locator('.direct-call').inner_text() for pg in (me, ana))
    check('an answer that finds no connection gets there once there is one', poll(both, CONNECT, me), f'{broke} {how(me, ana)}')
    check('and both hear each other', plays(ana) and plays(me), how(me, ana))
    me.locator('.composer .bar button[title="Show your camera in the private call"]').click()
    poll(lambda: ana.locator('.direct-cover').count() == 1, 20, ana)
    ana.locator('.direct-cover').click()
    seen = lambda: ana.evaluate("(document.querySelector('.direct-media video')?.videoWidth ?? 0) > 0")
    shown = poll(seen, 20, ana)
    waits = lambda pg: 'again' in pg.locator('.direct-call').inner_text()
    broke = me.evaluate(BREAK)
    check('one that breaks in the call is said on both sides', broke == 1 and poll(lambda: waits(me), 5, me) and poll(lambda: waits(ana) or both(), 5, ana), f'{broke} {how(me, ana)}')
    check('and the call goes on when it is back', poll(both, CONNECT, me), how(me, ana))
    check('with the sound of both and the camera', plays(ana) and plays(me) and shown and poll(seen, 20, ana) and ana.locator('.direct-media audio').count() == 1, how(me, ana))
    live(me).click()
    kept = lambda: not live(ana).is_visible() and notes(ana).count('Call with moss, ') == 1 and notes(me).count('Call with ana, ') == 1
    check('hung up, it is one call on both sides', poll(kept, 20, ana) and 'Missed' not in notes(me), how(me, ana))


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

    letters_off(me)
    only(me, 'ana')
    where = ana.context
    ana.close()
    check('away: the box says so, and is for that one still', poll(lambda: 'in no room with you now' in warned(me), 60, me) and said_to(me) == ONLY('ana'), warned(me))
    write(me, 'for later')
    write(me, 'not after all')
    waits = me.locator('[data-private]', has_text='Waits here until you are connected')
    check('what is written waits', poll(lambda: waits.count() == 2, 10, me), notes(me))
    cards(me, 'not after all').locator('button[title="Do not send it"]').click()
    names = lambda: me.locator('.sidebar .peer .name').all_inner_texts()
    # Asked again, both: a row read as the list is drawn anew has no lines and no style.
    check('with the person in the list once, among the disconnected', poll(lambda: names().count('ana') == 1 and 'ana' in apart(me) and 'not here now' in row(me, 'ana').inner_text(), 5, me), str((names(), apart(me), row(me, 'ana').inner_text())))
    check('drawn as the people who are here', poll(lambda: row(me, 'ana').evaluate('(r) => getComputedStyle(r).borderTopWidth') == '0px' and row(me, 'ana').locator('.avatar').inner_text() == 'A', 5, me))
    ana = enter(where)
    poll(lambda: private(ana, 'moss').count(), CONNECT, ana)
    check('and goes when they are back', poll(lambda: cards(ana, 'for later').count() > 0, CONNECT, ana), notes(ana))
    check('without what was taken back', 'not after all' not in everything(ana), notes(ana))
    only(ana, 'moss')
    check('the conversation is still there', poll(lambda: 'secret-one' in everything(ana) and 'secret-two' in everything(ana), 10, ana), notes(ana))
    ana.locator('.to-more-menu').click()
    ana.locator('.direct-menu button', has_text='Delete this conversation here').click()
    ana.locator('.direct-menu button', has_text='Press again').click()
    check('deleted here, it is gone from the page and connects nobody', poll(lambda: ana.locator('[data-private]', has_text='secret').count() == 0, 10, ana) and said_to(ana) == ONLY('moss'), notes(ana))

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


def letters_off(pg):
    pg.evaluate("location.hash = '#/t/settings'")
    chk = pg.locator('.letters-chk')
    chk.wait_for(state='visible', timeout=15000)
    chk.uncheck()
    pg.locator('.feed-item', has=chk).locator('.del').first.evaluate('(b) => b.click()')


def letters_on(pg):
    pg.evaluate("location.hash = '#/t/settings'")
    chk = pg.locator('.letters-chk')
    chk.wait_for(state='visible', timeout=15000)
    chk.check()
    pg.locator('.feed-item', has=chk).locator('.del').first.evaluate('(b) => b.click()')


def left():
    """What waits on the first relay."""
    return [e for e in relays.store[relays.urls[0]] if e['kind'] == 7421]


def reads(name):
    """How many of the relays that hold letters, and nothing of the rendezvous, this one has open."""
    return sum(1 for u in relays.urls if 'purplerelay' not in u for c in relays.conns[u] if c['label'] == name)


def letters(browser):
    """What is left for somebody who is away, or in another room."""
    global code
    me, ana, cid = trio(browser)
    acquaint(me, ana)
    check('nothing is left while both are here', not left(), str(len(left())))
    where = ana.context
    ana.close()
    only(me, 'ana')
    check('away, the box says that it is left for them', poll(lambda: 'is left for them on public relays, encrypted' in warned(me), 60, me), warned(me))
    write(me, 'see you at nine')
    me.wait_for_timeout(300)
    write(me, 'bring the blue one')
    write(me, 'said too soon')
    check('and what is written is', poll(lambda: notes(me).count('Left for them') == 3 and len(left()) == 3, 20, me), f'{len(left())} {notes(me)}')
    cards(me, 'said too soon').locator('button[title^="Take it back"]').click()
    check('until it is taken back', poll(lambda: len(left()) == 2 and cards(me, 'said too soon').count() == 0, 10, me), str(len(left())))
    sent = ' '.join(t for (_, url, t) in relays.frames)
    keys = [me.evaluate(KEY), cid.evaluate(KEY)]
    # A name counts as a word of its own: four small letters in a row also turn up by chance in what is encrypted.
    told = [m for x in ('at nine', 'blue one', code, *keys) for m in re.finditer(re.escape(x), sent)] + list(re.finditer(r'(?<![\w+/=-])(moss|ana|cid)(?![\w+/=-])', sent))
    check('no relay is told a word of it, who it is from or the room', all(keys) and not told, str([sent[max(0, m.start() - 30):m.end() + 30] for m in told[:4]]))
    check('nor that two are of one person', len({e['pubkey'] for e in left()}) == 2)

    was, code = code, 'e3' + code[2:]
    ana = enter(where)
    check('they have it in another room, in the order it was written', poll(lambda: cards(ana, 'bring the blue one').count() == 1, 40, ana)
          and notes(ana).index('see you at nine') < notes(ana).index('bring the blue one') and cards(ana).count() == 2, notes(ana))
    check('without what was taken back', 'too soon' not in everything(ana))
    check('which says so on the page it came from', poll(lambda: notes(me).count('Delivered') >= 2 and 'Left for them' not in notes(me), 20, me), notes(me))
    check('and nothing stays on the relays', poll(lambda: not left(), 15, me), str(len(left())))
    check('and it is nowhere else', not any(x in everything(cid) for x in ('at nine', 'blue one')))
    poll(lambda: row(ana, 'moss').count(), 10, ana)
    only(ana, 'moss')
    write(ana, 'the blue one it is')
    check('an answer comes while both are in rooms of their own', poll(lambda: cards(me, 'the blue one it is').count() == 1, 20, me), notes(ana))
    check('once each', poll(lambda: 'Delivered' in cards(ana, 'the blue one it is').inner_text(), 20, ana) and cards(me, 'the blue one it is').count() == 1, notes(ana))

    # --- not while they are disconnected ---
    dan = person(browser, 'dan')
    poll(lambda: private(ana, 'dan').count(), CONNECT, ana)
    only(ana, 'dan')
    write(me, 'are you there')
    poll(lambda: len(left()) == 1, 15, me)
    ana.wait_for_timeout(3000)
    check('what somebody disconnected left is not shown', 'are you there' not in everything(ana) and len(left()) == 1, notes(ana))
    everyone(ana)
    check('until they are connected again', poll(lambda: cards(ana, 'are you there').count() == 1, 15, ana), notes(ana))

    # --- both in one room again ---
    ana.close()
    poll(lambda: 'is left for them' in warned(me), 40, me)
    write(me, 'one more thing')
    poll(lambda: len(left()) == 1, 15, me)
    code = was
    ana = enter(where)
    check('met again, it comes once', poll(lambda: cards(ana, 'one more thing').count() == 1, CONNECT, ana) and poll(lambda: not left(), 20, ana), f'{len(left())} {notes(ana)}')
    ana.wait_for_timeout(2500)
    check('and only once', cards(ana, 'one more thing').count() == 1 and poll(lambda: 'Delivered' in cards(me, 'one more thing').inner_text(), 10, me), notes(ana))

    # --- too few relays ---
    ana.close()
    poll(lambda: 'is left for them' in warned(me), 40, me)
    relays.refuse = set(relays.urls[:3])
    write(me, 'nobody took this')
    me.wait_for_timeout(4000)
    check('where too few relays take it, it waits here and says so', 'Waits here until you are connected' in cards(me, 'nobody took this').inner_text(), notes(me))
    relays.refuse = set()
    me.evaluate("window.dispatchEvent(new Event('online'))")
    check('and is left once they do', poll(lambda: 'Left for them' in cards(me, 'nobody took this').inner_text(), 20, me), notes(me))
    reload(me)
    poll(lambda: row(me, 'cid').count(), CONNECT, me)

    # --- taken back before it was left, or with rooms off ---
    code = 'e4' + code[2:]
    ana = enter(where)
    poll(lambda: not left(), 30, ana)
    ana.close()
    relays.refuse = set(relays.urls[:3])
    only(me, 'ana')
    write(me, 'two of them took this')
    last = lambda: [e['id'] for e in relays.store[relays.urls[4]] if e['kind'] == 7421]
    poll(lambda: last(), 15, me)
    had = last()
    me.evaluate("window.dispatchEvent(new Event('online'))")
    me.wait_for_timeout(3000)
    check('another try adds no copy', len(had) == 1 and last() == had, f'{had} {last()}')
    relays.refuse = set()
    cards(me, 'two of them took this').locator('button[title="Do not send it"]').click()
    check('taken back, the relays that had it delete it', poll(lambda: not last(), 15, me), str(last()))
    write(me, 'hold that thought')
    poll(lambda: len(left()) == 1, 15, me)
    write(me, 'and this one')
    poll(lambda: len(left()) == 2, 15, me)
    cards(me, 'and this one').hover()
    for _ in range(2):
        item(me, 'and this one').locator('.del').first.click()
    check('a card that is closed takes its letter along', poll(lambda: len(left()) == 1, 15, me), str(len(left())))
    me.locator('.sidebar button.offline-toggle').click()
    poll(lambda: reads('moss') == 0, 10, me)
    cards(me, 'hold that thought').locator('button[title^="Take it back"]').click()
    me.wait_for_timeout(2500)
    kept = len(left())
    me.locator('.sidebar button.offline-toggle').click()
    check('what is taken back with rooms off goes once they are on', kept == 1 and poll(lambda: not left(), 30, me), f'{kept} {len(left())}')
    poll(lambda: row(me, 'cid').count(), CONNECT, me)

    # --- read and deleted before the receipt came ---
    only(me, 'ana')
    write(me, 'read and gone')
    poll(lambda: len(left()) == 1, 15, me)
    mine, me = me.context, me.close()
    code = 'e5' + code[2:]
    ana = enter(where)
    poll(lambda: cards(ana, 'read and gone').count() == 1, 30, ana)
    poll(lambda: len(left()) == 1 and 'dok' not in str(left()), 5, ana)
    for _ in range(2):
        item(ana, 'read and gone').locator('.del').first.click()
    poll(lambda: cards(ana, 'read and gone').count() == 0, 5, ana)
    ana.wait_for_timeout(1500)
    relays.down = set(relays.urls)
    me = enter(mine)
    said = lambda: me.locator('.feed').first.inner_text()
    check('what was read and deleted does not come back when the two meet', poll(lambda: private(ana, 'moss').count() and private(me, 'ana').count(), CONNECT, me)
          and (ana.wait_for_timeout(4000) or cards(ana, 'read and gone').count() == 0), notes(ana))
    relays.down = set()

    # --- turned off and on, with both here ---
    letters_off(ana)
    ana.wait_for_timeout(1500)
    only(me, 'ana')
    letters_on(ana)
    ana.wait_for_timeout(1500)
    ana.evaluate("() => { setTimeout(() => { const t = performance.now(); while (performance.now() - t < 6000); }, 0) }")
    write(me, 'as you left')
    me.wait_for_timeout(1000)
    ana.close()
    check('a message sent as they closed the page is left once nobody confirmed it', poll(lambda: 'Left for them' in cards(me, 'as you left').inner_text(), 60, me), notes(me))
    code = 'e6' + code[2:]
    ana = enter(where)
    check('and is found in the box given since', poll(lambda: cards(ana, 'as you left').count() == 1, 40, ana), f'{len(left())} {cards(me, "as you left").inner_text()} {everything(ana)[-600:]}')
    letters_off(ana)
    ana.close()
    write(me, 'nobody reads this')

    # --- somebody blocked, and rooms off ---
    code = 'e4' + code[2:]
    ana = enter(where)
    poll(lambda: 'nobody took this' in everything(ana), 30, ana)
    only(ana, 'moss')
    ana.locator('.to-more-menu').click()
    ana.locator('.direct-menu button', has_text='Block').click()
    ana.locator('.direct-menu button', has_text='Press again to block').click()
    poll(lambda: 'You blocked moss' in warned(ana), 10, ana)
    only(me, 'ana')
    write(me, 'why so quiet')
    poll(lambda: left(), 15, me)
    ana.wait_for_timeout(3000)
    check('somebody blocked leaves nothing that is read', 'so quiet' not in everything(ana), notes(ana))
    check('and is not told so', 'Left for them' in cards(me, 'so quiet').inner_text(), notes(me))
    check('while a page has nobody to hear from, it has no relay open for it', poll(lambda: reads('ana') == 0, 25, ana), str(reads('ana')))
    check('and one that has', reads('moss') > 0, str(reads('moss')))
    for _ in range(2):
        if me.locator('.sidebar button.offline-toggle[aria-label="Go offline"]').count():
            me.locator('.sidebar button.offline-toggle').click()
            me.wait_for_timeout(500)
    check('has none with rooms off', poll(lambda: reads('moss') == 0, 10, me), str(reads('moss')))


def slips(browser):
    """What a slip, somebody's leaving or a second page must not undo."""
    me, ana, cid = trio(browser)
    note = lambda pg: pg.locator('#toasts').inner_text()

    # --- the keyboard ---
    row(me, 'ana').locator('button.cut').focus()
    me.keyboard.down('Enter')
    for _ in range(4):
        me.keyboard.down('Enter')  # held, it repeats
    me.keyboard.up('Enter')
    poll(lambda: apart(me), 5, me)
    check('a held Enter disconnects one person', apart(me) == ['ana'], str(apart(me)))
    check('and the focus went along to the button that connects them', me.evaluate("document.activeElement.matches('.connect') && document.activeElement.closest('.peer').textContent.includes('ana')"), me.evaluate('document.activeElement.outerHTML')[:200])

    # --- away while disconnected ---
    where = ana.context
    ana.close()
    check('gone, they are in the list still, with the way back', poll(lambda: 'not here now' in row(me, 'ana').inner_text() if row(me, 'ana').count() else False, 60, me) and connect(me, 'ana').count() == 1, str(apart(me)))
    only(me, 'cid')
    poll(lambda: said_to(me) == ONLY('cid'), 5, me)
    everyone(me)
    ana = enter(where)
    check('everyone connected, that one is too', poll(lambda: private(ana, 'moss').count() and private(me, 'ana').count(), CONNECT, me) and apart(me) == [] and apart(ana) == [], str((apart(me), apart(ana))))
    only(me, 'cid')
    poll(lambda: apart(me) == ['ana'], 5, me)
    ana.close()
    poll(lambda: not row(me, 'ana').count(), 60, me)
    row(me, 'cid').locator('button.cut').click()
    check('the only one disconnected, nobody is connected', poll(lambda: not bar(me).is_visible() and 'cid' in apart(me), 5, me), str(apart(me)))
    ana = enter(where)
    came = poll(lambda: row(ana, 'moss').count() and row(me, 'ana').count() and 'not here now' not in row(me, 'ana').inner_text(), CONNECT, me)
    check('nor is who comes back from before', came and sorted(apart(me)) == ['ana', 'cid'] and poll(lambda: apart(ana) == ['moss'], 5, ana), str((apart(me), apart(ana))))
    write(me, 'said to nobody')
    me.wait_for_timeout(2000)
    check('who gets nothing', all('said to nobody' not in everything(x) for x in (ana, cid)))
    for name in ('ana', 'cid'):
        connect(me, name).click()
    check('connected again, what waited goes to them', poll(lambda: 'said to nobody' in room(ana) or 'said to nobody' in room(cid), 20, me), room(me)[-300:])

    # --- a question that was not answered ---
    write(ana, 'hello all')
    poll(lambda: 'hello all' in room(me), 20, me)
    only(ana, 'moss')
    write(ana, 'just for you')
    poll(lambda: cards(me, 'just for you').count() == 1, 20, me)
    ana.close()
    poll(lambda: not private(me, 'ana').count() or 'not here now' in row(me, 'ana').inner_text(), 60, me)
    box(me).fill('back to ana')
    attach(me, 'late.bin')
    poll(lambda: me.locator('.tray-item').count() == 1, 5, me)
    box(me).press('Enter')
    poll(me.locator('.to-less').is_visible, 5, me)
    me.locator('.to-less').click()
    check('a file for somebody away is refused', poll(lambda: 'Files go only while ana is here' in note(me), 5, me) and box(me).input_value() == 'back to ana', note(me))
    box(me).press('Enter')
    check('and what is still in the box is asked about again', poll(me.locator('.to-ask').is_visible, 5, me) and 'back to ana' not in everything(cid), bar(me).inner_text())
    me.keyboard.press('Escape')
    me.locator('.tray-item button').first.click()
    box(me).press('Enter')
    check('without the file too', poll(me.locator('.to-ask').is_visible, 5, me) and 'back to ana' not in everything(cid), bar(me).inner_text())
    me.keyboard.press('Escape')
    box(me).fill('')
    ana = enter(where)
    poll(lambda: private(ana, 'moss').count() and private(me, 'ana').count(), CONNECT, me)
    everyone(ana)

    # --- the buttons of the other cards ---
    only(me, 'ana')
    me.evaluate("window.dispatchEvent(new CustomEvent('wt:send-text', { detail: 'off the clipboard' }))")
    check('the Send to devices of a card goes to those alone, in private', poll(lambda: cards(ana, 'off the clipboard').count() == 1, 20, ana) and 'off the clipboard' not in room(ana) and 'off the clipboard' not in everything(cid), notes(ana)[-300:])
    everyone(me)

    # --- with the microphone on ---
    open_mic(me)
    poll(lambda: sounds(ana) and sounds(cid), CONNECT, ana)
    row(me, 'ana').locator('button.cut').click()
    poll(lambda: silent(ana), 10, ana)
    under = cards(me, 'just for you').locator('button', has_text='Talk only with ana')
    under.click()
    again = cards(me, 'just for you').locator('button.armed')
    check('the button under a message asks before it lets somebody hear', again.count() == 1 and 'ana will get your voice' in again.inner_text() and not bar(me).is_visible() and silent(ana), notes(me)[-300:])
    again.click()
    check('and does it at the second press', poll(lambda: said_to(me) == ONLY('ana') and sounds(ana), 20, ana) and silent(cid), str((said_to(me), loud(ana, 'audio'))))
    twice(me.locator('.to-all'))
    poll(lambda: sounds(cid), 20, cid)
    row(cid, 'moss').locator('button.cut').click()
    poll(lambda: apart(me) == ['cid'], 10, me)
    only(me, 'ana')
    connect(me, 'cid').click()
    check('of somebody who disconnected too it says that they have to connect as well', 'once they connect to you too' in note(me), note(me))
    connect(me, 'cid').click()
    check('which they have to', poll(lambda: said_to(me) == ONLY('ana', 'cid') and 'cid has to connect to you too' in note(me), 5, me) and silent(cid), note(me))
    connect(cid, 'moss').click()
    check('and then hear it', poll(lambda: sounds(cid), 20, cid), str(loud(cid, 'audio')))
    twice(me.locator('.to-all'))
    stop_all(me)

    # --- more than one page of a person ---
    second = enter(where)
    poll(lambda: private(second, 'moss').count(), CONNECT, second)
    share(ana)
    shown = lambda pg: pg.locator('.stage-tile.kind-screen').count() == 1
    check('one of two pages of a person shares a screen', poll(lambda: shown(me), CONNECT, me))
    row(me, 'ana').locator('button.cut').click()
    # What was on its way when their page was told still comes.
    check('disconnected, it is off this page', poll(lambda: not shown(me), 5, me) and poll(lambda: not arrives(me), 10, me) and not shown(me), str(me.locator('.stage-tile').count()))
    connect(me, 'ana').click()
    check('and back on it afterwards', poll(lambda: shown(me), 20, me))
    ana.locator('.topbar button.screen-share').click()
    second.close()
    mine = enter(me.context)
    poll(lambda: private(mine, 'ana').count() and private(ana, 'moss').count(), CONNECT, mine)
    only(me, 'ana')
    me.locator('.to-call').click()
    answer = ring(ana).locator('.direct-answer')
    poll(lambda: answer.count() and answer.is_enabled(), 20, ana)
    answer.click()
    check('a call is on', poll(lambda: live(ana).is_visible() and live(me).is_visible(), 20, ana))
    row(me, 'ana').locator('button.cut').click()
    check('disconnected in one of two pages, the call is over at both ends', poll(lambda: not live(me).count() and not live(ana).count(), 10, ana), everything(ana)[-200:])
    mine.close()
    twice(connect(me, 'ana'))
    poll(lambda: private(me, 'ana').count(), 10, me)
    if connect(me, 'cid').count():
        twice(connect(me, 'cid'))

    # --- a tool that was open all along ---
    ops = lambda pg: pg.locator('canvas.board').get_attribute('data-ops') if pg.locator('canvas.board').count() == 1 else None

    def stroke(pg, at):
        pg.locator('canvas.board').scroll_into_view_if_needed()
        b = pg.locator('canvas.board').bounding_box()
        pg.mouse.move(b['x'] + b['width'] * at, b['y'] + b['height'] * 0.3)
        pg.mouse.down()
        pg.mouse.move(b['x'] + b['width'] * (at + 0.1), b['y'] + b['height'] * 0.6, steps=5)
        pg.mouse.up()

    for x in (me, cid):
        x.evaluate("location.hash = '#/t/board'")
        poll(lambda: x.locator('canvas.board').count() == 1, 15, x)
    stroke(me, 0.1)
    check('a board is the same on two pages', poll(lambda: ops(cid) == '1', 20, cid), str(ops(cid)))
    row(me, 'cid').locator('button.cut').click()
    poll(lambda: apart(cid) == ['moss'], 10, cid)
    stroke(me, 0.4), stroke(cid, 0.7)
    cid.wait_for_timeout(1500)
    check('disconnected, each has its own marks', ops(me) == '2' and ops(cid) == '2', str((ops(me), ops(cid))))
    connect(me, 'cid').click()
    check('connected again, both have all of them', poll(lambda: ops(me) == '3' and ops(cid) == '3', 30, me), str((ops(me), ops(cid))))


def late(browser):
    """Two people, one of whom comes back still disconnected, and a stranger of the public list."""
    global code
    code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
    me, ana = person(browser, 'moss'), person(browser, 'ana')
    poll(lambda: private(me, 'ana').count() and private(ana, 'moss').count(), CONNECT, me)
    row(ana, 'moss').locator('button.cut').click()
    poll(lambda: apart(me) == ['ana'], 10, me)
    where = ana.context
    ana.evaluate("sessionStorage.setItem('kept', sessionStorage.getItem('urletc-cut'))")
    ana.goto(f'{BASE}/llms.txt')
    poll(lambda: not row(me, 'ana').count(), 60, me)
    write(me, 'are you there')
    line = me.locator('.msg.me', has_text='are you there').locator('.sent-to')
    check('with nobody here a message waits', 'Not sent yet' in line.inner_text(), line.inner_text())
    ana.goto(f'{BASE}/#/join/{code}')
    ana.wait_for_selector('.composer', timeout=30000)
    came = poll(lambda: apart(me) == ['ana'] and apart(ana) == ['moss'], CONNECT, me)
    me.wait_for_timeout(3000)
    check('and does not go to somebody who comes back disconnected', came and 'Not sent yet' in line.inner_text() and 'are you there' not in everything(ana), str((came, line.inner_text())))
    connect(ana, 'moss').click()
    check('until they connect', poll(lambda: 'Sent to ana' in line.inner_text() and 'are you there' in room(ana), 20, me), line.inner_text())
    where.close()

    # A name changed between the two halves of the handshake: one side takes its time to sign.
    was, code = code, 'e7' + code[2:]
    slow = person(browser, 'gil', '''
      const sign = crypto.subtle.sign.bind(crypto.subtle)
      crypto.subtle.sign = async (...a) => { await new Promise((r) => setTimeout(r, 5000)); return sign(...a) }''')
    fay = person(browser, 'fay')
    open_ = "window.__pcs.some((x) => x.connectionState === 'connected')"
    met = poll(lambda: fay.evaluate(open_), CONNECT, fay)
    fay.wait_for_timeout(800)
    early = not private(fay, 'gil').count()
    field = fay.locator('.sidebar input[aria-label="This device name"]')
    field.fill('faye')
    field.press('Enter')
    check('a name changed while two pages meet is the one that shows', met and early and poll(lambda: private(slow, 'faye').count() == 1, 20, slow), str((met, early, slow.locator('.sidebar').inner_text())))
    slow.context.close(), fay.context.close()
    code = was

    cid, eli = person(browser, 'cid'), person(browser, 'eli', path='#/')
    poll(lambda: private(me, 'cid').count(), CONNECT, me)
    for x in (me, eli):
        x.evaluate("location.hash = '#/t/settings'")
        poll(lambda: x.locator('input.presence-chk').count() == 1, 15, x)
        x.locator('input.presence-chk').check()
    stranger = me.locator('.peer', has=me.locator('button.cut[title^="Ignore"]')).first
    listed = poll(lambda: stranger.count() == 1, CONNECT, me)
    check('a stranger is on the public list', listed, me.locator('.sidebar').inner_text())
    if listed:
        only(me, 'cid')
        stranger.locator('button.cut').click()
        check('ignored while one person is connected, who is connected stays as it was', poll(lambda: 'ignored' in me.locator('.pgroup.cut').inner_text(), 5, me) and said_to(me) == ONLY('cid'), me.locator('.sidebar').inner_text())
        everyone(me)
        check('nor does Connect everyone end it', 'ignored' in me.locator('.pgroup.cut').inner_text(), me.locator('.sidebar').inner_text())
        me.locator('.pgroup.cut button.connect').click()
        check('which its own button does', poll(lambda: stranger.count() == 1 and 'ignored' not in me.locator('.sidebar').inner_text(), 5, me), me.locator('.sidebar').inner_text())


def asleep(browser):
    """A computer that sleeps for a quarter of a minute, with a browser process of its own."""
    global code
    code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
    names = lambda pg: pg.locator('.peer .name').all_inner_texts()
    me = person(browser, 'moss')
    # Chromium passes over a flag it does not know, by which its processes are found.
    other = browser.browser_type.launch(args=[f'--asleep={code}'])
    try:
        ana = person(other, 'ana')
        arrived = poll(lambda: 'ana' in names(me) and 'moss' in names(ana), CONNECT, me)
        out = subprocess.run(['ps', '-eo', 'pid,ppid,args'], capture_output=True, text=True).stdout.splitlines()[1:]
        rows = [line.split(None, 2) for line in out]
        ids = {int(r[0]) for r in rows if len(r) > 2 and f'--asleep={code}' in r[2]}
        for _ in range(4):
            ids |= {int(r[0]) for r in rows if int(r[1]) in ids}
        for i in ids:
            os.kill(i, signal.SIGSTOP)
        try:
            missed = poll(lambda: 'ana' not in names(me), 25, me)
            me.wait_for_timeout(3000)
        finally:
            for i in ids:
                os.kill(i, signal.SIGCONT)
        check('asleep: a computer that sleeps leaves the list', arrived and missed, str((arrived, missed, names(me))))
        back = poll(lambda: 'ana' in names(me) and 'moss' in names(ana), CONNECT, me)
        write(ana, 'slept well')
        write(me, 'good morning')
        check('asleep: awake, it is back, and both hear each other', back and poll(lambda: 'slept well' in room(me) and 'good morning' in room(ana), 20, me), str((back, names(me), names(ana))))
    finally:
        other.close()


PARTS = {'messages': messages, 'apart': apart_one, 'slips': slips, 'late': late, 'asleep': asleep, 'heard': heard, 'calls': calls, 'breaks': breaks, 'others': others, 'letters': letters}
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
