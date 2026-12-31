// The other end of the room that scripts/term-check.mjs leaves and joins again, in a worker because
// Trystero has one id per module graph, and the relay both use: a WebSocket that never leaves the
// process.
import { BroadcastChannel, isMainThread, parentPort, workerData } from 'node:worker_threads'

const wire = new BroadcastChannel('urletc-term-check')
const sockets = new Set()
const deliver = (ev) => {
  for (const s of sockets) for (const [id, topics] of s.subs) if (ev.tags.some(([k, v]) => k === 'x' && topics.includes(v))) s.say(['EVENT', id, ev])
}
wire.onmessage = (e) => deliver(e.data)

export class LocalSocket extends EventTarget {
  subs = new Map()
  readyState = 0
  constructor(url) {
    super()
    this.url = String(url)
    sockets.add(this)
    setTimeout(() => {
      this.readyState = 1
      this.fire(new Event('open'))
    })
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
      this.say(['OK', a.id, true, ''])
      deliver(a)
      wire.postMessage(a)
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
