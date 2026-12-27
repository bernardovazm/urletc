"""E2E: replayable history between two real browser contexts.

Separate from e2e-console.py because it needs a second browser context and real
rendezvous over the relays, which costs tens of seconds; the main suite stays a
single fast page. The scenario it drives end to end:

  A opens a code room and says three things, then reloads, so what is replayed can
  only have come back out of the encrypted store. An in-memory outbox still holding
  the text would deliver it live, which makes a dead replay read as a working one, and
  the reload is what removes that confound.
  B then joins the same code from a #/join link, like someone handed the link.

Asserted, in order: the store survives the reload; B is replayed nothing by default (a
forwarded code must not replay a room's past on its own); A is asked, by name and
count; the grant delivers the real message text to B; and the grant was per-person,
so a later joiner C still gets nothing.
"""
import os
import sys
import time
from playwright.sync_api import sync_playwright

BASE = os.environ.get('E2E_BASE', 'http://localhost:5199')
# Unique per run for the same reason the console suite randomises its code: a fixed
# literal lets a concurrent run, or a stray tab on the same network, join the room
# under test.
CODE = 'hist' + os.urandom(3).hex()
MSGS = ['alpha replay one', 'bravo replay two', 'charlie replay three']
HANDSHAKE_TIMEOUT = 120  # seconds; third-party relays are slow before they are wrong
passed, failed = [], []


def check(name, cond, extra=''):
    (passed if cond else failed).append(f'{name}{": " + extra if extra and not cond else ""}')
    print(('PASS' if cond else 'FAIL'), name, extra if not cond else '', flush=True)


def wait_for(fn, timeout, step=1.0):
    """Poll until fn() is truthy. Returns the value (or the last falsy one)."""
    deadline = time.time() + timeout
    val = None
    while time.time() < deadline:
        val = fn()
        if val:
            return val
        time.sleep(step)
    return val


def join(browser, label):
    ctx = browser.new_context()
    pg = ctx.new_page()
    pg.goto(f'{BASE}/#/join/{CODE}')
    pg.wait_for_selector('.composer', timeout=30000)
    print(f'  [{label}] mounted on {CODE}', flush=True)
    return pg


def feed(pg):
    return pg.locator('.feed').inner_text()


def handshaked(pg):
    return 'Secure channel established' in feed(pg)


def open_connect(pg):
    pg.locator('.topbar button[data-tool="connect"]').click()
    pg.wait_for_selector('.modal .group-label:has-text("Earlier messages")', timeout=10000)
    return pg.locator('.modal')


def close_connect(pg):
    pg.keyboard.press('Escape')
    time.sleep(0.4)
    if pg.locator('.modal').count():
        pg.locator('.modal button', has_text='Close').first.click()
        time.sleep(0.4)


def replay_card(pg):
    return pg.locator('.card', has_text='Earlier messages')


def feed_history_cards(pg):
    """History cards in the feed only. Scoped past `.modal`, whose Earlier messages
    section is a different control and must not stand in for a card that is gone."""
    return pg.locator('.feed .card', has_text='Earlier messages')


def read_card(pg):
    """Expand the replay card and read the message bodies inside it.

    The card is a collapsed <details>, so its summary renders "Earlier messages (3)"
    whether or not a single message made it inside. Assert the bubble text of the
    expanded card, never the closed summary, which reads identically on an empty card.
    """
    card = replay_card(pg)
    if not card.count():
        return ''
    card.first.locator('summary').click()
    pg.wait_for_timeout(300)
    return '\n'.join(card.first.locator('.bubble').all_inner_texts())


with sync_playwright() as p:
    browser = p.chromium.launch(args=['--no-sandbox'])
    # try/finally, not a bare close at the end: an assertion that raises would otherwise
    # leave a headless browser alive and still joined to the room. Those survivors are
    # discoverable peers, and they make later runs of either suite fail in ways that look
    # like product bugs (a message that should queue gets delivered to a ghost instead).
    try:

        # --- A: hold a room, say things, then reload so only the store can answer ---
        A = join(browser, 'A')
        time.sleep(3)
        for m in MSGS:
            A.locator('.composer textarea').fill(m)
            A.locator('.composer textarea').press('Enter')
            time.sleep(0.5)
        time.sleep(2)
        A.reload()
        A.wait_for_selector('.composer', timeout=30000)
        time.sleep(4)

        check('A rejoins its own code after a reload', f'/join/{CODE}' in A.evaluate('location.hash'),
              A.evaluate('location.hash'))

        modal = open_connect(A)
        boxes = modal.evaluate("el => [...el.querySelectorAll('label.row.small input[type=checkbox]')].map(c => c.checked)")
        labels = [t.strip() for t in modal.locator('label.row.small').all_inner_texts()]
        by_label = dict(zip(labels, boxes))
        code_label = next((l for l in labels if 'join by code' in l), '')
        ask_label = next((l for l in labels if 'Ask for earlier messages' in l), '')
        check('sharing into code rooms is off by default', by_label.get(code_label) is False, str(by_label))
        check('asking for earlier messages is on by default', by_label.get(ask_label) is True, str(by_label))

        note = ' '.join(modal.locator('.muted.small').all_inner_texts())
        check('A kept the messages on this device across a reload', 'kept on this device' in note, note[:160])
        modal.locator('button', has_text='Show what is stored').click()
        time.sleep(1)
        stored = read_card(A)
        check('the store reads back the real message text', all(m in stored for m in MSGS), repr(stored[:200]))
        close_connect(A)

        # --- B: joins the link afterwards ---
        B = join(browser, 'B')
        check('B reaches A over the relays', bool(wait_for(lambda: handshaked(B), HANDSHAKE_TIMEOUT)),
              f'no handshake in {HANDSHAKE_TIMEOUT}s (relays down?)')

        # Default is off, and it has to stay off without a human in the loop: a six
        # character code travels to whoever it is forwarded to, so silence is the correct
        # answer here.
        time.sleep(8)
        check('B is replayed nothing while sharing is off', replay_card(B).count() == 0,
              feed(B)[:200])

        # ...but A is asked, in the feed, at the moment it matters. A setting reachable
        # only inside a modal nobody has a reason to open is a setting nobody finds.
        prompt = wait_for(lambda: A.locator('.sys', has_text='asked for the').count() and A.locator('.sys', has_text='asked for the').first, 30)
        check('A is asked to share, in the feed, when someone joins', bool(prompt),
              feed(A)[-300:])
        if prompt:
            txt = prompt.inner_text()
            check('the prompt names the peer and counts the messages', 'joined and asked for the' in txt and str(len(MSGS)) in txt, txt[:160])
            check('the prompt offers per-person, always, and refuse', 
                  all(prompt.locator('button', has_text=t).count() == 1 for t in ('Send them', 'Always in code rooms', 'No')),
                  txt[:160])
            prompt.locator('button', has_text='Send them').click()

        arrived = wait_for(lambda: replay_card(B).count() > 0, 40)
        check('B receives the replay after the grant', bool(arrived), feed(B)[:300])
        check('the replay is labelled as replayed, not as live chat',
              'replayed from' in (replay_card(B).first.inner_text() if arrived else ''), feed(B)[:200])
        got = read_card(B) if arrived else ''
        check('the replay carries every earlier message, verbatim', all(m in got for m in MSGS) if got else False,
              repr(got[:250]))
        check('the replay does not render as live chat bubbles in the feed',
              not any(m in feed(B).split('Earlier messages')[0] for m in MSGS), feed(B)[:200])
        check('A reports what it sent', 'earlier messages to' in feed(A), feed(A)[-200:])

        # The grant was for one person. It must not have flipped the room's default, or the
        # privacy property that made it default-off is gone the first time anyone says yes.
        modal = open_connect(A)
        boxes = modal.evaluate("el => [...el.querySelectorAll('label.row.small input[type=checkbox]')].map(c => c.checked)")
        labels = [t.strip() for t in modal.locator('label.row.small').all_inner_texts()]
        check('a per-person grant does not flip the room default', dict(zip(labels, boxes)).get(code_label) is False,
              str(dict(zip(labels, boxes))))
        close_connect(A)

        C = join(browser, 'C')
        if not wait_for(lambda: handshaked(C), HANDSHAKE_TIMEOUT):
            check('a later joiner is still replayed nothing', False, 'C never handshaked')
        else:
            time.sleep(10)
            check('a later joiner is still replayed nothing', replay_card(C).count() == 0, feed(C)[:200])

            # Saying "always" has to reach back to the peer already waiting. A peer asks
            # exactly once, at handshake, so without a deferred answer this switch could
            # only ever help a future joiner while the person in front of you keeps
            # seeing nothing.
            # C may have met B alone so far: a first connection that fails is made anew after 23 s.
            wait_for(lambda: feed(A).count('Secure channel established') >= 2, HANDSHAKE_TIMEOUT)
            p2 = wait_for(lambda: A.locator('.sys', has_text='asked for the').count() and A.locator('.sys', has_text='asked for the').first, 30)
            check('A is asked again for the new joiner', bool(p2), feed(A)[-250:])
            if p2:
                p2.locator('button', has_text='Always in code rooms').click()
                arrived = wait_for(lambda: replay_card(C).count() > 0, 40)
                check('turning sharing on answers the peer already waiting', bool(arrived), feed(C)[-250:])
                got_c = read_card(C) if arrived else ''
                check('that late answer carries the real messages too', all(m in got_c for m in MSGS) if got_c else False,
                      repr(got_c[:250]))
                check('the answered question is retired from the feed',
                      A.locator('.sys', has_text='asked for the').count() == 0,
                      feed(A)[-200:])
                modal = open_connect(A)
                boxes = modal.evaluate("el => [...el.querySelectorAll('label.row.small input[type=checkbox]')].map(c => c.checked)")
                labels = [t.strip() for t in modal.locator('label.row.small').all_inner_texts()]
                check('"always" is the same switch the modal shows', dict(zip(labels, boxes)).get(code_label) is True,
                      str(dict(zip(labels, boxes))))
                close_connect(A)

        # --- a code room is answered with that room's history alone ---
        # "Always in code rooms" is on by now, so a joiner of another room is answered
        # without a question. It used to get every stored record, from every room and from
        # this person's own devices; the room it joins has had nothing said in it.
        CODE2 = 'hist' + os.urandom(3).hex()
        A.evaluate(f"location.hash = '#/join/{CODE2}'")
        wait_for(lambda: f'/join/{CODE2}' in A.evaluate('location.hash'), 15, step=0.5)
        time.sleep(3)
        D_ctx = browser.new_context()
        D = D_ctx.new_page()
        D.goto(f'{BASE}/#/join/{CODE2}')
        D.wait_for_selector('.composer', timeout=30000)
        a_name = A.locator('.sidebar input[aria-label="This device name"]').input_value()
        if not wait_for(lambda: handshaked(D), HANDSHAKE_TIMEOUT):
            check('a joiner of another room is replayed nothing from this one', False, 'D never handshaked')
        else:
            # Same machine, so D can meet A on nearby first, which carries no history, and the
            # feed announces A once however many rooms it meets A in. Wait for A connected in
            # D's code-room roster, then for an answer that would follow it.
            code_peer = ("n => { const g = [...document.querySelectorAll('.sidebar .pgroup')]"
                         ".find(x => x.querySelector('summary').textContent.startsWith('Code '));"
                         " return !!g && [...g.querySelectorAll('.peer')].some(r => r.textContent.includes(n)"
                         " && r.querySelector('.dot').getAttribute('aria-label') === 'connected') }")
            wait_for(lambda: D.evaluate(code_peer, a_name), 60)
            time.sleep(10)
            check('a joiner of another room is replayed nothing from this one', replay_card(D).count() == 0
                  and not any(m in feed(D) for m in MSGS), feed(D)[:200])
        D_ctx.close()

        # --- deleting the store retracts what it put on screen ---
        # Last, because it empties the store the replay checks above depend on. A holds two
        # cards by now (one restored on load, one from "Show what is stored"), so this also
        # covers deleting every card and not just the newest.
        before = feed_history_cards(A).count()
        check('A has stored history rendered in the feed before the delete', before > 0, str(before))
        A.on('dialog', lambda d: d.accept())
        modal = open_connect(A)
        modal.locator('button', has_text='Delete stored history').click()
        wait_for(lambda: feed_history_cards(A).count() == 0, 10, step=0.25)
        check('confirming the delete removes every Earlier messages card from the feed',
              feed_history_cards(A).count() == 0, feed(A)[:300])
        close_connect(A)

        A.reload()
        A.wait_for_selector('.composer', timeout=30000)
        time.sleep(4)
        check('the deleted history stays gone after a reload', feed_history_cards(A).count() == 0,
              feed(A)[:300])

    finally:
        browser.close()

print(f'\n=== history: {len(passed)} passed, {len(failed)} failed ===')
for f_ in failed:
    print('FAILED:', f_)
    # Job logs need a signed-in account to read, while annotations are public through the
    # check-runs API, so on Actions each failure is also raised as one.
    if os.environ.get('GITHUB_ACTIONS'):
        print('::error title=e2e-history check failed::' + f_.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A'))
sys.exit(1 if failed else 0)
