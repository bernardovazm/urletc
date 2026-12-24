// Puts one question to the AI chat a computer in a room answers (term-answers.mjs), as the page
// does (src/shell/ai/computer.ts), and prints what comes back, an event a line as JSON. For
// e2e-windows.py: the page's own tests drive a browser, which that job has no driver for.
//
//   URLETC_NS=<ns> node scripts/e2e-ai-ask.mjs <room code> <site> <question> [over]
//
// With `over` the computer clears its browser and starts it anew first.

import dgram from 'node:dgram'
import { joinRoom } from 'trystero/nostr'
import { RTCPeerConnection } from 'werift'
import * as core from '../src/p2p/term-core.mjs'

const [code, site, prompt, over] = process.argv.slice(2)
const WAIT_MS = 180_000 // a first start of a browser included
const print = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const end = (rc) => setTimeout(() => process.exit(rc), 300)
setTimeout(() => {
  print({ ev: 'timeout' })
  end(1)
}, WAIT_MS)

// On the default route's address, as the agent: werift's wildcard sockets get no answers on Windows.
const udp4 = await new Promise((resolve) => {
  const s = dgram.createSocket('udp4')
  s.on('error', () => resolve(''))
  s.connect(53, '1.1.1.1', () => {
    const { address } = s.address()
    s.close()
    resolve(address)
  })
})
class Peer extends RTCPeerConnection {
  constructor(config) {
    super({ ...config, iceUseIpv6: false, ...(udp4 ? { iceInterfaceAddresses: { udp4 } } : {}) })
  }
}

const { answers } = await core.deriveShellRoom(core.normCode(code))
const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
const dev = { pub: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)), privateKey: pair.privateKey }
const room = joinRoom(
  { appId: `urletc${process.env.URLETC_NS ? `-${process.env.URLETC_NS}` : ''}/${answers.roomId}`, password: answers.password, relayConfig: { urls: core.TERM_RELAYS }, rtcConfig: { iceServers: core.STUN_SERVERS }, rtcPolyfill: Peer },
  answers.roomId,
)
const [th, tf] = [room.makeAction('th'), room.makeAction('tf')]
let peer = ''
let channel = null
let frames = Promise.resolve()

th.onMessage = async (h, { peerId }) => {
  if (peer || h?.t !== 'hello' || h.kind !== core.ANSWERS_KIND) return
  peer = peerId
  const eph = core.fromB64u(h.eph)
  const fps = core.dtlsFingerprints(room.getPeers()[peerId])
  const transcript = core.helloTranscript(h.kind, answers.roomId, eph, fps[1], fps[0], h.name, h.os, h.pw === 1, h.ask === 1)
  if (!(await core.verifyWith(core.fromB64u(h.ak), core.fromB64u(h.sig), transcript))) throw new Error('a hello that is not signed for this connection')
  const join = await core.makeJoin({ kind: h.kind, roomId: answers.roomId, psk: answers.psk, h: { eph, transcript, fps }, dev })
  channel = join.channel
  await th.send(join.message, { target: peerId })
}
const receive = async (data) => {
  const f = await channel.open(new Uint8Array(data))
  const body = core.decodeJson(f.payload)
  if (f.type === core.F.STATE) {
    print({ ev: 'state', name: body.name, os: body.os })
    const parts = [...core.askParts(JSON.stringify({ prompt, images: [] }))]
    for (const [i, part] of parts.entries()) await tf.send(await channel.seal(core.F.ASK, core.encodeJson({ op: 'ask', id: 'e2e', site, fresh: true, over: over === 'over', part, more: i < parts.length - 1 })), { target: peer })
  } else {
    print(f.type === core.F.ASK ? { ...body, id: undefined } : { ev: 'frame', type: f.type })
    if (f.type !== core.F.ASK || body.ev === 'done' || body.ev === 'error') end(0)
  }
}
tf.onMessage = (data, { peerId }) => peerId === peer && channel && (frames = frames.then(() => receive(data)))
