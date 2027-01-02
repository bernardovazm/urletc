// The other end of the room that scripts/term-check.mjs leaves and joins again, in a worker because
// Trystero has one id per module graph, and the relays both use: a WebSocket that never leaves the
// process. A relay can be made to open late, or to refuse answers as one does for its rate limit.
import { BroadcastChannel, isMainThread, parentPort, workerData } from 'node:worker_threads'

const wire = new BroadcastChannel('urletc-term-check')
const sockets = new Set()
/** By relay: how long its sockets take to open, and whether it refuses answers. */
const relays = { late: {}, refusing: [] }
const deliver = (url, ev) => {
  for (const s of sockets) if (s.url === url) for (const [id, topics] of s.subs) if (ev.tags.some(([k, v]) => k === 'x' && topics.includes(v))) s.say(['EVENT', id, ev])
}
wire.onmessage = (e) => deliver(e.data.url, e.data.ev)

export class LocalSocket extends EventTarget {
  subs = new Map()
  readyState = 0
  constructor(url) {
    super()
    this.url = String(url)
    sockets.add(this)
    setTimeout(() => {
      if (this.readyState) return
      this.readyState = 1
      this.fire(new Event('open'))
    }, relays.late[this.url] ?? 0)
  }
  fire(e) {
    this.dispatchEvent(e)
    this[`on${e.type}`]?.(e)
  }
  say(m) {
    setTimeout(() => this.readyState === 1 && this.fire(new MessageEvent('message', { data: JSON.stringify(m) })))
  }
  send(data) {
    const [what, a, filter] = JSON.parse(data)
    if (what === 'REQ') {
      this.subs.set(a, filter['#x'] ?? [])
      this.say(['EOSE', a])
    } else if (what === 'CLOSE') this.subs.delete(a)
    else if (what === 'EVENT') {
      if (relays.refusing.includes(this.url) && a.content.includes('"answer"')) return this.say(['OK', a.id, false, 'rate-limited: slow down'])
      this.say(['OK', a.id, true, ''])
      deliver(this.url, a)
      wire.postMessage({ url: this.url, ev: a })
    }
  }
  close() {
    this.readyState = 3
    sockets.delete(this)
    this.fire(new Event('close'))
  }
}

if (!isMainThread && workerData?.room) {
  globalThis.WebSocket = LocalSocket
  const [{ joinRoom }, { RTCPeerConnection }] = await Promise.all([import('trystero/nostr'), import('werift')])
  const room = joinRoom({ ...workerData.config, rtcConfig: { iceServers: [] }, rtcPolyfill: RTCPeerConnection }, workerData.room)
  const said = room.makeAction('th')
  said.onMessage = (data, { peerId }) => said.send(data, { target: peerId })
  room.onPeerJoin = () => parentPort.postMessage('met')
}

// One of two rooms that scripts/term-check.mjs joins at the same moment, over relays that open late
// or refuse answers as `late` and `refusing` say.
// Trystero draws its id once, as it loads, and the lower one offers: `lead` makes this side the one.
if (!isMainThread && workerData?.pair) {
  const { lead, late, refusing, config, room: roomId } = workerData.pair
  const random = Math.random
  Math.random = () => (lead ? 0 : 0.99)
  const trystero = await import('trystero/nostr')
  Math.random = random
  const [{ RTCPeerConnection }, { answersOverAll }] = await Promise.all([import('werift'), import('../src/p2p/relay-core.mjs')])
  Object.assign(relays, { late, refusing })
  // As scripts/urletc.mjs does in rendezvous().
  globalThis.WebSocket = answersOverAll(LocalSocket, trystero.getRelaySockets, trystero.createEvent)
  parentPort.once('message', () => {
    const room = trystero.joinRoom({ ...config, rtcConfig: { iceServers: [] }, rtcPolyfill: RTCPeerConnection }, roomId)
    parentPort.postMessage({ joined: Date.now() })
    room.onPeerJoin = () => parentPort.postMessage({ met: Date.now() })
  })
  parentPort.postMessage({ ready: true })
}
