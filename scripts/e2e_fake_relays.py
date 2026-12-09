"""Fake Nostr relays for the room log browser tests, hooked into Playwright with
context.route_web_socket, so no frame reaches a real relay.

NIP-01 subset: EVENT -> OK, REQ -> stored events matching ids/authors/kinds/#<tag>/since/
until/limit (newest first) then EOSE, and the subscription stays open for live events;
CLOSE. NIP-09: a kind 5 removes the events it names when the pubkey matches. Ephemeral
kinds (20000-29999) are broadcast and never stored, which is enough for Trystero's
signaling on a faked log relay that is also a signaling relay (purplerelay.com, in
NOSTR_RELAYS of src/p2p/session.ts).

One instance can be attached to several contexts: their sockets share the stores, so two
browser contexts are two devices on the same relays. Per relay, the sets below make it
misbehave the ways real ones were seen to:
  refuse  every EVENT gets OK false        down     every new socket is closed at once
  closed  REQ ends in CLOSED, not EOSE     stall    REQ gets events but no EOSE
  silent  EVENT gets no OK at all          dupes    every stored event is sent twice
  shuffle a REQ's events in random order   cap      the most events one REQ returns
"""
import io
import json
import os
import random
import re


def log_relay_urls():
    """LOG_RELAYS, parsed from src/p2p/log-core.mjs so the tests follow the list."""
    src = io.open(os.path.join(os.path.dirname(__file__), '..', 'src', 'p2p', 'log-core.mjs'), encoding='utf-8').read()
    decl = re.search(r'export const LOG_RELAYS = \[(.*?)\]', src, re.S)
    assert decl, 'could not find LOG_RELAYS in src/p2p/log-core.mjs'
    urls = re.findall(r"'(wss://[^']+)'", decl.group(1))
    assert len(urls) >= 3, f'parsed only {urls}'
    return urls


def _matches(f, ev):
    if not isinstance(f, dict):
        return False
    if 'ids' in f and ev.get('id') not in f['ids']:
        return False
    if 'authors' in f and ev.get('pubkey') not in f['authors']:
        return False
    if 'kinds' in f and ev.get('kind') not in f['kinds']:
        return False
    if 'since' in f and ev.get('created_at', 0) < f['since']:
        return False
    if 'until' in f and ev.get('created_at', 0) > f['until']:
        return False
    for k, vals in f.items():
        if k.startswith('#') and isinstance(vals, list):
            if not any(isinstance(t, list) and len(t) > 1 and t[0] == k[1:] and t[1] in vals for t in ev.get('tags', [])):
                return False
    return True


class FakeLogRelays:
    def __init__(self, urls=None):
        self.urls = [u.rstrip('/') for u in (urls or log_relay_urls())]
        self.store = {u: [] for u in self.urls}
        self.refuse, self.down, self.closed, self.stall, self.silent, self.dupes, self.shuffle = (set() for _ in range(7))
        self.cap = {}
        self.conns = {u: [] for u in self.urls}
        # Every socket opened, (label, url), and every frame a page sent, (label, url, text);
        # the label is the one given to attach(), so each context's traffic can be told apart.
        self.opened = []
        self.frames = []
        hosts = '|'.join(re.escape(u[len('wss://'):]) for u in self.urls)
        self.pattern = re.compile(rf'^wss://({hosts})/?$')

    def attach(self, context, label=''):
        context.route_web_socket(self.pattern, lambda ws: self._handle(ws, label))

    def _handle(self, ws, label):
        url = ws.url.rstrip('/')
        self.opened.append((label, url))
        if url in self.down:
            ws.close()
            return
        conn = {'ws': ws, 'subs': {}, 'label': label}
        self.conns[url].append(conn)
        ws.on_message(lambda m: self._on_message(url, conn, m, label))
        ws.on_close(lambda *_: conn in self.conns[url] and self.conns[url].remove(conn))

    def open_sockets(self, label):
        """Sockets of one attach() label still open, on every relay."""
        return sum(1 for u in self.urls for c in self.conns[u] if c['label'] == label)

    def _send(self, conn, msg):
        try:
            conn['ws'].send(json.dumps(msg))
        except Exception:
            pass  # the page side closed meanwhile

    def _store(self, url, ev):
        """Relay semantics for one EVENT: NIP-09 by the same pubkey, ephemeral not kept."""
        if ev.get('kind') == 5:
            ids = {t[1] for t in ev.get('tags', []) if isinstance(t, list) and len(t) > 1 and t[0] == 'e'}
            self.store[url] = [e for e in self.store[url] if not (e['id'] in ids and e['pubkey'] == ev.get('pubkey'))]
        ephemeral = 20000 <= int(ev.get('kind', 0)) < 30000
        if not ephemeral and not any(e['id'] == ev.get('id') for e in self.store[url]):
            self.store[url].append(ev)
        for c in list(self.conns[url]):
            for sub, f in list(c['subs'].items()):
                if _matches(f, ev):
                    self._send(c, ['EVENT', sub, ev])

    def publish(self, events, urls=None):
        """Events as if a writer had sent them to every relay: stored, deleted by kind 5 as a
        relay would, and delivered to live subscriptions."""
        for u in urls or self.urls:
            for ev in events:
                self._store(u, ev)

    def _on_message(self, url, conn, text, label=''):
        if not isinstance(text, str):
            return
        self.frames.append((label, url, text))
        try:
            msg = json.loads(text)
        except ValueError:
            return
        if not isinstance(msg, list) or not msg:
            return
        if msg[0] == 'EVENT' and len(msg) > 1 and isinstance(msg[1], dict):
            ev = msg[1]
            if url in self.silent:
                return
            if url in self.refuse:
                return self._send(conn, ['OK', ev.get('id'), False, 'blocked: test refusal'])
            self._send(conn, ['OK', ev.get('id'), True, ''])
            self._store(url, ev)
        elif msg[0] == 'REQ' and len(msg) > 2:
            sub, f = msg[1], msg[2]
            hits = sorted((e for e in self.store[url] if _matches(f, e)), key=lambda e: -e.get('created_at', 0))
            limit = int(f.get('limit', 500)) if isinstance(f, dict) else 0
            hits = hits[: min(limit, self.cap.get(url, 500))]
            if url in self.shuffle:
                random.shuffle(hits)
            for ev in hits:
                self._send(conn, ['EVENT', sub, ev])
                if url in self.dupes:
                    self._send(conn, ['EVENT', sub, ev])
            if url in self.closed:
                self._send(conn, ['CLOSED', sub, 'error: test closed'])
            elif url not in self.stall:
                self._send(conn, ['EOSE', sub])
            conn['subs'][sub] = f
        elif msg[0] == 'CLOSE' and len(msg) > 1:
            conn['subs'].pop(msg[1], None)

    # ---- helpers for assertions ----
    def kind_events(self, url, kind=7421):
        return [e for e in self.store[url.rstrip('/')] if e.get('kind') == kind]

    def has_event(self, url, event_id):
        return any(e['id'] == event_id for e in self.store[url.rstrip('/')])

    def dump(self):
        return {u: list(evs) for u, evs in self.store.items()}
