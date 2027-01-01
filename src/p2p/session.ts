// P2P room session over Trystero (ARCHITECTURE sections 5 and 6). Serverless discovery via
// Nostr relays; SDP encrypted with the room password; per-peer E2EE on top via an
// authenticated X25519 handshake (ephemeral keys signed by the device Ed25519 key)
// feeding the forward-secret ratchet (ratchet.ts).
//
// Control + chat ride one ordered, ratcheted 'msg' stream (sealed JSON envelopes).
// Bulk file bytes ride a separate 'fdata' stream encrypted with a per-file random
// key that is itself delivered E2EE inside a 'file' envelope, so file chunks are
// encrypted once and broadcast, while the key reaches each peer over their ratchet.
// Media (VoIP / screen) uses Trystero streams (DTLS-SRTP; app-layer media E2EE via
// Insertable Streams is Chromium-only and deferred).
//
// A fourth stream, 'inv', exists only on presenceOnly sessions and carries only a join
// code, sealed over the same per-peer ratchet. It is the upgrade path from a peer visible
// in the public list to one you can message, by handing you a room to join. Receiving an
// invite never joins anything (see onInvite).
//
// A fifth stream, 'hist', exists only on sessions opened with allowHistory (never
// presenceOnly, never nearby) and carries only past chat records, so a peer joining a room
// later can be handed what was said before it arrived.

import { createEvent, getRelaySockets, joinRoom, pauseRelayReconnection, resumeRelayReconnection, selfId, type Room } from 'trystero/nostr'
import { aesKeyFromBytes, b64ToBytes, bytesToB64, deriveSharedSecret, randomBytes, safetyNumber, sha256, signEd25519, toHex, verifyEd25519 } from '../core/crypto'
import { CALL_OPS, MAX_CHAT_CHARS, PRIVATE_KINDS, type CallOp, type PrivateKind } from '../core/call-ops'
import { loadOrCreateIdentity } from '../core/identity'
import { t } from '../core/i18n'
import { noteSent } from '../core/report'
import { holdUpdateWhile } from '../core/update-hold'
import { clockSynced } from './clock'
import { cleanFileName, cleanName } from './name-core.mjs'
import { answersOverAll, closeWhenLost } from './relay-core.mjs'
import { ManifestSchema, verifyManifest, type Manifest } from '../workshop/manifest'
import { normalizeJoinCode } from './discovery'
import { SecureChannel, type SealedMessage } from './ratchet'
import { watchReceived } from './received'
import { deploymentRelay, validateIceServers } from './turn'
import {
  canClimb,
  isBlocky,
  isMoving,
  isRaw,
  isSound,
  noteRate,
  opusLines,
  pickHardware,
  rung,
  sendAs,
  sentRates,
  shareMode,
  soundBits,
  voiceBits,
  targetFor,
  wantStereo,
  watchMotion,
  type SentRate,
  type SourceClass,
  type Target,
} from './uplink'

// Trystero namespace. Every room id derives from it, so changing this value moves the
// whole app to a fresh namespace and older clients can no longer see newer ones.
//
// A test build appends VITE_RENDEZVOUS_NS. Headless contexts share the nearby room with
// every real tab behind the same public IP, so a local suite run otherwise delivered its
// test messages and files into the real tabs on that network, and two suites running at
// once filled each other's feeds. Release builds leave it unset.
const APP_ID = import.meta.env.VITE_RENDEZVOUS_NS ? `urletc-${import.meta.env.VITE_RENDEZVOUS_NS}` : 'urletc'
// Rendezvous relays, chosen by measuring announce fan-out rather than reachability. A
// relay can accept a subscription and answer EOSE fast while refusing every announce,
// which leaves discovery dead: strfry.shock.network answered EOSE in 527ms and still
// refused every announce with an empty reason (33 warnings over 35s on one page), and the
// earlier set (relay.damus.io, nos.lol, relay.nostr.band) refused with "rate-limited: you
// are noting too much", a 28-bit proof-of-work demand and a 503. relay.primal.net was
// dropped on 2026-12-09: since about 2026-12-08 it answers every Trystero event with
// "blocked: ephemeral events with only an x tag (p2p signalling) are not accepted here".
// It still stores the room log (LOG_RELAYS), whose events are not ephemeral.
//
// Measured 2026-12-09, per relay: sockets with distinct keys, each subscribed to three
// topics and announcing on all three at Trystero's cadence (warmup, then every 5.3s) for
// 75s, plus one offer-sized signal per peer and topic.
// - Two sockets: relay.snort.social, purplerelay.com, nos.lol and nostr.mom fanned out all
//   96 announces with no refusal. relay.nostr.net refused 6 in one of two runs with
//   "rate-limited: too many events from your IP (120/60s)", a cap four pages behind one
//   address pass on announces alone (about 34 a minute each). offchain.pub and
//   nostr.bitcoiner.social refused most with "not in our web of trust".
// - Six and ten sockets from one address: only relay.snort.social and purplerelay.com kept
//   full fan-out with no refusal (1440 of 1440 announces at six; 4545 and 4320 at ten).
//   nos.lol refused 394 of 499 at ten ("rate-limited: slow down matey"); nostr.mom sent
//   rate-limit notices and delivered 94% at six.
// - bucket.coracle.social delivered 92-100% with two sockets but closed them up to 10 times
//   in a run, and 71% at six.
// One reachable relay is enough to find a peer, so three is redundancy.
//
// Trystero keeps one socket and one batched subscription per relay URL across every
// room, so the tiers (personal / nearby / code / presence) share these three sockets.
// Announce traffic is what multiplies per tier, which is why the list stays short.
//
// Changing this list also requires connect-src in vercel.json and vite.config.ts, or the
// CSP blocks the socket, and TERM_RELAYS in src/p2p/term-core.mjs for the terminal agent.
// scripts/e2e-console.py and scripts/term-check.mjs assert they agree.
const NOSTR_RELAYS = ['wss://relay.snort.social', 'wss://bucket.coracle.social', 'wss://purplerelay.com']
// A flapping relay is expected and tolerated, so it is reported once per page as a status
// line instead of being left to the console. Module-scoped because the sockets are shared
// across tiers, so three rooms must not produce three reports.
const RELAY_HEALTH_DELAY = 12_000
// --- ICE ------------------------------------------------------------------------------
// The list is passed as rtcConfig.iceServers, which replaces Trystero's own default set
// rather than adding to it (peer.ts spreads rtcConfig last over
// `defaultIceServers.concat(turnConfig)`). The defaults are four STUN servers, so a
// turnConfig stacked on top made six entries and Firefox logged "WebRTC: Using five or
// more STUN/TURN servers slows down discovery" on every peer connection (20 to 25 lines
// per page, and this app opens up to four rooms). The whole list therefore stays at four
// URLs or fewer.
//
// Two STUN servers on two operators is redundancy without that penalty. A server-reflexive
// address is one binding request, so asking four hosts for the same answer only widens the
// window before gathering completes. With a relay set, STUN shrinks to the first server: a
// TURN allocation reports the server-reflexive address too, and the relay takes up to three
// URLs (turn.ts) of the four.
const STUN_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }]
// The relay, set at runtime and never committed: the device's own list from Settings
// (setTurnServers), else the deployment's VITE_TURN_SERVERS, else none. Without one, peers
// behind symmetric or carrier-grade NAT cannot reach each other at all, and relayOnly
// refuses rather than pretending otherwise.
//
// No relay ships in the repository. The openrelay.metered.ca entry that used to live here
// answers an Allocate with "400 TURN allocate error" (the free openrelayproject credentials
// were retired), so it relayed nothing while costing every connection a full gathering
// timeout (11 to 20 s) on a host that would never answer. Settings' Check relay exists for
// that failure.
let turnServers: RTCIceServer[] = []
// One array object for the page's life, rewritten in place. Trystero keeps the joinRoom
// config by reference and reads rtcConfig.iceServers each time it builds a connection, so a
// room already joined picks up a changed relay for every connection it builds afterwards.
const ICE_SERVERS: RTCIceServer[] = []
// One config object for every room, for the same reason: Trystero's pool of offering
// connections is built from the config of the first room joined on the page and serves
// every room after it. The transport policy is therefore page-wide, fixed by the first
// join, and a change of relay-only takes a reload: offers prepared earlier already carry
// this device's addresses.
const RTC_CONFIG: RTCConfiguration = { iceServers: ICE_SERVERS, iceTransportPolicy: 'all' }
let policyFixed = false

// Connections built ahead of time do not read that list again. Trystero keeps one pool of
// 20 offering connections per page, shared by every room and recycled rather than rebuilt,
// so without more a relay saved in Settings would reach only the connections answering a
// peer until the page reloads. Every connection Trystero builds goes through this class
// (its rtcPolyfill option), and a relay change is pushed to each one still open with
// setConfiguration. A pooled offer older than 57 s is ICE-restarted when it is handed out,
// and that restart gathers from the new list; a younger one goes out with what it gathered.
const EXTMAP = /^a=extmap:(\d+)\S* (\S+).*\r?\n/gm
const openConnections = new Set<RTCPeerConnection>()
let still: MediaStreamTrack | null = null
/** One for all connections: without a stream it shows nowhere on the other side. */
function stillPicture(): MediaStreamTrack | null {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 2
    canvas.getContext('2d') // Firefox captures no canvas without one
    return (still ??= canvas.captureStream(0).getVideoTracks()[0])
  } catch {
    return null
  }
}
let trackedPc: typeof RTCPeerConnection | undefined
/** Built on first use: a browser with WebRTC disabled has no RTCPeerConnection to extend,
 *  and must still load this module and fail where a room is joined, as before. */
function trackedPeerConnection(): typeof RTCPeerConnection | undefined {
  if (trackedPc || typeof RTCPeerConnection !== 'function') return trackedPc
  trackedPc = class extends RTCPeerConnection {
    constructor(config?: RTCConfiguration) {
      super(config)
      // A connection closed by close() fires no event, so closed ones are dropped here.
      for (const pc of openConnections) if (pc.connectionState === 'closed') openConnections.delete(pc)
      openConnections.add(this)
      closeWhenLost(this)
      // Built while rooms are off, by a signal Trystero was still handling when its room was
      // left: closed once Trystero's own synchronous setup on it has run.
      if (disconnected) setTimeout(() => this.close())
    }

    // Trystero restarts ICE on a pooled offer older than 57 s by rolling back the unanswered
    // offer and making a new one. Chromium leaves the data channel's m= section out of an
    // offer made after a connection's first offer is rolled back, so that offer carries no
    // transport: the peer answers, neither side gathers, and the device reads as unreachable.
    // A peer arriving more than a minute after this page joined, or after it turned rooms
    // back on, never connected while this side led the offer, and the lead is fixed for the
    // pair by Trystero's per-page ids. In have-local-offer a new offer can replace the
    // pending one, which keeps the data channel and gathers again (Trystero 0.26 does the
    // same).
    override async setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void> {
      while (!(await this.whole(this.inTurn(description)))) await this.answered()
    }
    /** False where it has to wait for the answer to an offer that is out. */
    private inTurn(description?: RTCLocalSessionDescriptionInit): Promise<boolean> {
      const go = async () => {
        if (this.isAsked(description)) return false
        await this.describe(description)
        return true
      }
      const set = this.hasAudio() ? this.described.then(go) : go()
      this.described = set.then(
        () => {
          for (const [, id, uri] of (this.localDescription?.sdp ?? '').matchAll(EXTMAP)) this.extensions.set(id, uri)
        },
        () => {},
      )
      return set
    }

    // The browser asks for a new offer only while none is out, but it does not know of the ones that
    // wait here for their turn. Two offers get two answers, the first of them settles both, and the
    // second is refused.
    private isAsked(description?: RTCLocalSessionDescriptionInit): boolean {
      return !description && !!this.remoteDescription && this.signalingState === 'have-local-offer'
    }
    private async answered(): Promise<void> {
      if (this.isAsked()) await new Promise((then) => this.addEventListener('signalingstatechange', then, { once: true }))
    }

    /** Trystero drops a peer at any description that is refused, and leaves the connection open: the
     *  other side goes on listing this device, which hears nothing from it. Closed, the two meet anew. */
    private async whole<T>(set: Promise<T>): Promise<T> {
      try {
        return await set
      } catch (e) {
        if (this.connectionState === 'connected') this.close()
        throw e
      }
    }

    private describe(description?: RTCLocalSessionDescriptionInit): Promise<void> {
      if (description?.type === 'rollback') return this.takeBack(description)
      if (!description && this.hasAudio()) return this.describeSound()
      if (description || this.localDescription) return super.setLocalDescription(description)
      if (this.signalingState !== 'stable') return super.createAnswer().then((d) => super.setLocalDescription(d))
      this.offering ??= super
        .createOffer()
        .then((d) => super.setLocalDescription(d))
        .finally(() => (this.offering = null))
      return this.offering
    }

    /** The answer may be applied by the time an offer is taken back: there is nothing out then. */
    private async takeBack(rollback: RTCLocalSessionDescriptionInit): Promise<void> {
      if (this.signalingState === 'have-local-offer' && !this.remoteDescription) return
      await super.setLocalDescription(rollback).catch((e: unknown) => {
        if (this.signalingState !== 'stable') throw e
      })
    }

    // The one way to ask for stereo is the text of the description, which takes two steps where the
    // browser has one. The next local description and a remote offer wait for this.described, so
    // that each still finds the state it would have found.
    private async describeSound(): Promise<void> {
      try {
        const made = await (this.signalingState === 'have-remote-offer' ? super.createAnswer() : super.createOffer())
        await super.setLocalDescription({ type: made.type, sdp: opusLines(made.sdp ?? '', wantStereo) })
      } catch {
        await super.setLocalDescription()
      }
    }
    private hasAudio(): boolean {
      return this.getTransceivers().some((t) => t.receiver.track.kind === 'audio')
    }

    // Two sides that start a source at the same moment both make an offer, and one of them takes
    // its own back for the other's. Chromium (157, 159) keeps the numbers the withdrawn offer gave
    // to the RTP header extensions. A microphone's offer numbers them unlike a screen's, so the
    // other offer is refused ("RTP extension ID reassignment not supported"), and so is every
    // later one: neither side gets a new source of the other until they connect again. The lines
    // that give a number of ours another meaning are left out before the browser sees them. An
    // extension left out of an answer is not used, and media flows without any of them.
    override async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
      if (description.type === 'offer') await this.described
      else if (description.type === 'rollback') return super.setRemoteDescription(description)
      let sdp = description.sdp ?? ''
      if (description.type === 'offer') sdp = sdp.replace(EXTMAP, (line, id: string, uri: string) => ((this.extensions.get(id) ?? uri) === uri ? line : ''))
      const known = this.sounds()
      await this.whole(super.setRemoteDescription({ type: description.type, sdp: opusLines(sdp, (params, mid) => sendAs(params, known.includes(mid))) }))
      if (description.type === 'offer') await this.keepOpen()
      // A sound this side has not offered yet goes out in a section of the other side's offer, and
      // which one shows only once that is set. One answer can then settle everything, and leave the
      // sound of a share going out as speech: an offer of this side's own puts it right.
      if (description.type === 'offer' && this.sounds().some((mid) => !known.includes(mid))) void this.offerOnceSettled()
    }
    // A viewer keeps its own direction of a picture's section open, with a picture that never changes in it
    // and so sends nothing. Closed, the section goes idle when the share ends. Once every section with a
    // picture is idle, a browser that sends none (Chromium 149, 159 and 161, Firefox) no longer answers what
    // comes in the next one: no report of what arrived, no request for what was lost. Chromium's sender
    // takes that for a dead link, lowers its estimate by a fifth each second down to 30 kbit/s and stays
    // there. The first share on a connection was sharp and the next one a thumbnail, until one of the two
    // loaded its page again. For Chromium an open direction is enough, Firefox needs the picture.
    private async keepOpen(): Promise<void> {
      for (const t of this.getTransceivers()) {
        if (t.receiver.track.kind !== 'video' || t.direction !== 'recvonly' || t.currentDirection !== null) continue
        t.direction = 'sendrecv'
        await t.sender.replaceTrack(stillPicture()).catch(() => {})
      }
    }
    private async offerOnceSettled(): Promise<void> {
      while (this.signalingState !== 'stable') {
        if (this.signalingState === 'closed') return
        await new Promise((then) => this.addEventListener('signalingstatechange', then, { once: true }))
      }
      this.dispatchEvent(new Event('negotiationneeded'))
    }
    /** The sections that carry the sound of a share from here. */
    private sounds(): string[] {
      return this.getTransceivers().flatMap((t) => (t.mid !== null && isSound(t.sender.track) ? [t.mid] : []))
    }
    /** What each header extension number stands for in the descriptions this side has set. */
    private readonly extensions = new Map<string, string>()
    /** Settles once the latest setLocalDescription has, and its numbers are noted. */
    private described: Promise<void> = Promise.resolve()

    // A connection's first description is made in one step and set in another. Chromium 159 can
    // make and set it at once, which is what Trystero asks for, before the certificate has reached
    // the transport: "Fingerprint provided but no identity available", 47 times in 5,000 on a busy
    // computer and 0 in 5,000 in two steps. Such a connection never makes an offer again, and
    // Trystero waits for that offer for as long as the page is open: the device it was meant for
    // is not connected again until a reload. Asked twice, the second time by the browser's own
    // negotiationneeded, it is still one offer.
    private offering: Promise<void> | null = null
  }
  return trackedPc
}

// --- Disconnect -----------------------------------------------------------------------
// Leaving every room does not end this page's contact with the network. Trystero keeps one
// socket per rendezvous relay for the page's life and reopens it whenever it closes, and a
// connection to a peer met in a left room stays up for about two minutes (its shared-peer
// idle time) in case another room wants it. Rooms off ends both: the sockets are closed
// with reconnection held, and every connection still open is closed, which Trystero reads
// as a dead peer. Trystero's own online/offline listener goes with the last room left, so
// a network change cannot resume the sockets while rooms are off.
//
// A socket that dropped before then is waiting on Trystero's retry timer (up to 60 s),
// which nothing can cancel and which opens a new socket without looking at the hold. So
// while disconnected, a relay socket is closed as it is constructed: its close event then
// parks the retry on the hold, and reconnect() releases it.
//
// A socket that has not opened after 15 s is closed too, so that Trystero makes another. One
// whose handshake loses its packets stays in CONNECTING for a minute and more, and Chromium
// opens one socket per server at a time, so every other tab waits behind it: two pages with
// one working relay each, not the same one, took 137 s to meet.
//
// Answers go over every open relay (relay-core.mjs).
let disconnected = false
let socketsWatched = false
const RELAY_OPEN_MS = 15_000
function watchRelaySockets(): void {
  if (socketsWatched || typeof WebSocket !== 'function') return
  socketsWatched = true
  const Native = WebSocket
  globalThis.WebSocket = class extends answersOverAll(Native, getRelaySockets, createEvent) {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      if (!NOSTR_RELAYS.some((r) => this.url.startsWith(r))) return
      if (disconnected) this.close()
      else setTimeout(() => this.readyState === Native.CONNECTING && this.close(), RELAY_OPEN_MS)
    }
  }
}
const lastWords = new Set<() => void>()
/** Runs `fn` as disconnectAll begins; the return value takes that back. */
export function beforeDisconnect(fn: () => void): () => void {
  lastWords.add(fn)
  return () => void lastWords.delete(fn)
}
export function disconnectAll(): void {
  for (const fn of lastWords) fn()
  disconnected = true
  watchRelaySockets()
  pauseRelayReconnection()
  for (const socket of Object.values(getRelaySockets() as Record<string, WebSocket | undefined>)) socket?.close()
  for (const pc of openConnections) {
    pc.close()
    Object.defineProperty(pc, 'localDescription', { get: spent })
  }
  openConnections.clear()
}
// The room of a computer in the room is left on its own, and can end after the others were joined
// again. Trystero's pool then never ended, and for 57 s takes the offer of a closed connection for a
// good one: whoever answers it waits for nobody, over and over. An offer that cannot be read makes
// Trystero build another connection.
const spent = (): never => {
  throw new DOMException('This connection was closed with its rooms.', 'InvalidStateError')
}
/** Undo disconnectAll before rooms are joined again: the relay sockets reopen. */
export function reconnect(): void {
  if (!disconnected) return
  disconnected = false
  resumeRelayReconnection()
}

/** Whether a relay is configured, from this device or the deployment. */
export function hasRelay(): boolean {
  return turnServers.length > 0
}

/**
 * Use `list` (the device's relay) for every connection from now on, or the deployment's
 * relay when it is null. The list is validated again here, since it arrives from the store
 * or a window event; an invalid one counts as unset.
 */
export function setTurnServers(list: RTCIceServer[] | null): void {
  const own = list ? validateIceServers(list) : null
  if (own && 'servers' in own) {
    turnServers = own.servers
  } else {
    turnServers = deploymentRelay()
  }
  ICE_SERVERS.splice(0, ICE_SERVERS.length, ...(turnServers.length ? STUN_SERVERS.slice(0, 1) : STUN_SERVERS), ...turnServers)
  for (const pc of openConnections) {
    if (pc.connectionState === 'closed') {
      openConnections.delete(pc)
      continue
    }
    try {
      pc.setConfiguration({ ...pc.getConfiguration(), iceServers: [...ICE_SERVERS] })
    } catch {
      // A browser that refuses the change keeps the old list on that connection only.
    }
  }
}
setTurnServers(null)

/** Read by the console, whose report of an unreachable peer names the missing relay. */
export function hasTurnRelay(): boolean {
  return turnServers.length > 0
}

/**
 * The room deriveShellRoom (src/p2p/term-core.mjs) names for a terminal agent's room, name
 * and password, for the terminal view (src/term/view.ts, ARCHITECTURE 5.8), which speaks
 * term-core's protocol instead of this file's. It shares what every room here shares: the
 * namespace, the rendezvous relays, the page-wide ICE policy and the connection class that
 * keeps the data channel through an ICE-restarted pooled offer.
 */
export function joinTermRoom(roomId: string, password: string, relayOnly: boolean): Room {
  if (relayOnly && !turnServers.length) throw new Error('Relay only is on, but no relay server is set. Set one, or turn relay only off, in Settings.')
  const policy: RTCIceTransportPolicy = relayOnly ? 'relay' : 'all'
  if (policyFixed && RTC_CONFIG.iceTransportPolicy !== policy) throw new Error('Relay-only changed after rooms were joined; reload to apply it.')
  RTC_CONFIG.iceTransportPolicy = policy
  policyFixed = true
  watchRelaySockets()
  return joinRoom({ appId: `${APP_ID}/${roomId}`, password, relayConfig: { urls: NOSTR_RELAYS }, rtcConfig: RTC_CONFIG, rtcPolyfill: trackedPeerConnection() }, roomId)
}
export { clockSynced }
let relayHealthReported = false

/** Says once that no rendezvous relay answers. */
function reportRelayHealth(ev: SessionEvents): void {
  if (relayHealthReported) return
  relayHealthReported = true
  setTimeout(() => {
    if (disconnected) return // closed on purpose: rooms are off
    const sockets = getRelaySockets() as Record<string, WebSocket | undefined>
    const urls = Object.keys(sockets)
    if (!urls.length) return
    // One is enough, so some of them missing is nothing to tell anybody.
    if (urls.some((u) => sockets[u]?.readyState === WebSocket.OPEN)) return
    ev.onSystem?.(t('None of the servers that help devices find each other answered, so no other device can be found right now. The tools here still work.'))
  }, RELAY_HEALTH_DELAY)
}

const CHUNK = 64 * 1024
const MAX_FILE_CHUNKS = 32_768 // 64 KiB x 32768 is about a 2 GiB ceiling on a declared file
const MAX_PENDING_FILES = 16 // distinct unresolved fileIds buffered at once
const MAX_PENDING_CHUNKS = 4096 // chunks buffered for a not-yet-announced fileId
const MAX_CLOSED_FILES = 256 // refused, finished or timed-out fileIds whose late chunks are dropped
const MAX_NAME_CHARS = 32 // peer display name, inbound
const MAX_MIME_CHARS = 100 // received file MIME type, inbound
const MAX_INCOMING_FILES = 16 // concurrent in-flight receives
const FRESH_MS = 2000 // how long a page has to say whether it is connected to this one
const CHANNEL_WAIT_MS = 5000 // how long a sealed frame waits for a handshake still deriving
const MAX_OPEN_FAILURES = 8 // frames from one peer that fail to open before it is dropped
// A receive is held in memory until it completes. Sixteen offers at the per-file ceiling
// would ask for 32 GiB, so everything in flight together is held to one maximal file.
const MAX_INCOMING_BYTES = MAX_FILE_CHUNKS * CHUNK
const MAX_PENDING_BYTES = 16 * 1024 * 1024 // ciphertext buffered for a not-yet-announced fileId

// --- Finishing a file -----------------------------------------------------------------
// Chunks are fire-and-forget. Trystero stops feeding a channel that will not drain within
// its own 10s backpressure window, and a peer that disappears mid-file takes the rest of
// its chunks with it. Neither case raises anything, so a half-file used to sit for the
// lifetime of the page with no card and no error, while its slot still counted against
// MAX_INCOMING_FILES, and after sixteen of those every later file was refused.
//
// The repair rides the ratcheted 'msg' stream rather than the bulk path: the sender says
// it is done, the receiver asks for exactly the pieces it is missing, and a receive that
// goes quiet with nobody left to ask is abandoned out loud, so the slot is freed and the
// user learns the file is not coming.
const FILE_STALL_MS = 20_000 // silence on an in-flight receive before asking, then giving up
const MAX_REPAIR_ROUNDS = 3 // repair asks honoured per incoming file
const MAX_REPAIR_CHUNKS = 256 // indices carried by one repair ask
const OUTGOING_TTL_MS = 120_000 // how long a sent file stays re-sendable for repairs
const ACCEPT_TTL_MS = 600_000 // how long an offered file waits for the other side's yes
// Both cover what one press of Send may hold (MAX_ATTACH in console.ts).
const MAX_FILE_OFFERS = 20 // files one peer may have waiting for an answer here
const MAX_OUTGOING_FILES = 24 // sent files kept re-sendable at once
const MAX_CODE_CHARS = 20 // inbound join code ceiling (the Connect field's own maxlength)
const MIN_CODE_CHARS = 4 // anything shorter is treated as a mistyped code

// --- Transport state ------------------------------------------------------------------
// Trystero reports a connection that died by dropping the peer, the same event a closed
// tab produces, so the connection under each peer is watched separately.
const TRANSPORT_POLL = 2000 // ms between passes that attach to newly opened connections
const MAX_TRANSPORT_TRACKED = 64 // peerIds whose last transport state is remembered
// How often a connected peer's selected candidate pair is re-read for the relay marker. ICE
// can move a link between a relay and a direct path, so it is re-read rather than read
// once, and getStats walks every stat of the connection, so not on every 2 s pass.
const RELAY_STATS_EVERY = 10_000
const MAX_PEER_ID_CHARS = 64 // a peerId is announced by the peer, so it is bounded like any inbound string
// Wait before calling a peer unreachable. Trystero's own handshake gives up after 10s, so a
// peer that is going to join over a connection that did come up has joined by then.
const UNREACHABLE_GRACE_MS = 12_000
// The onJoinError message for an SDP exchange after which no connection came up. The same
// callback also carries a room password that failed to decrypt and Trystero's handshake
// failing on a connection that was built, and nothing but the text tells them apart. If
// Trystero rewords it, unreachable peers go unreported rather than misattributed.
const SDP_FAILURE = /after exchanging SDP/

// --- Replayable history ---------------------------------------------------------------
// There is no server, so "what was said before you arrived" lives on the devices that were
// there. A joiner pulls it from a peer that already holds it. Four properties bound the
// exposure (ARCHITECTURE section 9.1):
//
//   1. The path exists only on a session opened with `allowHistory`, and never on a
//      presenceOnly one. Checked here, in the session layer, so a tier cannot be opted in
//      by someone later editing a list in the console.
//   2. Answering requires a provider the app installed. No provider is silence, which is
//      also what an empty room looks like, so the setting itself does not leak. The
//      request is remembered, because a peer asks exactly once (at handshake): without
//      that, agreeing to share a moment later could only help the next joiner, never the
//      person already waiting.
//   3. Records are accepted only from a peer we asked, once, capped. Unsolicited history
//      is dropped, so this path is a pull and never a push.
//   4. The stream carries records and nothing else. It cannot make a peer join a room,
//      publish media, install a tool or run anything.
const HISTORY_CHUNK = 25 // records per outbound message
const MAX_HISTORY_ITEMS = 500 // records sent in one answer, and accepted from one peer per session
const MAX_HISTORY_CHUNK = 50 // inbound records read from a single message; the rest is discarded
const MAX_HISTORY_FUTURE_MS = 5 * 60_000 // clock skew tolerated on an inbound timestamp
const MIN_HISTORY_TS = Date.UTC(2020, 0, 1) // sanity floor; the app owns the retention policy
const MAX_PENDING_HISTORY_ASKS = 32 // peers whose unanswered request we remember, so a later grant can honour it
// Message ids are minted by the sender and are the dedupe key on arrival, so they are
// bounded and character-restricted like every other inbound string.
const HISTORY_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/

/** Who else a private message or file says it went to, as far as that is well formed. */
function others(env: { to?: unknown; more?: unknown }): { to?: string[]; more?: number } {
  const to = Array.isArray(env.to) ? [...new Set(env.to.filter((k): k is string => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k)))].slice(0, MAX_DIRECT_TO) : []
  const more = Number(env.more)
  return { ...(to.length ? { to } : {}), ...(Number.isInteger(more) && more > 0 ? { more: Math.min(more, 99) } : {}) }
}
/** The AI a message names, by whom it was said or of whom it was asked: a peer's words, bounded as
 *  its name is. */
const aiNames = (m: { by?: unknown; to?: unknown }): Pick<ChatMessage, 'by' | 'to'> => {
  const [by, to] = [m.by, m.to].map((v) => cleanName(v ?? '', MAX_NAME_CHARS))
  return by ? { by } : to ? { to } : {}
}
/** An AI's words travel with its name before them, which is all that says whose they are on a page
 *  from before `by`. */
const withBy = (text: string, by?: string) => (by ? `${by}: ${text}` : text)
const withoutBy = (text: string, by?: string) => (by && text.startsWith(`${by}: `) ? text.slice(by.length + 2) : text)

// --- Uplink adaptation ----------------------------------------------------------------
// Transport tuning only. It reads this room's own senders and never changes who receives
// what, so the tier rules in the console still decide routing on their own. What a picture is
// asked to be, and what it gives up first, is decided in uplink.ts; the loop below reads the
// statistics, goes down a rung when a picture is slow or made of blocks, and back up when there
// is room.
const ADAPT_INTERVAL = 2000 // stats poll cadence
const ADAPT_MAX_SCALE = 4 // ratio floor: never below a quarter of each dimension
const ADAPT_MIN_WIDTH = 320 // absolute floor, so a small source is not scaled into uselessness
const ADAPT_DOWN_STRIKES = 3 // about 6s of trouble before shedding anything
const ADAPT_UP_STRIKES = 8 // about 16s of health before taking any back; recovery is slower than shedding
const ADAPT_COOLDOWN = 8_000 // ms of quiet after any change, so one step cannot chase the next
const ADAPT_RECOVER_BPS = 600_000 // estimator headroom required before spending bits on pixels again
const ADAPT_SETTLE = 10_000 // ms a new connection gets to find out what its link carries
const ADAPT_RELAPSE = 40_000 // trouble this soon after a rung was taken back says it was too soon

/** Control state for one outbound video sender, meaning one peer and one track. */
interface AdaptEntry {
  since: number // when the sender was first seen
  step: number // rungs given up (uplink.ts rung)
  bad: number // consecutive polls that were slow or blocky
  good: number // consecutive polls with neither, and no limit reported
  until: number // no further change before this timestamp
  upAt: number // when a rung was last taken back
  relapses: number // times that did not hold: each makes the next try wait longer
  hardware: boolean // the graphics card codes it, or is about to
  cardAt: number // when the graphics card's codec was asked for; 0 while it is not
  noCard: boolean // it was, and the processor coded that too
  written: string // what was last asked for, so an unchanged target writes nothing
  maxBitrate: number
  as: string // what the picture was treated as: rungs given up for a game are not a document's
  last: { at: number; bytes: number; frames: number; qp: number; ms: number } | null
}

/** The one field of the opaque per-stream metadata that transport tuning needs. */
let sessionsMade = 0
function metaKind(meta: unknown): 'cam' | 'screen' | 'mic' | null {
  const k = (meta as { kind?: unknown } | null | undefined)?.kind
  return k === 'cam' || k === 'screen' || k === 'mic' ? k : null
}

export interface RosterPeer {
  peerId: string
  deviceId: string
  name: string
  pubKeyHex: string
  ready: boolean
  safety: string // safety number for OOB verification (empty until ready)
  /** The selected candidate pair runs through a TURN relay, ours or the peer's. Read from
   *  getStats on connected peers of content-carrying sessions; never set on presence. */
  relay?: boolean
  /** Its page takes private messages and calls, which one from before them would take for the room's. */
  direct?: boolean
  /** What that device says of its connection to this one. Absent: as to everybody. */
  link?: Exclude<PeerLink, 'all'>
  /** Met just now, and its page has not said yet whether it is connected to this one. */
  fresh?: boolean
}

/** How a device is connected to another one of its room (ARCHITECTURE 5.10): not at all, as one of a
 *  few it chose, or as to everybody. */
export type PeerLink = 'cut' | 'few' | 'all'

/** One connection and the identity key it has to belong to: a peer id is the peer's own word, and can
 *  pass to somebody else while something for the one before waits. */
export interface One {
  peerId: string
  key: string
}

/** What one device says to one other alone (ARCHITECTURE 5.10): a message, that it arrived, and the
 *  steps of a call. A stream of a call is named here before it goes out, by the id both ends know it
 *  by, since the label that travels with it is paired with it only by the order of arrival. */
export type DirectSignal =
  /** `to` are the identity keys of who else got it, of those in the same room, and `more` how many
   *  others did: a key of another room is nobody's business here. */
  | { t: 'dm'; id: string; ts: number; text: string; to?: string[]; more?: number }
  | { t: 'dok'; id: string }
  /** Where they can leave a letter for this device while it is away (letter-core.mjs). */
  | { t: 'box'; k: string }
  | { t: 'call'; id: string; op: CallOp; stream?: string; kind?: PrivateKind }
const MAX_DIRECT_TO = 32
const linkOf = (x: unknown): RosterPeer['link'] => (x === 'cut' || x === 'few' ? x : undefined)
/** The end of a call, which passes also between those who are not connected any more: without it the
 *  other page would show the call as going on. */
const endsCall = (m: { t: string; op?: string }): boolean => m.t === 'call' && (m.op === 'end' || m.op === 'no' || m.op === 'took')

/** What a shared screen shows, for the viewers who would control it. */
export interface SharedScreen {
  /** 'monitor', 'window' or 'browser' (a tab), as the browser reports it; '' when it does not. */
  surface: string
  /** The monitor's number in that browser, or -1. */
  mon: number
  /** The agent id of the urletc that runs on that computer and takes control requests, or ''. */
  pc: string
  /** The same id while screen control is turned off there, or ''. */
  off: string
}

export interface ChatMessage {
  /** Minted by the sender and carried on the wire, so a message replayed later by two
   *  different peers is recognisably one message. This is the history dedupe key. */
  id: string
  peerId: string
  deviceId: string
  name: string
  text: string
  ts: number
  mine: boolean
  /** The AI whose words these are, when the sender's AI chat passes them on. */
  by?: string
  /** The AI the sender asked with it. */
  to?: string
}

export interface ReceivedFile {
  /** The sender's fileId. Stable across recipients, so a file reference kept in history
   *  and replayed by two different peers is recognised as one file. */
  id: string
  name: string
  ftype: string
  url: string
  size: number
  /** deviceId of the sender. Attributed here because a file arriving with no author is
   *  a file the app cannot filter, e.g. when the user has dropped that peer. */
  from: string
  peerId: string
  /** The sender's identity key when the file came in private, and is not the room's to see. */
  direct?: string
}

/** A file a peer wants to send where files wait for a yes (askFiles). Nothing of it has been
 *  taken: `accept` asks the sender for it, `decline` tells them no. Answered, expired or left
 *  behind by its sender, it ends with onFileOfferEnd. */
export interface FileOffer {
  id: string
  peerId: string
  from: string
  pubKeyHex: string
  name: string
  size: number
  /** Sent in private. */
  direct?: boolean
  /** Who else it goes to, as with a private message. */
  to?: string[]
  more?: number
  /** False when too much is arriving already; the offer then stays. Throws once the sender is gone. */
  accept(): Promise<boolean>
  decline(): void
}

/**
 * One signal on the presence tier's invite channel. `offer` carries a validated join
 * code the peer is asking you to join; `withdraw` retracts their offer; `decline`
 * refuses one of yours. The peer is named by deviceId (a hash of their identity key,
 * which they cannot choose) as well as by the display name they claim.
 */
export interface InviteSignal {
  kind: 'offer' | 'withdraw' | 'decline'
  peerId: string
  deviceId: string
  name: string
  pubKeyHex: string
  code: string // validated 4..20 char code for `offer`, empty otherwise
}

/**
 * One replayable feed entry. `kind: 'file'` is a reference only, where `text` is the file
 * name and `size` its byte count. File bytes are never persisted or replayed: a blob URL
 * does not survive a reload, and re-sending megabytes to every late joiner is out of scope
 * for history.
 */
export interface HistoryRecord {
  id: string
  deviceId: string // author, a hash of their identity key (they cannot choose it)
  name: string
  text: string
  ts: number
  kind: 'chat' | 'file'
  size?: number
  /** As in ChatMessage. */
  by?: string
  to?: string
}

/**
 * Transport state of one peer's connection, as opposed to the handshake state the roster
 * carries. 'disconnected' usually comes back on its own and 'failed' does not, so the two
 * stay separate words all the way to the badge.
 */
export type TransportState = 'connected' | 'disconnected' | 'failed'

export interface PeerTransport {
  peerId: string
  state: TransportState
  /** Whether the authenticated handshake had completed. A connection that never
   *  authenticated never worked; one that had is a connection that was lost. */
  authed: boolean
  /** Empty until `authed`, since before that there is no verified name to attribute a
   *  failure to. Capped on ingest like every other inbound string. */
  name: string
  pubKeyHex: string
}

/** What a feed line is about, beside its text. */
export interface SystemAbout {
  secureWith?: string
  /** The identity key of a peer that left, so the line can replace that peer's last one. */
  leftWith?: string
  warn?: boolean
  /** The identity key of the one person a line about a private file is with. */
  direct?: string
}
const WARN: SystemAbout = { warn: true }

export interface SessionEvents {
  onRoster?: (peers: RosterPeer[]) => void
  onChat?: (m: ChatMessage) => void
  /** A line for the feed. `secureWith` is set on the line that announces a completed
   *  handshake: the identity key it was completed with. `warn` marks a rejection or a
   *  failure, which the feed shows with a warning icon. */
  onSystem?: (text: string, about?: SystemAbout) => void
  onFileProgress?: (fileId: string, name: string, done: number, total: number, outgoing: boolean) => void
  onFileReceived?: (f: ReceivedFile) => void
  onFileOffer?: (o: FileOffer) => void
  onFileOfferEnd?: (peerId: string, id: string) => void
  /** A private file, sent or on its way here, that will not get there: `refused` by them, or cut off. */
  onFileOver?: (id: string, refused: boolean) => void
  onPeerStream?: (peerId: string, stream: MediaStream, meta?: unknown) => void
  /** What the stream `id` of that peer shows; it can come before the stream, and again. */
  onScreen?: (peerId: string, id: string, screen: SharedScreen) => void
  onPeerLeave?: (peerId: string) => void
  onDirect?: (peerId: string, pubKeyHex: string, m: DirectSignal) => void
  /**
   * A peer on the presence tier signalled on the invite channel. An `offer` is a request,
   * never an instruction, so the handler must present it and wait for a click. Auto-joining
   * would let anyone in the public list pull the user into a room they control, the same
   * hole already closed on the chat-code path.
   */
  onInvite?: (sig: InviteSignal) => void
  /**
   * An authenticated peer asked for history and we answered with silence, because no
   * provider is installed. Reported so the app can prompt at the moment the question is
   * meaningful instead of leaving the setting to be found in a modal. Informational only;
   * the peer is told nothing until `answerHistory` is called.
   */
  onHistoryRequest?: (peerId: string) => void
  /**
   * The connection under one peer changed state. Carries only fields the roster already
   * holds, so it opens no new inbound string path, and the state is one of our own three
   * words rather than anything the library or the peer supplies.
   *
   * 'failed' is terminal and covers three arrivals: the connection reported failed, a peer
   * was dropped while its transport was already in trouble (a break, not a departure), and
   * a peer found on a relay that no connection could ever be built to.
   */
  onPeerTransport?: (t: PeerTransport) => void
}

export interface RoomSession {
  selfId: string
  /** The public list's session: roster only, carries no content (see joinRoomSession). */
  presenceOnly: boolean
  selfDeviceId: string
  peerCount(): number
  /** Those a tool can reach: whoever is not connected is not here to it, and is met anew afterwards. */
  roster(): RosterPeer[]
  /**
   * Send to every authenticated peer except those whose pubKeyHex is in `skipKeys`.
   * Returns the pubKeyHex of the peers actually sent to. The console accumulates
   * these across tiers (personal/nearby/code) so a device present in two rooms
   * receives each message exactly once. No local echo; the caller renders its own.
   */
  sendChat(text: string, skipKeys?: ReadonlySet<string>, id?: string, ai?: Pick<ChatMessage, 'by' | 'to'>): Promise<string[]>
  /** With `only`, to that one peer, in private, under the id given. */
  sendFile(file: File, skipKeys?: ReadonlySet<string>, only?: One & { id: string; to?: string[]; more?: number }): Promise<string[]>
  /** To one peer alone. False when it cannot take it. */
  sendDirect(to: One, m: DirectSignal): Promise<boolean>
  /** Rename this device live. Connected peers get a ratcheted announce and future
   *  handshakes carry the new name. Names travel only in the handshake otherwise, so
   *  without this a rename stayed invisible until reconnect. */
  setName(name: string): Promise<void>
  /** Publish a stream to the room. `meta` (e.g. {kind,label}) rides Trystero's per-stream
   *  metadata so recipients can label the source (webcam vs screen vs mic). With `only`, that one
   *  peer gets it and nobody else, whoever joins later included. */
  addMedia(stream: MediaStream, meta?: unknown, only?: One): Promise<void>
  /** What `linkTo` answers changed. */
  relink(): void
  /** How loud each audio track received is, 0 to 1 by track id, as its packets say (RFC 6464 levels,
   *  read with nothing decoded); one with no packet in the last half second is left out. */
  audioLevels(): Map<string, number>
  /** Sends `track` in the place of `old`, once the caller put it there in a published stream; with
   *  no `old`, beside what the stream has. */
  swapTrack(stream: MediaStream, old: MediaStreamTrack | undefined, track: MediaStreamTrack): void
  removeMedia(stream: MediaStream): void
  /** Tells every peer, and those still to come, what a published screen shows. */
  describeScreen(stream: MediaStream, screen: SharedScreen): void
  /** Gossip a signed tool manifest to room peers (Workshop, ARCHITECTURE section 7). */
  publishTool(m: Manifest): Promise<void>
  /** Register (or clear) the handler for tools received from peers. */
  setToolHandler(cb: ((m: Manifest, fromName: string) => void) | null): void
  /**
   * Send a small real-time payload (e.g. game state) to one authenticated peer, or to
   * all when `targetPeerId` is omitted. Best-effort and unordered by design: it does not
   * ride the forward-secret ratchet, which enforces ordering and would stall on the UDP
   * loss that real-time state tolerates. Transport-encrypted by the room password only,
   * like media (ARCHITECTURE section 5.4). Carry coordinates/scores, nothing sensitive.
   */
  sendGame(payload: unknown, targetPeerId?: string): void
  /** Register (or clear) the handler for game payloads from authenticated peers. */
  setGameHandler(cb: ((payload: unknown, fromPeerId: string) => void) | null): void
  /**
   * Ask one authenticated presence peer to join `code`. Presence-only sessions and
   * handshake-authenticated peers only; returns false when either does not hold. The
   * code is sealed over the peer's ratchet rather than left to transport encryption,
   * because a join code is a room credential and the presence room's password is a
   * constant every client derives.
   */
  sendInvite(peerId: string, code: string): Promise<boolean>
  /**
   * Configure replayable history. Sending and receiving are separate decisions carried in
   * separate fields: `provide` non-null installs the answerer for inbound requests,
   * `request` asks every authenticated peer for theirs, `onRecords` receives what comes
   * back. `{provide: null, request: false, onRecords: null}` makes the session inert on
   * this path, which is also its state until this is called.
   *
   * Ignored on a session without `allowHistory`, which is how nearby and presence stay
   * incapable of carrying history no matter what the caller asks for.
   */
  setHistory(cfg: { provide: ((peerId: string) => HistoryRecord[]) | null; request: boolean; onRecords: ((records: HistoryRecord[], fromPeerId: string) => void) | null }): void
  /**
   * Answer one peer that already asked, without installing a provider for the room. The
   * per-person grant is still a pull, since the peer's own request is the precondition.
   * Returns false when the peer never asked, has already been answered, is not
   * authenticated, or the session cannot carry history at all.
   */
  answerHistory(peerId: string, records: HistoryRecord[]): Promise<boolean>
  /** Whether this session may carry history at all. */
  historyCapable(): boolean
  /** Retract an invite you sent, so their prompt disappears. */
  withdrawInvite(peerId: string): Promise<boolean>
  /** Refuse an invite they sent, so their pending state clears. */
  declineInvite(peerId: string): Promise<boolean>
  leave(): Promise<void>
}

// Several sessions can be alive at once (personal / nearby / code tiers). Tools that
// need "a mesh" without caring which (Workshop) get the primary one, meaning the
// personal room when joined, else whichever came first.
let active: RoomSession | null = null
export function getActiveSession(): RoomSession | null {
  return active
}

// Leaves still in flight, by roomId. Trystero's joinRoom returns the existing room object
// for a roomId until that room's leave has run to the end (a leave frame to every peer,
// then 99 ms), so a join in that window attached to a room about to destroy its peers and
// stop announcing. A join waits here for the leave of its roomId to finish.
const leavingRooms = new Map<string, Promise<void>>()

// Every joined session across tiers (personal/nearby/code). Lets a P2P tool (e.g. Pong)
// enumerate all reachable peers, not just the primary one.
const liveSessions = new Set<RoomSession>()
export function getAllSessions(): RoomSession[] {
  return [...liveSessions]
}
const turns = new Set<(s: RoomSession, joined: boolean) => void>()
/** Runs `f` for every joined session: those there now, and each later one before its room brings
 *  anything. What `f` returns is run as that session leaves, and for all of them by what this
 *  returns. */
export function eachSession(f: (s: RoomSession) => () => void): () => void {
  const undo = new Map(getAllSessions().map((s) => [s, f(s)]))
  const turn = (s: RoomSession, joined: boolean) => {
    if (joined) return void undo.set(s, f(s))
    undo.get(s)?.()
    undo.delete(s)
  }
  turns.add(turn)
  return () => {
    turns.delete(turn)
    for (const off of undo.values()) off()
  }
}

// v names what `sig` covers. A peer sending anything else signed over its ephemeral key and
// the room alone, which verifies on any connection in the room, so it is turned away.
// 3: file chunks travel as binary (FileChunk). A v2 peer would handshake and then fail
// every file, so it is turned away with the reload message instead.
const HS_VERSION = 3
type HsPayload = { v?: number; eph: string; idPub: string; sig: string; name: string }
// The ciphertext rides as the binary payload and the rest as Trystero metadata: base64
// inside JSON cost a third more bytes on the wire, relay quota included, and about a
// millisecond of main-thread string work per 64 KiB chunk.
type FileChunk = { fileId: string; i: number; iv: Uint8Array<ArrayBuffer>; ct: Uint8Array<ArrayBuffer> }
type FileChunkMeta = { fileId: string; i: number; iv: string }
type Envelope =
  | { t: 'chat'; id: string; text: string; by?: string; to?: string }
  | { t: 'name'; name: string }
  // `ask`: the sender waits for 'fgo'. Without it the chunks are already on their way.
  | { t: 'file'; fileId: string; name: string; ftype: string; size: number; total: number; key: string; ask?: true; direct?: true; to?: string[]; more?: number }
  | { t: 'fgo'; fileId: string }
  | { t: 'fno'; fileId: string }
  | { t: 'fend'; fileId: string }
  | { t: 'fneed'; fileId: string; missing: number[] }
  | ({ t: 'screen'; id: string } & SharedScreen)
  | { t: 'link'; is: PeerLink }
  | { t: 'can'; direct: 1; link?: PeerLink }
  | DirectSignal
type FileEnvelope = Extract<Envelope, { t: 'file' }>
type InviteEnvelope = { t: 'offer'; code: string } | { t: 'withdraw' } | { t: 'decline' }
type HistEnvelope = { t: 'hreq' } | { t: 'hres'; items: HistoryRecord[] }

interface PeerState {
  eph: CryptoKeyPair
  ephPubB64: string
  channel: SecureChannel | null
  // Set before the first await of the hs that will complete the channel. A peer that hit
  // the join race sends two hs, and without this both would derive concurrently and the
  // later one would overwrite the channel the earlier one already built.
  hsTaken: boolean
  // Resolves once `channel` is set. The faster side of a handshake can seal its first
  // message before this side has derived the channel, and dropping it lost that message.
  channelReady: Promise<void>
  markReady: () => void
  // Frames from this peer that failed to open. Each one costs a ratchet search, so a peer
  // that keeps sending them is dropped instead of being decrypted forever.
  openFailures: number
  // The name of this device it was told last.
  toldName?: string
  info: RosterPeer
}

interface Incoming {
  id: string // sender's fileId, carried through to ReceivedFile
  from: string // deviceId of the sender, carried through to ReceivedFile
  peerId: string // who to ask for the missing pieces; only they may complete this file
  name: string
  ftype: string
  size: number
  total: number
  key: CryptoKey
  chunks: Array<Uint8Array<ArrayBuffer> | undefined>
  received: number
  timer: ReturnType<typeof setTimeout> | null
  repairs: number
  failed?: boolean // a chunk did not decrypt; said once per file
  direct?: string // the sender's identity key, for a private one
}
/** Chunks that arrived before their offer opened, held until it does or FILE_STALL_MS passes. */
interface PendingFile {
  chunks: FileChunk[]
  bytes: number
  timer: ReturnType<typeof setTimeout> | null
}
/** A file we sent, kept briefly so a recipient can ask for pieces that never landed. */
interface Outgoing {
  file: File
  key: CryptoKey
  total: number
  // The repair window. `sending` counts the first passes running, during which `expires` is not
  // meaningful: a transfer longer than the TTL must not read as expired while it is running.
  sending: number
  expires: number
  // Recipients offered the file who have not said yes (askFiles).
  waiting: Set<string>
  // Who the file went to, and the repair asks served to each. The receiver stops after
  // MAX_REPAIR_ROUNDS on its own, but a modified one would not, and every served ask makes
  // this device re-read, re-encrypt and upload up to MAX_REPAIR_CHUNKS chunks again.
  recipients: Set<string>
  repairs: Map<string, number>
  direct?: string // the identity key of the one it is for
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** A join abandoned before it reached the relays, because the caller no longer wanted it. */
export class JoinCancelled extends Error {
  constructor() {
    super('join cancelled')
    this.name = 'JoinCancelled'
  }
}

export async function joinRoomSession(opts: {
  roomId: string
  password: string
  displayName: string
  relayOnly: boolean
  /** Claim the getActiveSession() slot even if another session holds it. */
  primary?: boolean
  /**
   * Presence-only: the session performs the authenticated handshake and maintains a
   * roster, and carries no content. Inbound chat / files / tool gossip / game frames
   * are dropped before they reach the app, and the corresponding send methods are
   * no-ops. Such a session also stays out of getAllSessions()/getActiveSession(), so a
   * P2P tool enumerating "every reachable peer" cannot reach these peers either.
   *
   * The single exception is the 'inv' channel, which exists only on these sessions and
   * carries only a join code, as the upgrade path from visible to reachable. It adds no
   * content path, because acting on an invite means joining a normal code room where the
   * usual tier rules apply.
   *
   * Enforced here rather than in the console, so that a tier meant only to answer "who is
   * online" cannot become a message path by someone later adding a tier to a list
   * somewhere else.
   */
  presenceOnly?: boolean
  /**
   * Permit the 'hist' stream on this session. Off by default, so a new tier is opted out
   * of replaying what was said before a peer arrived until someone says otherwise, the
   * same failure direction as MEDIA_TIERS. Never combine with presenceOnly; the two are
   * ANDed below and presenceOnly wins.
   */
  allowHistory?: boolean
  /**
   * Files wait for the receiver's yes: the sender keeps the bytes until it says so, and the
   * receiver takes none before. For nearby, whose room anyone behind the same public address
   * derives: a tab that had only opened the site took files and pictures from strangers.
   */
  askFiles?: boolean
  /** The room of this person's own paired devices, so an arrival is said as one of them. */
  ownDevices?: boolean
  /** Private messages and files pass here (ARCHITECTURE 5.10), and calls with 'calls'. Off unless
   *  asked for, as with allowHistory; presenceOnly wins over it. */
  allowDirect?: 'text' | 'calls'
  /** How this device is connected to a peer, asked anew at every use. Everybody, when left out. */
  linkTo?: (p: RosterPeer) => PeerLink
  /** Read right before the room is joined; false aborts with JoinCancelled. */
  stillWanted?: () => boolean
  events: SessionEvents
}): Promise<RoomSession> {
  const ev = opts.events
  // 'relay' means "use only a relay", so with no TURN entry the browser gathers zero
  // candidates and the room silently connects nobody. Refusing here surfaces that instead.
  if (opts.relayOnly && !turnServers.length) throw new Error('Relay-only needs a TURN server, and none is configured.')
  const policy: RTCIceTransportPolicy = opts.relayOnly ? 'relay' : 'all'
  if (policyFixed && RTC_CONFIG.iceTransportPolicy !== policy) throw new Error('Relay-only changed after rooms were joined; reload to apply it.')
  RTC_CONFIG.iceTransportPolicy = policy
  policyFixed = true
  let displayName = opts.displayName
  const [id] = await Promise.all([loadOrCreateIdentity(), clockSynced()])
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const roomSalt = enc.encode(opts.roomId)
  const idPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', id.sign.publicKey))

  // Re-read after every wait: a second leave of this roomId can start while the first is
  // awaited. No await sits between the last check and joinRoom().
  for (let pending = leavingRooms.get(opts.roomId); pending; pending = leavingRooms.get(opts.roomId)) await pending
  // Checked with no await before joinRoom: a join no longer wanted must not reach the relays
  // or warm the offer pool.
  if (opts.stillWanted && !opts.stillWanted()) throw new JoinCancelled()
  watchRelaySockets()
  const room: Room = joinRoom(
    {
      // One app id per room, so every room gets its own RTCPeerConnection. Trystero shares a
      // single connection per (app id, peer) across all rooms of that app id and routes its
      // renegotiation through one of them, dropping the offer or answer when the peer is not
      // active in that room. Two devices in a code room that also met in another room
      // (nearby on one network, or both on the public list) shared one connection, and a
      // screen share could leave the sender waiting on an answer that never came: a tile
      // with no frames for that viewer while the rest of the room watched. The shared
      // connection also delivered one room's tracks to every room it served.
      appId: `${APP_ID}/${opts.roomId}`,
      password: opts.password,
      relayConfig: { urls: NOSTR_RELAYS },
      // iceServers, not turnConfig, so this replaces Trystero's four default STUN
      // servers instead of stacking on top of them (see ICE_SERVERS above).
      rtcConfig: RTC_CONFIG,
      rtcPolyfill: trackedPeerConnection(),
    },
    opts.roomId,
    {
      // A peer found on a relay that no connection could be built to. onPeerJoin never runs
      // for it, so this is the only place it is observable. The library's error text is
      // not forwarded; only the peerId is kept, bounded.
      onJoinError: ({ peerId, error }) => {
        if (SDP_FAILURE.test(String(error))) noteUnreachable(String(peerId).slice(0, MAX_PEER_ID_CHARS))
      },
    },
  )
  reportRelayHealth(ev)

  const peers = new Map<string, PeerState>()
  const incoming = new Map<string, Incoming>()
  const outgoing = new Map<string, Outgoing>()
  // A reload ends every transfer: a receive in progress, or a send still in its first pass
  // or inside the window where recipients may ask for missing pieces.
  const releaseUpdate = holdUpdateWhile(() => incoming.size > 0 || [...outgoing.values()].some((o) => o.sending || o.expires > Date.now()))
  // Keyed `${peerId}|${fileId}`, not by fileId alone: every recipient of a broadcast file
  // shares its fileId, so a per-fileId buffer would let one peer seed another peer's entry.
  const pendingChunks = new Map<string, PendingFile>()
  const pendKey = (peerId: string, fileId: string) => `${peerId}|${fileId}`
  // Same keys. A refused offer's sender streams the whole file anyway, and duplicates keep
  // arriving after a receive finishes or is abandoned, so without this every such chunk
  // was buffered until leave(). FIFO-bounded; an evicted key falls back to the timed purge.
  const closedFiles = new Set<string>()
  function closeFile(key: string): void {
    const pend = pendingChunks.get(key)
    if (pend?.timer) clearTimeout(pend.timer)
    pendingChunks.delete(key)
    closedFiles.delete(key)
    closedFiles.add(key)
    if (closedFiles.size > MAX_CLOSED_FILES) closedFiles.delete(closedFiles.values().next().value as string)
  }
  const activeStreams = new Map<MediaStream, unknown>() // stream to its metadata, kept for re-send on handshake
  // The one peer a stream of a call is for. sendStream and sendTrack, the only two that hand a track to
  // a connection, ask mayGet, so nothing that offers "every stream" can offer one of these.
  // A peer names itself, so it is the identity key that counts.
  const onlyFor = new Map<MediaStream, One>()
  const directOk = !!opts.allowDirect && !opts.presenceOnly
  const callsOk = directOk && opts.allowDirect === 'calls'
  const keyOf = (peerId: string) => peers.get(peerId)?.info.pubKeyHex ?? ''
  const isOne = (to: One) => directOk && keyOf(to.peerId) === to.key
  /** Not connected, by the choice of either side: nothing said, sent or shown passes, both ways. */
  const isCut = (peerId: string): boolean => {
    const p = peers.get(peerId)?.info
    return !p || p.link === 'cut' || opts.linkTo?.(p) === 'cut'
  }
  const mayGet = (peerId: string, stream: MediaStream) => {
    const one = onlyFor.get(stream)
    return !isCut(peerId) && (!one || (one.peerId === peerId && isOne(one)))
  }
  // Whoever is cut keeps the connection for what is published, with nothing on it: a sender without a
  // track sends nothing at all, and takes it back at once, with nothing negotiated. A sender does what
  // it is asked in that order and in its own time, so it stays listed, `off` or not, until its track
  // is back: a cut meanwhile, another sound for it or an end of the stream finds it here.
  interface Silenced {
    peerId: string
    pc: RTCPeerConnection
    stream: MediaStream
    track: MediaStreamTrack
    off: boolean
  }
  const silenced = new Map<RTCRtpSender, Silenced>()
  /** The track of a sender, also of one that is silenced. */
  const trackOf = (s: RTCRtpSender) => silenced.get(s)?.track ?? s.track
  function giveBack(s: RTCRtpSender, was: Silenced): void {
    was.off = false
    const { track } = was
    const done = () => {
      if (silenced.get(s) === was && !was.off && was.track === track) silenced.delete(s)
    }
    void s.replaceTrack(track).then(done, done)
  }
  function syncSenders(peerId: string): void {
    const pc = room.getPeers()[peerId]
    if (!pc) return
    if (!isCut(peerId)) {
      for (const [s, was] of silenced) if (was.peerId === peerId && was.off) giveBack(s, was)
      return
    }
    for (const s of pc.getSenders()) {
      if (silenced.get(s)?.off) continue
      const track = trackOf(s)
      const stream = track && [...activeStreams.keys()].find((x) => x.getTracks().includes(track))
      if (!stream) continue
      const now: Silenced = { peerId, pc, stream, track, off: true }
      silenced.set(s, now)
      // One that cannot be emptied is taken away.
      s.replaceTrack(null).catch(() => {
        if (silenced.get(s) !== now) return
        silenced.delete(s)
        if (pc.signalingState !== 'closed') pc.removeTrack(s)
      })
    }
  }
  /** Those everything passes to and from, and what each was last told of it. */
  const linked = new Set<string>()
  const toldLink = new Map<string, PeerLink>()
  /** Brings one connection to what isCut says of it. */
  function relink(peerId: string): void {
    const st = peers.get(peerId)
    if (!st?.channel) return
    const is = opts.linkTo?.(st.info) ?? 'all'
    if (st.info.direct && is !== (toldLink.get(peerId) ?? 'all')) {
      toldLink.set(peerId, is)
      void sendTo(peerId, { t: 'link', is })
    }
    syncSenders(peerId)
    const on = !isCut(peerId)
    if (on === linked.has(peerId)) return
    if (!on) {
      linked.delete(peerId)
      endFiles(peerId)
      return
    }
    linked.add(peerId)
    // What began meanwhile. Offered only now that the peer is authenticated, which also avoids the
    // join-time race where a stream lands before the handshake completes.
    for (const [stream, meta] of activeStreams) void offerMedia(peerId, stream, meta)
    for (const [stream, screen] of screens) void tellScreen(peerId, stream, screen)
    // Backfill is requested here, after the peer's signature verified and its ratchet
    // exists, so the ask is authenticated and sealed like everything else.
    void askHistory(peerId, st)
    if (historyPending.has(peerId) && (historyProvide || historyHeld.delete(peerId))) heardAsk(peerId)
  }
  async function sendTo(peerId: string, env: Envelope): Promise<boolean> {
    const st = peers.get(peerId)
    if (!st?.channel) return false
    try {
      await msg.send(await st.channel.seal(enc.encode(JSON.stringify(env))), { target: peerId })
      return true
    } catch {
      return false // gone meanwhile
    }
  }

  const hs = room.makeAction<HsPayload>('hs')
  const msg = room.makeAction<SealedMessage>('msg')
  const fdata = room.makeAction<Uint8Array<ArrayBuffer>>('fdata')
  const sendChunk = (c: FileChunk, target: string | string[]) => fdata.send(c.ct, { target, metadata: { fileId: c.fileId, i: c.i, iv: bytesToB64(c.iv) } satisfies FileChunkMeta })
  const wshop = room.makeAction('wshop')
  const gameAction = room.makeAction('game')
  // Its own action rather than another Envelope case on 'msg', so the presenceOnly drop
  // in msg.onMessage stays unconditional. Both streams seal against the same per-peer
  // channel, which is safe because each SealedMessage carries its own counter `n`, so a
  // message dropped on one stream cannot desync the other.
  const inv = room.makeAction<SealedMessage>('inv')
  // Same reasoning as 'inv': its own action, so the presenceOnly / allowHistory check is
  // one unconditional line at the top of one handler rather than a case in the Envelope
  // switch that someone can later add a branch beside.
  const hist = room.makeAction<SealedMessage>('hist')
  let toolHandler: ((m: Manifest, fromName: string) => void) | null = null
  let gameHandler: ((payload: unknown, fromPeerId: string) => void) | null = null

  // History capability. presenceOnly wins over allowHistory, so a caller that sets both
  // gets a session that carries nothing. Everything below stays inert until setHistory().
  const historyOk = !!opts.allowHistory && !opts.presenceOnly
  let historyProvide: ((peerId: string) => HistoryRecord[]) | null = null
  let historyRequest = false
  let historyRecords: ((records: HistoryRecord[], fromPeerId: string) => void) | null = null
  const historyServed = new Set<string>() // peers already answered; one answer each, ever
  const historyPending = new Set<string>() // peers that asked while no provider existed
  const historyHeld = new Set<string>() // those of them that asked while they were cut
  // Peers we asked, and when. Only these may hand us records, and only records from before
  // the question: history is what was said before we arrived.
  const historyAsked = new Map<string, number>()
  const historyTaken = new Map<string, number>() // records accepted per peer, capped

  const emitRoster = () => ev.onRoster?.([...peers.values()].map((p) => p.info))

  // --- Transport watch ------------------------------------------------------------
  // Trystero's pc.onconnectionstatechange, set when the connection is built, drops the peer
  // through onPeerLeave inside the dispatch that reports 'failed', and 5s into a
  // 'disconnected' from a timer. Listeners run in registration order (capture does not
  // change that at the target in Chromium), so one added here runs after the peer is
  // already gone. What it can record is the 'disconnected' that precedes a lost network,
  // and onPeerLeave reads that record to tell a break from a departure. A connection that
  // goes from 'connected' straight to 'failed' (a fatal DTLS alert) leaves no record and
  // reads as a departure.
  const transportWatched = new WeakSet<RTCPeerConnection>()
  const transportState = new Map<string, TransportState>()
  const unreachablePending = new Map<string, ReturnType<typeof setTimeout>>()
  let transportTimer: ReturnType<typeof setInterval> | null = null

  /** Report a change, once per peer per state. `st` is null for a peer that never reached
   *  the roster, which is also why nothing but the peerId can be said about it. */
  function emitTransport(peerId: string, state: TransportState, st: PeerState | null): void {
    if (transportTimer === null) return // torn down: our own leave() closes every connection
    if (transportState.get(peerId) === state) return
    // A peer that never joins leaves no onPeerLeave behind to clear its entry, so the map
    // is bounded here rather than by the room's lifecycle.
    if (!transportState.has(peerId) && transportState.size >= MAX_TRANSPORT_TRACKED) {
      const oldest = transportState.keys().next().value
      if (oldest !== undefined) transportState.delete(oldest)
    }
    transportState.set(peerId, state)
    ev.onPeerTransport?.(transportEvent(peerId, state, st))
  }

  /** `ready`, not `channel`: the channel exists a few awaits before the verified name and
   *  key are written into `info`. */
  function transportEvent(peerId: string, state: TransportState, st: PeerState | null): PeerTransport {
    if (!st?.info.ready) return { peerId, state, authed: false, name: '', pubKeyHex: '' }
    return { peerId, state, authed: true, name: st.info.name, pubKeyHex: st.info.pubKeyHex }
  }

  /**
   * Report a peer an SDP exchange failed with, once UNREACHABLE_GRACE_MS has passed without
   * it joining. Two rooms negotiating with the same device at once end with one connection
   * that Trystero shares between them, and the attempt it discards reaches onJoinError
   * moments before the device joins over the one it kept. A peer already here has a
   * working connection, so a second attempt failing beside it is not reported either.
   */
  function noteUnreachable(peerId: string): void {
    if (transportTimer === null || peers.has(peerId) || unreachablePending.has(peerId)) return
    if (unreachablePending.size >= MAX_TRANSPORT_TRACKED) return
    unreachablePending.set(
      peerId,
      setTimeout(() => {
        unreachablePending.delete(peerId)
        if (!peers.has(peerId)) emitTransport(peerId, 'failed', null)
      }, UNREACHABLE_GRACE_MS),
    )
  }

  function cancelUnreachable(peerId: string): void {
    const t = unreachablePending.get(peerId)
    if (t === undefined) return
    clearTimeout(t)
    unreachablePending.delete(peerId)
  }

  function readTransport(pc: RTCPeerConnection): TransportState | null {
    const s = pc.connectionState
    if (s === 'connected') return 'connected'
    if (s === 'disconnected') return 'disconnected'
    if (s === 'failed' || s === 'closed') return 'failed'
    return null // 'new' / 'connecting': nothing has happened to report yet
  }

  /** This session's current connection to a peer, or null once Trystero has replaced or
   *  dropped it. A replaced connection keeps firing state changes as it dies, and reading
   *  those as the peer's state announces a failure beside a link that is working. */
  function currentPc(peerId: string): RTCPeerConnection | null {
    try {
      return room.getPeers()[peerId] ?? null
    } catch {
      return null
    }
  }

  /** Attach to connections opened since the last pass. getPeers() lists only peers that
   *  finished Trystero's handshake, the same moment onPeerJoin ran, so every entry here
   *  has a PeerState and a peer that never got that far is reported by onJoinError. */
  function watchTransport(): void {
    let conns: Record<string, RTCPeerConnection>
    try {
      conns = room.getPeers()
    } catch {
      return
    }
    for (const [peerId, pc] of Object.entries(conns)) {
      const st = peers.get(peerId)
      if (!st) continue // a connection this session does not track is not ours to report
      if (!transportWatched.has(pc)) {
        transportWatched.add(pc)
        // Trystero takes a stream that goes for one that comes, and gives it the label of the next one
        // on its way, which then never shows. It has no other use for this.
        ;(pc as { onremovestream?: unknown }).onremovestream = null
        // addEventListener, never pc.onconnectionstatechange: that property is Trystero's
        // and overwriting it would take its peer-leave detection with it.
        pc.addEventListener('connectionstatechange', () => {
          const s = readTransport(pc)
          const now = peers.get(peerId)
          if (s && now && currentPc(peerId) === pc) emitTransport(peerId, s, now)
        })
      }
      const s = readTransport(pc)
      if (s) emitTransport(peerId, s, st)
      if (s === 'connected' && st.info.ready) noteRelay(peerId, pc)
    }
  }

  transportTimer = setInterval(watchTransport, TRANSPORT_POLL)

  /** Whether the connection's selected candidate pair uses a relay candidate on either
   *  side. Null when the stats name no selected pair yet. */
  async function readRelayed(pc: RTCPeerConnection): Promise<boolean | null> {
    const report = await pc.getStats()
    let pairId: string | undefined
    report.forEach((r: { type?: string; selectedCandidatePairId?: string }) => {
      if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId
    })
    let pair: { localCandidateId?: string; remoteCandidateId?: string } | undefined = pairId ? report.get(pairId) : undefined
    // Firefox has no transport stat; it flags the pair itself.
    if (!pair)
      report.forEach((r: { type?: string; selected?: boolean; localCandidateId?: string; remoteCandidateId?: string }) => {
        if (!pair && r.type === 'candidate-pair' && r.selected) pair = r
      })
    if (!pair) return null
    const local = pair.localCandidateId ? report.get(pair.localCandidateId) : undefined
    const remote = pair.remoteCandidateId ? report.get(pair.remoteCandidateId) : undefined
    return local?.candidateType === 'relay' || remote?.candidateType === 'relay'
  }

  const relayReadAt = new WeakMap<RTCPeerConnection, number>()
  /** Refresh one peer's relay marker, at most every RELAY_STATS_EVERY per connection. */
  function noteRelay(peerId: string, pc: RTCPeerConnection): void {
    if (opts.presenceOnly) return // the public list carries nothing, so no marker
    const now = Date.now()
    if (now - (relayReadAt.get(pc) ?? 0) < RELAY_STATS_EVERY) return
    relayReadAt.set(pc, now)
    void readRelayed(pc)
      .then((relay) => {
        const st = peers.get(peerId)
        if (relay === null || !st || transportTimer === null || currentPc(peerId) !== pc) return
        if (!!st.info.relay === relay) return
        st.info = { ...st.info, relay } // a new one: the roster the app has now is told from it
        emitRoster()
      })
      .catch(() => {}) // a connection closed mid-read has nothing to report
  }

  function stopTransportWatch(): void {
    if (transportTimer !== null) clearInterval(transportTimer)
    transportTimer = null
    transportState.clear()
    for (const t of unreachablePending.values()) clearTimeout(t)
    unreachablePending.clear()
  }

  async function newPeerState(peerId: string): Promise<PeerState> {
    const kp = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair
    const ephPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
    let markReady = () => {}
    const channelReady = new Promise<void>((r) => (markReady = r))
    return {
      eph: kp,
      ephPubB64: bytesToB64(ephPubRaw),
      channel: null,
      hsTaken: false,
      channelReady,
      markReady,
      openFailures: 0,
      info: { peerId, deviceId: '', name: '...', pubKeyHex: '', ready: false, safety: '' },
    }
  }

  /** The DTLS certificate fingerprints of this session's connection to a peer, as its SDP
   *  states them, this side's first. Trystero lists a connection, and runs onPeerJoin and
   *  any action handler for it, only once its data channel is open, so both descriptions
   *  are set by then; null means the peer has gone or its connection was replaced. */
  function dtlsFingerprints(peerId: string): [string, string] | null {
    const pc = currentPc(peerId)
    const fp = (d: RTCSessionDescription | null | undefined) =>
      [...new Set([...(d?.sdp ?? '').matchAll(/^a=fingerprint:(\S+) ([0-9A-Fa-f:]+)/gm)].map((m) => `${m[1].toLowerCase()} ${m[2].toUpperCase()}`))].sort().join(',')
    const mine = fp(pc?.currentLocalDescription)
    const theirs = fp(pc?.currentRemoteDescription)
    return mine && theirs ? [mine, theirs] : null
  }

  // What the handshake signature covers: the signer's ephemeral key, the room, and the DTLS
  // certificates of the connection it is sent on, the signer's first. Without the
  // certificates a captured hs verifies on any connection in the room, so a second peer
  // of a room member could present another member's hs and be marked ready, verified and
  // named as that member, and the video it sends would be shown as theirs. The far end of a
  // DTLS connection cannot present a certificate it holds no key for, so an hs replayed or
  // relayed onto another connection names certificates that connection does not carry.
  const hsTranscript = (eph: Uint8Array, signerFp: string, otherFp: string) => concat(concat(eph, roomSalt), enc.encode(`|dtls|${signerFp}|${otherFp}`))

  async function sendHandshake(peerId: string, st: PeerState) {
    const fps = dtlsFingerprints(peerId)
    if (!fps) throw new Error('the connection has no negotiated certificates')
    const ephRaw = b64ToBytes(st.ephPubB64)
    const sig = await signEd25519(id.sign.privateKey, hsTranscript(ephRaw, fps[0], fps[1]))
    st.toldName = displayName
    await hs.send({ v: HS_VERSION, eph: st.ephPubB64, idPub: bytesToB64(idPubRaw), sig: bytesToB64(sig), name: displayName }, { target: peerId })
  }
  /** Tells a peer the name of this device where it was given another one. A rename that falls between the
   *  handshake sent and the one received waits for the channel. Not in the public list, whose peers read
   *  a name from the handshake alone. */
  async function tellName(peerId: string, st: PeerState): Promise<void> {
    if (opts.presenceOnly || !st.channel || st.toldName === displayName) return
    st.toldName = displayName
    await sendTo(peerId, { t: 'name', name: displayName })
  }

  // Reserve a peer synchronously so onPeerJoin and the first inbound hs cannot each create a
  // PeerState and each send an hs. The map holds the in-flight creation; both callers await
  // the same promise, one ephemeral key is generated and one handshake is sent.
  const peerInit = new Map<string, Promise<PeerState>>()
  function ensurePeer(peerId: string): Promise<PeerState> {
    const existing = peers.get(peerId)
    if (existing) return Promise.resolve(existing)
    const pending = peerInit.get(peerId)
    if (pending) return pending
    const created = (async () => {
      const st = await newPeerState(peerId)
      peers.set(peerId, st)
      emitRoster()
      watchTransport() // the connection already exists here; the poll is only a backstop
      // No card for the attempt. Every peer used to cost two feed cards, one for joining and
      // one for the handshake completing; only the result is reported now.
      try {
        await sendHandshake(peerId, st)
      } catch {
        // A failed initial send still leaves the reserved state; the peer's own hs completes
        // the channel from this side.
      }
      return st
    })()
    peerInit.set(peerId, created)
    void created.finally(() => peerInit.delete(peerId))
    return created
  }

  room.onPeerJoin = (peerId: string) => {
    cancelUnreachable(peerId)
    void ensurePeer(peerId)
  }

  /** Forget everything held for a peer. Shared by a peer leaving and a peer being dropped. */
  function endFiles(peerId: string): void {
    // Their half-sent files can never complete, since nobody is left to ask. Report and
    // free the slot rather than holding it against MAX_INCOMING_FILES for the page's life.
    for (const [fileId, inc] of [...incoming]) if (inc.peerId === peerId) abandonIncoming(fileId)
    for (const id of [...(offered.get(peerId)?.keys() ?? [])]) endOffer(peerId, id)
    for (const [id, out] of outgoing) {
      out.waiting.delete(peerId)
      if (out.direct && out.recipients.has(peerId)) ev.onFileOver?.(id, false)
    }
  }
  function forgetPeer(peerId: string): void {
    peers.delete(peerId)
    endFiles(peerId)
    linked.delete(peerId)
    toldLink.delete(peerId)
    historyServed.delete(peerId)
    historyPending.delete(peerId)
    historyHeld.delete(peerId)
    historyAsked.delete(peerId)
    historyTaken.delete(peerId)
    mediaChain.delete(peerId)
    emitRoster()
  }

  // Peers dropped on this connection for frames that keep failing to open. Held until the
  // connection goes: a fresh hs on the same connection would otherwise re-admit the peer
  // with a clean count, and it could repeat the cycle at will.
  const droppedPeers = new Set<string>()

  room.onPeerLeave = (peerId: string) => {
    const st = peers.get(peerId)
    // Read before the entry goes: Trystero drops a peer whose transport broke exactly as
    // it drops one that left, and this is the only thing that tells the two apart.
    const broke = transportState.get(peerId) === 'disconnected' || transportState.get(peerId) === 'failed'
    transportState.delete(peerId)
    droppedPeers.delete(peerId)
    forgetPeer(peerId)
    // A peer dropped while its transport was already in trouble lost its connection rather
    // than leaving, so it is reported as a failure instead of "left". Only an authenticated
    // peer: one that had not finished the handshake had a connection that was built, which
    // the console's report for an unauthenticated failure (never reachable) would misstate.
    // Emitted directly because transportState no longer holds the peer, and before
    // onPeerLeave so the app can drop its own per-peer state afterwards.
    if (st?.info.ready && broke) ev.onPeerTransport?.(transportEvent(peerId, 'failed', st))
    for (const [s, was] of silenced) if (was.peerId === peerId) silenced.delete(s)
    ev.onPeerLeave?.(peerId)
    if (!broke && st?.info.ready) ev.onSystem?.(t('{name} left.', { name: st.info.name }), { leftWith: st.info.pubKeyHex })
  }

  hs.onMessage = async (data, ctx) => {
    const peerId = ctx.peerId
    if (droppedPeers.has(peerId)) return
    const st = await ensurePeer(peerId)
    // One hs completes the channel. A second hs for the same state is dropped before any
    // await, so two runs cannot both derive and race to assign st.channel.
    if (st.channel || st.hsTaken) return
    st.hsTaken = true

    // A peer that left or was replaced while this hs waited is not a rejection.
    // Said once per connection: the peer's next hs is ignored until it leaves, so a peer that
    // keeps sending them can neither flood the feed nor make this side keygen and sign again.
    const reject = (why: string) => {
      if (peers.get(peerId) !== st) return
      ev.onSystem?.(why, WARN)
      droppedPeers.add(peerId)
      peers.delete(peerId)
      emitRoster()
    }
    if (data.v !== HS_VERSION) return reject(t('Rejected a peer running an older version of the app. Reloading the app on that device fixes it.'))
    const fps = dtlsFingerprints(peerId)
    if (!fps) return
    const theirEph = b64ToBytes(data.eph)
    const theirIdPub = b64ToBytes(data.idPub)
    if (!(await verifyEd25519(theirIdPub, b64ToBytes(data.sig), hsTranscript(theirEph, fps[1], fps[0])))) return reject(t('Rejected a peer with an invalid signature.'))

    const shared = await deriveSharedSecret(st.eph.privateKey, theirEph)
    const initiator = st.ephPubB64 < data.eph
    const channel = await SecureChannel.create(shared, roomSalt, initiator)
    const theirPubHex = toHex(theirIdPub)
    const [deviceId, safety] = [toHex(await sha256(theirIdPub)), await safetyNumber(id.publicKeyHex, theirPubHex)]
    // A peer that left, or was replaced, during the awaits above must not leave a ghost
    // channel and a doubled post-handshake run behind it.
    if (peers.get(peerId) !== st) return
    // Who it is and the channel in one step: a frame that waited for the channel is opened at once,
    // and has to find the sender's key there.
    st.channel = channel
    st.info = {
      peerId,
      deviceId,
      // The handshake is the primary inbound name path and the {t:'name'} rename envelope
      // below is the secondary one. Both are capped, because an uncapped one lets a peer
      // seat an unbounded string in the roster, every chat author line and the feed.
      name: cleanName(data.name ?? '', MAX_NAME_CHARS) || 'anon',
      pubKeyHex: theirPubHex,
      ready: true,
      safety,
      ...(directOk ? { fresh: true } : {}),
    }
    st.markReady()
    void tellName(peerId, st)
    emitRoster()
    ev.onSystem?.(
      opts.ownDevices ? t('Connected to {name}, one of your paired devices.', { name: st.info.name }) : t('Secure channel established with {name}.', { name: st.info.name }),
      {
        secureWith: theirPubHex,
      },
    )
    if (directOk) {
      // In its first word, since their page sends what waits there as soon as it has heard from this one.
      // Whether theirs takes what is private is not known yet, and is told apart by `link` once it is.
      const link = opts.linkTo?.({ ...st.info, direct: true }) ?? 'all'
      toldLink.set(peerId, link)
      void sendTo(peerId, { t: 'can', direct: 1, ...(link === 'all' ? {} : { link }) })
      // A page from before says nothing of it.
      setTimeout(() => {
        if (peers.get(peerId) !== st || !st.info.fresh) return
        st.info = { ...st.info, fresh: undefined }
        emitRoster()
      }, FRESH_MS)
    }
    relink(peerId)
  }

  /** Ask the sender for the pieces that never landed. False when there is nobody left to
   *  ask, nothing to ask for, or the file has already used up its repair rounds. */
  async function requestRepair(fileId: string): Promise<boolean> {
    const inc = incoming.get(fileId)
    if (!inc || inc.repairs >= MAX_REPAIR_ROUNDS) return false
    const st = peers.get(inc.peerId)
    if (!st?.channel) return false
    const missing: number[] = []
    for (let i = 0; i < inc.total && missing.length < MAX_REPAIR_CHUNKS; i++) if (!inc.chunks[i]) missing.push(i)
    if (!missing.length) return false
    inc.repairs++
    await msg.send(await st.channel.seal(enc.encode(JSON.stringify({ t: 'fneed', fileId, missing } satisfies Envelope))), { target: inc.peerId })
    return true
  }

  /** Give up on a receive, out loud. Freeing the slot matters most, because a wedged
   *  entry counts against MAX_INCOMING_FILES for the life of the page. */
  function abandonIncoming(fileId: string): void {
    const inc = incoming.get(fileId)
    if (!inc) return
    if (inc.timer) clearTimeout(inc.timer)
    incoming.delete(fileId)
    closeFile(pendKey(inc.peerId, fileId))
    ev.onSystem?.(t('"{name}" did not finish ({received} of {total} pieces). Ask for it again.', { name: inc.name, received: inc.received, total: inc.total }), {
      ...WARN,
      direct: inc.direct,
    })
    if (inc.direct) ev.onFileOver?.(fileId, false)
  }

  /** (Re)arm the silence watchdog for one incoming file. */
  function watchIncoming(fileId: string): void {
    const inc = incoming.get(fileId)
    if (!inc) return
    if (inc.timer) clearTimeout(inc.timer)
    inc.timer = setTimeout(() => {
      void requestRepair(fileId).then((asked) => (asked ? watchIncoming(fileId) : abandonIncoming(fileId)))
    }, FILE_STALL_MS)
  }

  /** Send a file's chunks to peers that hold its key, and say when they are all out. Returns
   *  those still connected at the end. */
  async function pushFile(fileId: string, out: Outgoing, to: string[]): Promise<string[]> {
    // Chunks are encrypted once with the per-file key and targeted at the recipients
    // only. Peers we skipped (already reached via another tier) get nothing.
    //
    // One send covers every recipient, so a peer whose channel closed mid-file used to
    // reject the whole call and abandon the transfer to everyone else, as an unhandled
    // rejection. Drop the peers that are gone and carry on with the rest.
    let live = to
    out.sending++
    try {
      for (let i = 0; i < out.total; i++) {
        live = live.filter((peerId) => !isCut(peerId))
        if (!live.length) break
        const buf = new Uint8Array(await out.file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer())
        const iv = randomBytes(12)
        const aad = enc.encode(`${fileId}:${i}`)
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, out.key, buf))
        const payload: FileChunk = { fileId, i, iv, ct }
        try {
          await sendChunk(payload, live)
        } catch {
          live = live.filter((peerId) => peers.get(peerId)?.channel)
          if (!live.length) break
          try {
            await sendChunk(payload, live)
          } catch {
            /* the recipient's repair round covers what this pass could not place */
          }
        }
        ev.onFileProgress?.(fileId, out.file.name, i + 1, out.total, true)
      }
      // Announce the end explicitly. Chunks carry no acknowledgement, so without this a
      // receive that lost pieces has nothing to react to until its watchdog fires.
      for (const peerId of live) {
        const st = peers.get(peerId)
        if (!st?.channel) continue
        try {
          await msg.send(await st.channel.seal(enc.encode(JSON.stringify({ t: 'fend', fileId } satisfies Envelope))), { target: peerId })
        } catch {
          /* gone; nothing to tell */
        }
      }
    } finally {
      // The window opens now, once every chunk and the fend are out, so its clock covers
      // the repair phase rather than the send. In a finally so a pass that throws still
      // lets the entry age out. A concurrent send never evicts a sending entry, so it is
      // still here to finalise.
      out.sending--
      out.expires = Math.max(out.expires, Date.now() + OUTGOING_TTL_MS)
    }
    return live
  }

  /** Send an offered file to a peer that said yes. False when none of its offers waits. */
  function startAccepted(fileId: string, peerId: string, name: string): boolean {
    const out = outgoing.get(fileId)
    if (!out?.waiting.has(peerId) || (!out.sending && out.expires < Date.now())) return false
    out.waiting.delete(peerId)
    if (!out.direct) ev.onSystem?.(t('{name} accepted "{file}". Sending it.', { name, file: cleanFileName(out.file.name) }))
    void pushFile(fileId, out, [peerId]).catch(() => {})
    return true
  }

  /** Re-encrypt and re-send one chunk to one peer. Same AAD binding as the first pass. */
  async function resendChunk(out: Outgoing, fileId: string, i: number, peerId: string): Promise<void> {
    const buf = new Uint8Array(await out.file.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer())
    const iv = randomBytes(12)
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`${fileId}:${i}`) }, out.key, buf))
    await sendChunk({ fileId, i, iv, ct }, peerId)
  }

  async function handleChunk(fileId: string, chunk: FileChunk) {
    const inc = incoming.get(fileId)
    if (!inc) return
    if (!Number.isInteger(chunk.i) || chunk.i < 0 || chunk.i >= inc.total) return // reject out-of-range index
    try {
      // Bind (fileId, index) as AEAD additional data so chunks can't be transposed/substituted.
      const aad = enc.encode(`${fileId}:${chunk.i}`)
      const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: chunk.iv, additionalData: aad }, inc.key, chunk.ct))
      if (pt.byteLength > CHUNK) return // no sender of ours puts more in one chunk
      if (inc.chunks[chunk.i]) return // a filled index is never overwritten, so a resend or a forged chunk cannot replace an accepted piece
      inc.received++
      inc.chunks[chunk.i] = pt
      watchIncoming(fileId) // progress restarts the clock; silence is what the timer is for
      ev.onFileProgress?.(fileId, inc.name, inc.received, inc.total, false)
      if (inc.received >= inc.total) {
        if (inc.timer) clearTimeout(inc.timer)
        const blob = new Blob(
          inc.chunks.filter((c): c is Uint8Array<ArrayBuffer> => !!c),
          { type: inc.ftype },
        )
        incoming.delete(fileId)
        closeFile(pendKey(inc.peerId, fileId))
        const url = URL.createObjectURL(blob)
        ev.onFileReceived?.({ id: inc.id, name: inc.name, ftype: inc.ftype, url, size: inc.size, from: inc.from, peerId: inc.peerId, direct: inc.direct })
      }
    } catch {
      if (!inc.failed) ev.onSystem?.(t('Failed to decrypt a file chunk.'), { ...WARN, direct: inc.direct })
      inc.failed = true
    }
  }

  /** A peer whose handshake is through, waiting briefly for one that is still deriving. */
  async function greeted(peerId: string): Promise<(PeerState & { channel: SecureChannel }) | null> {
    const st = peers.get(peerId)
    if (st && !st.channel) await Promise.race([st.channelReady, new Promise((r) => setTimeout(r, CHANNEL_WAIT_MS))])
    return st?.channel && peers.get(peerId) === st ? (st as PeerState & { channel: SecureChannel }) : null
  }

  /** Open a sealed frame from a peer. 'none' when the peer has no channel, 'fail' when the frame
   *  does not open. */
  async function openFrom(peerId: string, data: SealedMessage): Promise<{ st: PeerState; plain: Uint8Array } | 'none' | 'fail'> {
    const st = await greeted(peerId)
    if (!st) return 'none'
    try {
      return { st, plain: await st.channel.open(data) }
    } catch {
      if (++st.openFailures >= MAX_OPEN_FAILURES && peers.get(peerId) === st) {
        droppedPeers.add(peerId)
        // The connection stays up, so what is published is taken off it: nothing below asks about a
        // peer that is not listed.
        const pc = currentPc(peerId)
        for (const s of pc?.getSenders() ?? []) if (s.track) pc!.removeTrack(s)
        for (const [s, was] of silenced) if (was.peerId === peerId) silenced.delete(s)
        forgetPeer(peerId)
        ev.onPeerLeave?.(peerId) // the app drops its media and per-peer state as on a leave
        ev.onSystem?.(t('Stopped listening to {name}: its messages keep failing to decrypt.', { name: st.info.name }), WARN)
      }
      return 'fail'
    }
  }

  const fileName = (env: FileEnvelope) => cleanFileName(env.name ?? '') || 'file'

  /** Whether an offer's size and piece count agree and are within the ceiling. The size is what
   *  the person reads before accepting, so it has to be the size that arrives. */
  function saneOffer(peerId: string, env: FileEnvelope): boolean {
    const ok = Number.isFinite(env.size) && env.size >= 0 && env.total === Math.max(1, Math.ceil(env.size / CHUNK)) && env.total <= MAX_FILE_CHUNKS
    if (ok) return true
    closeFile(pendKey(peerId, env.fileId))
    ev.onSystem?.(t('Rejected an oversized or malformed file offer.'), WARN)
    return false
  }

  /** Start receiving a file a peer offered: '' once it is, or why not. */
  async function takeFile(peerId: string, st: PeerState, env: FileEnvelope): Promise<'' | 'files' | 'bytes' | 'twice'> {
    // Imported before the caps below, so they and incoming.set run with no await between
    // them: two offers checked across this await each saw the other's room as free.
    const key = await aesKeyFromBytes(b64ToBytes(env.key))
    // Without this cap one authenticated peer can announce unlimited files, each
    // allocating a 32768-slot backing array. MAX_PENDING_FILES gates `pendingChunks`,
    // which is a different map and does not bound this one.
    if (incoming.size >= MAX_INCOMING_FILES) return 'files'
    let held = env.total * CHUNK
    for (const other of incoming.values()) held += other.total * CHUNK
    if (held > MAX_INCOMING_BYTES) return 'bytes'
    // A second offer reusing a fileId already in flight is dropped rather than allowed to
    // replace the entry, which would cancel the original transfer with decrypt failures.
    if (incoming.has(env.fileId)) return 'twice'
    // Name/MIME/size are peer-controlled and reach the feed, the download attribute
    // and the Blob type, so they are bounded here rather than at each render site.
    const fname = fileName(env)
    const ftype = String(env.ftype ?? '').slice(0, MAX_MIME_CHARS)
    incoming.set(env.fileId, {
      id: env.fileId,
      from: st.info.deviceId,
      peerId,
      name: fname,
      ftype,
      size: env.size,
      total: env.total,
      key,
      chunks: new Array(env.total),
      received: 0,
      timer: null,
      repairs: 0,
      direct: env.direct ? st.info.pubKeyHex : undefined,
    })
    if (!env.direct) ev.onSystem?.(t('Incoming file "{name}" ({kb} KB)...', { name: fname, kb: Math.round(env.size / 1024) }))
    watchIncoming(env.fileId)
    const pend = pendingChunks.get(pendKey(peerId, env.fileId))
    if (pend) {
      if (pend.timer) clearTimeout(pend.timer)
      pendingChunks.delete(pendKey(peerId, env.fileId))
      for (const c of pend.chunks) await handleChunk(env.fileId, c)
    }
    return ''
  }

  // Files waiting for an answer here, by the peer that offered them (askFiles), each with the
  // timer that ends its offer when the sender's does.
  const offered = new Map<string, Map<string, ReturnType<typeof setTimeout>>>()
  /** False when that offer had already ended. */
  function endOffer(peerId: string, id: string): boolean {
    const open = offered.get(peerId)
    if (!open?.has(id)) return false
    clearTimeout(open.get(id))
    open.delete(id)
    if (!open.size) offered.delete(peerId)
    ev.onFileOfferEnd?.(peerId, id)
    return true
  }
  /** Pass an offer on for someone to answer. The sender sends nothing until it hears yes. */
  function offerFile(peerId: string, st: PeerState, raw: FileEnvelope): void {
    const id = raw.fileId
    const open = offered.get(peerId) ?? new Map<string, ReturnType<typeof setTimeout>>()
    if (open.has(id) || open.size >= MAX_FILE_OFFERS || !saneOffer(peerId, raw)) return
    offered.set(
      peerId,
      open.set(
        id,
        setTimeout(() => endOffer(peerId, id), ACCEPT_TTL_MS),
      ),
    )
    // What waits is only what is used, at its bounded length, however long the envelope was.
    const env: FileEnvelope = {
      t: 'file',
      fileId: id,
      name: fileName(raw),
      ftype: String(raw.ftype ?? '').slice(0, MAX_MIME_CHARS),
      size: raw.size,
      total: raw.total,
      key: String(raw.key ?? '').slice(0, 64),
      direct: raw.direct,
      ...(raw.direct ? others(raw) : {}),
    }
    const asks = raw.ask === true
    const answer = async (a: 'fgo' | 'fno') => {
      if (peers.get(peerId) !== st || !st.channel) throw new Error('gone')
      await msg.send(await st.channel.seal(enc.encode(JSON.stringify({ t: a, fileId: id } satisfies Envelope))), { target: peerId })
    }
    ev.onFileOffer?.({
      id,
      peerId,
      from: st.info.deviceId,
      pubKeyHex: st.info.pubKeyHex,
      name: env.name,
      size: env.size,
      direct: env.direct,
      to: env.to,
      more: env.more,
      decline: () => {
        if (endOffer(peerId, id)) void answer('fno').catch(() => {})
      },
      accept: async () => {
        if (!open.has(id) || peers.get(peerId) !== st) throw new Error('gone')
        const full = await takeFile(peerId, st, env)
        if (full === 'files' || full === 'bytes') return false
        if (!endOffer(peerId, id)) return true // answered already, by a second press
        await answer('fgo')
        // The previous release sends without waiting: its chunks went by unkept, so they are
        // asked for now rather than after FILE_STALL_MS of silence.
        if (!asks) await requestRepair(id)
        return true
      },
    })
  }

  msg.onMessage = async (data, ctx) => {
    if (opts.presenceOnly) return // presence tiers neither send nor receive messages
    const opened = await openFrom(ctx.peerId, data)
    if (opened === 'none') return
    if (opened === 'fail') {
      // Once per peer: every failure used to add a card, which a peer could repeat at will.
      if (peers.get(ctx.peerId)?.openFailures === 1) ev.onSystem?.(t('Failed to decrypt a message (out of order or tampered).'), WARN)
      return
    }
    const { st } = opened
    let env: Envelope
    try {
      env = JSON.parse(dec.decode(opened.plain)) as Envelope
    } catch {
      return
    }
    if (env.t === 'link') {
      const link = linkOf(env.is)
      if (!directOk || st.info.link === link) return
      st.info = { ...st.info, link }
      relink(ctx.peerId)
      return emitRoster()
    }
    if (isCut(ctx.peerId) && env.t !== 'can' && env.t !== 'name' && !endsCall(env)) return
    if (env.t === 'chat') {
      // Cap inbound text like the display name below it. Rendering is textContent, so this
      // is not an XSS control, but without it a peer can push an unbounded string into
      // the feed.
      const ai = aiNames(env)
      const text = withoutBy(String(env.text ?? ''), ai.by).slice(0, MAX_CHAT_CHARS)
      if (!text) return
      // The id is the sender's, so two peers replaying the same message later agree on
      // what one message is. Bounded like any other inbound string; a peer that sends
      // none, or a malformed one, gets a local id, which only costs dedupe against it.
      const rawId = String(env.id ?? '')
      ev.onChat?.({
        id: HISTORY_ID_RE.test(rawId) ? rawId : crypto.randomUUID(),
        peerId: ctx.peerId,
        deviceId: st.info.deviceId,
        name: st.info.name,
        text,
        ts: Date.now(),
        mine: false,
        ...ai,
      })
    } else if (env.t === 'name') {
      const name = cleanName(env.name, MAX_NAME_CHARS) || 'anon'
      if (st.info.name !== name) {
        st.info = { ...st.info, name }
        emitRoster()
      }
    } else if (env.t === 'screen') {
      const [id, surface, mon] = [String(env.id ?? ''), String(env.surface ?? ''), Number(env.mon)]
      const agent = (x: unknown) => (/^[0-9a-f]{16}$/.test(String(x ?? '')) ? String(x) : '')
      if (!id || id.length > 100) return
      ev.onScreen?.(ctx.peerId, id, {
        surface: ['monitor', 'window', 'browser'].includes(surface) ? surface : '',
        mon: Number.isInteger(mon) && mon >= 0 && mon < 64 ? mon : -1,
        pc: agent(env.pc),
        off: agent(env.off),
      })
    } else if (env.t === 'file') {
      // fileId keys two maps and now also identifies a stored history record, so it is
      // bounded here rather than trusted. Ours are UUIDs, which pass.
      if (!HISTORY_ID_RE.test(String(env.fileId ?? ''))) return
      env.direct = env.direct === true || undefined
      if (env.direct && !directOk) return closeFile(pendKey(ctx.peerId, env.fileId))
      if (opts.askFiles || env.direct) return offerFile(ctx.peerId, st, env)
      if (!saneOffer(ctx.peerId, env)) return
      const why = await takeFile(ctx.peerId, st, env)
      if (why) closeFile(pendKey(ctx.peerId, env.fileId))
      if (why === 'files') ev.onSystem?.(t('Too many files in flight from peers. Rejected one.'), WARN)
      if (why === 'bytes') ev.onSystem?.(t('Too much file data in flight from peers. Rejected one; it can be sent again once the others finish.'), WARN)
    } else if (env.t === 'can') {
      if (!directOk || st.info.direct || env.direct !== 1) return
      st.info = { ...st.info, direct: true, fresh: undefined, link: linkOf(env.link) }
      relink(ctx.peerId)
      emitRoster()
    } else if (env.t === 'box') {
      const k = String(env.k ?? '')
      if (directOk && /^([A-Za-z0-9_-]{43})?$/.test(k)) ev.onDirect?.(ctx.peerId, st.info.pubKeyHex, { t: 'box', k })
    } else if (env.t === 'dm' || env.t === 'dok' || env.t === 'call') {
      if (!directOk) return
      const id = String(env.id ?? '')
      if (!HISTORY_ID_RE.test(id)) return
      let m: DirectSignal
      if (env.t === 'dm') {
        const text = String(env.text ?? '').slice(0, MAX_CHAT_CHARS)
        const ts = Number(env.ts)
        if (!text) return
        // When it was written, which can be days before it goes; a clock ahead of this one is now.
        m = { t: 'dm', id, text, ts: ts >= MIN_HISTORY_TS && ts <= Date.now() ? Math.floor(ts) : Date.now(), ...others(env) }
      } else if (env.t === 'dok') m = { t: 'dok', id }
      else if (!callsOk) return
      else if (env.op === 'with') {
        const stream = String(env.stream ?? '')
        if (!stream || stream.length > 100 || !PRIVATE_KINDS.includes(env.kind!)) return
        m = { t: 'call', id, op: 'with', stream, kind: env.kind }
      } else if (CALL_OPS.includes(env.op)) m = { t: 'call', id, op: env.op }
      else return
      ev.onDirect?.(ctx.peerId, st.info.pubKeyHex, m)
    } else if (env.t === 'fgo') {
      startAccepted(String(env.fileId ?? ''), ctx.peerId, st.info.name)
    } else if (env.t === 'fno') {
      const out = outgoing.get(String(env.fileId ?? ''))
      if (!out?.waiting.delete(ctx.peerId)) return
      if (out.direct) ev.onFileOver?.(String(env.fileId), true)
      else ev.onSystem?.(t('{name} declined "{file}".', { name: st.info.name, file: cleanFileName(out.file.name) }))
    } else if (env.t === 'fend') {
      // The sender has run out of chunks to push. Anything still missing is missing for
      // good unless it is asked for, so this is where a truncated transfer is caught
      // rather than 20 seconds later.
      const inc = incoming.get(String(env.fileId ?? ''))
      if (!inc || inc.peerId !== ctx.peerId || inc.received >= inc.total) return
      if (!(await requestRepair(inc.id))) abandonIncoming(inc.id)
      else watchIncoming(inc.id)
    } else if (env.t === 'fneed') {
      // A recipient is asking for pieces of a file we sent. Only a file we still hold can
      // be answered, only to the peer that asked, and only for in-range indices.
      const out = outgoing.get(String(env.fileId ?? ''))
      if (!out || (!out.sending && out.expires < Date.now())) return
      if (!out.recipients.has(ctx.peerId)) return
      // The previous release takes a file without a word and asks for what is missing, here all
      // of it, so its first ask is its yes.
      if (startAccepted(String(env.fileId), ctx.peerId, st.info.name)) return
      const served = out.repairs.get(ctx.peerId) ?? 0
      if (served >= MAX_REPAIR_ROUNDS) return
      out.repairs.set(ctx.peerId, served + 1)
      // Deduplicated, or one ask repeating index 0 is MAX_REPAIR_CHUNKS uploads of one chunk.
      const missing = Array.isArray(env.missing) ? [...new Set(env.missing.slice(0, MAX_REPAIR_CHUNKS))] : []
      for (const i of missing) {
        if (!Number.isInteger(i) || i < 0 || i >= out.total) continue
        if (isCut(ctx.peerId)) return
        try {
          await resendChunk(out, String(env.fileId), i, ctx.peerId)
        } catch {
          return // the peer went away mid-repair; their own watchdog closes it out
        }
      }
      // Serving a repair keeps the file re-sendable for the next round, so a receiver that
      // needs several rounds does not race the TTL. Never shorter: others may still be deciding.
      out.expires = Math.max(out.expires, Date.now() + OUTGOING_TTL_MS)
      const st2 = peers.get(ctx.peerId)
      if (st2?.channel && !isCut(ctx.peerId))
        await msg.send(await st2.channel.seal(enc.encode(JSON.stringify({ t: 'fend', fileId: String(env.fileId) } satisfies Envelope))), { target: ctx.peerId })
    }
  }

  fdata.onMessage = async (ct, ctx) => {
    if (opts.presenceOnly) return
    // Only handshake-authenticated peers may send file data (the per-file key was
    // delivered over their ratchet anyway). This and the caps below bound the buffer.
    if (!peers.get(ctx.peerId)?.channel || isCut(ctx.peerId)) return
    const meta = (ctx.metadata ?? {}) as Partial<Record<keyof FileChunkMeta, unknown>>
    if (!(ct instanceof Uint8Array) || ct.byteLength > CHUNK + 16) return // one chunk plus its GCM tag
    if (!HISTORY_ID_RE.test(String(meta.fileId ?? ''))) return // same bound as the offer above
    const iv = b64ToBytes(String(meta.iv ?? ''))
    if (iv.byteLength !== 12 || !Number.isInteger(meta.i)) return
    const data: FileChunk = { fileId: String(meta.fileId), i: meta.i as number, iv, ct }
    const inc = incoming.get(data.fileId)
    if (inc) {
      // Every recipient of a broadcast file holds the same fileId and per-file key, so a
      // chunk counts only from the peer that offered the file. This closes the path where a
      // co-recipient forges bytes that decrypt into another peer's incoming file.
      if (inc.peerId !== ctx.peerId) return
      await handleChunk(data.fileId, data)
      return
    }
    if (opts.askFiles) return // nothing was accepted, so nothing is kept
    const key = pendKey(ctx.peerId, data.fileId)
    if (closedFiles.has(key)) return
    let pend = pendingChunks.get(key)
    if (!pend) {
      if (pendingChunks.size >= MAX_PENDING_FILES) return
      // An offer normally lands within milliseconds of its first chunk. One that has not
      // arrived after FILE_STALL_MS failed to open or never will, so the buffer is freed
      // and the id closed rather than held until leave().
      const entry: PendingFile = { chunks: [], bytes: 0, timer: null }
      entry.timer = setTimeout(() => {
        if (pendingChunks.get(key) === entry) closeFile(key)
      }, FILE_STALL_MS)
      pendingChunks.set(key, entry)
      pend = entry
    }
    if (pend.chunks.length >= MAX_PENDING_CHUNKS || pend.bytes + ct.byteLength > MAX_PENDING_BYTES) return
    pend.chunks.push(data)
    pend.bytes += ct.byteLength
  }

  // Workshop tool gossip. Integrity and signature are verified before surfacing (section 7).
  wshop.onMessage = async (data, ctx) => {
    if (opts.presenceOnly) return
    if (!peers.get(ctx.peerId)?.channel || isCut(ctx.peerId)) return // only authenticated peers may gossip tools
    try {
      const m = ManifestSchema.parse(data)
      const v = await verifyManifest(m)
      if (!v.ok) {
        ev.onSystem?.(t('Rejected a shared tool ({reason}).', { reason: v.reason ?? '' }), WARN)
        return
      }
      const st = peers.get(ctx.peerId)
      ev.onSystem?.(t('{name} shared a tool: "{tool}".', { name: st?.info.name ?? t('A peer'), tool: m.name }))
      toolHandler?.(m, st?.info.name ?? 'peer')
    } catch {
      ev.onSystem?.(t('Rejected a malformed shared tool.'), WARN)
    }
  }

  // Real-time game/state payloads. Authenticated peers only, the same gate as chat and
  // gossip; the payload is handed opaque to the registered handler (e.g. the Pong tool).
  gameAction.onMessage = async (data, ctx) => {
    // Only the first ones wait: the other end was done with the handshake a moment before this one.
    if (!peers.get(ctx.peerId)?.channel && !(await greeted(ctx.peerId))) return
    if (!isCut(ctx.peerId)) gameHandler?.(data, ctx.peerId)
  }

  // Invite channel (presence tier only). Everything here is one join code and nothing
  // else, and it never acts. It hands the signal to the app, which must ask the user.
  inv.onMessage = async (data, ctx) => {
    if (!opts.presenceOnly) return // the channel does not exist on content-carrying tiers
    // Handshake-authenticated peers only. Sealed, so this also rejects a replayed invite,
    // because the ratchet refuses a counter it has already consumed.
    const opened = await openFrom(ctx.peerId, data)
    if (typeof opened === 'string') return
    let env: InviteEnvelope
    try {
      env = JSON.parse(dec.decode(opened.plain)) as InviteEnvelope
    } catch {
      return // a malformed or replayed invite is dropped in silence, not reported
    }
    const { st } = opened
    const who = { peerId: ctx.peerId, deviceId: st.info.deviceId, name: st.info.name, pubKeyHex: st.info.pubKeyHex }
    if (env.t === 'offer') {
      // Bounded and normalised here at the trust boundary, like every other inbound
      // string. Anything that is not a plausible code is not surfaced at all.
      const code = normalizeJoinCode(String(env.code ?? '')).slice(0, MAX_CODE_CHARS)
      if (code.length < MIN_CODE_CHARS) return
      ev.onInvite?.({ ...who, kind: 'offer', code })
    } else if (env.t === 'withdraw' || env.t === 'decline') {
      ev.onInvite?.({ ...who, kind: env.t, code: '' })
    }
  }

  /**
   * Validate one inbound history record. Every field is peer-controlled, so each is
   * bounded here at the session boundary like inbound chat text, display names and file
   * metadata. A malformed record is dropped rather than repaired: a missing id would
   * defeat dedupe, and a bogus timestamp would reorder the replay.
   */
  function sanitizeHistory(v: unknown): HistoryRecord | null {
    if (!v || typeof v !== 'object') return null
    const r = v as Record<string, unknown>
    const kind = r.kind === 'file' ? 'file' : r.kind === 'chat' ? 'chat' : null
    if (!kind) return null
    const id = String(r.id ?? '')
    if (!HISTORY_ID_RE.test(id)) return null
    const ts = Number(r.ts)
    if (!Number.isFinite(ts) || ts < MIN_HISTORY_TS || ts > Date.now() + MAX_HISTORY_FUTURE_MS) return null
    // A file record is a name, not bytes, so it is capped as a file name would be.
    const ai = aiNames(r)
    const text = kind === 'file' ? cleanFileName(r.text ?? '') : withoutBy(String(r.text ?? ''), ai.by).slice(0, MAX_CHAT_CHARS)
    if (!text) return null
    // deviceId is a SHA-256 hex digest in every record we mint. A record without one names no
    // author, and taken in, a forged copy of a known message kept the real one out: the same id
    // under its true author then read as a duplicate.
    const deviceId = String(r.deviceId ?? '')
    if (!/^[0-9a-f]{1,64}$/.test(deviceId)) return null
    const size = Number(r.size)
    return {
      id,
      deviceId,
      name: cleanName(r.name ?? '', MAX_NAME_CHARS) || 'anon',
      text,
      ts: Math.floor(ts),
      kind,
      size: Number.isFinite(size) && size >= 0 ? size : 0,
      ...ai,
    }
  }

  // History channel. Only on sessions that may carry it, only between authenticated
  // peers, only records, and only as an answer to a request we made.
  hist.onMessage = async (data, ctx) => {
    if (!historyOk) return // nearby, presence, any tier not opted in: no such stream here
    // Handshake-authenticated peers only. Sealed, so a replayed request is refused by the
    // ratchet before it is parsed.
    const opened = await openFrom(ctx.peerId, data)
    if (typeof opened === 'string') return
    let env: HistEnvelope
    try {
      env = JSON.parse(dec.decode(opened.plain)) as HistEnvelope
    } catch {
      return // malformed or replayed, dropped in silence
    }
    if (env.t === 'hreq') {
      // One answer per peer, so a second request is ignored and a request cannot be
      // looped to make us re-encrypt and re-send the whole store.
      if (historyServed.has(ctx.peerId)) return
      if (historyPending.size < MAX_PENDING_HISTORY_ASKS) historyPending.add(ctx.peerId)
      return heardAsk(ctx.peerId)
    }
    if (env.t !== 'hres' || isCut(ctx.peerId)) return
    // A pull and never a push. Records from a peer we did not ask are dropped, so no peer
    // can seed our feed, or our own future replays, on its own initiative.
    const askedAt = historyAsked.get(ctx.peerId)
    if (!historyRecords || askedAt === undefined) return
    const taken = historyTaken.get(ctx.peerId) ?? 0
    if (taken >= MAX_HISTORY_ITEMS) return
    const raw = Array.isArray(env.items) ? env.items.slice(0, MAX_HISTORY_CHUNK) : []
    const clean: HistoryRecord[] = []
    for (const item of raw) {
      if (taken + clean.length >= MAX_HISTORY_ITEMS) break
      const rec = sanitizeHistory(item)
      // The two clocks differ, so the same slack sanitizeHistory allows. A record within it
      // that was also seen live is a duplicate by id, and remember() drops it.
      if (rec && rec.ts <= askedAt + MAX_HISTORY_FUTURE_MS) clean.push(rec)
    }
    if (!clean.length) return
    historyTaken.set(ctx.peerId, taken + clean.length)
    historyRecords(clean, ctx.peerId)
  }

  /** Answers a peer that asked, once it is connected. No provider means sharing into this room is not
   *  enabled, and the answer is silence, which is also what an empty room answers, so a peer cannot
   *  probe the setting. The request is kept locally, bounded and never acknowledged, so a grant made
   *  seconds later can still reach the peer that is waiting for it. */
  function heardAsk(peerId: string): void {
    if (isCut(peerId)) return void historyHeld.add(peerId)
    if (historyProvide) void serveHistory(peerId, historyProvide(peerId)).catch(() => {})
    else ev.onHistoryRequest?.(peerId)
  }

  /**
   * Send our records to one peer that asked. The only outbound path for history, so the
   * "one answer per peer, ever" rule and the outbound cap are enforced in one place
   * whether the answer is automatic (a provider is installed) or granted by hand.
   */
  async function serveHistory(peerId: string, records: HistoryRecord[]): Promise<boolean> {
    const st = peers.get(peerId)
    if (!st?.channel || isCut(peerId) || historyServed.has(peerId)) return false
    historyServed.add(peerId)
    historyPending.delete(peerId)
    const all = records.slice(-MAX_HISTORY_ITEMS)
    for (let i = 0; i < all.length; i += HISTORY_CHUNK) {
      if (isCut(peerId)) {
        // Cut from here, it gets all of it once it is connected again, and keeps each message once.
        // Cut from there it does not, or a page could have it sent without end.
        if (opts.linkTo?.(st.info) === 'cut') {
          historyServed.delete(peerId)
          historyPending.add(peerId)
          historyHeld.add(peerId)
        }
        return false
      }
      const items = all.slice(i, i + HISTORY_CHUNK).map((r) => (r.by ? { ...r, text: withBy(r.text, r.by) } : r))
      await hist.send(await st.channel.seal(enc.encode(JSON.stringify({ t: 'hres', items } satisfies HistEnvelope))), { target: peerId })
    }
    return true
  }

  /** Ask one authenticated peer for what it holds. Once per peer per session. */
  async function askHistory(peerId: string, st: PeerState): Promise<void> {
    if (!historyOk || !historyRequest || !st.channel || isCut(peerId)) return
    if (historyAsked.has(peerId)) return
    historyAsked.set(peerId, Date.now()) // set before the send; it is also the "may answer us" gate
    await hist.send(await st.channel.seal(enc.encode(JSON.stringify({ t: 'hreq' } satisfies HistEnvelope))), { target: peerId })
  }

  /** Seal one invite signal to one authenticated peer. False when that is not possible. */
  async function sendInviteEnvelope(peerId: string, env: InviteEnvelope): Promise<boolean> {
    if (!opts.presenceOnly) return false
    const st = peers.get(peerId)
    if (!st?.channel) return false
    await inv.send(await st.channel.seal(enc.encode(JSON.stringify(env))), { target: peerId })
    return true
  }

  // --- Media offers, one stream in flight per peer ---------------------------------------
  // Trystero pairs each stream's metadata with the next ontrack event on the receiving side,
  // first in first out, and ontrack fires once per track. With two streams in flight to one
  // peer (a peer joining while camera and screen are both live) the second stream's
  // metadata was consumed by the first stream's second track: the first stream was
  // reported twice, once under the wrong label, and the second was never reported at all.
  // Each offer now waits until the previous one has been negotiated.
  const mediaChain = new Map<string, Promise<void>>()

  function queueMedia(peerId: string, send: () => Promise<void>): Promise<void> {
    const next = (mediaChain.get(peerId) ?? Promise.resolve()).then(send).catch(() => {})
    mediaChain.set(peerId, next)
    return next
  }
  const offerMedia = (peerId: string, stream: MediaStream, meta: unknown) => queueMedia(peerId, () => sendStream(peerId, stream, meta))

  /** swapTrack for one peer. The receiver keeps its track where there was one, and gets one more in
   *  the stream it already shows where there was none. */
  async function sendTrack(peerId: string, stream: MediaStream, old: MediaStreamTrack | undefined, track: MediaStreamTrack): Promise<void> {
    const pc = room.getPeers()[peerId]
    if (!pc) return
    const senders = pc.getSenders()
    const sender = old && senders.find((s) => trackOf(s) === old)
    // Unpublished while this waited, when its tracks were looked up without the old one.
    if (!activeStreams.has(stream)) return sender && pc.removeTrack(sender)
    const quiet = sender && silenced.get(sender)
    if (quiet) {
      quiet.track = track
      if (!quiet.off) giveBack(sender, quiet)
      return
    }
    if (!mayGet(peerId, stream)) return
    if (sender) {
      await sender.replaceTrack(track)
      return runAdaptTick() // a picture may be of another size
    }
    const tracks = stream.getTracks()
    // A stream not sent yet goes with this track in it.
    if (!tracks.includes(track) || senders.some((s) => trackOf(s) === track) || !senders.some((s) => trackOf(s) && tracks.includes(trackOf(s)!))) return
    pc.addTrack(track, stream)
    runAdaptTick()
    await negotiated(pc, stream)
    runAdaptTick()
  }

  async function sendStream(peerId: string, stream: MediaStream, meta: unknown): Promise<void> {
    if (!activeStreams.has(stream) || !peers.get(peerId)?.channel) return // unpublished or gone while queued
    if (!mayGet(peerId, stream)) return
    const pc = room.getPeers()[peerId]
    if (!pc) return
    // A second addTrack of a carried track throws, after Trystero has already sent the
    // metadata, which leaves an orphan entry in the receiver's queue.
    const carried = new Set(pc.getSenders().map(trackOf))
    const missing = stream.getTracks().filter((t) => !carried.has(t))
    if (!missing.length) return
    // A sound that joined the stream while this peer was cut.
    if (missing.length < stream.getTracks().length) for (const track of missing) pc.addTrack(track, stream)
    // meta is always a {kind,label} object (or undefined), a valid JSON value for Trystero.
    else await Promise.all(room.addStream(stream, { target: peerId, metadata: meta as Record<string, string> | undefined }))
    syncSenders(peerId) // cut while its tracks were being added
    runAdaptTick() // the new senders start on the browser default until this asserts the profile
    await negotiated(pc, stream)
    runAdaptTick() // and only now is there a list of codecs to pick from
  }

  /** Resolve once every sender of `stream` has a negotiated direction, or after `ms`.
   *  currentDirection is set only when an offer/answer exchange covering the transceiver
   *  completes, and the receiving side reports its tracks while applying the offer that
   *  precedes that answer, so past this point the next stream's metadata cannot overtake
   *  them. Polled, since no event names the moment currentDirection changes. */
  function negotiated(pc: RTCPeerConnection, stream: MediaStream, ms = 8000): Promise<void> {
    const tracks = stream.getTracks()
    const done = () => {
      try {
        return (
          pc.connectionState === 'closed' ||
          pc.getTransceivers().every((t) => !trackOf(t.sender) || !tracks.includes(trackOf(t.sender)!) || t.currentDirection === 'sendrecv' || t.currentDirection === 'sendonly')
        )
      } catch {
        return true
      }
    }
    return new Promise((resolve) => {
      const started = Date.now()
      const tick = () => {
        if (done() || Date.now() - started >= ms) resolve()
        else setTimeout(tick, 100)
      }
      tick()
    })
  }

  const screens = new Map<MediaStream, SharedScreen>()
  async function tellScreen(peerId: string, stream: MediaStream, screen: SharedScreen): Promise<void> {
    if (mayGet(peerId, stream)) await sendTo(peerId, { t: 'screen', id: stream.id, ...screen })
  }

  // A device in two of the rooms has one id in both and a connection for each.
  const place = ++sessionsMade
  const received = watchReceived(
    place,
    () => room.getPeers(),
    (peerId) => !!peers.get(peerId)?.info.relay,
  )
  room.onPeerStream = (stream, peerId, metadata) => {
    if (opts.presenceOnly) return
    received.add(peerId, stream, metaKind(metadata) ?? undefined)
    ev.onPeerStream?.(peerId, stream, metadata)
  }

  // --- Uplink adaptation loop, one per session --------------------------------------
  // One timer for the whole session rather than one per publish, so teardown is a single
  // clearInterval and a publish cannot leak one. It re-derives the sender list from
  // room.getPeers() on every tick, which is also how senders created later, by a peer
  // joining or by renegotiation, get picked up without any extra wiring.
  const adaptState = new Map<string, AdaptEntry>() // `${peerId}|${trackId}` to its control state
  let adaptTimer: ReturnType<typeof setInterval> | null = null
  let adapting = false

  /** What a sender's track is tuned as, or null when it is not this session's to tune. */
  function classOf(track: MediaStreamTrack): SourceClass | null {
    for (const [stream, meta] of activeStreams) {
      if (!stream.getVideoTracks().some((t) => t.id === track.id)) continue
      // An unlabelled video source is treated as a camera, the assumption that fails
      // safe, since a mislabelled screen share only loses pixels and never cadence.
      const k = metaKind(meta)
      return k === 'mic' ? null : k === 'screen' ? 'screen' : 'cam'
    }
    return null // a sender for a stream this session no longer publishes
  }

  /**
   * Write encoding parameters back. setParameters() rejects unless it is handed the very
   * object getParameters() returned, encodings can be empty while a renegotiation is in
   * flight, and the promise rejects benignly when the transaction has gone stale. All
   * three are non-events and all three are swallowed, because a rejection here must
   * neither kill the loop nor reach the console. True when it took.
   */
  async function write(sender: RTCRtpSender, change: (p: RTCRtpSendParameters) => void): Promise<boolean> {
    try {
      const params = sender.getParameters()
      if (!params.encodings?.length) return false
      change(params)
      await sender.setParameters(params)
      return true
    } catch {
      return false // stale transaction or mid-renegotiation: the next tick re-reads and retries
    }
  }

  /** Ask a sender for its target. The codec goes in a transaction of its own: one the peer did not
   *  agree to is refused, and would take the bitrate down with it. */
  async function applyTarget(sender: RTCRtpSender, st: AdaptEntry, t: Target, width: number, height: number): Promise<void> {
    const r = rung(st.step, t)
    const scale = t.baseScale * r.scale
    const want = [t.maxBitrate, r.fps, scale.toFixed(3), t.degradation].join()
    const now = sender.getParameters()
    const e0 = now.encodings?.[0] as (RTCRtpEncodingParameters & { codec?: RTCRtpCodec }) | undefined
    if (!e0) return
    // Compared with the sender too: one made anew by a renegotiation starts on the defaults.
    if (st.written !== want || e0.maxBitrate !== t.maxBitrate) {
      const ok = await write(sender, (p) => {
        p.degradationPreference = t.degradation
        for (const e of p.encodings) Object.assign(e, { scaleResolutionDownBy: scale, maxBitrate: t.maxBitrate, maxFramerate: r.fps })
      })
      if (ok) Object.assign(st, { written: want, maxBitrate: t.maxBitrate })
    }
    // The list is empty until the track is negotiated.
    const card = t.hardware && !st.noCard ? await pickHardware(now.codecs ?? [], width / scale, height / scale, r.fps, t.maxBitrate) : null
    // Back to the first one by name: with the choice merely taken out, Chromium stays on the last.
    const codec = card ?? (e0.codec ? now.codecs.find((c) => !/\/(rtx|red|ulpfec|flexfec)/i.test(c.mimeType)) : undefined)
    if (!codec || (codec.mimeType === e0.codec?.mimeType && codec.sdpFmtpLine === e0.codec.sdpFmtpLine)) return
    const ok = await write(sender, (p) => {
      for (const e of p.encodings) Object.assign(e, { codec })
    })
    if (!ok) return
    st.cardAt = card ? Date.now() : 0
    if (card) st.hardware = true
  }

  interface Outbound {
    limit: SentRate['limit']
    reason: RTCQualityLimitationReason
    codec: string
    encoder: string
    hardware?: boolean
    fps?: number
    sourceFps?: number
    width?: number
    height?: number
    bytes: number
    frames: number
    qp: number
    ms: number // spent encoding
    bps?: number
    // What the other side says of it, and how often it asked for some of it again.
    rtt?: number
    loss?: number
    jitter?: number
    nack: number
    pli: number
  }
  /** outbound-rtp for one sender plus the active pair's estimate, reduced to plain numbers. */
  async function readOutbound(sender: RTCRtpSender): Promise<Outbound | null> {
    let report: RTCStatsReport
    try {
      report = await sender.getStats()
    } catch {
      return null
    }
    type Out = RTCOutboundRtpStreamStats & { powerEfficientEncoder?: boolean; encoderImplementation?: string }
    const outs: Out[] = []
    let bps: number | undefined
    let sourceFps: number | undefined
    let far: { roundTripTime?: number; fractionLost?: number; jitter?: number } | undefined
    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') outs.push(s as Out)
      else if (s.type === 'media-source' && s.kind === 'video') sourceFps = s.framesPerSecond
      else if (s.type === 'remote-inbound-rtp' && s.kind === 'video') far = s
      else if (s.type === 'candidate-pair' && (s.nominated || s.state === 'succeeded') && typeof s.availableOutgoingBitrate === 'number') bps = s.availableOutgoingBitrate
    })
    if (!outs.length) return null
    // With simulcast there is one report per layer, and the widest is the layer whose
    // resolution scaleResolutionDownBy actually moves.
    const best = outs.reduce((a, b) => ((b.frameWidth ?? 0) > (a.frameWidth ?? 0) ? b : a))
    const reason = best.qualityLimitationReason
    return {
      limit: reason === 'bandwidth' || reason === 'cpu' ? reason : 'none',
      reason: reason ?? 'none',
      encoder: best.encoderImplementation ?? '',
      codec: String((report.get(best.codecId ?? '') as { mimeType?: string } | undefined)?.mimeType ?? '').slice(6),
      hardware: best.powerEfficientEncoder,
      fps: best.framesPerSecond,
      sourceFps,
      width: best.frameWidth,
      height: best.frameHeight,
      bytes: best.bytesSent ?? 0,
      frames: best.framesEncoded ?? 0,
      qp: best.qpSum ?? 0,
      ms: (best.totalEncodeTime ?? 0) * 1000,
      bps,
      rtt: far?.roundTripTime === undefined ? undefined : far.roundTripTime * 1000,
      loss: far?.fractionLost,
      jitter: far?.jitter === undefined ? undefined : far.jitter * 1000,
      nack: best.nackCount ?? 0,
      pli: best.pliCount ?? 0,
    }
  }

  /** One pass. Asserts the target on every outbound video sender, then acts on its stats. */
  async function adaptTick(): Promise<void> {
    let conns: Record<string, RTCPeerConnection>
    try {
      conns = room.getPeers()
    } catch {
      return
    }
    const live = new Set<string>()
    const sending: Array<{ peerId: string; sender: RTCRtpSender; track: MediaStreamTrack; kind: SourceClass }> = []
    const sounds: Array<{ peerId: string; sender: RTCRtpSender; track: MediaStreamTrack; screen?: MediaStreamTrack }> = []
    const viewers = new Map<string, number>() // by track id
    for (const [peerId, pc] of Object.entries(conns)) {
      let senders: RTCRtpSender[]
      try {
        senders = pc.getSenders()
      } catch {
        continue // connection closed under us
      }
      for (const sender of senders) {
        const track = sender.track
        if (!track || track.readyState !== 'live') continue
        if (track.kind === 'audio') {
          const picture = [...activeStreams.keys()].find((s) => s.getTracks().includes(track))?.getVideoTracks()[0]
          sounds.push({ peerId, sender, track, screen: picture && classOf(picture) === 'screen' ? picture : undefined })
        }
        if (track.kind !== 'video') continue
        const kind = classOf(track)
        if (!kind) continue
        sending.push({ peerId, sender, track, kind })
        viewers.set(track.id, (viewers.get(track.id) ?? 0) + 1)
      }
    }
    const links = new Map<string, number>() // what each connection is thought to carry
    for (const { peerId, sender, track, kind } of sending) {
      const now = Date.now()
      const key = `${peerId}|${track.id}`
      live.add(key)
      let st = adaptState.get(key)
      if (!st) {
        st = {
          since: now,
          step: 0,
          bad: 0,
          good: 0,
          until: 0,
          upAt: 0,
          relapses: 0,
          hardware: false,
          cardAt: 0,
          noCard: false,
          written: '',
          maxBitrate: Infinity,
          as: '',
          last: null,
        }
        adaptState.set(key, st)
      }
      const s = await readOutbound(sender)
      if (s?.bps && now - st.since > ADAPT_SETTLE) links.set(peerId, s.bps)
      // Counters that went back belong to an encoder made anew: this reading is its first.
      const before = st.last && s && (s.frames < st.last.frames || s.bytes < st.last.bytes) ? null : st.last
      // A tick out of turn (a viewer joined) only asserts the target: half a second says nothing.
      const early = !!before && now - before.at < ADAPT_INTERVAL / 2
      if (s && !early) st.last = { at: now, bytes: s.bytes, frames: s.frames, qp: s.qp, ms: s.ms }
      const secs = before && !early ? (now - before.at) / 1000 : 0
      const frames = s && before ? s.frames - before.frames : 0
      const bps = s && before && secs > 0 ? Math.max(0, ((s.bytes - before.bytes) * 8) / secs) : 0
      const qp = s && before && frames > 0 ? (s.qp - before.qp) / frames : 0
      if (s && kind === 'screen' && secs > 0) {
        const starved = s.limit === 'bandwidth' || isBlocky(s.codec, qp)
        watchMotion(track, now, { sourceFps: s.sourceFps ?? 0, bps, asked: st.maxBitrate, link: s.bps ?? 0, starved })
      }
      if (s?.hardware !== undefined && frames > 0) {
        st.hardware = s.hardware
        // The browser lists what the card can do, not what its driver will start.
        if (!s.hardware && st.cardAt && now - st.cardAt > 2 * ADAPT_INTERVAL) st.noCard = true
      }

      const mode = shareMode(track)
      const as = mode !== 'auto' ? mode : isMoving(track) ? 'motion' : 'still'
      if (kind === 'screen' && as !== st.as) Object.assign(st, { as, step: 0, bad: 0, good: 0, until: 0, upAt: 0, relapses: 0 })
      const { width = 1280, height = 720, displaySurface } = track.getSettings() as MediaTrackSettings & { displaySurface?: string }
      const target = targetFor({
        kind,
        mode,
        moving: isMoving(track),
        width,
        height,
        // The same share goes out in the room of one's own devices too, a session of its own.
        viewers: Math.max(viewers.get(track.id) ?? 1, sentRates(track).length),
        relayed: !!peers.get(peerId)?.info.relay,
        hardware: st.hardware,
      })
      // The estimate of a new link starts low, and an encoder told to keep its frames answers with a
      // thumbnail that takes half a minute to grow back. It keeps its size until the estimate is up.
      const settling = now - st.since < ADAPT_SETTLE
      if (settling && kind === 'screen' && (s?.bps ?? 0) < target.maxBitrate / 2) target.degradation = 'maintain-resolution'
      await applyTarget(sender, st, target, width, height)
      if (s && !early) {
        const { limit: _, fps: __, sourceFps, bps: carries, reason, ...counters } = s
        const stream = [...activeStreams.keys()].find((x) => x.getTracks().includes(track))
        if (stream)
          noteSent(`${place}:${peerId}`, stream.id, {
            ...counters,
            at: now,
            kind,
            mode,
            surface: displaySurface,
            source: [width, height, Math.round(sourceFps ?? 0)],
            limit: reason,
            width: s.width ?? 0,
            height: s.height ?? 0,
            asked: target.maxBitrate,
            carries,
            step: st.step,
            relay: !!peers.get(peerId)?.info.relay,
          })
      }
      if (!s || !before || secs <= 0) continue
      if (s.width && s.height) noteRate(track, key, { width: s.width, height: s.height, fps: Math.round(frames / secs), bps, hardware: !!s.hardware, limit: s.limit, at: now })

      const floor = Math.min(target.minFps, 0.7 * (s.sourceFps ?? 60)) // a source of 20 frames is not slow at 15
      const slow = s.fps !== undefined && s.fps < floor
      // A document is only ever slow while the encoder says it is limited: a still screen sends
      // almost no frames. A moving picture is judged by what viewers see.
      const blocky = target.moving && isBlocky(s.codec, qp)
      const ms = frames > 0 ? (s.ms - before.ms) / frames : 0
      const behind = ms * floor > 800 // of a second spent encoding: not something the link will cure
      if (settling && !behind) st.bad = st.good = 0
      else if (blocky || (slow && (s.limit !== 'none' || (target.moving && kind === 'screen')))) {
        st.bad++
        st.good = 0
      } else if (s.limit === 'none') {
        st.good++
        st.bad = 0
      } else {
        st.bad = 0
        st.good = 0 // limited but still good enough, so hold where we are
      }
      if (now < st.until) continue
      const here = rung(st.step, target)
      // Halving 60 frames gives nothing to a picture that does not reach 30: straight to the size.
      const down = rung(st.step + 1, target).scale === here.scale && (s.fps ?? 0) <= 30 ? 2 : 1
      const next = rung(st.step + down, target)
      const roomToShrink = mode !== 'detail' && next.scale <= ADAPT_MAX_SCALE && (next.scale === here.scale || (s.width ?? width) / 1.5 >= ADAPT_MIN_WIDTH)
      if (st.bad >= ADAPT_DOWN_STRIKES && roomToShrink) {
        if (st.upAt && now - st.upAt < ADAPT_RELAPSE) st.relapses = Math.min(6, st.relapses + 1)
        st.step += down
      } else if (
        st.step > 0 &&
        st.good >= ADAPT_UP_STRIKES * (1 + st.relapses) &&
        (s.bps === undefined || s.bps >= Math.max(ADAPT_RECOVER_BPS, 1.3 * bps)) &&
        canClimb(st.step, target, { hardware: st.hardware, msPerFrame: ms, codec: s.codec, qp })
      ) {
        // Taking anything back costs bits, so it waits for the estimator to show headroom.
        // Without that gate the loop walks up onto a link with no room and immediately
        // walks back down.
        st.step--
        st.upAt = now
      } else continue
      st.bad = st.good = 0
      st.until = now + ADAPT_COOLDOWN
      await applyTarget(sender, st, target, width, height)
    }
    for (const key of adaptState.keys()) if (!live.has(key)) adaptState.delete(key)
    for (const { peerId, sender, track, screen } of sounds) {
      const link = links.get(peerId) ?? 0
      const maxBitrate = screen ? soundBits(shareMode(screen), !!peers.get(peerId)?.info.relay, link) : voiceBits(isRaw(track), link)
      if (sender.getParameters().encodings?.[0]?.maxBitrate !== maxBitrate) await write(sender, (p) => p.encodings.forEach((e) => (e.maxBitrate = maxBitrate)))
    }
  }

  let adaptAgain = false
  function runAdaptTick(): void {
    if (adapting) return void (adaptAgain = true) // a slow getStats() must not let ticks pile up on each other
    adapting = true
    void adaptTick()
      .catch(() => {})
      .finally(() => {
        adapting = false
        if (!adaptAgain || adaptTimer === null) return
        adaptAgain = false
        runAdaptTick()
      })
  }

  function stopAdaptLoop(): void {
    if (adaptTimer !== null) clearInterval(adaptTimer)
    adaptTimer = null
    adaptState.clear()
  }

  /** Run the loop only while this session publishes something. */
  function syncAdaptLoop(): void {
    const wanted = !opts.presenceOnly && activeStreams.size > 0
    if (wanted === (adaptTimer !== null)) return
    if (!wanted) return stopAdaptLoop()
    adaptTimer = setInterval(runAdaptTick, ADAPT_INTERVAL)
    runAdaptTick() // do not leave the first interval on the browser default
  }

  const api: RoomSession = {
    selfId,
    presenceOnly: !!opts.presenceOnly,
    selfDeviceId: id.deviceId,
    peerCount: () => peers.size,
    roster: () => [...linked].flatMap((peerId) => peers.get(peerId)?.info ?? []),

    publishTool(m: Manifest) {
      if (opts.presenceOnly) return Promise.resolve()
      // Cast through JSON so the structured payload is plain JsonValue for Trystero.
      const target = [...linked]
      return target.length ? wshop.send(JSON.parse(JSON.stringify(m)), { target }) : Promise.resolve()
    },
    setToolHandler(cb) {
      toolHandler = cb
    },

    sendGame(payload: unknown, targetPeerId?: string) {
      if (opts.presenceOnly) return
      const targets = targetPeerId ? [targetPeerId].filter((p) => linked.has(p)) : [...linked]
      if (!targets.length) return
      // Cast through JSON so the payload is a plain JsonValue for Trystero.
      void gameAction.send(JSON.parse(JSON.stringify(payload)), { target: targets })
    },
    setGameHandler(cb) {
      gameHandler = cb
    },

    sendInvite(peerId: string, code: string) {
      const clean = normalizeJoinCode(code).slice(0, MAX_CODE_CHARS)
      if (clean.length < MIN_CODE_CHARS) return Promise.resolve(false)
      return sendInviteEnvelope(peerId, { t: 'offer', code: clean })
    },
    withdrawInvite(peerId: string) {
      return sendInviteEnvelope(peerId, { t: 'withdraw' })
    },
    declineInvite(peerId: string) {
      return sendInviteEnvelope(peerId, { t: 'decline' })
    },

    setHistory(cfg) {
      if (!historyOk) return // a caller's intent is overruled here, on purpose
      historyProvide = cfg.provide
      historyRequest = cfg.request
      historyRecords = cfg.onRecords
      // A provider installed after a peer asked answers that peer now. Without this the
      // switch only helped the next joiner, because a peer asks once and never again.
      if (historyProvide && historyPending.size) {
        const provide = historyProvide
        for (const peerId of [...historyPending]) void serveHistory(peerId, provide(peerId))
      }
      // A setting flipped after the room filled must still reach the peers already in it,
      // otherwise "ask for history" would only ever take effect on the next join.
      if (historyRequest) for (const [peerId, st] of peers) if (st.channel) void askHistory(peerId, st)
    },
    async answerHistory(peerId, records) {
      // Still a pull. Only a peer whose own request is outstanding can be answered, so
      // this cannot become a way to push history at someone who never asked.
      if (!historyOk || !historyPending.has(peerId)) return false
      return serveHistory(peerId, records)
    },
    historyCapable: () => historyOk,

    async sendChat(text: string, skipKeys?: ReadonlySet<string>, id: string = crypto.randomUUID(), ai: Pick<ChatMessage, 'by' | 'to'> = {}) {
      if (opts.presenceOnly) return []
      const sent: string[] = []
      const env = { t: 'chat', id, text: withBy(text, ai.by), ...ai } satisfies Envelope
      for (const [peerId, st] of peers) {
        if (!st.channel || isCut(peerId) || skipKeys?.has(st.info.pubKeyHex)) continue
        try {
          await msg.send(await st.channel.seal(enc.encode(JSON.stringify(env))), { target: peerId })
          sent.push(st.info.pubKeyHex)
        } catch {
          // gone mid-send; one peer must not keep the message from everyone after it
        }
      }
      return sent
    },

    async setName(name: string) {
      displayName = name.trim().slice(0, 32) || displayName
      // A presence peer drops {t:'name'} (msg.onMessage returns early there), so
      // announcing a rename to them is traffic nobody reads. Skipping it also leaves the
      // presence ratchet to the invite stream alone. Presence names refresh on handshake.
      await Promise.all([...peers].map(([peerId, st]) => tellName(peerId, st)))
    },

    sendDirect(to, m) {
      return isOne(to) && (!isCut(to.peerId) || endsCall(m)) && peers.get(to.peerId)?.info.direct ? sendTo(to.peerId, m) : Promise.resolve(false)
    },

    async sendFile(file: File, skipKeys?: ReadonlySet<string>, only?: One & { id: string; to?: string[]; more?: number }) {
      if (opts.presenceOnly || (only && !isOne(only))) return []
      const ready = [...peers.entries()].filter(
        ([peerId, st]) => st.channel && !isCut(peerId) && !skipKeys?.has(st.info.pubKeyHex) && (!only || (peerId === only.peerId && st.info.direct)),
      )
      if (!ready.length) return []
      const fileId = only?.id ?? crypto.randomUUID()
      const waits = opts.askFiles || !!only
      const total = Math.max(1, Math.ceil(file.size / CHUNK))
      const keyBytes = randomBytes(32)
      const aesKey = await aesKeyFromBytes(keyBytes)

      // Deliver the per-file key to each recipient over their ratchet. A peer that has
      // gone since `ready` was taken is dropped here rather than allowed to reject the
      // whole call, so losing one recipient does not cancel the file for the others.
      const recipients: typeof ready = []
      for (const [peerId, st] of ready) {
        const env: Envelope = {
          t: 'file',
          fileId,
          name: file.name,
          ftype: file.type || 'application/octet-stream',
          size: file.size,
          total,
          key: bytesToB64(keyBytes),
          ...(waits ? { ask: true as const } : {}),
          ...(only ? { direct: true as const, to: only.to, more: only.more } : {}),
        }
        try {
          await msg.send(await st.channel!.seal(enc.encode(JSON.stringify(env))), { target: peerId })
          recipients.push([peerId, st])
        } catch {
          /* gone before the offer landed; nothing to send them */
        }
      }
      if (!recipients.length) return []
      // Kept re-sendable for a while so a recipient can ask for pieces that never landed
      // (the 'fneed' branch above). Bounded in both count and time, since this holds the
      // whole file in memory.
      const now = Date.now()
      for (const [k, o] of outgoing) if (!o.sending && o.expires < now) outgoing.delete(k)
      if (outgoing.size >= MAX_OUTGOING_FILES) {
        // Never evict an entry whose first pass is still running, or one somebody may still
        // accept: its bytes are still needed. Among the rest, drop the one closest to expiry.
        const oldest = [...outgoing.entries()].filter(([, o]) => !o.sending && !o.waiting.size).sort((a, b) => a[1].expires - b[1].expires)[0]
        if (oldest) outgoing.delete(oldest[0])
      }
      const ids = recipients.map(([p]) => p)
      const out: Outgoing = {
        file,
        key: aesKey,
        total,
        sending: 0,
        expires: waits ? Date.now() + ACCEPT_TTL_MS : 0,
        waiting: new Set(waits ? ids : []),
        recipients: new Set(ids),
        repairs: new Map(),
        direct: only?.key,
      }
      outgoing.set(fileId, out)
      if (only) setTimeout(() => out.waiting.delete(only.peerId) && ev.onFileOver?.(fileId, false), ACCEPT_TTL_MS)
      const live = waits ? ids : await pushFile(fileId, out, ids)
      return recipients.filter(([peerId]) => live.includes(peerId)).map(([, st]) => st.info.pubKeyHex)
    },

    audioLevels() {
      const out = new Map<string, number>()
      // The timeline of RTCRtpSynchronizationSource.timestamp.
      const now = performance.timeOrigin + performance.now()
      for (const peerId of peers.keys())
        for (const r of currentPc(peerId)?.getReceivers() ?? []) {
          if (r.track?.kind !== 'audio' || typeof r.getSynchronizationSources !== 'function') continue
          const heard = r.getSynchronizationSources().filter((x) => now - x.timestamp < 500 && typeof x.audioLevel === 'number')
          if (heard.length) out.set(r.track.id, Math.max(...heard.map((x) => x.audioLevel ?? 0)))
        }
      return out
    },

    async addMedia(stream: MediaStream, meta?: unknown, only?: One) {
      if (opts.presenceOnly) return
      if (only) {
        if (!callsOk || !isOne(only)) return
        onlyFor.set(stream, { peerId: only.peerId, key: only.key })
      }
      activeStreams.set(stream, meta)
      // Authenticated peers only. room.addStream() without a target reaches every peer
      // Trystero has connected, including one still inside the handshake, and that peer
      // then received the stream a second time from the handshake path. Not awaited: the
      // queue can hold an offer for seconds, and the caller only needs it enqueued.
      for (const [peerId, st] of peers) if (st.channel) void offerMedia(peerId, stream, meta)
      syncAdaptLoop()
    },

    swapTrack(stream, old, track) {
      if (!activeStreams.has(stream)) return
      for (const peerId of peers.keys()) if (mediaChain.has(peerId)) queueMedia(peerId, () => sendTrack(peerId, stream, old, track))
    },

    relink() {
      for (const peerId of peers.keys()) relink(peerId)
    },

    describeScreen(stream, screen) {
      if (!activeStreams.has(stream)) return
      screens.set(stream, screen)
      for (const peerId of peers.keys()) void tellScreen(peerId, stream, screen)
    },

    removeMedia(stream: MediaStream) {
      activeStreams.delete(stream)
      screens.delete(stream)
      // The library finds what to take back by its track, which these have not.
      for (const [s, was] of silenced)
        if (was.stream === stream) {
          silenced.delete(s)
          if (was.pc.signalingState !== 'closed') was.pc.removeTrack(s)
        }
      room.removeStream(stream)
      onlyFor.delete(stream)
      syncAdaptLoop() // stops the loop when the last stream goes, as well as on leave()
    },

    async leave() {
      releaseUpdate()
      stopAdaptLoop()
      received.stop()
      // Before room.leave() closes every connection, so a teardown we asked for is not
      // read back as a pile of failures.
      stopTransportWatch()
      for (const s of activeStreams.keys()) room.removeStream(s)
      activeStreams.clear()
      silenced.clear()
      onlyFor.clear()
      screens.clear()
      mediaChain.clear()
      // A URL passed to onFileReceived belongs to the receiver, whose file card outlives
      // the room and revokes it when the card is removed.
      // Registered before the first await, so a join of this roomId issued right after
      // leave() is called already sees it.
      const leaving = room.leave()
      const settled = leaving.then(
        () => undefined,
        () => undefined,
      )
      leavingRooms.set(opts.roomId, settled)
      void settled.then(() => {
        if (leavingRooms.get(opts.roomId) === settled) leavingRooms.delete(opts.roomId)
      })
      await leaving
      peers.clear()
      for (const inc of incoming.values()) if (inc.timer) clearTimeout(inc.timer)
      incoming.clear()
      for (const [id, out] of outgoing) if (out.direct) ev.onFileOver?.(id, false)
      outgoing.clear()
      for (const [peerId, open] of [...offered]) for (const id of [...open.keys()]) endOffer(peerId, id)
      for (const pend of pendingChunks.values()) if (pend.timer) clearTimeout(pend.timer)
      pendingChunks.clear()
      closedFiles.clear()
      toolHandler = null
      gameHandler = null
      historyProvide = null
      historyRecords = null
      historyRequest = false
      historyServed.clear()
      historyPending.clear()
      historyHeld.clear()
      historyAsked.clear()
      historyTaken.clear()
      if (liveSessions.delete(api)) for (const turn of [...turns]) turn(api, false)
      if (active === api) active = null
    },
  }
  if (!opts.presenceOnly) {
    if (opts.primary || !active) active = api
    liveSessions.add(api)
    for (const turn of [...turns]) turn(api, true)
  }
  return api
}
