"""E2E: Watch together (ARCHITECTURE 4.7), between real browser contexts over the real relays, under the
build's namespace. YouTube's player is a stand-in that speaks the messages of the real one, since the
check is of the page and not of the site; it runs in the same kind of frame.

Asserted: what one starts opens for the others by itself, once, from somebody new too, and not on
another device of the same person, in a tab nobody looks at, after it was closed, or with that turned
off in Settings: there nothing of the site is loaded before a press; the players keep in step through
a pause, a skip and a late arrival; whoever is not allowed to steer goes on alone and can come back;
where everybody may, one press moves all; the end is told and closes it for the others, while a page
that just left leaves theirs going; several play at once, the first alone with sound, six at most; a
file goes to the room as a shared screen and ends with it; a browser that keeps other sites' frames
out gets a link; the chat of a Twitch channel shows beside its player as text, without what its
moderators took out, and that of Kick as its own page; what is watched takes the stage as a shared screen
does, in sight whole at any size, in a page of its site that is never too small for its controls; and what a
page played is there again when it comes back.
"""
import base64
import random
import re
import sys
import traceback
from playwright.sync_api import sync_playwright
from e2e_agent import BASE, CONNECT, COVER_OFF, check, poll, report

SITE = '**://{www.youtube-nocookie.com,player.twitch.tv,player.kick.com,kick.com}/**'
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
DOT = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==')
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


def person(browser, name, init='', new=False, **kind):
    """`new`: somebody to whom the others are strangers, whose shared screen would arrive covered."""
    ctx = browser.new_context(viewport={'width': 1280, 'height': 860}, locale='en-US', **kind)
    ctx.add_init_script(f"(() => {{{'' if new else COVER_OFF};{init}}})()")
    ctx.route(re.compile(r'^https://static-cdn\.jtvnw\.net/'), lambda r: r.fulfill(status=200, content_type='image/png', headers={'access-control-allow-origin': '*'}, body=DOT))
    asked = []

    def emotes(r):
        """The three services that add emotes to a Twitch chat, each with one for all and one of the channel."""
        u = r.request.url
        asked.append(u)
        if re.search(r'//cdn\.', u):
            return r.fulfill(status=404) if '/gone/' in u else r.fulfill(status=200, content_type='image/png', body=DOT)
        seven = lambda *all_: {'emotes': [{'id': i, 'name': n, 'flags': f and 1, 'data': {'flags': f, 'listed': True, 'animated': True}} for i, n, f in all_]}
        said = {'betterttv.net/3/cached/emotes/global': [{'id': 'b1', 'code': 'FeelsGood', 'animated': False}],
                'betterttv.net/3/cached/users/twitch/1': {'channelEmotes': [{'id': 'gone', 'code': 'Lost', 'animated': False}], 'sharedEmotes': []},
                'frankerfacez.com/v1/set/global': {'default_sets': [3], 'sets': {'3': {'emoticons': [{'id': 9, 'name': 'YooHoo', 'urls': {'1': 'x', '2': 'x'}}]}}},
                '7tv.io/v3/emote-sets/global': seven(('01A', 'RainTime', 256), ('01L', 'Lewd', 1 << 16)),
                '7tv.io/v3/users/twitch/1': {'emote_set': seven(('01B', 'YooHoo', 0), ('01N', 'No', 0))}}
        hit = next((v for k, v in said.items() if u.endswith(k)), None)
        r.fulfill(status=200 if hit else 404, headers={'access-control-allow-origin': '*'}, json=hit or {'message': 'user not found'})
    ctx.route(re.compile(r'^https://([\w-]+\.)?(7tv\.(io|app)|betterttv\.net|frankerfacez\.com)/'), emotes)
    chats = []

    def chat(ws):
        chats.append(ws)
        ws.said = []

        def hear(text):
            ws.said.append(text)
            if text.startswith('JOIN '):
                ws.send(f':tmi.twitch.tv 001 x :Welcome\r\n@room-id=1 :tmi.twitch.tv ROOMSTATE {text[5:]}\r\n')
        ws.on_message(hear)
    ctx.route_web_socket(re.compile(r'^wss://irc-ws\.chat\.twitch\.tv'), chat)
    pg = page(ctx, name)
    pg.chats = chats
    pg.asked = asked
    return pg


def page(ctx, name):
    pg = ctx.new_page()
    pg.loads = []

    def serve(r):
        pg.loads.append(r.request.url)
        r.fulfill(status=200, content_type='text/html', body=PLAYER)
    pg.route(SITE, serve)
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
# A frame is there before its page has run.
at = lambda pg: frame(pg).evaluate("typeof on === 'undefined' ? [null, -99] : [on, now()]") if frame(pg) else [None, -99]
offer = lambda pg: pg.locator('.feed-item .sys', has_text='is watching')
status = lambda pg: ' | '.join(pg.locator('.watch-says, .watch-line').all_text_contents()) # a narrow tile has no room for it
act = lambda pg, name: pg.locator(f'button:has-text("{name}"), button[title^="{name}"]').first
tiles = lambda pg: pg.locator('iframe.watch-frame')
refs = lambda pg: [re.search(r'(?:channel=|embed/|video=v|kick\.com/)([\w-]+)', u).group(1) for u in tiles(pg).evaluate_all('(all) => all.map((f) => f.src)')]
by_hand = lambda pg, o, p: frame(pg).evaluate('([o, p]) => set(o, p ?? now())', [o, p])


def together(a, b, on=None, near=None, secs=8):
    def so():
        x, y = at(a), at(b)
        return x[0] == y[0] and abs(x[1] - y[1]) < 1.6 and on in (None, x[0]) and (near is None or abs(x[1] - near) < 12)
    return poll(so, secs, a)


def open_tool(pg):
    box = pg.locator('input[aria-label^="Link of the video"]')
    if not pg.locator('.watch').count():
        pg.evaluate("location.hash = '#/t/watch'")
        box.wait_for(state='attached', timeout=15000)
    if not box.is_visible():
        act(pg, 'Add another').click()
    box.wait_for(timeout=5000)


boxes = lambda pg: pg.locator('.watch-tile').evaluate_all('(all) => all.map((n) => { const a = n.querySelector(".watch-screen").getBoundingClientRect(), b = n.querySelector(".watch-foot").getBoundingClientRect(); return { x: a.x, y: Math.min(a.y, b.y), width: a.width, height: a.height, right: a.right, bottom: Math.max(a.bottom, b.bottom) } })')


def in_sight(pg, n):
    """All of `n` players are whole on the stage, none of them over another."""
    all_, s = boxes(pg), pg.locator('.tiles-region').bounding_box()
    apart = all(a['right'] <= b['x'] + 1 or b['right'] <= a['x'] + 1 or a['bottom'] <= b['y'] + 1 or b['bottom'] <= a['y'] + 1 for i, a in enumerate(all_) for b in all_[:i])
    return len(all_) == n and apart and all(b['width'] > 200 and b['x'] >= s['x'] - 1 and b['right'] <= s['x'] + s['width'] + 1 and b['y'] >= s['y'] - 1 and b['bottom'] <= s['y'] + s['height'] + 1 for b in all_)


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
    check('it opens for the others by itself, in step', together(me, ana, True, secs=20) and at(ana)[1] >= 100, str((at(me), at(ana))))
    ana.wait_for_timeout(1000)
    check('once, and with no line to press', ana.locator('iframe.watch-frame').count() == 1 and len(ana.loads) == 1 and offer(ana).count() == 0, str((ana.loads, offer(ana).count())))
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
    check('for who comes later too, where the others are', together(me, cid, True, secs=CONNECT) and at(cid)[1] > 400, str((at(me), at(cid))))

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

    act(me, 'Stop it for everyone').click()
    check('stopped, nothing is left of it here', poll(lambda: tiles(me).count() == 0, 5, me) and me.locator('input[aria-label^="Link of the video"]').is_visible())
    check('the others are told, and theirs closes', all(poll(lambda: tiles(x).count() == 0 and 'moss stopped YouTube' in status(x), 8, x) for x in (ana, cid)), str((status(ana), status(cid))))
    check('with no line to press any more', offer(ana).count() == 0 and offer(cid).count() == 0)
    start(me, 'https://youtu.be/kjihgfedcba')
    check('and the next one opens for both with no press', all(together(me, x, True, secs=20) and refs(x) == ['kjihgfedcba'] and offer(x).count() == 0 for x in (ana, cid)), str((at(me), at(ana), at(cid))))
    me.wait_for_timeout(3000)
    by_hand(ana, False, None)
    poll(lambda: 'on your own now' in status(ana), 5, ana)
    act(me, 'Stop it for everyone').click()
    check('whoever is on their own keeps it', poll(lambda: 'moss stopped' in status(ana) and tiles(cid).count() == 0, 8, ana) and tiles(ana).count() == 1, status(ana))


def several(browser):
    """More than one at a time."""
    me, ana = two(browser)
    channels = [f'channel_{x}' for x in 'abcde']
    start(me, ' '.join(f'https://www.twitch.tv/{x}' for x in channels))
    check('five links at once are five players', poll(lambda: refs(me) == channels, 15, me), str(refs(me)))
    check('and so for the others, with no press', poll(lambda: refs(ana) == channels and len(ana.loads) == 5, 20, ana) and offer(ana).count() == 0, str((ana.loads, offer(ana).count())))
    check('the first alone starts with sound', all(['muted=true' in u for u in x.loads] == [False, True, True, True, True] for x in (me, ana)) and 'Only the first one starts with sound' in status(ana), str(ana.loads))
    size = lambda pg: [f.evaluate('[innerWidth, innerHeight]') for f in pg.frames if 'player.twitch' in f.url]
    check('each page as large as Twitch wants it to start by itself', len(size(ana)) == 5 and all(w >= 400 and h >= 300 for w, h in size(ana)), str(size(ana)))
    check('on the stage, all in sight', poll(lambda: in_sight(ana, 5), 5, ana), str(boxes(ana)))
    check('one card holds them', ana.locator('details.card[data-tool="watch"]').count() == 1 and me.locator('details.card[data-tool="watch"]').count() == 1)
    check('with the chat of one of them', ana.locator('.watch-chat').count() == 1 and len(ana.chats) == 1 and 'JOIN #channel_a' in ana.chats[0].said and ana.locator('.watch-chat-name').inner_text() == 'channel_a')
    tile = lambda pg, i: pg.locator('.watch-tile').nth(i)
    tile(ana, 2).locator('.watch-talk').click()
    check('another one with a press', poll(lambda: len(ana.chats) == 2 and 'JOIN #channel_c' in ana.chats[1].said, 5, ana) and ana.locator('.watch-chat').count() == 1 and ana.locator('.watch-chat-name').inner_text() == 'channel_c')
    wide = lambda i: boxes(ana)[i]['width']
    act(tile(ana, 1), 'Show it larger').click()
    check('one is shown larger with the rest beside it, and no frame loaded anew', poll(lambda: wide(1) > 3 * wide(0) and boxes(ana)[0]['x'] > boxes(ana)[1]['x'] + wide(1), 5, ana) and len(ana.loads) == 5, str((boxes(ana), len(ana.loads))))
    act(tile(ana, 1), 'Show it larger').click()
    check('and like the rest again', poll(lambda: abs(wide(1) - wide(0)) < 2 and in_sight(ana, 5), 5, ana), str(boxes(ana)))
    act(tile(ana, 3), 'Stop watching').click()
    ana.wait_for_timeout(9000)
    check('one closed by hand stays closed, with a button to come back', refs(ana) == ['channel_a', 'channel_b', 'channel_c', 'channel_e'] and 'channel_d (Twitch)' in ana.locator('.watch').inner_text() and len(refs(me)) == 5, str(refs(ana)))
    start(me, 'https://kick.com/some-channel')
    check('the next from whose one was closed waits for a press', poll(lambda: offer(ana).count() == 1 and 'some-channel (Kick)' in offer(ana).inner_text(), 10, ana) and len(ana.loads) == 5, str(ana.loads))
    check('six are the most, where the form goes', len(refs(me)) == 6 and not act(me, 'Add another').is_visible() and not me.locator('input[aria-label^="Link of the video"]').is_visible())
    act(tile(me, 0), 'Stop it for everyone').click()
    check('the one stopped closes for the others, and the rest go on', poll(lambda: refs(ana) == ['channel_b', 'channel_c', 'channel_e'], 8, ana) and refs(me) == channels[1:] + ['some-channel'] and len(ana.loads) == 5, str((refs(ana), refs(me))))
    start(me, 'https://www.twitch.tv/channel_b https://example.com/other')
    box = me.locator('input[aria-label^="Link of the video"]')
    check('a link that is none of the three stays in the field', poll(lambda: box.is_visible() and box.input_value() == 'https://example.com/other' and 'no link to a video' in me.locator('#toasts').inner_text(), 5, me), box.input_value())
    check('one that is there already is not started twice', poll(lambda: 'already here' in me.locator('#toasts').inner_text(), 5, me) and len(refs(me)) == 5)
    start(ana, VIDEO)
    check('each can start one beside those of another', poll(lambda: 'abcdefghijk' in refs(me) and at(me)[0], 15, me) and len(refs(ana)) == 4 and act(me, 'Stop watching').is_visible(), str((refs(me), refs(ana))))
    me.evaluate("location.hash = '#/t/board'"), me.evaluate("location.hash = '#/t/watch'")
    me.wait_for_timeout(1500)
    check('opened again under Tools it is the same card', me.locator('details.card[data-tool="watch"]').count() == 1 and len(me.loads) == 7, str(len(me.loads)))
    card = me.locator('.feed-item', has=me.locator('details.card[data-tool="watch"]'))
    card.hover()
    card.locator(':scope > .del').click(), card.locator(':scope > .del').click()
    check('its card taken away, all of it ends for the others', poll(lambda: refs(ana) == ['abcdefghijk'], 8, ana), str(refs(ana)))
    check('and what they play has a line to come back by', poll(lambda: offer(me).count() == 1 and 'ana is watching YouTube' in offer(me).inner_text(), 5, me))
    act(offer(me), 'Watch along').click()
    check('which opens it again', poll(lambda: refs(me) == ['abcdefghijk'] and offer(me).count() == 0, 15, me), str(refs(me)))
    act(me, 'Stop watching').focus()
    me.keyboard.press('Enter')
    check('closed from the keyboard, the focus stays in the card', tiles(me).count() == 0 and me.evaluate("document.activeElement?.closest('.watch') !== null"), me.evaluate('document.activeElement?.outerHTML.slice(0, 120)'))
    # What is watched together goes to whoever is in the room, so it stops before a room somebody else named.
    other = 'e2' + ''.join(random.choice('23456789') for _ in range(8))
    me.fill('.composer textarea', other)
    me.press('.composer textarea', 'Enter')
    if me.locator('.composer textarea').input_value():
        me.press('.composer textarea', 'Enter')
    ana.locator('button', has_text=f'Join code {other.upper()}').click(timeout=15000)
    check('what somebody started ends before they join a room of another', poll(lambda: not refs(ana) and 'Stopped sharing before joining' in ana.locator('.feed').first.inner_text(), 5, ana), str(refs(ana)))


def steer(browser):
    me, ana = two(browser)
    start(me, VIDEO, everyone=True)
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
    me.locator('.peer', has=me.locator('.name', has_text='ana')).locator('button.cut').click()
    poll(lambda: me.locator('.pgroup.cut .peer .name', has_text='ana').count() == 1, 5, me)
    by_hand(ana, False, None)
    me.wait_for_timeout(1500)
    check('somebody disconnected steers no more', at(me)[0] is True, str(at(me)))
    me.context.close()
    check('a page that just goes away leaves theirs going, and says so', poll(lambda: 'moss left' in status(ana), 60, ana) and tiles(ana).count() == 1, status(ana))


def rest(browser):
    me, ana = two(browser, 'delete HTMLIFrameElement.prototype.credentialless')
    start(me, 'twitch.tv/some_channel')
    check('a live channel plays from its own site', poll(lambda: any('player.twitch.tv' in u and 'channel=some_channel' in u and 'parent=localhost' in u for u in me.loads), 10, me), str(me.loads))
    poll(lambda: offer(ana).count() == 1, 15, ana)
    act(offer(ana), 'Watch along').click()
    poll(lambda: ana.locator('.watch-none').count() == 1, 10, ana)
    check('a browser that keeps such frames out gets a link and loads nothing', 'Open it on its own site instead' in ana.locator('.watch-none').inner_text() and not ana.loads
          and ana.locator('a[href="https://www.twitch.tv/some_channel"]').count() == 1, str(ana.loads))
    act(me, 'Stop it for everyone').click()
    check('which goes when it is stopped', poll(lambda: ana.locator('.watch-none').count() == 0, 8, ana))
    start(me, 'https://www.twitch.tv/videos/123456789')
    check('of a recording there it says that nobody is kept in step', 'has no way to keep everyone in step' in status(me), status(me))
    act(me, 'Stop it for everyone').click()
    start(ana, VIDEO)
    check('there one can be started for the others', poll(lambda: at(me)[0], 20, me) and not ana.loads)
    me.wait_for_timeout(12000)
    check('and goes on for them', at(me)[0] is True and 110 < at(me)[1] < 125 and frame(me).evaluate("asked.filter((x) => x === 'seekTo').length") < 2, str((at(me), frame(me).evaluate('asked'))))
    act(ana, 'Stop it for everyone').click()
    poll(lambda: tiles(me).count() == 0, 8, me)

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
    check('while one is connected, a file is for that one', alone())
    me.locator('.to-all').click()
    check('to connect everyone asks first, since it plays', bob.locator('.stage-tile').count() == 0 and 'everyone gets your screen' in me.locator('.to-all').inner_text(), me.locator('.to-bar').inner_text())
    me.locator('.to-all').click()
    check('and then it plays for all', poll(lambda: bob.locator('.stage-tile video').count() == 1, 30, bob))
    act(me, 'Stop it for everyone').click()
    me.locator('input[type=file][accept^="video"]').set_input_files({**clip, 'buffer': b'not a film'})
    check('one the browser cannot play says so', poll(lambda: 'cannot play that file' in me.locator('#toasts').inner_text(), 10, me) and ana.locator('.stage-tile').count() == 0)


def offers(browser):
    """Who gets it at once, and who a line."""
    me, ana = two(browser)
    dan = person(browser, 'dan', new=True)
    eve = person(browser, 'eve', "let away = true; Object.defineProperty(Document.prototype, 'hidden', { get: () => away }); window.__look = () => { away = false; document.dispatchEvent(new Event('visibilitychange')) }")
    tab = page(me.context, 'moss')
    check('two more meet them, and a second tab', all(sees(x, 'moss') for x in (dan, eve)) and sees(tab, 'dan'))
    dan.evaluate("location.hash = '#/t/settings'")
    dan.locator('.watch-opens-chk').uncheck()
    start(me, VIDEO)
    check('it opens by itself for one', poll(lambda: at(ana)[0], 20, ana), str(ana.loads))
    check('whoever turned that off gets a line with a button', poll(lambda: offer(dan).count() == 1 and 'moss is watching YouTube' in offer(dan).inner_text(), 15, dan), dan.locator('.feed').first.inner_text()[-300:])
    check('and so do a tab nobody looks at, and another of the same person', poll(lambda: offer(eve).count() == 1, 15, eve) and poll(lambda: offer(tab).count() == 1, 15, tab), str((offer(eve).count(), offer(tab).count())))
    dan.wait_for_timeout(5000)
    check('where nothing is loaded before a press', not dan.loads and not eve.loads and not tab.loads, str((dan.loads, eve.loads, tab.loads)))
    eve.evaluate('__look()')
    check('looked at, the tab opens it', poll(lambda: at(eve)[0], 20, eve) and offer(eve).count() == 0, str((eve.loads, offer(eve).count())))
    for i in range(40):  # a feed longer than the window
        dan.fill('.composer textarea', f'line {i}')
        dan.press('.composer textarea', 'Enter')
    act(offer(dan), 'Watch along').click()
    check('pressed, it plays in step, and the line goes', together(me, dan, True, secs=20) and offer(dan).count() == 0, str((at(me), at(dan))))
    check('in view, however long the feed is', poll(lambda: in_sight(dan, 1), 5, dan), str(boxes(dan)))
    act(ana, 'Stop watching').click()
    ana.wait_for_timeout(9000)
    check('closed by hand it stays closed, with a button to come back', tiles(ana).count() == 0 and len(ana.loads) == 1 and act(ana, 'Watch along').is_visible(), str(ana.loads))
    dan.locator('.watch-opens-chk').check()
    act(dan, 'Stop watching').click()
    dan.reload()
    dan.wait_for_selector('.composer', timeout=30000)
    check('and over a reload too', poll(lambda: offer(dan).count() == 1, CONNECT, dan) and (dan.wait_for_timeout(3000) or len(dan.loads) == 1), str(dan.loads))
    act(me, 'Stop it for everyone').click()
    check('stopped, the line goes', poll(lambda: offer(dan).count() == 0 and offer(tab).count() == 0, 8, dan))
    start(me, 'https://youtu.be/kjihgfedcba')
    check('the next opens for somebody new to them too', poll(lambda: len(dan.loads) == 2 and at(dan)[0] and refs(dan) == ['kjihgfedcba'], 20, dan), str(dan.loads))
    check('all of it in the frames it is allowed', not tab.loads and all('youtube-nocookie' in u for x in (ana, dan, eve) for u in x.loads))
    act(me, 'Stop it for everyone').click()
    for x in (dan, eve):
        x.context.close()
    # One that is over before the card of it is ready.
    fay = person(browser, 'fay', service_workers='block')
    late, ready = [], []
    fay.context.route(re.compile(r'/assets/watch-[^/]*\.js$'), lambda r: r.continue_() if ready else late.append(r))
    sees(fay, 'moss')
    fay.wait_for_timeout(2000)
    fay.locator('.composer textarea').focus()
    start(me, VIDEO)
    opening = poll(lambda: late, 15, fay)
    act(me, 'Stop it for everyone').click()
    fay.wait_for_timeout(2000)
    ready.append(1)
    for r in late:
        r.continue_()
    fay.wait_for_timeout(3000)
    check('one that ended before its card was ready leaves no card, and the cursor where it was', bool(opening) and fay.locator('details.card[data-tool="watch"]').count() == 0 and fay.evaluate("document.activeElement?.matches('.composer textarea')"), str((bool(opening), fay.locator('details.card[data-tool="watch"]').count())))


def emotes(browser):
    """Emotes in the messages of a room, and the list that finds them."""
    me, ana = two(browser, 'delete HTMLIFrameElement.prototype.credentialless')
    ana.context.route('**/emote/556604/**', lambda r: r.fulfill(status=404))
    box = me.locator('.composer textarea')
    write = lambda text: (box.fill(text), box.press('Enter'))
    said = lambda pg, text: pg.locator('.msg .bubble').filter(has_text=text).last
    pics = lambda at: at.locator('.emote img').evaluate_all('(all) => all.map((i) => [i.title, new URL(i.src).host + new URL(i.src).pathname, i.naturalWidth])')
    first = 'well played KEKW KEKW, Clap :Clap: https://example.com/KEKW catJAM'
    write(first)
    want = [['KEKW', 'cdn.frankerfacez.com/emote/381875/1', 1], ['Clap', 'cdn.7tv.app/emote/01F6NE9AER000CKKT9BSDYGT0J/1x.webp', 1], ['catJAM', 'cdn.7tv.app/emote/01F6MQ33FG000FFJ97ZB8MWV52/1x.webp', 1]]
    for pg, whose in ((me, 'their writer'), (ana, 'the others')):
        check(f'the emotes in a message are pictures for {whose}, and words beside a comma, in an address or of a language stay', poll(lambda: said(pg, 'well played').count() and pics(said(pg, 'well played')) == want, 20, pg),
              str(said(pg, 'well played').count() and pics(said(pg, 'well played'))))
    at = said(ana, 'well played')
    check('copied or read out the message is what was written', at.text_content() == first and at.evaluate('(b) => { const r = document.createRange(), s = getSelection(); r.selectNodeContents(b); s.removeAllRanges(); s.addRange(r); return s.toString() }') == first, at.text_content())
    check('no list is asked for, only the pictures', ana.asked and all('//cdn.' in u for u in ana.asked), str(ana.asked))
    write('gone PogO here')
    check('one whose picture is gone is its word', poll(lambda: said(ana, 'gone').count() and said(ana, 'gone').locator('img').count() == 0, 15, ana) and said(ana, 'gone').inner_text() == 'gone PogO here', said(ana, 'gone').inner_text())
    write('many ' + 'KEKW ' * 60)
    check('a message has at most fifty', poll(lambda: said(ana, 'many').count() and said(ana, 'many').locator('img').count() == 50, 15, ana) and said(ana, 'many').text_content().count('KEKW') == 60, str(said(ana, 'many').locator('img').count()))

    # --- the list ---
    found = me.locator('.emote-list [role=option]')
    names = lambda: found.evaluate_all('(all) => all.map((x) => x.dataset.name)')
    typed = lambda text: (box.fill(''), box.press_sequentially(text))
    count = me.locator('.msg').count()
    typed('so :sad')
    check('a colon and the start of a name list the emotes with it', poll(lambda: names()[:1] == ['Sadge'] and 'peepoSad' in names(), 5, me), str(names()))
    lb = me.locator('.emote-list').bounding_box()
    check('over the message box', lb['y'] > 0 and lb['y'] + lb['height'] <= me.locator('.composer').bounding_box()['y'], str(lb))
    box.press('ArrowDown')
    second = names()[1]
    check('the keyboard goes through them, and a screen reader is told', found.nth(1).get_attribute('aria-selected') == 'true' and box.get_attribute('aria-activedescendant') == found.nth(1).get_attribute('id'))
    box.press('Enter')
    check('Enter takes the one marked and sends nothing', box.input_value() == f'so {second} ' and found.count() == 0 and me.locator('.msg').count() == count, repr(box.input_value()))
    box.press_sequentially('and :clap')
    found.filter(has_text='Clap').first.click()
    check('a press too, with its colons where a language has the word', box.input_value().endswith(' and peepoClap ') or box.input_value().endswith(' and :Clap: '), repr(box.input_value()))
    typed(':cla')
    box.press('Escape')
    box.press('Enter')
    check('put away with Escape, Enter sends what was typed', poll(lambda: said(me, ':cla').count() == 1, 5, me) and box.input_value() == '', repr(box.input_value()))
    for text in ('at 10:30', ':D', ':PP', 'https://ex', 'a:sad'):
        typed(text)
        check(f'{text!r} asks for none', found.count() == 0, str(names()))

    # --- those of a channel, and the switch ---
    box.fill('')
    write('before YooHoo')
    start(me, 'https://www.twitch.tv/some_channel')
    poll(lambda: len(me.chats) == 1 and any(x.startswith('JOIN') for x in me.chats[0].said), 10, me)
    me.chats[0].send('@id=m1;display-name=Zoe; :zoe!zoe@zoe.tmi.twitch.tv PRIVMSG #some_channel :hello YooHoo\r\n')
    poll(lambda: me.locator('.watch-chat-lines .emote img').count() == 1, 10, me)
    write('after YooHoo No :No: Lewd')
    check('the emotes of a channel whose chat is open are known too, a word of a language with its colons', poll(lambda: [x[0] for x in pics(said(me, 'after'))] == ['YooHoo', 'No'], 10, me) and said(me, 'before').locator('img').count() == 0,
          str(pics(said(me, 'after'))))
    act(me, 'Stop it for everyone').click()
    write('later YooHoo')
    check('and not once it is closed', poll(lambda: said(me, 'later').count() == 1, 5, me) and said(me, 'later').locator('img').count() == 0)
    me.evaluate("window.dispatchEvent(new CustomEvent('wt:chat-emotes', { detail: false }))")
    check('switched off, all are words again', me.locator('.msg img').count() == 0 and said(me, 'well played').inner_text() == first, said(me, 'well played').inner_text())
    typed(':sad')
    check('and none is offered', found.count() == 0)
    me.evaluate("window.dispatchEvent(new CustomEvent('wt:chat-emotes', { detail: true }))")
    check('and on again', poll(lambda: pics(said(me, 'well played')) == want, 5, me))


def chat(browser):
    """The chat of a live channel on Twitch, whose server is a stand-in."""
    me, ana = two(browser, 'delete HTMLIFrameElement.prototype.credentialless')
    lines = lambda pg: pg.locator('.watch-chat-lines p')
    text = lambda pg: pg.locator('.watch-chat-lines').inner_text()
    msg = lambda n, said, who='zoe', tags='': f'@id=m{n};display-name={who.title()};{tags} :{who}!{who}@{who}.tmi.twitch.tv PRIVMSG #some_channel :{said}\r\n'
    start(me, 'https://www.twitch.tv/some_channel')
    check('the chat of the channel is read without an account', poll(lambda: len(me.chats) == 1 and any(x.startswith('NICK justinfan') for x in me.chats[0].said) and 'JOIN #some_channel' in me.chats[0].said and not any('PASS' in x for x in me.chats[0].said), 15, me), str([c.said for c in me.chats]))
    say = lambda *all_: me.chats[-1].send(''.join(all_))
    say(msg(1, 'hello Kappa see https://example.com/a', tags='color=#0000FF;emotes=25:6-10'), msg(2, '<img src=x onerror=alert(1)>', 'yan'), msg(3, 'rude', 'xis'))
    check('what people write shows under the player', poll(lambda: lines(me).count() == 3, 10, me) and 'Zoe: hello  see https://example.com/a' in text(me), text(me))
    pic = lines(me).first.locator('img')
    check('an emote as its picture, by its name', pic.get_attribute('alt') == 'Kappa' and pic.get_attribute('src').startswith('https://static-cdn.jtvnw.net/emoticons/v2/25/') and poll(lambda: pic.evaluate('(i) => i.naturalWidth === 1'), 10, me))
    check('markup as text', '<img src=x onerror=alert(1)>' in text(me) and lines(me).nth(1).locator('img').count() == 0)
    say(msg(4, 'one YooHoo RainTime and Lewd, Lost YooHoo, FeelsGood', 'uma'), msg(5, 'RainTime alone', 'uma'))
    uma = lambda n: me.locator(f'.watch-chat-lines p[data-id="m{n}"]')
    pics = lambda n: uma(n).locator('img').evaluate_all('(all) => all.map((i) => [i.alt, new URL(i.src).host + new URL(i.src).pathname, i.naturalWidth])')
    want = [['YooHoo', 'cdn.7tv.app/emote/01B/1x.webp', 1], ['RainTime', 'cdn.7tv.app/emote/01A/1x.webp', 1], ['FeelsGood', 'cdn.betterttv.net/emote/b1/1x.webp', 1]]
    check('emotes of 7TV, BetterTTV and FrankerFaceZ too, the channel\'s own first', poll(lambda: uma(4).count() == 1 and pics(4) == want, 10, me), str((uma(4).count() and pics(4), me.asked)))
    check('one that goes over another lies on it, and alone it stands in the line', uma(4).locator('.emote').first.locator('img').count() == 2 and pics(5) == [want[1]] and abs(uma(4).locator('img').nth(0).bounding_box()['x'] - uma(4).locator('img').nth(1).bounding_box()['x']) < 20, str([b.bounding_box() for b in uma(4).locator('img').all()]))
    check('one whose picture is gone, a sexual one and a word beside a comma stay words', 'and Lewd, Lost YooHoo,' in uma(4).inner_text(), repr(uma(4).inner_text()))
    me.evaluate("window.dispatchEvent(new CustomEvent('wt:chat-emotes', { detail: false }))")
    check('switched off, they are words again and those of Twitch stay', poll(lambda: uma(4).locator('img').count() == 0, 5, me) and 'YooHoo RainTime' in uma(4).inner_text() and pic.count() == 1, uma(4).inner_text())
    lists = len([u for u in me.asked if '//cdn.' not in u])
    me.evaluate("window.dispatchEvent(new CustomEvent('wt:chat-emotes', { detail: true }))")
    check('and on again without asking anew', poll(lambda: uma(4).locator('img').count() == 3, 5, me) and lists == 6 and len([u for u in me.asked if '//cdn.' not in u]) == 6, str(lists))
    say(*(f'@target-msg-id=m{n} :tmi.twitch.tv CLEARMSG #some_channel :x\r\n' for n in (4, 5)))
    lines(me).first.locator('a').click()
    check('a link in it asks before it opens', poll(lambda: me.locator('.modal, dialog[open]').count() == 1, 5, me) and 'example.com' in me.locator('.modal, dialog[open]').first.inner_text())
    me.keyboard.press('Escape')
    say('@target-msg-id=m2 :tmi.twitch.tv CLEARMSG #some_channel :x\r\n', ':tmi.twitch.tv CLEARCHAT #some_channel :xis\r\n', 'PING :tmi.twitch.tv\r\n')
    check('what a moderator takes out goes here too', poll(lambda: lines(me).count() == 1, 5, me), text(me))
    check('and the server gets its sign of life', poll(lambda: 'PONG :tmi.twitch.tv' in me.chats[0].said, 5, me), str(me.chats[0].said))
    say(*(msg(100 + i, f'line {i}') for i in range(400)))
    box = me.locator('.watch-chat-lines')
    left = lambda: box.evaluate('(l) => l.scrollHeight - l.scrollTop - l.clientHeight')
    check('a busy channel keeps its last lines, the newest in sight', poll(lambda: 'line 399' in text(me), 10, me) and lines(me).count() == 150 and left() < 2, str((lines(me).count(), left())))
    box.evaluate('(l) => { l.scrollTop = 100 }')
    me.wait_for_timeout(300)
    say(msg(900, 'while reading'))
    more = me.locator('.watch-chat button', has_text='Newest messages')
    check('while somebody reads further up it stands still', poll(lambda: more.is_visible(), 5, me) and box.evaluate('(l) => l.scrollTop') == 100 and 'while reading' not in text(me))
    more.click()
    check('until they go back to the end', poll(lambda: 'while reading' in text(me) and left() < 2 and not more.is_visible(), 5, me), str(left()))
    me.chats[0].close()
    check('a lost connection is told and made again', poll(lambda: 'cannot be reached' in me.locator('.watch-chat-state').inner_text(), 5, me) and poll(lambda: len(me.chats) == 2, 10, me) and poll(lambda: me.locator('.watch-chat-state').inner_text() == '', 5, me), me.locator('.watch-chat-state').inner_text())
    me.locator('.watch-talk').click()
    check('hidden, it is gone and the player stays', me.locator('.watch-chat').count() == 0 and me.locator('iframe.watch-frame').count() == 1 and len(me.loads) == 1, str(me.loads))
    act(me, 'Stop it for everyone').click()
    start(me, 'https://www.twitch.tv/other_channel')
    me.wait_for_timeout(2000)
    check('and stays off for the next one', len(me.chats) == 2 and me.locator('.watch-talk[aria-pressed="false"]').is_visible(), str(len(me.chats)))
    poll(lambda: offer(ana).count() == 1, 15, ana)
    act(offer(ana), 'Watch along').click()
    check('where the player cannot be shown the chat can', poll(lambda: len(ana.chats) == 1 and ana.locator('.watch-chat').count() == 1, 15, ana) and not ana.loads)
    act(ana, 'Stop watching').click()
    check('and it ends with its tile', poll(lambda: ana.locator('.watch-chat').count() == 0, 5, ana))
    act(me, 'Stop it for everyone').click()
    start(me, 'https://kick.com/some-channel')
    talk = me.locator('.watch-talk')
    check('the chat of Kick is off as the last one was', poll(lambda: talk.get_attribute('aria-pressed') == 'false', 10, me) and me.locator('.watch-chat').count() == 0)
    talk.click()
    kick = me.locator('iframe.watch-chat')
    check('and with a press its own page is beside the player, kept apart', poll(lambda: any('kick.com/popout/some-channel/chat' in u for u in me.loads), 10, me) and kick.evaluate("(f) => f.credentialless && f.sandbox.contains('allow-scripts') && !f.sandbox.contains('allow-top-navigation') && !f.sandbox.contains('allow-top-navigation-by-user-activation')") and kick.bounding_box()['height'] >= 250 and len(me.chats) == 2, str((me.loads, kick.bounding_box())))
    talk.click()
    check('and goes with another', kick.count() == 0)
    poll(lambda: offer(ana).count() == 1, 15, ana)
    act(offer(ana), 'Watch along').click()
    check('where it cannot be framed it is a link', poll(lambda: ana.locator('a[href="https://kick.com/popout/some-channel/chat"]').count() == 1, 10, ana) and ana.locator('.watch-chat').count() == 0 and not ana.loads)
    act(me, 'Stop it for everyone').click()
    # A streamer who loads the page again and starts their channel anew.
    n = len(me.loads)
    start(ana, 'https://www.twitch.tv/third_channel')
    poll(lambda: len(me.loads) == n + 1, 20, me)
    ana.goto('about:blank')
    check('whoever left leaves it going', poll(lambda: 'left. It goes on here' in status(me), 60, me) and refs(me) == ['third_channel'], status(me))
    ana.goto(f'{BASE}/#/join/{code}')
    check('back with it, theirs is followed again as it stands', poll(lambda: 'Started by ana' in status(me), 40, me) and len(me.loads) == n + 1 and offer(me).count() == 0, str((me.loads, status(me))))
    ana.context.close()
    poll(lambda: 'left. It goes on here' in status(me), 60, me)
    cid = person(browser, 'cid')
    sees(cid, 'moss')
    start(cid, 'https://www.twitch.tv/third_channel')
    check('started by somebody else, it takes the place of the old one by itself', poll(lambda: len(me.loads) == n + 2 and 'Started by cid' in status(me), 20, me) and refs(me) == ['third_channel'] and offer(me).count() == 0, str((me.loads, status(me))))


def fit(browser):
    """What is watched takes the stage, whole and as large as there is room for."""
    me, ana = two(browser)
    me.locator('.topbar button.roster-toggle').click() # the list of people would lie over a narrow page
    me.set_viewport_size({'width': 1919, 'height': 910})
    box = lambda sel, n=0: me.locator(sel).nth(n).bounding_box()
    expanded = lambda pg: pg.evaluate("document.documentElement.classList.contains('stage-max')")
    inner = lambda site: next((f.evaluate('[innerWidth, innerHeight]') for f in me.frames if site in f.url), None)
    start(me, 'https://www.twitch.tv/some_channel')
    check('one alone takes the window, as a shared screen does', poll(lambda: expanded(me) and in_sight(me, 1) and box('.watch-screen')['height'] > 760, 10, me), str((boxes(me), box('.tiles-region'))))
    now, side, feed = box('.watch-screen'), box('.stage-side'), box('.feed')
    check('with its chat beside it, over the messages', side['x'] >= now['x'] + now['width'] - 1 and abs(side['x'] - feed['x']) < 2 and side['y'] + side['height'] <= feed['y'] + 1 and side['height'] > 300 and feed['height'] > 200, str((now, side, feed)))
    check('and nothing twice: no layouts for one, and no screen to add', not me.locator('.stage-layouts').is_visible() and not me.locator('.stage-share').is_visible() and not me.locator('.watch-larger').is_visible())
    act(me, 'Hide chat').click()
    check('with the messages away the chat of the channel has the column', poll(lambda: not me.locator('.feed').is_visible() and box('.stage-side')['height'] > 800, 5, me) and box('.watch-screen')['width'] == now['width'], str(box('.stage-side')))
    act(me, 'Show chat').click()
    me.locator('.watch-talk').click()
    check('with that away, the messages have it', poll(lambda: not me.locator('.stage-side').is_visible() and box('.feed')['height'] > 700, 5, me), str(box('.feed')))
    me.locator('.watch-talk').click()
    me.fill('.composer textarea', 'a\nb\nc')
    me.wait_for_timeout(300)
    check('a line more in the message box does not move it', box('.watch-screen') == now, str(box('.watch-screen')))
    me.fill('.composer textarea', '')
    me.set_viewport_size({'width': 1400, 'height': 640})
    check('a smaller window makes it smaller', poll(lambda: in_sight(me, 1) and box('.watch-screen')['height'] < now['height'] - 100, 5, me), str((boxes(me), box('.tiles-region'))))
    act(me, 'Shrink').click()
    check('shrunk, it is whole above the messages', poll(lambda: not expanded(me) and in_sight(me, 1) and box('.feed')['y'] >= boxes(me)[0]['bottom'] - 1 and box('.feed')['height'] > 150, 5, me), str((boxes(me), box('.feed'))))
    act(me, 'Collapse').click()
    check('put away, its chat goes too and the messages have the window', poll(lambda: not me.locator('.stage-side').is_visible() and box('.feed')['height'] > 450, 5, me), str(box('.feed')))
    act(me, 'Collapse').click()
    start(me, 'https://kick.com/some-channel')
    check('left so, the next one does not take the window', poll(lambda: in_sight(me, 2), 8, me) and not expanded(me), str(boxes(me)))
    small = boxes(me)[1]
    check('in a small picture the page of Kick is as large as its sound control needs', small['width'] < 640 and poll(lambda: inner('player.kick.com')[0] >= 800 and inner('player.kick.com')[1] >= 449, 5, me), str((small, inner('player.kick.com'))))
    for what in ('Solo', 'Collapse'):
        act(me, what).click()
        me.wait_for_timeout(400)
        check(f'and stays so where it is not seen ({what})', not me.locator('.watch-tile').nth(1).locator('.watch-name').is_visible() and inner('player.kick.com')[0] >= 800 and me.evaluate('document.documentElement.scrollWidth <= innerWidth'), str(inner('player.kick.com')))
    start(ana, 'https://www.twitch.tv/their_channel')
    check('one that somebody else adds leaves a stage that was put away as it is', poll(lambda: len(me.loads) == 3, 15, me) and not me.locator('.watch-name').first.is_visible() and me.locator('.stage-count').inner_text() == '3 sources', str(me.loads))
    act(ana.locator('.watch-tile').nth(2), 'Stop it for everyone').click()
    poll(lambda: me.locator('.watch-tile').count() == 2, 8, me)
    me.loads.pop(), ana.loads.pop()
    act(me, 'Collapse').click()
    act(me, 'Grid').click()
    act(me, 'Expand').click()
    me.set_viewport_size({'width': 1919, 'height': 1000})
    for n in (2, 3, 4):
        start(me, f'https://www.youtube.com/watch?v=abcdefghij{n}')
        check(f'{n + 1} at once are all in sight', poll(lambda: in_sight(me, n + 1), 8, me), str((boxes(me), box('.tiles-region'))))
    check('none of it was loaded anew', len(me.loads) == 5 and poll(lambda: len(ana.loads) == 5, 15, ana), str((me.loads, ana.loads)))
    act(me, 'Load the player again').click()
    check('a player that died is loaded again, alone', poll(lambda: sum('channel=some_channel' in u for u in me.loads) == 2, 5, me) and len(me.loads) == 6 and len(refs(me)) == 5, str(me.loads))
    # Between the old frame and the new one there is none.
    of_second = lambda js: next((f.evaluate(f"typeof on === 'undefined' ? null : {js}") for f in me.frames if 'abcdefghij2' in f.url), None)
    there = lambda: of_second('now()') or -99
    # Until it plays, the page takes it to be where it was told to start.
    check('a video plays before it is skipped', poll(lambda: of_second('on'), 10, me))
    of_second('set(true, 500)')
    me.wait_for_timeout(1000)
    me.locator('.watch-tile').nth(2).locator('button[title="Load the player again"]').click()
    check('and a video goes on where it was', poll(lambda: 495 < there() < 520, 10, me), str(there()))
    # A screen that somebody shares is the large one, and the players are the wall again after it.
    clip = {'name': 'clip.webm', 'mimeType': 'video/webm', 'buffer': base64.b64decode(ana.evaluate(CLIP))}
    open_tool(ana)
    ana.locator('input[type=file][accept^="video"]').set_input_files(clip)
    spot = me.locator('.stage-tile.kind-screen.spot')
    check('a screen shared meanwhile is the large one, beside them', poll(lambda: spot.count() == 1 and spot.bounding_box()['width'] > 3 * boxes(me)[0]['width'], 30, me) and me.locator('.watch-tile').count() == 5, str(boxes(me)))
    check('and after it they are as they were', poll(lambda: me.locator('.stage-tile.kind-screen').count() == 0 and in_sight(me, 5), 20, me) and len(me.loads) == 7, str((boxes(me), len(me.loads))))
    me.set_viewport_size({'width': 390, 'height': 800})
    me.locator('.tiles-head .stage-expand').click()
    check('on a phone each has the width of it', poll(lambda: not expanded(me) and boxes(me)[0]['width'] > 300 and me.evaluate('document.documentElement.scrollWidth <= innerWidth'), 5, me), str(boxes(me)))
    for _ in range(5):
        act(me, 'Stop it for everyone').click()
    check('with the last one closed the stage is gone', poll(lambda: not me.locator('.tiles-region').is_visible() and not me.locator('.stage-side').is_visible() and not expanded(me), 5, me))
    check('for the others too', poll(lambda: ana.locator('.watch-tile iframe').count() == 0 and not expanded(ana), 10, ana))


def back(browser):
    """What a page played is there again when it comes back, in the same room and in one tab."""
    me, ana = two(browser)
    start(me, f'{VIDEO} https://kick.com/some-channel', everyone=True)
    poll(lambda: at(me)[0] and len(refs(ana)) == 2, 20, me)
    by_hand(me, True, 400)
    me.wait_for_timeout(14000)
    second = page(me.context, 'moss')
    second.wait_for_timeout(5000)
    check('another tab does not play the same again', tiles(second).count() == 0)
    second.close()
    me.loads.clear()
    had = len(ana.loads)
    me.reload()
    me.wait_for_selector('.composer', timeout=30000)
    check('loaded again, the page plays what it did, from about there', poll(lambda: refs(me) == ['abcdefghijk', 'some-channel'] and at(me)[0] and 395 < at(me)[1] < 450, 30, me), str((refs(me), at(me))))
    check('still for everyone', 'Everyone can pause and skip' in status(me), status(me))
    check('and the others have each once', poll(lambda: sorted(refs(ana)) == ['abcdefghijk', 'some-channel'] and 'left' not in status(ana) and status(ana).count('moss') == 2, 60, ana) and len(ana.loads) == had and offer(ana).count() == 0, str((refs(ana), status(ana), ana.loads)))
    act(me.locator('.watch-tile').nth(1), 'Stop it for everyone').click()
    me.wait_for_timeout(2500)
    me.reload()
    me.wait_for_selector('.composer', timeout=30000)
    check('what was closed by hand stays closed', poll(lambda: refs(me) == ['abcdefghijk'], 30, me) and (me.wait_for_timeout(3000) or refs(me) == ['abcdefghijk']), str(refs(me)))
    me.wait_for_timeout(2000)
    me.goto('about:blank')
    me.goto(f'{BASE}/#/join/e2{"".join(random.choice("23456789") for _ in range(8))}')
    me.wait_for_selector('.composer', timeout=30000)
    me.wait_for_timeout(8000)
    check('nobody of another room is shown it', tiles(me).count() == 0, str(refs(me)))


PARTS = {'step': step, 'several': several, 'steer': steer, 'rest': rest, 'offers': offers, 'chat': chat, 'emotes': emotes, 'fit': fit, 'back': back}
with sync_playwright() as p:
    for part in sys.argv[1:] or PARTS:
        # Each has a browser of its own, so that any of them can run alone.
        browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'])
        try:
            PARTS[part](browser)
        except Exception:
            # Only what is reported can be read of a CI run, and the other parts go on.
            check(f'{part}: runs to its end', False, traceback.format_exc()[-1500:])
        browser.close()
    check('no script error on any page', not errors, str(errors)[:300])
report('watch')
