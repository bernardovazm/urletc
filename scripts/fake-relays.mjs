// In-memory Nostr relays for the room log checks: a WebSocket class bound to a set of relay
// stores, implementing the NIP-01 subset the log uses (EVENT/OK, REQ/EOSE with ids, authors,
// kinds, #<tag>, since, until and limit, CLOSE), NIP-09 deletes by the same pubkey, and
// ephemeral kinds broadcast without storage.
//
// Each relay can also misbehave the ways real ones were seen to, so the client's handling
// of them is tested rather than assumed:
//   refuse     every EVENT gets OK false
//   down       every new socket fails at once
//   closed     REQ is answered with CLOSED instead of EOSE (after the matching events)
//   stall      REQ gets events but never EOSE or CLOSED
//   silent     EVENT gets no OK at all
//   dupes      every stored event is sent twice per REQ
//   shuffle    a REQ's events come in random order instead of newest first
//   cap        the most events one REQ returns (relay.nostr.net returns 100)
//   dropAfter  close the socket from the server side after this many frames sent

import { LOG_RELAYS } from '../src/p2p/log-core.mjs'

function matches(f, ev) {
  if (f.ids && !f.ids.includes(ev.id)) return false
  if (f.authors && !f.authors.includes(ev.pubkey)) return false
  if (f.kinds && !f.kinds.includes(ev.kind)) return false
  if (f.since && ev.created_at < f.since) return false
  if (f.until && ev.created_at > f.until) return false
  for (const [k, vals] of Object.entries(f)) {
    if (k[0] !== '#' || !Array.isArray(vals)) continue
    if (!ev.tags.some((t) => t[0] === k.slice(1) && vals.includes(t[1]))) return false
  }
  return true
}

export function fakeNet(urls = LOG_RELAYS) {
  const relays = new Map(
    urls.map((u) => [
      u,
      { events: [], refuse: false, down: false, closed: false, stall: false, silent: false, dupes: false, shuffle: false, cap: 500, dropAfter: 0, sockets: new Set(), opened: 0 },
    ]),
  )
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.subs = new Map()
      this.sent = 0
      const r = relays.get(url)
      if (r) r.opened++
      setTimeout(() => {
        if (this.readyState === 3) return // closed by the client while connecting
        if (!r || r.down) {
          this.readyState = 3
          this.onerror?.({})
          this.onclose?.({})
          return
        }
        this.readyState = 1
        r.sockets.add(this)
        this.onopen?.({})
      }, 0)
    }
    reply(msg) {
      setTimeout(() => {
        if (this.readyState !== 1) return
        const r = relays.get(this.url)
        this.onmessage?.({ data: JSON.stringify(msg) })
        if (r.dropAfter && ++this.sent >= r.dropAfter) this.drop()
      }, 0)
    }
    drop() {
      if (this.readyState !== 1) return
      this.readyState = 3
      relays.get(this.url)?.sockets.delete(this)
      this.onclose?.({})
    }
    send(text) {
      if (this.readyState !== 1) throw new Error('not open')
      const r = relays.get(this.url)
      const msg = JSON.parse(text)
      if (msg[0] === 'EVENT') {
        const ev = msg[1]
        if (r.silent) return void (r.ignored = (r.ignored ?? 0) + 1)
        if (r.refuse) return this.reply(['OK', ev.id, false, 'blocked: test refusal'])
        if (ev.kind === 5) {
          const ids = ev.tags.filter((t) => t[0] === 'e').map((t) => t[1])
          r.events = r.events.filter((e) => !(ids.includes(e.id) && e.pubkey === ev.pubkey))
        }
        const ephemeral = ev.kind >= 20000 && ev.kind < 30000
        if (!ephemeral && !r.events.some((e) => e.id === ev.id)) r.events.push(ev)
        this.reply(['OK', ev.id, true, ''])
        for (const s of r.sockets) for (const [sub, f] of s.subs) if (matches(f, ev)) s.reply(['EVENT', sub, ev])
      } else if (msg[0] === 'REQ') {
        const [, sub, f] = msg
        let hits = r.events.filter((e) => matches(f, e)).sort((a, b) => b.created_at - a.created_at)
        hits = hits.slice(0, Math.min(f.limit ?? 500, r.cap))
        if (r.shuffle)
          hits = hits
            .map((e) => [Math.random(), e])
            .sort((a, b) => a[0] - b[0])
            .map(([, e]) => e)
        for (const ev of hits) {
          this.reply(['EVENT', sub, ev])
          if (r.dupes) this.reply(['EVENT', sub, ev])
        }
        if (r.closed) this.reply(['CLOSED', sub, 'error: test closed'])
        else if (!r.stall) this.reply(['EOSE', sub])
        this.subs.set(sub, f)
      } else if (msg[0] === 'CLOSE') {
        this.subs.delete(msg[1])
      }
    }
    close() {
      const wasOpen = this.readyState === 1
      this.readyState = 3
      relays.get(this.url)?.sockets.delete(this)
      if (wasOpen) setTimeout(() => this.onclose?.({}), 0)
    }
  }
  return { relays, WebSocket: FakeWebSocket }
}
