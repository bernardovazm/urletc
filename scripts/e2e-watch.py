"""E2E: Watch together (ARCHITECTURE 4.7), between real browser contexts over the real relays, under the
build's namespace. YouTube's player is a stand-in that speaks the messages of the real one, since the
check is of the page and not of the site; it runs in the same kind of frame.

Asserted: a page loads nothing of the site before its person presses for it; the players keep in step
through a pause, a skip and a late arrival; whoever is not allowed to steer goes on alone and can come
back; where everybody may, one press moves all; the end is told, and so is a page that just left; a
site with no way to be kept in step says so; a file goes to the room as a shared screen and ends with
it; and a browser that keeps other sites' frames out gets a link.
"""
import base64
import random
import sys
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, COVER_OFF, check, poll, report

SITE = '**://{www.youtube-nocookie.com,player.twitch.tv,player.kick.com}/**'
PLAYER = """<!doctype html><title>player</title><script>
  const asked = []
  const page = new URL(location).searchParams.get('origin')
  const END = 1000
  let on = false, pos = Number(new URL(location).searchParams.get('start') ?? 0), at = performance.now(), heard = false, state = -1, rate = 1
  const now = () => Math.min(END, pos + (on ? (performance.now() - at) / 1000 * rate : 0))
  const send = (event, info) => page && parent.postMessage(JSON.stringify({ event, id: 1, channel: 'widget', info }), page)
  const tell = () => heard && send('infoDelivery', { currentTime: now(), playerState: state, playbackRate: rate })
  const speed = (r) => { pos = now(); at = performance.now(); rate = r; tell() }
  const set = (o, p) => { pos = p; on = o; at = performance.now(); state = o ? 1 : 2; tell() }
  addEventListener('message', (e) => {
    if (e.origin !== page) return
    const m = JSON.parse(e.data)
    if (m.event === 'listening' && !heard) { heard = true; send('initialDelivery', { currentTime: now(), playerState: state }); send('onReady', null) }
    if (m.event !== 'command') return
    asked.push(m.func)
    if (m.func === 'playVideo') set(true, now() >= END ? 0 : now())
    if (m.func === 'setPlaybackRate') speed(m.args[0])
    if (m.func === 'pauseVideo') set(false, now())
    if (m.func === 'seekTo') set(state === -1 ? true : on, m.args[0])
  })
  setInterval(() => { if (on && now() >= END) { on = false; pos = END; state = 0 } tell() }, 265)
</script>"""
# A second and a half of a moving picture with a tone, as a file.
CLIP = """async () => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180
  const g = c.getContext('2d'), s = c.captureStream(15)
  const ctx = new AudioContext(), o = new OscillatorNode(ctx), d = ctx.createMediaStreamDestination()
  o.connect(d); o.start(); s.addTrack(d.stream.getAudioTracks()[0])
  const r = new MediaRecorder(s, { mimeType: 'video/webm' }), got = []
  r.ondataavailable = (e) => got.push(e.data)
  const over = new Promise((then) => (r.onstop = then))
  r.start()
  for (let i = 0; i < 90; i++) { g.fillStyle = `hsl(${i * 8} 80% 50%)`; g.fillRect(0, 0, 320, 180); await new Promise((then) => setTimeout(then, 66)) }
  r.stop(); await over; ctx.close()
  const b = new Uint8Array(await new Blob(got).arrayBuffer())
  let t = ''; for (const x of b) t += String.fromCharCode(x)
  return btoa(t)
}"""
VIDEO = 'https://www.youtube.com/watch?v=abcdefghijk&t=100'
code = ''
errors = []


def person(browser, name, init=''):
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860}, locale='en-US')
    ctx.add_init_script(f'(() => {{{COVER_OFF};{init}}})()')
    pg = ctx.new_page()
    pg.loads = []

    def serve(r):
        pg.loads.append(r.request.url)
        r.fulfill(status=200, content_type='text/html', body=PLAYER)
    ctx.route(SITE, serve)
    pg.on('pageerror', lambda e: errors.append(f'{name}: {e}'))
    pg.goto(f'{BASE}/#/join/{code}')
    pg.wait_for_selector('.composer', timeout=30000)
    pg.evaluate("window.dispatchEvent(new CustomEvent('wt:nearby', { detail: false }))")
    if not pg.locator('.sidebar').is_visible():
        pg.locator('.topbar button.roster-toggle').click()
    field = pg.locator('.sidebar input[aria-label="This device name"]')
    field.fill(name)
    field.press('Enter')
    return pg


sees = lambda pg, name: poll(lambda: pg.locator('.peer .name', has_text=name).count(), CONNECT, pg)
frame = lambda pg: next((f for f in pg.frames if 'youtube-nocookie' in f.url), None)
at = lambda pg: frame(pg).evaluate('[on, now()]') if frame(pg) else [None, -99]
offer = lambda pg: pg.locator('.feed-item .sys', has_text='is watching something on')
status = lambda pg: pg.locator('.watch-says').inner_text()
act = lambda pg, name: pg.locator('button', has_text=name).first
by_hand = lambda pg, o, p: frame(pg).evaluate('([o, p]) => set(o, p ?? now())', [o, p])


def together(a, b, on=None, near=None, secs=8):
    def so():
        x, y = at(a), at(b)
        return x[0] == y[0] and abs(x[1] - y[1]) < 1.6 and on in (None, x[0]) and (near is None or abs(x[1] - near) < 12)
    return poll(so, secs, a)


def open_tool(pg):
    if not pg.locator('.watch-stage').count():
        pg.evaluate("location.hash = '#/t/watch'")
    pg.locator('input[aria-label^="Link of the video"]').wait_for(timeout=15000)


def start(pg, link, everyone=False):
    open_tool(pg)
    pg.locator('input[aria-label^="Link of the video"]').fill(link)
    pg.locator('label', has_text='Everyone can pause and skip').locator('input').set_checked(everyone)
    pg.locator('input[aria-label^="Link of the video"]').press('Enter')


def two(browser, init=''):
    global code
    code = 'e2' + ''.join(random.choice('23456789abcdefghjkmnpqrstuvwxyz') for _ in range(8))
    me, ana = person(browser, 'moss'), person(browser, 'ana', init)
    check('two people meet', sees(me, 'ana') and sees(ana, 'moss'))
    return me, ana


def step(browser):
    me, ana = two(browser)
    start(me, 'https://example.com/watch?v=abcdefghijk')
    check('a link of another site is refused and loads nothing', poll(lambda: 'no link to a video' in me.locator('#toasts').inner_text(), 5, me) and not me.loads, str(me.loads))
    start(me, VIDEO)
    check('the player opens where the link says, and plays', poll(lambda: at(me)[0] and at(me)[1] >= 100, 15, me), str((me.loads, at(me))))
    check('in a frame with no cookies of the site', me.locator('iframe.watch-frame').evaluate('(f) => f.credentialless') is True)
    check('the others get a line about it', poll(lambda: offer(ana).count() == 1 and 'moss is watching something on YouTube' in offer(ana).inner_text(), 15, ana), ana.locator('.feed').first.inner_text()[-300:])
    ana.wait_for_timeout(1000)
    check('and load nothing before they press', not ana.loads, str(ana.loads))
    act(offer(ana), 'Watch along').click()
    check('pressed, it plays there in step', together(me, ana, True, secs=20) and at(ana)[1] >= 100, str((at(me), at(ana))))
    act(offer(ana), 'Watch along').click()
    ana.wait_for_timeout(1000)
    check('pressed again, it is not played twice', ana.locator('iframe.watch-frame').count() == 1 and len(ana.loads) == 1, str(ana.loads))
    check('and says who steers', 'who pauses and skips for everyone' in status(ana), status(ana))
    by_hand(me, False, None)
    check('a pause is one for both', together(me, ana, False), str((at(me), at(ana))))
    by_hand(me, True, 400)
    check('and so is a skip', together(me, ana, True, 400), str((at(me), at(ana))))
    ana.wait_for_timeout(3000)
    before = len(frame(ana).evaluate('asked'))
    ana.wait_for_timeout(9000)
    check('in step, the player is left alone', len(frame(ana).evaluate('asked')) == before, str(frame(ana).evaluate('asked')))

    cid = person(browser, 'cid')
    check('who comes later gets the line too', poll(lambda: offer(cid).count() == 1, CONNECT, cid))
    act(offer(cid), 'Watch along').click()
    check('and starts where the others are', together(me, cid, True, secs=20) and at(cid)[1] > 400, str((at(me), at(cid))))

    by_hand(ana, False, None)
    check('one who may not steer goes on alone', poll(lambda: 'on your own now' in status(ana), 5, ana) and at(me)[0] and at(cid)[0], str((status(ana), at(me))))
    ana.wait_for_timeout(5000)
    check('and is left so', at(ana)[0] is False)
    act(ana, 'Back in step with moss').click()
    check('until they press to be back', together(me, ana, True) and 'In step with moss' in status(ana), str((at(me), at(ana), status(ana))))
    ana.wait_for_timeout(3500)
    frame(me).evaluate('speed(2)')
    check('its speed is one for all', poll(lambda: frame(ana).evaluate('rate') == 2, 6, ana) and together(me, ana, True))
    ana.wait_for_timeout(3000)
    before = len(frame(ana).evaluate('asked'))
    ana.wait_for_timeout(6000)
    check('and holds them in step', len(frame(ana).evaluate('asked')) == before and together(me, ana, True, secs=1), str(frame(ana).evaluate('asked')))
    frame(ana).evaluate('set(true, END - 1.2)'), ana.wait_for_timeout(200)
    by_hand(me, True, 995)
    ana.wait_for_timeout(4500)
    check('at the end, who gets there first is not left on their own', poll(lambda: at(me) == [False, 1000] and at(ana) == [False, 1000], 8, ana), str((at(me), at(ana), status(ana))))
    act(ana, 'Back in step').click() if ana.locator('button', has_text='Back in step').count() else None
    by_hand(me, True, 10)
    check('and it can be played again', together(me, ana, True, 10), str((at(me), at(ana), status(ana))))

    me.evaluate("location.hash = '#/t/board'"), me.evaluate("location.hash = '#/t/watch'")
    link = me.locator('input[aria-label^="Link of the video"]:visible')
    link.wait_for(timeout=15000)
    link.fill('https://youtu.be/kjihgfedcba')
    link.press('Enter')
    check('another one started in another card takes the place of the first', poll(lambda: me.locator('iframe.watch-frame').count() == 1 and 'moss stopped' in status(ana), 10, ana), status(ana))
    ana.wait_for_timeout(9000)
    check('with one line about it, which stays', offer(ana).count() == 1 and offer(cid).count() == 1, str((offer(ana).count(), offer(cid).count())))
    act(offer(ana), 'Watch along').click()
    check('and one press to go along', poll(lambda: 'kjihgfedcba' in frame(ana).url if frame(ana) else False, 10, ana) and together(me, ana, True, secs=20), str((at(me), at(ana))))

    act(me, 'Stop it for everyone').click()
    check('stopped, nothing is left of it here', poll(lambda: me.locator('iframe.watch-frame').count() == 0, 5, me))
    check('the others are told, and theirs goes on', poll(lambda: 'moss stopped' in status(ana), 8, ana) and at(ana)[0] is True, status(ana))
    check('with no line to press any more', poll(lambda: offer(ana).count() == 0 and offer(cid).count() == 0, 8, ana))


def steer(browser):
    me, ana = two(browser)
    start(me, VIDEO, everyone=True)
    poll(lambda: offer(ana).count() == 1, 15, ana)
    act(offer(ana), 'Watch along').click()
    check('where everyone may steer, it says so', together(me, ana, True, secs=20) and 'Pausing or skipping here does it for everyone' in status(ana), status(ana))
    me.wait_for_timeout(3000)
    by_hand(ana, False, None)
    check('a pause of theirs is one for both', together(me, ana, False), str((at(me), at(ana))))
    me.wait_for_timeout(5000)
    check('and holds', together(me, ana, False, secs=1), str((at(me), at(ana))))
    by_hand(ana, True, 700)
    check('and so is a skip of theirs', together(me, ana, True, 700), str((at(me), at(ana))))
    me.wait_for_timeout(5000)
    check('which holds too', together(me, ana, True, 705, secs=1), str((at(me), at(ana))))
    by_hand(ana, True, 720), by_hand(ana, True, 300)
    check('of two quick ones the last counts', together(me, ana, True, 300) and (me.wait_for_timeout(5000) or together(me, ana, True, 305, secs=1)), str((at(me), at(ana))))
    me.locator('.peer', has=me.locator('.name', has_text='ana')).locator('button.drop').click()
    me.locator('.peer', has=me.locator('.name', has_text='ana')).locator('button.drop').click()
    poll(lambda: me.locator('.peer .name', has_text='ana').count() == 0, 5, me)
    by_hand(ana, False, None)
    me.wait_for_timeout(1500)
    check('somebody removed steers no more', at(me)[0] is True, str(at(me)))
    me.context.close()
    check('a page that just goes away ends it', poll(lambda: 'moss stopped' in status(ana) or 'peer stopped' in status(ana), 60, ana), status(ana))


def rest(browser):
    me, ana = two(browser, 'delete HTMLIFrameElement.prototype.credentialless')
    start(me, 'twitch.tv/some_channel')
    check('a live channel plays from its own site', poll(lambda: any('player.twitch.tv' in u and 'channel=some_channel' in u and 'parent=localhost' in u for u in me.loads), 10, me), str(me.loads))
    check('with a word that each presses play', 'each person presses play' in status(me), status(me))
    poll(lambda: offer(ana).count() == 1, 15, ana)
    act(offer(ana), 'Watch along').click()
    poll(lambda: ana.locator('.watch-stage p').count() == 1, 10, ana)
    check('a browser that keeps such frames out gets a link and loads nothing', 'Open it on its own site instead' in ana.locator('.watch-stage').inner_text() and not ana.loads
          and ana.locator('a[href="https://www.twitch.tv/some_channel"]').count() == 1, str(ana.loads))
    act(me, 'Stop it for everyone').click()
    act(ana, 'Stop watching').click()
    start(ana, VIDEO)
    check('there one can be started for the others', poll(lambda: offer(me).count() == 1, 15, me) and not ana.loads)
    act(offer(me), 'Watch along').click()
    poll(lambda: at(me)[0], 20, me)
    me.wait_for_timeout(12000)
    check('and goes on for them', at(me)[0] is True and 110 < at(me)[1] < 125 and frame(me).evaluate("asked.filter((x) => x === 'seekTo').length") < 2, str((at(me), frame(me).evaluate('asked'))))
    act(ana, 'Stop it for everyone').click()
    act(me, 'Stop watching').click()

    clip = {'name': 'clip.webm', 'mimeType': 'video/webm', 'buffer': base64.b64decode(me.evaluate(CLIP))}
    open_tool(me)
    me.locator('input[type=file][accept^="video"]').set_input_files(clip)
    tile = ana.locator('.stage-tile video')
    check('a file goes to the room as a shared screen, with its sound', poll(lambda: tile.count() == 1 and tile.evaluate("(v) => v.videoWidth > 0 && v.srcObject.getVideoTracks()[0].readyState === 'live'"), 30, ana)
          and poll(lambda: ana.evaluate("[...document.querySelectorAll('video,audio')].some((v) => v.srcObject?.getAudioTracks().length)"), 10, ana), str(me.locator('#toasts').inner_text()))
    check('and plays here', me.locator('video.watch-frame').count() == 1)
    ended = poll(lambda: ana.locator('.stage-tile').count() == 0, 15, ana)
    me.locator('video.watch-frame').evaluate('(v) => v.play()')
    check('played again after its end, it goes out again', ended and poll(lambda: tile.count() == 1 and tile.evaluate('(v) => v.videoWidth > 0'), 20, ana), str(ended))
    act(me, 'Stop it for everyone').click()
    check('and ends with it', poll(lambda: ana.locator('.stage-tile').count() == 0, 15, ana) and me.locator('video.watch-frame').count() == 0 and not me.locator('.composer .bar button[title^="Stop sharing"]').first.is_visible())
    bob = person(browser, 'bob')
    sees(me, 'bob') and sees(bob, 'moss')
    me.locator('.peer', has=me.locator('.name', has_text='ana')).locator('button.private').click()
    me.locator('input[type=file][accept^="video"]').set_input_files(clip)
    alone = lambda: poll(lambda: tile.count() == 1 and tile.evaluate('(v) => v.videoWidth > 0'), 30, ana) and not bob.locator('.stage-tile').count()
    check('while the message box is for one, a file is for that one', alone())
    me.locator('.to-all').click()
    poll(lambda: ana.locator('.stage-tile').count() == 0, 15, ana)
    me.locator('video.watch-frame').evaluate('(v) => v.play()')
    check('played again it is still for that one, whomever the box is for by then', alone() and (bob.wait_for_timeout(2000) or not bob.locator('.stage-tile').count()), str(bob.locator('.stage-tile').count()))
    act(me, 'Stop it for everyone').click()
    me.locator('input[type=file][accept^="video"]').set_input_files({**clip, 'buffer': b'not a film'})
    check('one the browser cannot play says so', poll(lambda: 'cannot play that file' in me.locator('#toasts').inner_text(), 10, me) and ana.locator('.stage-tile').count() == 0)


PARTS = {'step': step, 'steer': steer, 'rest': rest}
with sync_playwright() as p:
    for part in sys.argv[1:] or PARTS:
        # Each has a browser of its own, so that any of them can run alone.
        browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'])
        PARTS[part](browser)
        browser.close()
    check('no script error on any page', not errors, str(errors)[:300])
report('watch')
