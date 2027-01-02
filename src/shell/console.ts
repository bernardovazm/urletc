// The console is the single composer-centric surface (monochrome, ChatGPT-like). On
// entry it auto-pilots: scans the clipboard and surfaces type-appropriate actions,
// joins your personal room (paired devices), and turns on nearby discovery (devices
// behind the same public IP meet in a derived room; see ARCHITECTURE section 5.4). It never
// auto-loads peer-authored scripts. Chat, clipboard cards, tool outputs, and files are
// collapsible cards in one feed; live media tiles and captions sit in their own
// collapsible strips above the composer; attachments + a "/" tool launcher live in the
// composer; the right panel (collapsed by default) lists devices/people by tier with
// mute/volume/verify controls.
//
// Four rendezvous tiers can be live at once, deduped by peerId:
//   personal: your own devices (pair link, persistent, gets media + auto-share)
//   nearby:   same public IP, zero-touch (untrusted: no auto-share, no local media)
//   code:     short speakable join code, ephemeral (gets media)
//   presence: opt-in "who is online", visible but not reachable (carries no content)
//
// Visible and reachable are different states, and the roster labels which one each row
// is in. A presence row carries a link button that invites that peer into the code room,
// which is the only way a visible peer becomes a reachable one.

import {
  AudioLines,
  BotMessageSquare,
  CaptionsOff,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleStop,
  Copy,
  Dices,
  Download,
  Eye,
  EyeOff,
  FileText,
  Image as ImageIcon,
  LayoutGrid,
  Link as LinkIcon,
  LinkOff,
  Lock,
  Maximize,
  Mic,
  MicOff,
  Minimize,
  Monitor,
  MonitorUp,
  MousePointerClick,
  PanelRightClose,
  MessageSquareLock,
  Paperclip,
  Pencil,
  PictureInPicture2,
  Pin,
  Plug,
  Power,
  QrCode,
  RadioTower,
  RefreshCw,
  Replace,
  ScreenShare,
  ScreenShareOff,
  Speech,
  ShieldCheck,
  SlidersHorizontal,
  Trash,
  TriangleExclamationPoint,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from 'lucide'
import type { CryptoCaps } from '../core/crypto'
import { MAX_CHAT_CHARS } from '../core/call-ops'
import { detectItems, detectPaste, handPasted, isTextField, type Detected } from '../core/clipboard'
import { t as tr, tp as trp, locale } from '../core/i18n'
import { CryptoUnsupportedError, loadOrCreateIdentity } from '../core/identity'
import { carriesKeyLink, carriesTermLink, maskKeyLinks } from '../core/key-links'
import { randomNickname } from '../core/nickname'
import { getItem, removeItem, setItem } from '../core/store'
import { CODE_LENGTH, abortProbes, codeRoom, generateJoinCode, nearbyRoom, normalizeJoinCode, publicIp } from '../p2p/discovery'
import { noteRelayOnlyAtLoad } from '../p2p/policy'
import { ensurePersonalSecret, onSecretReplaced, pairLink, personalRoom, resetPersonalSecret } from '../p2p/personal'
import type { Link, LogRecord, PageMessage, RoomLog } from '../p2p/log'
import { cleanFileName } from '../p2p/name-core.mjs'
import type {
  ChatMessage,
  HistoryRecord,
  InviteSignal,
  PeerLink,
  PeerTransport,
  ReceivedFile,
  RoomSession,
  RosterPeer,
  SessionEvents,
  SharedScreen,
  TransportState,
} from '../p2p/session'
import { markSound, sentRates, setShareMode, shareMode, type ShareMode } from '../p2p/uplink'
import type { Control } from '../term/control'
import { setTransientGuard } from '../tools/close-guard'
import { markActivity, titlePeople } from './attention'
import type { CaptionsHandle } from './captions'
import { streamed, worked } from './coffee'
import { createContext } from './context'
import { addGameHandler } from '../tools/room-handlers'
import {
  bringBack,
  cardOpen,
  dropOffers,
  endMine,
  framesPlay,
  hearOffer,
  isAgain,
  KEPT,
  keptOf,
  keyOf,
  MAX_PLAYERS,
  noteClosed,
  offersNow,
  onOffer,
  onPlaying,
  onRoom,
  playing,
  refusedLately,
  sameVideo,
  SITES,
  sweepOffers,
  takeWanted,
  want,
  wallOf,
  wantedNow,
  wasClosed,
  whatOf,
  type Offer,
} from '../tools/watch-core'
import { currentId, registry, type RoomCaps, type ToolManifest, type ToolModule } from './registry'
import { dueRoutines } from './ai/routines-core'
import type { AiChat, AiHost, FeedItem } from './ai/types'
import { Router } from './router'
import { setStudio, type SourceKind, type StageLayout, type StreamMeta, type StudioController, type StudioSource } from './studio'
import type { PcSoundShare } from './pc-sound'
import { DISPLAY_MEDIA_OPTIONS, screenShareSupport } from './screen-share'
import { marketTickers } from './ticker-markets'
import { weatherTicker } from './ticker-weather'
import { mountTickers } from './tickers'
import { countView } from '../core/metrics'
import { holdReports, noteConn, noteUse } from '../core/report'
import { isStaleChunk, staleToolNotice, toolToReopen } from './stale-tool'
import { button, copyText, el, openModal, setLabel, toast, waitingText, type Label } from './ui'
import { trackKeyboardInset } from './kb-inset'
import { linked } from './links'
import { previewsFor, setPreviews } from './previews'
import { followWidth } from './width'
import { addCode, chooseHidden, codesHidden, followChoice, textOf } from './codes'
import { startOccasions } from './occasions'
import { readSites } from './open-link'
import type { BoxDictation } from '../dictate/box'
import type { Direct } from './direct/private'
import { keep, kept, type DirectHost, type Person, type Who } from './direct/host'
import { holdScreen, onCallElsewhere, onScreenElsewhere } from './direct/lock'
import { openMic, warmMic, type MicLine, type MicOptions } from './mic'
import { micFill, micLevel } from './mic-level'
import { micSettings } from './mic-settings'
import { zoomable } from './zoom'
import { drawEmotes, emoteList } from './emotes'
import { icon, type IconNode } from './icons'

type Tier = 'personal' | 'nearby' | 'code' | 'presence'
/** Sidebar group order. */
const TIER_ORDER: Tier[] = ['personal', 'nearby', 'code', 'presence']
/** Which tier lists a device reachable on several, first match wins in mergedPeers(). A
 *  device sharing your code is listed in that code room rather than under nearby: two people
 *  on one network who joined the same code otherwise saw each other under Nearby while the
 *  code room they had both joined said it was still waiting for someone. `presence` is last,
 *  so a device you can also reach privately is never shown as an anonymous stranger. */
const LISTING_ORDER: Tier[] = ['personal', 'code', 'nearby', 'presence']
/** Tiers that carry composer traffic (chat + files). `presence` answers "who is online"
 *  and nothing else, so it is excluded here as well as from MEDIA_TIERS; the session it
 *  opens is additionally `presenceOnly`, which enforces the same thing one layer down.
 *  A device on two tiers gets a send once, over the first: the roster's order, so the
 *  message's tier label matches where the roster lists the device. */
const BROADCAST_TIERS: Tier[] = ['personal', 'code', 'nearby']
/** Tiers allowed to receive local camera/mic/screen, and the only tiers whose inbound
 *  streams are rendered. An allow-list on purpose: written as a deny-list
 *  (`t !== 'nearby'`), every tier added later would be opted in to publishing the local
 *  camera to it. */
const MEDIA_TIERS: Tier[] = ['personal', 'code']
/** Tiers whose sessions may replay what was said before a peer arrived. An allow-list for
 *  the same reason MEDIA_TIERS is one: `nearby` is strangers who happen to share a public
 *  IP and `presence` is every stranger running the app, so a deny-list would opt each new
 *  tier in to replaying the feed to them. joinRoomSession refuses it a second time, in the
 *  session layer, per ARCHITECTURE section 9.1. */
const HISTORY_TIERS: Tier[] = ['personal', 'code']
/** Tiers where a connection that never came up is reported: rooms entered by pairing or by
 *  code. On the nearby tier an announcement left behind by a device that has since gone
 *  looks the same as a device that cannot be reached, so reporting each one would be noise
 *  on a busy network. A connection that authenticated and then broke is reported on every
 *  tier in BROADCAST_TIERS. */
const UNREACHABLE_TIERS: Tier[] = ['personal', 'code']
const SIDE_NAMES = 6 // people named beside the page
const MAX_FAILURES = 8 // broken connections remembered at once
const HISTORY_KEY = 'history:v1'
const HISTORY_MAX = 500 // records kept on this device
const HISTORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
const HISTORY_MAX_BYTES = 256 * 1024 // serialized backstop: 500 x 4000 chars would be 2 MB
const HISTORY_BATCH_MS = 800 // quiet time before a peer's chunks render as one card
const HISTORY_CARD_CLASS = 'history-card' // marks a rendered store dump so deleting the store can retract it
const MAX_HISTORY_PROMPTS = 8 // simultaneous "they asked for earlier messages" cards
const MAX_PENDING_STREAMS = 16
const INVITE_TIMEOUT = 90_000 // an invite nobody answers stops claiming to be pending
const MAX_INBOUND_INVITES = 8 // prompts on screen at once, so a peer cannot paper the feed
// A #/join/<code> route, with the flags it may carry after "?" ("p=1", "private", "ai", "app"). A second
// "?" counts as "&": "?private" typed onto a link that already ends in "?p=1" still reads.
const JOIN_PATH = /^\/join\/([A-Za-z0-9-]{2,64})(?:\?([A-Za-z0-9=&?]{0,40}))?$/
const joinFlags = (query = '') => {
  const q = new URLSearchParams(query.replace(/\?/g, '&'))
  return { presence: q.get('p') === '1', private: q.has('private'), ai: q.has('ai'), app: q.has('app') }
}

export async function mountConsole(app: HTMLElement, caps: CryptoCaps): Promise<void> {
  app.replaceChildren()
  const p2pReady = caps.ed25519 && caps.x25519

  const sessions = new Map<Tier, RoomSession>()
  const rosters = new Map<Tier, RosterPeer[]>()
  let codeLabel = ''
  // A persistent room (#/r/<S>, ARCHITECTURE 5.6): its member secret, the live code derived
  // from it, and the tag its history goes by. The code room joined with that code is the room's
  // live half; joining any other code leaves the persistent room.
  let memberRoom: { secret: string; code: string; tag: string } | null = null
  // Tools that declare 'room' (Shells, Download App) follow the code room through RoomCaps.
  // Every change of codeLabel goes through setCodeLabel, so a subscriber never misses one. A
  // persistent room's live code is not handed to them: it is derived from the member secret
  // and joins the live room, so it is never shown or sent (ARCHITECTURE 5.6), and an agent
  // given it would show it in its tray.
  const roomSubs = new Set<(code: string | null) => void>()
  const toolCode = () => (codeLabel && !(memberRoom && codeLabel === memberRoom.code) ? codeLabel : null)
  /** The room this page is in, for what belongs to one room. */
  const roomPlace = () => (memberRoom && codeLabel === memberRoom.code ? `log:${memberRoom.tag}` : codeLabel)
  onRoom(roomPlace)
  /** Every code this page was told of, for keeping them out of what goes to a model: the feed still
   *  names rooms left since. */
  const knownCodes = new Set<string>()
  const noteCode = (code: string) => {
    knownCodes.add(code)
    addCode(code)
  }
  // Off the page and out of the address bar, for somebody who streams their screen. This tab's own room
  // is kept beside it then, since a reload has nothing in the address to go by.
  let codesChosen = () => {}
  await followChoice(() => codesChosen())
  const TAB_ROOM = 'urletc-room'
  const tabRoom = (() => {
    try {
      return location.hash.replace(/^#\/?$/, '') ? '' : (sessionStorage.getItem(TAB_ROOM) ?? '')
    } catch {
      return '' // no storage: the room used last
    }
  })()
  const tabCode = JOIN_PATH.exec(tabRoom)
  /** The secret of the persistent room whose own link this tab was opened with. */
  let linkedSecret = /^\/r\/([A-Za-z0-9_-]{22})$/.exec(tabRoom)?.[1] ?? ''
  const tabSecret = linkedSecret
  /** Keeps `path` for a reload where the address bar does not show it. */
  const keepForTab = (path: string) => {
    try {
      if (codesHidden() && path) sessionStorage.setItem(TAB_ROOM, path)
      else sessionStorage.removeItem(TAB_ROOM)
    } catch {
      // as above
    }
  }
  const setCodeLabel = (code: string) => {
    if (code === codeLabel) return
    codeLabel = code
    if (code) noteCode(code)
    for (const fn of [...roomSubs]) {
      try {
        fn(toolCode())
      } catch {
        // one tool's failure leaves the room change and the other tools alone
      }
    }
  }
  const roomCaps: RoomCaps = {
    code: toolCode,
    subscribe: (fn) => {
      roomSubs.add(fn)
      return () => void roomSubs.delete(fn)
    },
  }
  let nearbyState: 'searching' | 'on' | 'unavailable' | 'off' = p2pReady ? 'searching' : 'off'
  // No baked-in "me": a random nickname by default, renameable under Connect. The stored
  // name is read first and only a device that has none is given one, so an existing
  // device keeps the name it has been appearing under, including an older peer-N.
  let displayName = (await getItem<string>('display-name')) ?? ''
  if (!displayName) {
    displayName = randomNickname()
    void setItem('display-name', displayName)
  }
  let autoShare = (await getItem<boolean>('auto-share')) ?? false
  let clipboardClosed = (await getItem<boolean>('clipboard-closed').catch(() => undefined)) ?? false
  const verified = new Set<string>((await getItem<string[]>('verified')) ?? [])
  // Video from anyone outside your own paired devices starts covered (see coverTile). On by
  // default: a room link shown on a stream lets anyone watching join, and their first share
  // would otherwise land uncovered on the stage being broadcast.
  let coverVideo = (await getItem<boolean>('cover-video')) ?? true
  // The same for a picture sent as a file, which is not even decoded before that. Asked once for each
  // person: whose pictures were shown is kept.
  let coverPictures = (await getItem<boolean>('cover-pictures')) ?? true
  const letFrom = new Set((await getItem<string[]>('let-from')) ?? [])
  let linkPreviews = (await getItem<boolean>('link-previews')) ?? true
  // This device's TURN relay, as Settings stored it (the normalized list, never the raw
  // paste). Handed to the engine when it loads; null falls back to the deployment's relay.
  let turnServers = (await getItem<RTCIceServer[]>('turn-servers')) ?? null
  // Relay only (Settings): connections go through the relay alone, so peers never see
  // this device's addresses. On with no relay configured means rooms stay unjoined. Read
  // once: the policy is page-wide and fixed by the first join (session.ts), so a change
  // applies from the next load.
  const relayOnly = (await getItem<boolean>('relay-only')) ?? false
  noteRelayOnlyAtLoad(relayOnly)
  // Rooms off (Connect): this device joins no room and contacts no relay or STUN server,
  // so it is reachable by no one and the tools run alone. Kept across reloads.
  let offline = (await getItem<boolean>('p2p-off')) ?? false
  let relayMissingSaid = false
  // Relay only held a join back for want of a relay, so a relay saved later reconnects.
  let relayHeld = false
  // A code room asked for while joins were held back (rooms off, or relay only with no
  // relay). It is joined once they can be, instead of being forgotten with the refusal.
  let pendingCode = ''
  let offlineSwitch: Promise<unknown> = Promise.resolve()
  // Rooms off holds for the device, so every tab of it follows a change made in one: a tab
  // left joined would keep the device reachable.
  const roomsChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('wt-rooms') : null

  // ---------- replayable feed history ----------
  // Local, encrypted at rest, capped by count, age and serialized size. Two extra
  // fields on top of the wire record decide what may ever leave this device:
  //   tier      where the entry came from. A nearby stranger's message is kept (it is
  //             your feed) but is never replayed to anyone, because their words are not
  //             yours to hand on.
  //   replayed  set on anything a peer handed us. Those are never re-served, so history
  //             cannot launder through a chain of peers and one holder's opt-out cannot
  //             be undone by the next holder along. You only ever share what you saw live.
  // `room` is where a received record was witnessed and `rooms` where this device's own
  // message went, so a code room is answered with what was said in that room alone.
  type StoredRecord = HistoryRecord & { tier: Tier | 'me'; replayed?: boolean; room?: string; rooms?: string[] }
  let transcript: StoredRecord[] = []
  try {
    const raw = await getItem<StoredRecord[]>(HISTORY_KEY)
    if (Array.isArray(raw)) transcript = raw.filter((r) => !!r && typeof r.id === 'string' && typeof r.ts === 'number' && typeof r.text === 'string')
  } catch {
    /* an unreadable store starts empty rather than refusing to boot */
  }
  // Messages on screen this page, from any source (the room log, live chat or a replayed
  // history card), keyed by author and id: "d:<deviceId>|<id>". A writer picks its record id,
  // so an id alone does not name a message, and another member reusing one must neither
  // hide nor replace the original. A message that reaches this device twice (the log and a
  // peer's replay) shows once.
  const shownIds = new Set<string>()
  const msgKey = (deviceId: string, id: string) => `d:${deviceId}|${id}`
  // Stored history, keyed the same way: a replayer naming another author for a known id must
  // not keep the real message out of the store by arriving first.
  const seenIds = new Set<string>(transcript.map((r) => msgKey(r.deviceId, r.id)))
  // Sending and receiving are separate decisions with separate defaults. Paired devices
  // are your own machines, so sending defaults on there. A code room defaults off: a code
  // travels, and whoever it was forwarded to would otherwise get everything
  // said before they arrived.
  let shareToDevices = (await getItem<boolean>('history-share-devices')) ?? true
  let shareToCode = (await getItem<boolean>('history-share-code')) ?? false
  let askOnJoin = (await getItem<boolean>('history-ask')) ?? true
  // Invites sent from here, keyed by the target's pubKeyHex, so a row can show pending state and
  // offer a cancel. Cleared when they become reachable, decline, or the timeout fires.
  const pendingInvites = new Map<string, { peerId: string; code: string; timer: number }>()
  // Inbound invite prompts still on screen, keyed by peerId: at most one per peer.
  const inboundInvites = new Map<string, HTMLElement>()
  // Files offered over nearby and not answered yet, by peer and offer.
  const offerCards = new Map<string, HTMLElement>()
  const acceptedFiles = new Set<string>() // by hand, named as those
  // Declared here rather than beside startPresence() because syncCodeUrl() reads it, and
  // syncCodeUrl runs from the deep-link router, which dispatches long before the presence
  // bootstrap further down would have initialised it.
  let presenceWanted = false
  /** Switch the public list, from Connect or an invitation. Settings writes the same key and
   *  sends the same event, and the handler below (wt:presence) does the joining. */
  const setPresence = (on: boolean) => {
    void setItem('presence-on', on)
    window.dispatchEvent(new CustomEvent('wt:presence', { detail: on }))
  }
  // ---------- transport trouble ----------
  // The roster says whether a peer authenticated; this says whether the connection under
  // it is up. Keyed by tier and peerId together, so a device reachable on two tiers is
  // never judged by the other tier's connection. Only trouble is stored: a healthy
  // connection is the absence of an entry.
  const transports = new Map<string, { tier: Tier; state: TransportState }>()
  const transportKey = (tier: Tier, peerId: string) => `${tier}|${peerId}`
  /** Connections that could never be built, by peerId, which the chip counts. Kept after
   *  the attempt ends, because such a peer never reaches the roster at all. */
  const failures = new Map<string, Tier>()
  /** Authenticated connections that broke, by identity key, so each is said once. Not
   *  counted on the chip: a device that goes without saying goodbye (a laptop closed, a
   *  phone that dropped the tab, a browser killed) breaks its connection exactly as a
   *  network fault does, and a count of those only grew, so a room read "6 failed" for six
   *  visitors that had left. What the chip counts is what a relay in Settings can fix. */
  const lost = new Map<string, Tier>()
  /** The P2P engine once loaded. Its relay state is read from it when a failure is
   *  reported, since Settings can change the relay at any moment. */
  let engine: typeof import('../p2p/session') | null = null
  // Sounds muted from the roster, as `${peerId} ${Sound}`. Showing a covered source is about the
  // picture, so it must not give the sound back, and a stream they add later starts muted too.
  const mutedSounds = new Set<string>()
  const soundSyncs = new Set<() => void>() // the roster's sound controls, which follow those on the pictures
  const pendingStreams = new Map<string, Array<[MediaStream, unknown]>>()
  const localStreams = new Map<MediaStream, StreamMeta>() // own published streams and their metadata
  const micLines = new Map<MediaStream, MicLine>() // what is done to the microphone in them

  // Chromeless stage view for OBS/scenes: #/stage/<code> renders only the video stage,
  // joins just that code room, and publishes nothing (pure viewer). Detected at mount so
  // the auto-pilot can skip the personal/nearby tiers.
  // A shared #/join link can carry flags after "?": "p=1", meaning the sender has the online
  // list on, and "private" (see privateCode). Read before anything rewrites the hash, which
  // the first syncCodeUrl() does. p=1 is only ever a question, and it is persisted rather
  // than answered here: see offerPresence.
  const mountJoin = JOIN_PATH.exec(location.hash.replace(/^#/, ''))
  const invitedToPresence = !!mountJoin && joinFlags(mountJoin[2]).presence
  // Opened by its bare address, or in the room this browser was in already: nobody sent it. The room is
  // asked for here, before a join stores another one.
  const roomBefore = getItem<string>('join-code').then(
    (x) => normalizeJoinCode(x ?? ''),
    () => '',
  )
  const bareAddress = /^#?\/?$/.test(location.hash)
  // The code room a "private" link named. Video from that room's code tier then shows without
  // a cover (needsCover), the way a call shows its video to whoever was invited to it. Only
  // that tier of that one room: nearby, the public list and any other room keep the cover.
  // It lives in the address bar, written from this state like p=1, so a reload keeps it and
  // the room link copied here passes it on.
  const cameBy = mountJoin ?? tabCode
  const cameAlone = async () => (cameBy ? normalizeJoinCode(cameBy[1]) === (await roomBefore) : bareAddress)
  let privateCode = cameBy && joinFlags(cameBy[2]).private ? normalizeJoinCode(cameBy[1]) : ''
  const privateRoomOpen = () => !!codeLabel && codeLabel === privateCode
  const stageRoute = /^#\/stage\/([A-Za-z0-9-]{2,64})$/.exec(location.hash)
  const stageViewCode = stageRoute ? stageRoute[1] : null
  const stageView = !!stageViewCode
  // A read link (#/v/<R>) only reads the room log: it joins no room, so like the stage view
  // it is decided at mount and the auto-pilot stops before any join.
  const logViewRoute = /^#\/v\/([A-Za-z0-9_-]{64})$/.exec(location.hash)
  const logView = logViewRoute ? logViewRoute[1] : null

  // ---------- who this device is connected to (ARCHITECTURE 5.10) ----------
  let direct: Direct | null = null // private messages and calls, once there was one
  // Those alone it was connected to before the page was loaded again. So it is, and nothing goes to
  // anybody else, until the rest is there.
  const boxWasFor: readonly Who[] = p2pReady && !stageView && !logView ? kept('to') : []
  /** Those alone this tab is connected to, none for everybody. */
  const boxFor = (): readonly Who[] => direct?.to() ?? boxWasFor
  /** Whom alone what is written goes to: those, or whoever is in a private call with this device. */
  const writeFor = (): readonly Who[] => direct?.boxFor() ?? boxWasFor
  // Those it was disconnected from one by one, by identity key, which nobody chooses. For this tab, over
  // a reload too. A room is joined and not peered, so the connection itself stays: nothing passes over it.
  /** `ignored` on the public list alone; `rooms`, the code rooms they were met in. */
  type Apart = Who & { ignored?: boolean; rooms?: string[] }
  const apart = new Map<string, Apart>((stageView || logView ? [] : kept('cut')).map((w) => [w.key, w]))
  // Whoever else was here while it was connected to some alone. Disconnecting the last of those leaves
  // it with nobody, also where one of these is away at that moment.
  const others = new Map<string, Apart>()
  const cutKey = (key: string) => (boxFor().length ? key !== ownKeyHex && !boxFor().some((w) => w.key === key) : apart.has(key))
  /** By key, and with only some connected their page has to take what is private: a stage view goes by
   *  the same key as the page of whoever broadcasts it. */
  const linkTo = (p: RosterPeer): PeerLink => (cutKey(p.pubKeyHex) || (boxFor().length && !p.direct) ? 'cut' : boxFor().length ? 'few' : 'all')
  /** By either side. The public list connects nobody, so there it is who was put apart by name. */
  const isCut = (p: RosterPeer, tier: Tier) => (tier === 'presence' ? apart.has(p.pubKeyHex) : p.link === 'cut' || linkTo(p) === 'cut')
  /** In a room with this device and not connected to it, once each. */
  const cutPeers = () => {
    const out = new Map<string, { tier: Tier; peer: RosterPeer }>()
    for (const tier of LISTING_ORDER)
      for (const peer of rosters.get(tier) ?? []) if (peer.ready && isCut(peer, tier) && !out.has(peer.pubKeyHex)) out.set(peer.pubKeyHex, { tier, peer })
    return out
  }
  /** Notes who is here and not connected, for when they are away. */
  const noteApart = () => {
    const only = boxFor().length > 0
    if (!only) others.clear()
    let fresh = false
    for (const [key, { tier, peer }] of cutPeers()) {
      if (tier === 'presence' || !cutKey(key)) continue
      const { name, deviceId } = peer
      if (only) others.set(key, { ...others.get(key), key, name, deviceId })
      if (!codeLabel || !(rosters.get('code') ?? []).some((p) => p.pubKeyHex === key)) continue
      for (const w of [others.get(key), apart.get(key)])
        if (w && !w.rooms?.includes(codeLabel)) {
          w.rooms = [...(w.rooms ?? []), codeLabel]
          fresh = true
        }
    }
    if (fresh) keep('cut', [...apart.values()])
  }
  /** Somebody who has this room's address is not to read what is said in it now, here or away. */
  const roomIsApart = () => boxFor().length > 0 || [...apart.values()].some((w) => w.rooms?.includes(codeLabel))

  // ---------- merged view over all tiers ----------
  const mergedPeers = (): Array<{ tier: Tier; peer: RosterPeer }> => {
    const seen = new Set<string>()
    const out: Array<{ tier: Tier; peer: RosterPeer }> = []
    for (const tier of LISTING_ORDER) {
      for (const p of rosters.get(tier) ?? []) {
        if (seen.has(p.peerId)) continue // same device reachable via two tiers
        seen.add(p.peerId)
        if (!isCut(p, tier)) out.push({ tier, peer: p })
      }
    }
    return out
  }
  /** Peers a message can actually reach. The presence tier is left out: the public list
   *  carries no content, so composing while only presence peers are connected must still
   *  queue to the outbox. */
  const reachableCount = () => mergedPeers().filter((x) => x.peer.ready && BROADCAST_TIERS.includes(x.tier)).length
  /** Peers already counted as having arrived, keyed by public key. A roster is re-emitted on
   *  every rename and every ready flip, and one device reachable on two tiers holds two
   *  peerIds, so peerId-keyed bookkeeping would report one arrival several times. The set is
   *  replaced rather than added to, so a peer that leaves and comes back counts again. */
  let arrivedKeys = new Set<string>()
  /** Mark the tab for peers that were not on the previous roster. Presence is left out for
   *  the reason it is left out of BROADCAST_TIERS: it lists every stranger running the app,
   *  none of whom can reach this device, so counting it would report the internet rather
   *  than the user's own room. */
  const noteArrivals = () => {
    const now = new Set(
      mergedPeers()
        .filter((x) => x.peer.ready && BROADCAST_TIERS.includes(x.tier))
        .map((x) => x.peer.pubKeyHex),
    )
    for (const k of now) if (!arrivedKeys.has(k)) markActivity()
    arrivedKeys = now
  }
  /** Who is connected, beside the page while the panel of people is put away. */
  const sideWho = el('div', { class: 'side-who', 'aria-hidden': 'true' })
  let namesOn = true // switched in Connect
  const showNames = () => sideWho.classList.toggle('hidden', !namesOn)
  // A name lights up while that device's voice is heard, as in a call. The level comes from its packets
  // (session audioLevels), so nothing here decodes or analyses a sound for it, and a voice covered or
  // muted on this device still shows that it talks.
  const TALK_LEVEL = 0.02 // about -34 dBov: a voice, above the hiss of a quiet room
  const TALK_HOLD_MS = 450 // between words
  const talkedAt = new Map<string, number>() // by identity key
  let talking = new Set<string>()
  const keyOfPeer = (peerId: string | null) => (peerId === null ? '' : (mergedPeers().find((x) => x.peer.peerId === peerId)?.peer.pubKeyHex ?? ''))
  const talkMark = (key: string, cls = '') => ({ 'data-talk': key, class: [cls, talking.has(key) ? 'talking' : ''].filter(Boolean).join(' ') })
  const listenTalk = () => {
    const voices = stageTiles.filter((x) => x.peerId !== null && soundOfKind(x.kind) === 'voice' && x.stream.getAudioTracks().length > 0)
    if (!voices.length && !talking.size) return
    const levels = new Map<string, number>()
    for (const s of sessions.values()) for (const [id, v] of s.audioLevels()) levels.set(id, Math.max(v, levels.get(id) ?? 0))
    const now = Date.now()
    for (const x of voices) if (x.stream.getAudioTracks().some((t) => (levels.get(t.id) ?? 0) >= TALK_LEVEL)) talkedAt.set(keyOfPeer(x.peerId), now)
    for (const [k, at] of talkedAt) if (now - at >= TALK_HOLD_MS) talkedAt.delete(k)
    const next = new Set([...talkedAt.keys()].filter(Boolean))
    if (next.size === talking.size && [...next].every((k) => talking.has(k))) return
    talking = next
    for (const e of document.querySelectorAll<HTMLElement>('[data-talk]')) e.classList.toggle('talking', talking.has(e.dataset.talk ?? ''))
  }
  /** What a device shares that is on the stage here, as icons beside its name. */
  const sharesOf = (key: string) => {
    const kinds = new Set(stageTiles.filter((x) => x.peerId !== null && keyOfPeer(x.peerId) === key).map((x) => x.kind))
    return [...(kinds.has('screen') ? [icon(Monitor, 'xs')] : []), ...(kinds.has('cam') ? [icon(Video, 'xs')] : [])]
  }
  /** The tab says who is connected, as it is read while another one is in front. */
  const nameTab = () => {
    if (stageView) return
    const ready = offline ? [] : mergedPeers().filter((x) => x.peer.ready)
    const people = [...new Map(ready.filter((x) => BROADCAST_TIERS.includes(x.tier)).map((x) => [x.peer.pubKeyHex, x.peer.name])).entries()]
    const names = people.map(([, name]) => name)
    const listed = ready.filter((x) => x.tier === 'presence').length
    titlePeople(names)
    const line = (text: string, dot = '', key = '') =>
      el('div', key ? talkMark(key) : {}, [el('span', { text }), ...(key ? sharesOf(key) : []), ...(dot ? [el('i', { class: `dot ${dot}` })] : [])])
    // Not on a screen that others are watching, as the panel folds its list then.
    if (!ready.length || watched()) return sideWho.replaceChildren()
    sideWho.replaceChildren(
      ...people.slice(0, SIDE_NAMES).map(([key, name]) => line(name, 'ok', key)),
      ...(names.length > SIDE_NAMES ? [line(`+${names.length - SIDE_NAMES}`)] : []),
      ...(listed ? [line(trp(listed, '{n} on the public list', '{n} on the public list'), 'seen')] : []),
    )
  }
  const isPresent = (peerId: string) => mergedPeers().some((x) => x.peer.peerId === peerId)
  /** Whether a tier that carries media still reaches this peer. Inbound media is taken only
   *  on those tiers, so a peer left only on nearby or presence has no live stream here. */
  const onMediaTier = (peerId: string) => MEDIA_TIERS.some((t) => (rosters.get(t) ?? []).some((p) => p.peerId === peerId))
  /** Send to every connected device exactly once, across all tiers. Returns count. */
  /** One id per message, minted once and reused across tiers, so a device reachable on
   *  two tiers stores one record and a later replay dedupes against it. */
  /** The identity keys reached, so a sender can be told who got it. */
  async function sendChatAll(text: string, id: string, tiers: Tier[] = BROADCAST_TIERS, ai?: Pick<ChatMessage, 'by' | 'to'>): Promise<string[]> {
    const sent = new Set<string>()
    for (const tier of tiers) {
      const s = sessions.get(tier)
      if (s) for (const k of await s.sendChat(text, sent, id, ai)) sent.add(k)
    }
    const reached = [...sent]
    if (reached.length) noteUse('message')
    if (reached.length) void worked()
    return reached
  }
  /** Per tier, and one tier's failure must not swallow the others: these run in sequence
   *  so a device reachable on two tiers is not sent the same megabytes twice, which also
   *  meant a throw on the first tier silently cancelled the file for every later one. */
  async function sendFileAll(file: File): Promise<string[]> {
    // Every receiver refuses one over this (MAX_FILE_CHUNKS in session.ts), after it reads "Sent" here.
    if (file.size > 2 * 1024 ** 3) throw new Error(tr('files over 2 GB cannot be sent'))
    const sent = new Set<string>()
    const failed: string[] = []
    for (const tier of BROADCAST_TIERS) {
      const s = sessions.get(tier)
      if (!s) continue
      try {
        for (const k of await s.sendFile(file, sent)) sent.add(k)
      } catch (e) {
        failed.push(`${tier}: ${(e as Error).message}`)
      }
    }
    if (failed.length && !sent.size) throw new Error(failed.join('; '))
    if (failed.length) sys(tr('Some devices did not get "{name}" ({errors}).', { name: file.name, errors: failed.join('; ') }))
    const reached = [...sent]
    if (reached.length) noteUse('file')
    if (reached.length) void worked()
    return reached
  }

  /** Who a message or file went to, by the names the roster shows. A send that reached
   *  nobody, or a pasted image that never left this device, read like one everyone got. */
  const nameOf = (key: string): string => {
    const hit = mergedPeers().find((x) => x.peer.pubKeyHex === key) ?? cutPeers().get(key)
    return hit ? peerLabel(hit.peer, hit.tier) : tr('a device that left')
  }
  const listOf = (names: readonly string[]): string => {
    const shown = names.length > 5 ? [...names.slice(0, 4), trp(names.length - 4, '{n} other', '{n} others')] : names
    return new Intl.ListFormat(locale(), { type: 'conjunction' }).format(shown)
  }
  const namesOf = (keys: readonly string[]): string => listOf(keys.map(nameOf))
  const deliveryLine = (text: string) => el('div', { class: 'sent-to muted small', text })
  /** `keys` null: queued until a device joins. */
  const setDelivery = (line: HTMLElement, keys: readonly string[] | null) => {
    const text =
      keys === null
        ? tr('Not sent yet: no device is connected. It goes to your own devices, or to whoever joins this code.')
        : keys.length
          ? tr('Sent to {names}', { names: namesOf(keys) })
          : tr('Sent to no one: no device is connected.')
    // Several names take a second line, which on a phone fell under the message box.
    keepBottom(() => (line.textContent = text))
  }

  // Messages typed while no one is connected are queued and delivered as soon as a
  // device joins. The composer never refuses to send.
  // Each entry remembers the code room it was typed in. One typed for room A and still
  // queued after a switch went to the first peer of room B, a stranger's room included.
  const outbox: Array<{ text: string; id: string; code: string; line?: HTMLElement }> = []
  let flushingOutbox = false
  // A queued message waits for this person's devices or the code room it was typed in, never
  // for nearby: the first device to appear there is whoever shares the public IP, a stranger on
  // a carrier or office network, and the composer reads "Message your devices".
  const QUEUE_TIERS: Tier[] = ['personal', 'code']
  // Nor to a page that has not said yet whether it is connected to this one: it would drop the
  // message, which then reads as sent and is gone from here.
  const queueReachable = () => {
    const there = mergedPeers().filter((x) => x.peer.ready && QUEUE_TIERS.includes(x.tier))
    return there.length > 0 && !there.some((x) => x.peer.fresh)
  }
  async function flushOutbox() {
    if (flushingOutbox || !outbox.length || boxFor().length || !queueReachable()) return // for the room, not for a few of it
    flushingOutbox = true
    let delivered = 0
    try {
      while (outbox.length && !boxFor().length && queueReachable()) {
        const keys = await sendChatAll(outbox[0].text, outbox[0].id, QUEUE_TIERS)
        if (!keys.length) break
        const done = outbox.shift()
        if (done?.line) setDelivery(done.line, keys)
        delivered++
      }
    } finally {
      flushingOutbox = false
    }
    if (delivered) sys(trp(delivered, 'Delivered {n} queued message.', 'Delivered {n} queued messages.'))
  }

  // A bare alphanumeric token in chat may be a join code ("k4mn2x"). Only the shape
  // generateJoinCode() mints, CODE_LENGTH characters of its alphabet including a digit, may
  // auto-join: ordinary replies such as "10min", "1080p" or "win11" also carry a digit,
  // and auto-joining one leaves the room for a guessable one. Any other digit-bearing
  // token, and a digit-less one of the generated shape, gets an explicit Join button.
  const chatCodeCandidate = (text: string): { code: string; auto: boolean } | null => {
    const t = text.trim().toLowerCase()
    if (!/^[a-z0-9]{4,20}$/.test(t)) return null
    const generated = t.length === CODE_LENGTH && /^[2-9a-hj-km-np-z]+$/.test(t)
    if (/\d/.test(t)) return { code: t, auto: generated }
    return generated ? { code: t, auto: false } : null
  }

  // ---------- feed ----------
  // Announces what arrives, since nothing else tells a screen reader a card was added. Not
  // the feed itself: a history replay inserted at the top would be read out whole.
  const announcer = el('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite' })
  const announce = (text: string) => {
    announcer.textContent = text.slice(0, 200)
  }
  const feedInner = el('div', { class: 'feed-inner' })
  const feed = el('div', { class: 'feed' }, [feedInner])
  // Back to the newest item after scrolling up. addCard follows new content by pinning
  // scrollTop to scrollHeight, which only ever moves the feed one way; this is the way back.
  // The control docks on a zero-height sticky rail inside the scrollport (see .jump-dock),
  // so it costs the last card no layout height and it inherits the feed's own content box,
  // which is what keeps it inside the stable scrollbar gutter the composer is aligned to.
  const jumpToLatest = () => {
    // The sheet neutralizes CSS transitions under prefers-reduced-motion, but a scroll asked
    // for in script carries its own behaviour and would ignore that, so it is read here.
    feed.scrollTo({ top: feed.scrollHeight, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }
  const jumpDock = el('div', { class: 'jump-dock' }, [button(tr('Jump to latest'), jumpToLatest, 'jump-latest', tr('Scroll the feed back to the newest item'))])
  feed.append(jumpDock)
  /** Distance from the bottom still counted as "at the bottom". Sub-pixel layout and the
   *  feed's own bottom padding both leave a remainder that is not a user scrolling away. */
  const AT_BOTTOM_PX = 24
  // Shown once the feed is most of a screen away from the newest item. A few rows up, the
  // control sat on top of the tool card being read (a forecast, a price list) while the
  // newest item was one flick away. Never over the start screen: only status lines are below
  // it, and in a short window the control covered its buttons.
  const belowView = () => feed.scrollHeight - feed.scrollTop - feed.clientHeight
  /** How much of the feed is in sight: it can run on under the message box (tokens.css, --below). */
  const inSight = () => feed.clientHeight - (parseFloat(getComputedStyle(feed).scrollPaddingBottom) || 0)
  /** Whether the newest item was in view when the feed last scrolled or its content changed. */
  let atBottom = true
  const follows = () => !empty.isConnected
  let seenHeight = 0
  let seenTop = 0
  const syncJumpLatest = () => {
    // No height: an expanded stage hides the feed, which keeps its place for when it is back.
    if (!feed.clientHeight) return
    const below = belowView()
    const height = inSight()
    // At another height than the observer below last saw, the feed shrank and the observer has
    // yet to follow, unless this is someone scrolling up.
    if (height === seenHeight || feed.scrollTop < seenTop) atBottom = below <= AT_BOTTOM_PX
    seenTop = feed.scrollTop
    jumpDock.classList.toggle('on', !empty.isConnected && below > Math.max(AT_BOTTOM_PX, height * 0.75))
  }
  /** Makes a change that can grow the newest item or shrink the feed, and keeps the newest
   *  item in view if it was. */
  const keepBottom = (change: () => void) => {
    const follow = belowView() <= AT_BOTTOM_PX && follows()
    change()
    if (follow) feed.scrollTop = feed.scrollHeight
  }
  setPreviews({ off: () => offline, keepEnd: keepBottom })
  // A feed image is a preview capped at 300px; pressing it shows the image at full size
  // over the page. Escape, a press anywhere or the close button puts it away.
  const LIGHTBOX_MAX = 4096 // longest side of the full-size view, in canvas pixels
  const openLightbox = (img: HTMLImageElement) => {
    if (!img.complete || !img.naturalWidth) return
    // Painted from the decoded preview rather than reloaded from its URL: a pasted image's
    // blob URL is revoked as soon as the preview has loaded. Scaled down past LIGHTBOX_MAX,
    // since a phone photo at full size is a canvas of hundreds of megabytes, and past the
    // canvas size limit of some browsers it paints nothing at all.
    const scale = Math.min(1, LIGHTBOX_MAX / Math.max(img.naturalWidth, img.naturalHeight))
    const w = Math.round(img.naturalWidth * scale)
    const h = Math.round(img.naturalHeight * scale)
    const full = el('canvas', { width: String(w), height: String(h), role: 'img', 'aria-label': img.alt }) as HTMLCanvasElement
    full.getContext('2d')?.drawImage(img, 0, 0, w, h)
    // Close is the dialog's one control, so Tab stays on it.
    const m = openModal(img.alt || tr('Image'), { cls: 'lightbox' })
    const closeBtn = button(tr('Close'), m.close, 'ghost', tr('Close the full-size image'))
    m.box.append(full, closeBtn)
    m.box.addEventListener('click', m.close)
    closeBtn.focus()
  }
  const opensPreviews = (root: HTMLElement) => {
    root.addEventListener('click', (e) => {
      const img = (e.target as HTMLElement).closest<HTMLImageElement>('img.preview')
      if (img) openLightbox(img)
    })
    root.addEventListener('keydown', (e) => {
      const img = (e.target as HTMLElement).closest<HTMLImageElement>('img.preview')
      if (!img || (e.key !== 'Enter' && e.key !== ' ')) return
      e.preventDefault()
      openLightbox(img)
    })
  }
  opensPreviews(feed)
  // Every preview in the feed, a tool card's included, opens by keyboard too.
  new MutationObserver(() => {
    for (const img of feedInner.querySelectorAll<HTMLImageElement>('img.preview:not([tabindex])')) {
      img.tabIndex = 0
      img.setAttribute('role', 'button')
      img.title = tr('Show at full size')
    }
  }).observe(feedInner, { childList: true, subtree: true })
  const screenCapture = screenShareSupport().capture
  // A phone comes to join, not to share: no Android browser can capture the screen, and iOS
  // only since 27. There the start screen leads with the code, and where the phone can share,
  // the composer's button does it.
  const sharesFirst = screenCapture && !matchMedia('(pointer: coarse)').matches
  const allTools: HTMLElement = button([icon(Wrench), tr('See the tools')], () => openTools('', allTools, true), 'ghost')
  /** The name and the room, to change where they are read. Filled in once both exist. */
  const startWho = el('div', { class: 'row start-who' })
  const startShare = button([icon(ScreenShare), tr('Share my screen')], () => startScreen(), 'primary')
  /** The public list, for whoever came by themselves. Filled in by syncList. */
  const startList = el('div', { class: 'start-list hidden' })
  const empty = el('div', { class: 'empty' }, [
    el('div', { class: 'big', text: 'urletc' }),
    ...(p2pReady && !logView
      ? [
          startWho,
          el('div', { class: 'row empty-start' }, [
            ...(sharesFirst ? [startShare] : []),
            button([icon(RadioTower), tr('Join with a code')], () => askCode(), sharesFirst ? 'ghost' : 'primary'),
            allTools,
          ]),
          startList,
        ]
      : []),
  ])
  feedInner.append(empty)
  feed.addEventListener('scroll', syncJumpLatest, { passive: true })
  // Content that grows after it is appended (an image decoding, an OCR result landing, a
  // card being collapsed) changes the distance to the bottom with no scroll event of its own.
  // The feed itself shrinks from below when the message box takes another line or a phone's
  // keyboard opens, which covered the newest item for whoever was reading it. Not while a
  // field in the feed has the focus: a tall card's field would leave the view instead.
  const sizes =
    'ResizeObserver' in window
      ? new ResizeObserver((changes) => {
          feed.style.setProperty('--under', `${captionsRow.offsetHeight + composerWrap.offsetHeight}px`)
          if (!feed.clientHeight) return
          seenHeight = inSight()
          if (atBottom && follows() && changes.some((c) => c.target !== feedInner) && !feed.contains(document.activeElement)) feed.scrollTop = feed.scrollHeight
          syncJumpLatest()
        })
      : null
  // Every feed item (card, message, even system lines) can be removed with its own delete
  // button, revealed on hover where there is one and always visible where there is not;
  // `onRemove` lets tool cards deactivate cleanly first, told whether it was their own button.
  const removers = new WeakMap<Element, (closed?: boolean) => void>()
  // Touch has no hover to reveal the per-card delete control with. Revealing it for every
  // card wherever hover was absent put a delete icon on every row of a full feed, so a tap
  // on a card reveals that card's controls, exactly one at a time, and a tap anywhere else
  // puts them away. The reveal does not arm delete: copy sits a few pixels from it, and a
  // thumb aimed at copy that landed on an armed delete took the card in one tap. Delete
  // then costs two presses of its own on touch as with a mouse. Keyed by pointerType and not
  // by a media query: a hybrid device with both a mouse and a screen gets the hover path
  // from one and this path from the other.
  const TOUCH_REVEAL_MS = 6000
  const touchReveal = new WeakMap<Element, { reveal: (ms: number) => void; hide: () => void }>()
  let revealedItem: HTMLElement | null = null
  const clearRevealed = () => {
    if (!revealedItem) return
    touchReveal.get(revealedItem)?.hide()
    revealedItem = null
  }
  // Anything that handles its own pointer input is not a tap on the card. `canvas` and
  // `video` are here for the tool cards that are themselves a pointer surface: a game rendered in the
  // feed would otherwise pop a delete control on every move.
  const INTERACTIVE = 'button, a, input, select, textarea, label, summary, canvas, video, [contenteditable], [role="button"], [tabindex]'
  let tapItem: HTMLElement | null = null
  let tapX = 0
  let tapY = 0
  let tapScroll = 0
  const elOf = (t: EventTarget | null): HTMLElement | null => (t instanceof Element ? (t as HTMLElement) : null)
  document.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType === 'mouse') document.documentElement.classList.remove('touch-input')
    },
    { passive: true },
  )
  document.addEventListener('pointerdown', (e) => {
    // Which input is in use, for the CSS that keeps hidden controls untappable by touch. A
    // hybrid device with a mouse reports hover, so a media query alone missed its screen.
    document.documentElement.classList.toggle('touch-input', e.pointerType === 'touch')
    if (e.pointerType !== 'touch') return
    const t = elOf(e.target)
    tapItem = t?.closest<HTMLElement>('.feed-item') ?? null
    tapX = e.clientX
    tapY = e.clientY
    tapScroll = feed.scrollTop
    // Anything that starts outside the open card dismisses it: the composer, the topbar,
    // another card. Starting inside it does not, or the tap aimed at the control would
    // remove the control first.
    if (revealedItem && !(t && revealedItem.contains(t))) clearRevealed()
  })
  document.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch') return
    const item = tapItem
    tapItem = null
    const t = elOf(e.target)
    if (t?.closest('button.del, button.copy')) return // the controls take their own tap
    if (!item?.isConnected) return
    // A drag, a scroll and a text selection are all not taps. The scroll check is separate
    // because a flick that starts and ends on the same pixel still scrolls the feed.
    if (Math.abs(e.clientX - tapX) > 10 || Math.abs(e.clientY - tapY) > 10) return
    if (feed.scrollTop !== tapScroll) return
    if (t?.closest(INTERACTIVE)) return
    if (!(window.getSelection()?.isCollapsed ?? true)) return
    // `revealedItem` can point at a card whose reveal already expired on the timeout, and
    // treating that as "open" would swallow the next tap on it and do nothing.
    if (item === revealedItem && item.classList.contains('revealed')) {
      clearRevealed() // tapping the open card again puts it away
      return
    }
    clearRevealed()
    const entry = touchReveal.get(item)
    if (!entry) return
    entry.reveal(TOUCH_REVEAL_MS)
    revealedItem = item
  })
  /** A tool's output on a card: its unmuted `pre`s, plus the text OCR read off an image
   *  (`.ocr-out`, muted for looks). Progress and error lines are neither. */
  const outputs = (node: HTMLElement): HTMLElement[] =>
    [...node.querySelectorAll<HTMLElement>('pre')].filter(
      (p) => (p.classList.contains('ocr-out') || p.classList.contains('stt-out') || !p.classList.contains('muted')) && !p.classList.contains('hidden') && p.textContent?.trim(),
    )
  /** The text a feed card stands for: a message's words, each line of a replayed history,
   *  or a tool's output, falling back to everything the card shows. */
  const cardTexts = new WeakMap<HTMLElement, () => string>() // for a card that says its own
  const cardText = (node: HTMLElement): string => {
    const own = cardTexts.get(node)
    if (own) return own()
    const msgs = [...node.querySelectorAll<HTMLElement>('.msg')]
    if (msgs.length > 1)
      return msgs.map((m) => `${m.querySelector('.said-by')?.textContent ?? ''}: ${cardTexts.get(m)?.() ?? textOf(m.querySelector('.bubble') ?? new Text())}`).join('\n')
    const bubble = node.querySelector<HTMLElement>('.bubble')
    if (bubble) return textOf(bubble)
    const outs = outputs(node)
    if (outs.length) return outs.map(textOf).join('\n\n')
    return codesHidden() ? textOf(node).trim() : node.innerText.trim()
  }
  /** An image as PNG, redrawn from the element on screen: the blob URL it came from is
   *  revoked once it has loaded. Past Safari's 16.7 Mpx canvas limit toBlob yields nothing,
   *  and the text fallback then runs outside the click, where Safari refuses it too, so a
   *  failed full-size render is retried scaled under the limit. */
  const MAX_CANVAS_PX = 16_777_216
  const renderPng = (img: HTMLImageElement, k: number): Promise<Blob | null> => {
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.floor(img.naturalWidth * k))
    c.height = Math.max(1, Math.floor(img.naturalHeight * k))
    c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height)
    return new Promise((resolve) => c.toBlob(resolve, 'image/png'))
  }
  const imagePng = async (img: HTMLImageElement): Promise<Blob> => {
    const k = Math.min(1, Math.sqrt(MAX_CANVAS_PX / (img.naturalWidth * img.naturalHeight)))
    const b = (await renderPng(img, 1)) ?? (k < 1 ? await renderPng(img, k) : null)
    if (!b) throw new Error('no image')
    return b
  }
  /** Copy a card: its image with any text read from it, or its text. Nothing is awaited
   *  before the write: Safari allows clipboard writes only while the click is being handled,
   *  so the PNG, ready a task later, goes in as a promise the item resolves itself. */
  const copyCard = (node: HTMLElement): void => {
    const img = node.querySelector<HTMLImageElement>('img.preview:not(.link-pic *)')
    const text = cardText(node)
    // What is private stays off the clipboard's own card, which reads it as this page gets the focus.
    if ('private' in node.dataset) return text ? void copyText(text, directHost.copy) : toast(tr('Nothing to copy'))
    if (img?.complete && img.naturalWidth && typeof ClipboardItem === 'function') {
      const parts: Record<string, Promise<Blob>> = { 'image/png': imagePng(img) }
      const read = outputs(node)[0]?.textContent
      if (read) parts['text/plain'] = Promise.resolve(new Blob([read], { type: 'text/plain' }))
      navigator.clipboard.write([new ClipboardItem(parts)]).then(
        () => toast(tr('Image copied')),
        // an image the clipboard refuses still leaves its text to copy
        () => (text ? void copyText(text) : toast(tr('Copy blocked'))),
      )
      return
    }
    if (text) void copyText(text)
    else toast(tr('Nothing to copy'))
  }

  // A tab left open for days collected thousands of items, every one styled, laid out and
  // hit-tested on each frame. Past FEED_CAP the oldest plain lines leave the page: chat
  // messages stay in the stored transcript (a reload shows them), status lines are transient.
  // Tool cards, files, prompts with buttons and room-log cards are never trimmed.
  const FEED_CAP = 300
  let trimmed = 0
  const trimNote = el('div', { class: 'sys feed-trim muted small' })
  const trimmable = (wrap: Element) => {
    const node = wrap.firstElementChild
    if (!node) return false
    if (node.matches('.msg')) return !node.hasAttribute('data-log-order') && !node.querySelector('.direct-file')
    return node.matches('.sys') && !node.querySelector('button, a, input')
  }
  // Once per burst: a room history adds hundreds of cards in one go.
  let trimQueued = false
  const trimFeedSoon = () => {
    if (trimQueued) return
    trimQueued = true
    queueMicrotask(() => {
      trimQueued = false
      trimFeed()
    })
  }
  // Counted over the lines that may go: counting every item, a room history longer than the cap
  // left no room, and each new message was taken off as it was added.
  const trimFeed = () => {
    if (feedInner.childElementCount <= FEED_CAP) return
    const lines = [...feedInner.children].filter((item) => item.classList.contains('feed-item') && trimmable(item))
    for (const item of lines.slice(0, Math.max(0, lines.length - FEED_CAP))) {
      try {
        removers.get(item)?.()
      } catch {
        /* ignore */
      }
      item.remove()
      trimmed++
    }
    if (!trimmed) return
    trimNote.textContent = trp(
      trimmed,
      '{n} older line was taken off the page to keep this tab fast. Stored messages come back on reload.',
      '{n} older lines were taken off the page to keep this tab fast. Stored messages come back on reload.',
    )
    if (feedInner.firstElementChild !== trimNote) feedInner.prepend(trimNote)
  }

  // 'quiet' is for lines nobody asked for, such as a device coming or going: they do not scroll
  // the start screen away, whose buttons they pushed out of a short window.
  const addCard = (node: HTMLElement, onRemove?: (closed?: boolean) => void, place: 'top' | 'bottom' | 'quiet' = 'bottom'): HTMLElement => {
    // System lines arrive on every load, and removing the start screen for them meant nobody
    // ever saw it.
    if (!node.classList.contains('sys')) empty.remove()
    const wrap = el('div', { class: 'feed-item' })
    if (onRemove) removers.set(wrap, onRemove)
    // Two presses, because this control sits under a thumb on a phone where one stray tap
    // would take a card with it. The first press arms (red, and the accessible name changes
    // with it, so the state is not carried by colour alone); the second deletes. It disarms
    // on a timeout and when the pointer or focus leaves, so a card cannot sit armed waiting
    // to be triggered by an unrelated tap later. Touch counts the same presses, after the
    // tap that reveals the controls.
    const ARM_MS = 3000
    let armed = false
    let armTimer = 0
    let revealTimer = 0
    const disarm = () => {
      if (!armed) return
      armed = false
      window.clearTimeout(armTimer)
      del.classList.remove('armed')
      del.setAttribute('aria-pressed', 'false')
      del.setAttribute('aria-label', tr('Remove from feed'))
      del.setAttribute('title', tr('Remove from feed'))
    }
    const arm = (ms = ARM_MS) => {
      armed = true
      del.classList.add('armed')
      del.setAttribute('aria-pressed', 'true')
      del.setAttribute('aria-label', tr('Remove from feed: press again to confirm'))
      del.setAttribute('title', tr('Press again to remove'))
      window.clearTimeout(armTimer)
      armTimer = window.setTimeout(disarm, ms)
    }
    const hide = () => {
      window.clearTimeout(revealTimer)
      wrap.classList.remove('revealed')
      disarm()
    }
    // An armed control outlasts the reveal, so a second press due within the arm window
    // still lands on a visible target.
    const expire = () => {
      if (armed && wrap.isConnected) revealTimer = window.setTimeout(expire, ARM_MS)
      else hide()
    }
    const reveal = (ms: number) => {
      wrap.classList.add('revealed')
      window.clearTimeout(revealTimer)
      revealTimer = window.setTimeout(expire, ms)
    }
    touchReveal.set(wrap, { reveal, hide })
    const del = button(
      icon(Trash),
      () => {
        if (!armed) {
          arm()
          return
        }
        hide() // every timer of this card goes with it
        try {
          onRemove?.(true)
        } catch {
          /* ignore */
        }
        if (revealedItem === wrap) revealedItem = null
        // Focus moves to the neighbouring card's delete, or the composer: removing the
        // focused control dropped a keyboard user back at the top of the page.
        const n = wrap.nextElementSibling ?? wrap.previousElementSibling
        const next =
          n?.querySelector<HTMLElement>(':scope > button.del') ??
          n?.querySelector<HTMLElement>('button, a[href], summary, input, textarea') ??
          document.querySelector<HTMLElement>('.composer textarea')
        wrap.remove()
        if (document.activeElement === document.body) next?.focus()
      },
      'icon sm del',
      tr('Remove from feed'),
    )
    // Two-state control, so it is exposed as one: a screen reader announces the pressed
    // state changing, which a class and a colour cannot do on their own.
    del.setAttribute('aria-pressed', 'false')
    // A touch pointer stops existing right after `pointerup`, so `pointerleave` fires at the
    // end of every tap: the card armed and disarmed inside one gesture and the second tap
    // re-armed instead of confirming, and a pen that does not hover does the same. Departure
    // only means "no longer aimed at this" for a mouse, so it is gated on the event's pointer
    // type: a gate on a hover-capable device left a hybrid one unable to delete by touch. The 3s timeout and
    // the blur disarm still run everywhere, so an armed card cannot sit waiting.
    del.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse') disarm()
    })
    del.addEventListener('blur', disarm)
    // A held Enter repeats, and focus lands on the next card's delete after each removal,
    // so it armed and removed card after card.
    del.addEventListener('keydown', (e) => {
      if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
    })
    // Beside the delete control and revealed with it: one press copies what the card shows.
    const copy = button(icon(Copy), () => copyCard(node), 'icon sm copy', tr('Copy this card'))
    wrap.append(node, copy, del)
    // Replayed history goes to the top: every entry in it is older than everything the
    // feed already holds, and appending it under live messages would misdate the room.
    if (place === 'top') {
      if (feedInner.firstElementChild === trimNote) trimNote.after(wrap)
      else feedInner.prepend(wrap)
      syncJumpLatest()
      return wrap
    }
    feedInner.append(wrap)
    trimFeedSoon()
    if (place !== 'quiet' || follows()) feed.scrollTop = feed.scrollHeight
    syncJumpLatest()
    return wrap
  }
  // A quiet line says when it came: it is mostly read later, and "left." alone does not tell
  // whether that was just now.
  const sys = (t: string, ico?: IconNode, place?: 'quiet') => {
    const now = new Date()
    const time = el('time', {
      datetime: now.toISOString(),
      title: now.toLocaleString(locale()),
      text: now.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }),
    })
    return addCard(el('div', { class: 'sys' }, [...(ico ? [icon(ico)] : []), t, ...(place ? [' ', time] : [])]), undefined, place)
  }
  /** One about what is for chosen people, which the AI is not to read. */
  const privateSys = (...a: Parameters<typeof sys>) => {
    const item = sys(...a)
    item.firstElementChild?.setAttribute('data-private', '')
    return item
  }
  // Join and leave lines are kept to the last two per identity key: a phone or a tab
  // rejoining a room every few minutes added two lines per visit to a tab nobody was
  // reading. Two keep "left" beside the channel that followed it.
  const presenceLines = new Map<string, HTMLElement[]>()
  const presenceLine = (key: string, t: string, ico?: IconNode, say = sys) => {
    const lines = presenceLines.get(key) ?? []
    lines.push(say(t, ico, 'quiet'))
    while (lines.length > 2) lines.shift()?.remove()
    presenceLines.set(key, lines)
  }

  /** Remove every feed item, running each card's own teardown first so tool cards
   *  deactivate exactly as they would if you deleted them one at a time. */
  const clearFeed = () => {
    const items = [...feedInner.querySelectorAll('.feed-item')]
    if (!items.length) return
    for (const item of items) {
      try {
        removers.get(item)?.()
      } catch {
        /* a card that fails to tear down must not block the rest */
      }
      item.remove()
    }
    trimNote.remove()
    trimmed = 0
    presenceLines.clear()
    feedInner.append(empty)
    feed.scrollTop = 0
    syncJumpLatest()
    toast(trp(items.length, 'Cleared {n} item', 'Cleared {n} items'))
    // The feed is a view; the transcript behind it is a file on this device. Clearing one
    // while the other survives means the next reload brings the cleared items back, so the
    // delete is offered here, where it is relevant, instead of turning a one-click control
    // into a dialog for everyone who only wanted a clean screen.
    if (!transcript.length) return
    const del = button(
      tr('Delete stored history'),
      () => {
        void forgetHistory().then(() => del.replaceWith(el('span', { class: 'muted small', text: tr('Deleted.') })))
      },
      'ghost small',
      tr('Erase the stored messages on this device. They stop being replayed to anyone.'),
    )
    addCard(
      el('div', { class: 'sys' }, [
        el('span', { text: trp(transcript.length, '{n} earlier message is still stored on this device. ', '{n} earlier messages are still stored on this device. ') }),
        del,
      ]),
    )
  }

  /** Feed card as a native <details> so any output can be collapsed out of the way. */
  const collapsibleCard = (head: (Node | string)[], open = true): { card: HTMLElement; body: HTMLElement } => {
    const summary = el('summary', {}, [el('span', { class: 'chev', text: '>', 'aria-hidden': 'true' }), ...head])
    // Buttons/links/inputs in the summary act without toggling the card.
    summary.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button, a, input')) e.preventDefault()
    })
    const body = el('div', { class: 'card-body' })
    const card = el('details', { class: 'card' }, [summary, body]) as HTMLDetailsElement
    card.open = open
    return { card, body }
  }

  // ---------- history: keep, share, replay ----------
  /** deviceId of this device, once any session exists. Used to attribute our own records
   *  so a peer replaying them can tell who spoke, the same way a live message does. */
  const selfDeviceId = () => sessions.get('personal')?.selfDeviceId ?? [...sessions.values()][0]?.selfDeviceId ?? ''

  let historySaveTimer = 0
  /** Enforce every cap, oldest first, newest last. Count and age are the stated policy;
   *  the byte ceiling is the backstop, since 500 messages at the 4000-character inbound
   *  limit would be 2 MB in one encrypted value. */
  // Records a peer replayed go first, whatever their timestamps: one answer of 500 records
  // dated just now, or 65 at the size cap, otherwise pushed everything this device saw
  // itself out of the store. So do an AI's answers, which a run of commands gives by the dozen.
  const pruneHistory = () => {
    const cutoff = Date.now() - HISTORY_MAX_AGE_MS
    const byTs = (a: StoredRecord, b: StoredRecord) => a.ts - b.ts
    const fresh = transcript.filter((r) => r.ts >= cutoff)
    const spare = (r: StoredRecord) => !!r.replayed || !!r.by
    let own = fresh.filter((r) => !spare(r)).sort(byTs)
    let rep = fresh.filter(spare).sort(byTs)
    const fits = () => own.length + rep.length <= HISTORY_MAX && JSON.stringify(own).length + JSON.stringify(rep).length <= HISTORY_MAX_BYTES
    while (rep.length && !fits()) rep = rep.slice(Math.max(1, own.length + rep.length - HISTORY_MAX, Math.ceil(rep.length / 10)))
    if (own.length > HISTORY_MAX) own = own.slice(-HISTORY_MAX)
    while (own.length > 1 && !fits()) own = own.slice(Math.ceil(own.length / 10))
    transcript = [...own, ...rep].sort(byTs)
  }
  /** Debounced, because a burst of backfill chunks must not re-encrypt the whole store
   *  once per chunk. Failures are swallowed: a message that reached the feed is not lost
   *  work worth interrupting the user over. */
  // Every tab of the device holds its own copy of the store. A save first takes in what other
  // tabs stored since, so one tab's write does not drop the other's messages, and a delete is
  // announced so other tabs drop their copy instead of writing it back or replaying it.
  const historyChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('wt-history') : null
  const saveHistory = () => {
    window.clearTimeout(historySaveTimer)
    historySaveTimer = window.setTimeout(() => {
      void (async () => {
        const stored = await getItem<StoredRecord[]>(HISTORY_KEY).catch(() => null)
        for (const r of Array.isArray(stored) ? stored : []) {
          if (!r || typeof r.id !== 'string' || typeof r.ts !== 'number' || typeof r.text !== 'string') continue
          const k = msgKey(r.deviceId, r.id)
          if (seenIds.has(k)) continue
          seenIds.add(k)
          transcript.push(r)
        }
        pruneHistory()
        await setItem(HISTORY_KEY, transcript)
      })().catch(() => {})
    }, 600)
  }
  /** Keep one entry. Dedupe is by author and the author's id, which is what lets a peer with
   *  two history sources hold one copy instead of two. Returns whether it was new. */
  const remember = (rec: StoredRecord): boolean => {
    const k = msgKey(rec.deviceId, rec.id)
    // One typed here before any room gave this device its id is stored with none.
    if (!rec.text || seenIds.has(k) || seenIds.has(msgKey('', rec.id))) return false
    seenIds.add(k)
    transcript.push(rec)
    saveHistory()
    return true
  }
  const forgetHistory = async (here = true) => {
    window.clearTimeout(historySaveTimer)
    transcript = []
    seenIds.clear()
    if (here) {
      await removeItem(HISTORY_KEY).catch(() => {})
      historyChannel?.postMessage({ forget: true })
    }
    applyHistory() // providers immediately answer with nothing
    // A rendered dump of the store outlives the store itself, and a card still listing
    // messages that no longer exist reads as a failed delete. Torn down the same way
    // clearFeed does it, since these cards go through the same feed machinery.
    for (const card of [...feedInner.querySelectorAll(`.${HISTORY_CARD_CLASS}`)]) {
      const item = card.closest('.feed-item')
      if (!item) continue
      try {
        removers.get(item)?.()
      } catch {
        /* a card that fails to tear down must not block the rest */
      }
      if (revealedItem === item) revealedItem = null
      item.remove()
    }
    syncJumpLatest()
  }
  /** Takes this device's own messages `ids` out of the store, in its other tabs too. */
  const forgetOwn = (ids: string[], here = true) => {
    const gone = new Set(ids.flatMap((id) => [msgKey(ownDeviceId(), id), msgKey('', id)]))
    // Known from here on, so that no copy of them is taken in again.
    for (const k of gone) seenIds.add(k)
    transcript = transcript.filter((r) => !gone.has(msgKey(r.deviceId, r.id)))
    if (!here) return
    saveHistory()
    historyChannel?.postMessage({ forget: ids })
  }
  historyChannel?.addEventListener('message', (e: MessageEvent<{ forget?: true | string[] } | null>) => {
    const what = e.data?.forget
    if (what === true) void forgetHistory(false)
    else if (Array.isArray(what)) forgetOwn(what, false)
  })

  /** The history room a tier is in right now, if it may carry history. */
  const roomOf = (tier: Tier): string | null => (tier === 'personal' ? 'personal' : tier === 'code' && codeLabel ? `code:${codeLabel}` : null)
  /** The history rooms this device's own message belongs to: its own devices, and the code
   *  room it is in, joined yet or not, since the outbox delivers there once peers arrive. */
  const openRooms = (): string[] => HISTORY_TIERS.flatMap((t) => roomOf(t) ?? [])

  /** What this device is willing to hand over: entries it witnessed live (never ones a
   *  peer replayed to it) whose origin tier may be replayed at all. Paired devices are this
   *  person's own and get all of it. A code room gets only what was said in that room:
   *  answering a stranger with every stored record handed over the chat with other rooms
   *  and the clipboard text auto-shared between this person's own devices. A paired
   *  device's line reaches this one over the personal room and stays out too, even when
   *  that device also said it in the code room: auto-shared clipboard text arrives the
   *  same way and cannot be told apart from it. */
  const shareableHistory = (tier: Tier): HistoryRecord[] => {
    const room = roomOf(tier)
    if (!room) return []
    return (
      transcript
        .filter((r) => !r.replayed && (r.tier === 'me' || HISTORY_TIERS.includes(r.tier)))
        .filter((r) => tier === 'personal' || r.room === room || !!r.rooms?.includes(room))
        // A persistent room's member or read link reads its whole history, and a pairing link
        // joins this person's devices. Each is offered once, live, to the devices present;
        // replayed, it would reach whoever joins the old room later.
        .filter((r) => !carriesKeyLink(r.text))
        // One typed here before any room gave this device its id is stored with none, and a
        // record without an author is refused at the other end.
        .map(({ id, deviceId, name, text, ts, kind, size, by, to, tier: from }) => ({
          id,
          deviceId: deviceId || (from === 'me' ? ownDeviceId() : ''),
          name,
          text,
          ts,
          kind,
          size,
          by,
          to,
        }))
    )
  }

  /** Whether we answer history requests in this tier. Two switches, two defaults. */
  const sharesTo = (tier: Tier) => (tier === 'personal' ? shareToDevices : tier === 'code' ? shareToCode : false)

  /** Push the current settings into every live session, so a switch moved now takes
   *  effect in the rooms already open instead of only on the next join. */
  function applyHistory(): void {
    for (const tier of HISTORY_TIERS) {
      const s = sessions.get(tier)
      if (!s) continue
      const room = roomOf(tier) ?? undefined // fixed now, so a late answer is filed under its own room
      s.setHistory({
        provide: sharesTo(tier) ? () => shareableHistory(tier) : null,
        request: askOnJoin,
        onRecords: (recs, fromPeerId) => queueBackfill(recs, fromPeerId, tier, room),
      })
    }
  }

  // A backfill arrives as N chunks. Buffer them per peer and render once, so 200 replayed
  // messages are one card and not eight.
  const backfillBuf = new Map<string, { recs: HistoryRecord[]; timer: number }>()
  function queueBackfill(recs: HistoryRecord[], fromPeerId: string, tier: Tier, room: string | undefined): void {
    // Kept locally either way; shown only when neither the room log nor live chat already
    // put the same message id on screen.
    const fresh = recs.filter((r) => !roomLog?.isDeleted(r.id, r.deviceId) && remember({ ...r, tier, replayed: true, room }) && !shownIds.has(msgKey(r.deviceId, r.id)))
    for (const r of fresh) shownIds.add(msgKey(r.deviceId, r.id))
    if (!fresh.length) return
    const hit = backfillBuf.get(fromPeerId)
    if (hit) {
      hit.recs.push(...fresh)
      window.clearTimeout(hit.timer)
      hit.timer = window.setTimeout(() => flushBackfill(fromPeerId), HISTORY_BATCH_MS)
      return
    }
    backfillBuf.set(fromPeerId, { recs: fresh, timer: window.setTimeout(() => flushBackfill(fromPeerId), HISTORY_BATCH_MS) })
  }
  function flushBackfill(fromPeerId: string): void {
    const hit = backfillBuf.get(fromPeerId)
    if (!hit) return
    backfillBuf.delete(fromPeerId)
    const who = mergedPeers().find((x) => x.peer.peerId === fromPeerId)?.peer.name ?? tr('a device')
    addHistory(hit.recs, tr('replayed from {who}', { who }))
    sys(trp(hit.recs.length, 'Replayed {n} earlier message from {who}.', 'Replayed {n} earlier messages from {who}.', { who }))
  }

  // A peer asked and we said nothing, because sharing into this tier is off. With the
  // switch only reachable in a modal, the peer joins and nothing happens with no
  // explanation, so ask here instead, once per peer, at the moment the question means
  // anything. The default stays off, so a code forwarded on to a stranger still replays
  // nothing until someone answers this prompt.
  const historyPrompts = new Map<string, { card: HTMLElement; tier: Tier }>()
  /** Retire every open question for a tier. Used when the answer stops being per-person:
   *  saying "always" answers everyone still waiting, so their cards must not sit there
   *  asking something that is already decided. */
  /** A prompt about a peer that has left asks about nobody, and eight of them silenced every
   *  later request. */
  const dropHistoryPrompt = (peerId: string) => {
    const p = historyPrompts.get(peerId)
    if (!p) return
    historyPrompts.delete(peerId)
    p.card.closest('.feed-item')?.remove()
  }
  const dropHistoryPrompts = (tier: Tier) => {
    for (const [peerId, p] of [...historyPrompts]) {
      if (p.tier !== tier) continue
      historyPrompts.delete(peerId)
      p.card.closest('.feed-item')?.remove() // the wrapper, or its delete control stays behind
    }
  }
  function askToShareHistory(peerId: string, tier: Tier): void {
    if (historyPrompts.has(peerId) || historyPrompts.size >= MAX_HISTORY_PROMPTS) return
    const records = shareableHistory(tier)
    if (!records.length) return // nothing to offer: never nag about an empty store
    const who = mergedPeers().find((x) => x.peer.peerId === peerId)?.peer.name ?? tr('a device')
    const n = records.length
    const drop = () => {
      const p = historyPrompts.get(peerId)
      historyPrompts.delete(peerId)
      p?.card.closest('.feed-item')?.remove()
    }
    const card = el('div', { class: 'sys' })
    const send = button(
      tr('Send them'),
      () => {
        drop()
        // Records are re-read here rather than captured above, so what is sent is what is
        // stored at the moment of consent rather than when the question was asked.
        void sessions
          .get(tier)
          ?.answerHistory(peerId, shareableHistory(tier))
          .then((ok) =>
            sys(ok ? trp(n, 'Sent {n} earlier message to {who}.', 'Sent {n} earlier messages to {who}.', { who }) : tr('Could not send earlier messages to {who}.', { who })),
          )
      },
      'ghost small',
      tr('Send this person the messages from before they arrived. Only them, only this once'),
    )
    // "Always" turns on the switch of the tier that asked. One code-room button on every
    // prompt answered a paired device by opening replay to anyone holding a code, and left
    // the device that asked with nothing.
    const always =
      tier === 'personal'
        ? button(
            tr('Always for my devices'),
            () => {
              dropHistoryPrompts(tier)
              shareToDevices = true
              void setItem('history-share-devices', shareToDevices)
              applyHistory() // installs the provider, which answers every device still waiting
              sys(tr('Earlier messages will be sent to your paired devices. Change it under Connect, "Earlier messages".'))
            },
            'ghost small',
            tr('Answer every paired device that asks from now on, including this one'),
          )
        : button(
            tr('Always in code rooms'),
            () => {
              dropHistoryPrompts(tier)
              shareToCode = true
              void setItem('history-share-code', shareToCode)
              applyHistory() // installs the provider, which answers everyone still waiting
              sys(tr('Earlier messages will be sent to people who join by code. Change it under Connect, "Earlier messages".'))
            },
            'ghost small',
            tr('Answer everyone who joins by code from now on, including this person'),
          )
    const no = button(tr('No'), drop, 'ghost small', tr('Keep them to yourself. They are told nothing'))
    card.append(
      el('span', {
        text: trp(n, '{who} joined and asked for the {n} earlier message stored here. ', '{who} joined and asked for the {n} earlier messages stored here. ', { who }),
      }),
      send,
      always,
      no,
    )
    historyPrompts.set(peerId, { card, tier })
    addCard(card, () => historyPrompts.delete(peerId))
    announce(tr('{who} asked for the earlier messages stored here.', { who }))
  }

  /** Replayed entries render as one collapsed card, never as loose bubbles, so what was
   *  said before you arrived is never mistaken for what just arrived. Each line also
   *  carries its own date, which a live message keeps in a hover title. */
  /** The stored transcript as feed cards: what this device saw itself, and apart from it
   *  what peers replayed here, which carries names and times only those peers vouch for. */
  const storedCards = (): boolean => {
    const replayed = addHistory(
      transcript.filter((r) => r.replayed),
      tr('replayed here by other devices'),
    )
    const own = addHistory(
      transcript.filter((r) => !r.replayed),
      tr('stored on this device'),
    )
    return replayed || own
  }
  /** A card of earlier messages, without those the AI chat's card shows. Whether that left any. */
  const addHistory = (recs: HistoryRecord[], from: string): boolean => {
    const items = recs.filter((r) => !aiChat?.turnOf(r.id)).sort((a, b) => a.ts - b.ts)
    if (!items.length) return false
    const { card, body } = collapsibleCard([el('strong', { text: tr('Earlier messages ({n})', { n: items.length }) }), el('span', { class: 'card-from', text: from })], false)
    card.classList.add(HISTORY_CARD_CLASS)
    for (const r of items) {
      const when = el('span', { class: 'muted small', text: `  ${new Date(r.ts).toLocaleString(locale())}` })
      const text = r.kind === 'file' ? tr('file: {name} ({size} KB)', { name: r.text, size: Math.round((r.size ?? 0) / 1024) }) : r.text
      const { tier = '' } = r as Partial<StoredRecord>
      const msg = el('div', { class: 'msg', 'data-tier': tier || null, 'data-kept-id': r.id, 'data-asked': askedBy(r, tier) })
      msg.append(...sayingOf(msg, { by: r.by, text }, saidBy(r), when))
      body.append(msg)
    }
    addCard(card, undefined, 'top')
    return true
  }

  // ---------- media tiles + hidden audio sink ----------
  const tiles = el('div', { class: 'tiles' })
  const sink = el('div', { class: 'hidden' })
  // Wrap the live video tiles in a collapsible region (R2.15). Collapsing hides the
  // grid but leaves streams running (audio still plays via `sink`). The region hides
  // itself entirely when there are no tiles (CSS :has), so it costs nothing when idle.
  const tilesCollapseBtn = button(
    icon(ChevronDown),
    () => {
      const c = !tilesRegion.classList.contains('tiles-collapsed')
      setTilesCollapsed(c)
      // An expanded stage hides the feed, so collapsing the tiles inside it left a window
      // with neither the stage nor the feed on it. Collapsing hands the room back.
      if (c && stageMaxOn()) {
        setStageMax(false)
        autoMaxBy = null
      }
    },
    'icon sm',
    tr('Collapse / expand the video tiles (streams keep running)'),
  )
  function setTilesCollapsed(on: boolean): void {
    tilesRegion.classList.toggle('tiles-collapsed', on)
    syncSide()
    setLabel(tilesCollapseBtn, icon(on ? ChevronUp : ChevronDown))
    tilesCollapseBtn.setAttribute('aria-expanded', String(!on))
  }
  const stageCount = el('span', { class: 'muted small stage-count', text: tr('Streams') })
  const tilesHead = el('div', { class: 'tiles-head' }, [stageCount, el('span', { class: 'spacer' }), tilesCollapseBtn])
  const tilesRegion = el('div', { class: 'tiles-region' }, [tilesHead, tiles])
  const stageSide = el('div', { class: 'stage-side' })
  let sideWanted = false
  const syncSide = () => document.documentElement.classList.toggle('side-on', sideWanted && !tilesRegion.classList.contains('tiles-collapsed'))
  setTilesCollapsed(false)

  // ---------- roster ----------
  const peersBox = el('div', { class: 'peers' })
  // A button: "1 connected" invites a click, and the roster it opens holds the Go offline
  // switch. Wired to the sidebar once that exists (statusChip.onclick below).
  const statusChip = el('button', { class: 'badge status-chip', type: 'button', 'aria-live': 'polite' })

  // Going offline as a launcher entry, pinnable like Share screen: Rooms off used to be a
  // checkbox inside Connect only. One press leaves every room and closes every connection
  // (setOffline); the same button brings them back.
  const OFFLINE_ENTRY = 'offline'
  // "Reconnect" rather than "Go online" when offline: joining the public list (Connect or
  // Settings) is a different thing.
  const offlineLabel = () => (offline ? tr('Reconnect') : tr('Go offline'))
  const offlineTitle = () =>
    offline
      ? tr('Rejoin your rooms: paired devices, nearby, the public list if it is on, and your code room')
      : tr('Connect to no one: leave every room and close every connection. Tools keep working.')
  // An icon beside others is easily pressed by mistake: with something live, or a call on, it takes two.
  let offlineArmed = 0
  /** False when it asks for a second press. */
  const pressOffline = (): boolean => {
    // Rooms go off in every tab of this browser, so what another one has on ends too.
    const what = offline ? '' : listOf([...liveKinds(), ...(screenElsewhere && !localScreens().length ? [tr('your screen')] : []), ...(inPrivate() ? [tr('the call')] : [])])
    if (what && Date.now() - offlineArmed > 4000) {
      offlineArmed = Date.now()
      toast(tr('Press again to go offline: this ends {what}.', { what }), 4000)
      return false
    }
    offlineArmed = 0
    void setOffline(!offline)
    return true
  }
  const offlineBtn = button(icon(Power), pressOffline, 'icon tool-pin offline-toggle', offlineTitle())
  offlineBtn.dataset.tool = OFFLINE_ENTRY
  // The same switch at the head of the roster.
  const sideOffline = button(icon(Power), pressOffline, 'icon sm offline-toggle', offlineTitle())
  for (const b of [offlineBtn, sideOffline]) b.addEventListener('keydown', (e) => e.repeat && e.key === 'Enter' && e.preventDefault())
  function syncOfflineControls(): void {
    for (const b of [offlineBtn, sideOffline]) {
      b.title = offlineTitle()
      b.setAttribute('aria-label', offlineLabel())
      b.classList.toggle('on', offline)
    }
  }

  /** Longer form for the states one word does not explain. */
  const PEER_STATE_TITLES: Record<string, string | undefined> = {
    reconnecting: tr('The connection dropped and the browser is trying to rebuild it.'),
    lost: tr('The connection is gone. This device reappears here if it comes back.'),
    unreachable: tr('This device was found but no connection to it could be built.'),
  }
  const PEER_STATE_WORDS: Record<string, () => string> = {
    inviting: () => tr('inviting'),
    reconnecting: () => tr('reconnecting'),
    lost: () => tr('lost'),
    unreachable: () => tr('unreachable'),
    connected: () => tr('connected'),
    visible: () => tr('visible'),
    connecting: () => tr('connecting'),
  }

  // Said by the dot alone: they are how a row is when all is well, so a word under a name is
  // always news.
  const PEER_STATES_WELL = ['connected', 'visible']

  /**
   * The row's state word and its class. A dropped transport and a failed one are kept
   * apart because a dropped one usually comes back on its own, and a connection that never
   * authenticated is kept apart from one that did, because the first never worked and the
   * second stopped working.
   */
  const peerState = (p: RosterPeer, tier: Tier, pending: boolean): [string, string] => {
    if (pending) return ['inviting', '']
    const trouble = transports.get(transportKey(tier, p.peerId))?.state
    if (trouble === 'disconnected') return ['reconnecting', ' warn']
    if (trouble === 'failed') return [p.ready ? 'lost' : 'unreachable', ' danger']
    if (p.ready && BROADCAST_TIERS.includes(tier)) return ['connected', ' ok']
    return p.ready ? ['visible', ' seen'] : ['connecting', '']
  }

  /** How many rows show `word`. The chip counts the words the rows render, so one device
   *  on two tiers is counted once and the chip cannot contradict the roster. */
  const rowsSaying = (word: string) => mergedPeers().filter((x) => peerState(x.peer, x.tier, false)[0] === word).length
  /** Connections that dropped and may still come back, on the tiers whose failures the
   *  feed reports, so the chip does not count trouble the feed never mentions. */
  const shakyCount = () => mergedPeers().filter((x) => BROADCAST_TIERS.includes(x.tier) && peerState(x.peer, x.tier, false)[0] === 'reconnecting').length

  // Set once the message box and the people button exist.
  let onStatus: (connected: number) => void = () => {}
  let peopleBtn: HTMLElement | null = null
  let callElsewhere = false // another tab of this browser is in a private call
  let screenElsewhere = false // another tab of it shares a screen
  let listOffer: HTMLElement | null = null // the public list, offered to whoever waits alone (offerList)
  let syncList = () => {} // what is said of the public list, once there is something to say
  const updateStatus = () => {
    syncList()
    // Somebody came, or the list is on by now.
    if (listOffer && !refreshing && !isAlone()) {
      takeOff(listOffer)
      listOffer = null
    }
    // Say something only when there is something to say. Searching/idle states
    // ("looking for devices...") add noise without information, so the chip hides.
    // Connected and visible are counted apart, because one number covering both reads as a
    // count of connections when the public list carries no traffic. Failures come from
    // `failures` rather than from rows, because a connection that never came up has no row.
    const n = rowsSaying('connected')
    const seen = rowsSaying('visible')
    const shaky = shakyCount()
    const failed = failures.size
    const parts: string[] = []
    if (n) parts.push(trp(n, '{n} connected', '{n} connected'))
    if (seen) parts.push(n || shaky ? trp(seen, '{n} visible', '{n} visible') : trp(seen, '{n} visible only', '{n} visible only'))
    if (shaky) parts.push(trp(shaky, '{n} reconnecting', '{n} reconnecting'))
    if (failed) parts.push(trp(failed, '{n} failed', '{n} failed'))
    const label = parts.length ? parts.join(', ') : !p2pReady ? tr('tools-only') : offline ? tr('Offline') : ''
    statusChip.textContent = label
    statusChip.classList.toggle('hidden', !label)
    statusChip.classList.toggle('danger', failed > 0)
    statusChip.classList.toggle('warn', shaky > 0 && !failed)
    statusChip.classList.toggle('off', offline)
    statusChip.title = offline
      ? tr('Offline: this device is connected to no one. Press to show the switch that goes back online.')
      : tr('{label}. Press to see who, or to go offline.', { label })
    syncOfflineControls()
    onStatus(n)
  }
  updateStatus()

  const verifyPeer = (p: RosterPeer) => {
    if (
      !confirm(
        tr('Safety number with {name}:\n\n{safety}\n\nCompare out-of-band (call / in person). Match on both devices?', {
          name: p.name,
          safety: p.safety,
        }),
      )
    )
      return
    verified.add(p.pubKeyHex)
    void setItem('verified', [...verified])
    renderRoster()
  }

  const TIER_LABELS: Record<Tier, () => string> = {
    personal: () => tr('My devices'),
    nearby: () => tr('Nearby'),
    code: () => (memberRoom && codeLabel === memberRoom.code ? tr('Persistent room') : codeLabel ? tr('Code {code}', { code: codeLabel.toUpperCase() }) : tr('By code')),
    presence: () => tr('Public list'),
  }
  const TIER_EMPTY: Record<Tier, string> = {
    personal: tr('None yet. Open Connect to pair a device.'),
    nearby: tr('No one else on this network.'),
    code: tr('Waiting for someone with the code...'),
    presence: tr('No one else has joined it.'),
  }
  /** A line under a group summary saying what the group is, where the rows alone do not
   *  say it. Presence needs it: the rows look like connections while every one of them is a
   *  stranger you may ask to connect. */
  const TIER_NOTE: Partial<Record<Tier, () => (string | Node)[]>> = {
    presence: () => [tr('People who chose to be seen by anyone with urletc open. Nothing passes between you until one presses Connect and the other accepts.')],
  }

  /** How a peer is addressed in a control's accessible name. Every row renders the same
   *  icons, so an unqualified label reads as N identical controls to a screen reader.
   *  Presence peers are addressed by key fingerprint, since their name is self-asserted. */
  const peerLabel = (p: RosterPeer, tier: Tier) => (tier === 'presence' && !verified.has(p.pubKeyHex) ? tr('device {id}', { id: p.deviceId.slice(0, 6) }) : p.name || tr('peer'))

  /** Who a received file came from, resolved from the deviceId it carries. Goes through
   *  the same peerLabel() the roster uses so one convention decides how a peer is named,
   *  and falls back to the short key fingerprint whenever there is no name to trust: the
   *  sender has left the roster, or claims none. A display name is self-asserted, so an
   *  unnamed or unresolvable sender must never be attributed to a bare word. */
  const senderLabel = (deviceId: string): string => {
    if (!deviceId) return tr('an unknown device')
    const hit = [...mergedPeers(), ...cutPeers().values()].find((x) => x.peer.deviceId === deviceId)
    if (hit && (hit.peer.name || (hit.tier === 'presence' && !verified.has(hit.peer.pubKeyHex)))) return peerLabel(hit.peer, hit.tier)
    return tr('device {id}', { id: deviceId.slice(0, 6) })
  }

  /** What somebody connected now would get at once, '' for nothing. */
  const liveKinds = (): string[] => {
    const on = (kind: 'audio' | 'video') => localTracksOf(kind).some((x) => x.enabled && x.readyState === 'live')
    return [...(on('audio') ? [tr('your voice')] : []), ...(on('video') ? [tr('your camera')] : []), ...(localScreens().length ? [tr('your screen')] : [])]
  }
  const liveNow = (): string => {
    const what = liveKinds()
    return what.length ? listOf(what) : ''
  }
  // Connecting somebody while something is live takes two presses: a stray one would show it to them.
  // The roster is rebuilt on every event, so the armed one is held here by name.
  let armedLink = ''
  let armedLinkTimer = 0
  const armLink = (key: string) => {
    armedLink = key
    window.clearTimeout(armedLinkTimer)
    if (key) armedLinkTimer = window.setTimeout(() => armLink(''), 4000)
    renderRoster()
  }
  /** `press` names the button, `key` whom it connects. */
  const widen = (press: string, key: string, who: string, then: () => void) => {
    const what = cutKey(key) ? liveNow() : ''
    // Disconnected by them too, they get nothing until they connect as well.
    const later = cutPeers().get(key)?.peer.link === 'cut'
    if (what && armedLink !== press) {
      armLink(press)
      return toast(
        later
          ? tr('Press again to connect {who}, who gets {what} once they connect to you too.', { who, what })
          : tr('Press again to connect {who}, who then gets {what}.', { who, what }),
        4000,
      )
    }
    armLink('')
    then()
    if (later) toast(tr('{who} has to connect to you too.', { who }))
  }
  /** An invitation brings a stranger into this room: while something is live, or others are here, it
   *  takes a second press that says what they would get and whom they would meet. */
  const inviteOnce = (press: string, p: RosterPeer, who: string) => {
    const what = liveNow()
    const n = new Set((rosters.get('code') ?? []).filter((x) => x.ready && x.pubKeyHex !== ownKeyHex).map((x) => x.pubKeyHex)).size
    if ((what || n) && armedLink !== press) {
      armLink(press)
      return toast(
        what && n
          ? trp(
              n,
              'Press again to invite {who}: if they accept, they get {what} and meet the {n} other here.',
              'Press again to invite {who}: if they accept, they get {what} and meet the {n} others here.',
              { who, what },
            )
          : n
            ? trp(n, 'Press again to invite {who}: if they accept, they meet the {n} other here.', 'Press again to invite {who}: if they accept, they meet the {n} others here.', {
                who,
              })
            : tr('Press again to invite {who}: if they accept, they get {what}.', { who, what }),
        5000,
      )
    }
    armLink('')
    void invitePeer(p)
  }
  const connect = (key: string) => {
    const only = boxFor()
    if (only.length) return withDirect((d) => d.pick([...only.map((w) => w.key), key]))
    apart.delete(key)
    relink()
  }
  /** Nothing passes any more, in either direction, until one press on their row brings it back. */
  const disconnect = ({ pubKeyHex: key, name, deviceId }: RosterPeer) => {
    const only = boxFor()
    if (only.length > 1) return withDirect((d) => d.pick(only.map((w) => w.key).filter((k) => k !== key)))
    noteApart()
    for (const w of [{ key, name, deviceId }, ...others.values()]) apart.set(w.key, { rooms: apart.get(w.key)?.rooms, ...w })
    cutOpen = true
    if (only.length) withDirect((d) => d.pick([]))
    else relink()
  }
  /** The public list connects nobody: there it is their invitations that stay out. */
  const ignore = ({ pubKeyHex: key, name, deviceId }: RosterPeer) => {
    apart.set(key, { key, name, deviceId, ignored: true })
    cutOpen = true
    relink()
  }

  /** On what comes from somebody who is connected to a few alone, this device among them. */
  const onlyMark = () =>
    el('span', { class: 'only-mark', role: 'img', 'aria-label': tr('Connected only to some'), title: tr('Connected only to you, and to whoever else they chose') }, [
      icon(Lock, 'xs'),
    ])
  /** The mute and the volume of a device's voice, or of what its screens play. */
  const soundLine = (peerId: string, sound: Sound): HTMLElement => {
    const label = sourceLabel(peerId, sound === 'screen' ? 'screen' : 'mic')
    const all = () => soundsOf(peerId, sound)
    // A covered one is held muted, and so is one the browser holds back.
    // The press does what the button says: the first one on the page also gives back what the browser
    // held, before it gets here.
    let on = false
    const mute = button(
      icon(Volume2),
      () => {
        if (!on) return unmute(all())
        mutedSounds.add(`${peerId} ${sound}`)
        for (const x of all()) x.media.muted = true
      },
      'icon sm',
    )
    const { slider, sync: syncSlider } = volumeSlider(all, () => label)
    const sync = () => {
      on = all().some((x) => !coveredMedia.has(x.media) && !x.media.muted)
      setLabel(mute, icon(on ? Volume2 : VolumeX))
      mute.title = on ? tr('Mute {label}', { label }) : tr('Unmute {label}', { label })
      mute.setAttribute('aria-label', mute.title)
      syncSlider()
    }
    sync()
    soundSyncs.add(sync)
    return el('div', { class: 'sound' }, [mute, el('span', { class: 'small', text: sound === 'screen' ? tr('Screen') : tr('Voice') }), slider])
  }

  const peerRow = (p: RosterPeer, tier: Tier) => {
    const who = peerLabel(p, tier)
    const isVerified = verified.has(p.pubKeyHex)
    const ctl = el('div', { class: 'ctl' })
    const sounds = SOUNDS.filter((x) => soundsOf(p.peerId, x).length).map((x) => soundLine(p.peerId, x))
    const pending = pendingInvites.has(p.pubKeyHex)
    if (p.direct && p.pubKeyHex !== ownKeyHex && !stageView) ctl.append(...(boxFor().length === 1 ? unreadOf(p.pubKeyHex) : [privateButton(p.pubKeyHex, who)]))
    if (p.ready && p.pubKeyHex && !isVerified) ctl.append(button(icon(ShieldCheck), () => verifyPeer(p), 'icon sm', tr('Verify {who} by comparing safety numbers', { who })))
    // Another tab of this browser stays, with some alone connected too.
    if (p.pubKeyHex && !stageView && !(boxFor().length && p.pubKeyHex === ownKeyHex))
      ctl.append(
        button(
          icon(LinkOff),
          () => (tier === 'presence' ? ignore(p) : disconnect(p)),
          'icon sm cut',
          tier === 'presence'
            ? tr('Ignore {who}: they cannot invite you', { who })
            : tr('Disconnect from {who}: neither of you gets anything of the other until you connect again', { who }),
        ),
      )
    // On the public list nothing passes until one invites and the other accepts: Connect hands them a
    // room that carries traffic. A presence peer is already WebRTC-connected and authenticated, which
    // is how its fingerprint is known. Not from a persistent room: the invite carries the room's code,
    // and that live code is derived from the member secret. Its member link is shared on purpose, from
    // Connect.
    if (tier === 'presence' && p.ready && !(memberRoom && codeLabel === memberRoom.code)) {
      const press = `invite ${p.pubKeyHex}`
      ctl.append(
        pending
          ? button(tr('Cancel'), () => void cancelInvite(p), 'ghost small connect', tr('Cancel the invite to {who}', { who }))
          : button(
              armedLink === press ? tr('Press again') : tr('Connect'),
              () => inviteOnce(press, p, who),
              `ghost small connect${armedLink === press ? ' armed' : ''}`,
              tr('Invite {who} to your room: they come in only if they accept', { who }),
            ),
      )
    }
    const [word, cls] = peerState(p, tier, pending)
    const said = PEER_STATE_WORDS[word]?.() ?? word
    const states = [
      ...(PEER_STATES_WELL.includes(word) ? [] : [el('span', { class: `badge peer-state${cls}`, text: said, title: PEER_STATE_TITLES[word] })]),
      ...(word === 'connected' && p.relay
        ? [el('span', { class: 'badge peer-relay', text: tr('relay'), title: tr('This link goes through the relay server and counts toward its monthly allowance.') })]
        : []),
    ]
    // In the presence list a peer is a stranger, and `name` is whatever they typed, so a stranger could
    // copy a paired device's name. Their group says where they are, and the short fingerprint of their
    // identity key, which they cannot choose, follows the name.
    const anon = tier === 'presence' && !isVerified
    return el('div', { class: 'peer', 'data-key': p.pubKeyHex }, [
      el('span', { class: `dot${cls}`, role: 'img', 'aria-label': said, title: PEER_STATE_TITLES[word] ?? said }),
      el('div', { text: (p.name.trim()[0] || '?').toUpperCase(), ...talkMark(p.pubKeyHex, 'avatar') }),
      el('div', { class: 'who' }, [
        anon
          ? el('span', { class: 'name' }, [el('span', { class: 'claimed', text: p.name.slice(0, 24) }), el('span', { class: 'fp', text: ` ${p.deviceId.slice(0, 6)}` })])
          : el('span', { class: 'name' }, [isVerified ? tr('{name} (verified)', { name: p.name }) : p.name, ...(p.link === 'few' ? [onlyMark()] : [])]),
        ...(states.length ? [el('div', { class: 'peer-states' }, states)] : []),
      ]),
      ctl,
      ...sounds,
    ])
  }

  const unreadMark = (n: number): HTMLElement[] => (n ? [el('span', { class: 'unread', text: n > 9 ? '9+' : String(n), title: trp(n, '{n} new', '{n} new') })] : [])
  const unreadOf = (key: string) => unreadMark(watched() ? 0 : (direct?.unread(key) ?? 0))
  /** Connects that person alone. */
  const talkOnly = (key: string) =>
    withDirect((d) => {
      d.pick([key])
      if (small.matches) setSidebarOpen(false) // it lies over the box there
      focusBox()
    })
  const privateButton = (key: string, who: string, here = true) =>
    button(
      [icon(MessageSquareLock), ...unreadOf(key)],
      () => widen(`only ${key}`, key, who, () => talkOnly(key)),
      `icon sm private${armedLink === `only ${key}` ? ' armed' : ''}`,
      here
        ? tr('Talk only with {who}: everyone else is disconnected until you connect them again', { who })
        : tr('Write to {who}: it goes when you meet again. Everyone else is disconnected meanwhile', { who }),
    )
  let cutOpen = true
  let cutOpenSeen = false // while others watch this screen, who would read who talks to whom
  /** Those who are not connected: in the room and disconnected by either side, or in no room with this
   *  device, and disconnected before they left or with a private conversation. */
  const cutGroup = (merged: ReturnType<typeof mergedPeers>): HTMLElement[] => {
    const listed = new Set(merged.filter((x) => x.peer.ready && BROADCAST_TIERS.includes(x.tier)).map((x) => x.peer.pubKeyHex))
    const cut = [...cutPeers()].filter(([key]) => !listed.has(key))
    for (const [key] of cut) listed.add(key)
    const talks = new Map((direct?.heads() ?? []).map((h) => [h.key, h]))
    const away = [...new Map([...[...apart.values()].filter((w) => !w.ignored), ...talks.values()].map((w) => [w.key, w])).values()].filter((w) => !listed.has(w.key)).slice(0, 12)
    if (!cut.length && !away.length) return []
    const seen = watched()
    if (!seen) cutOpenSeen = false
    const group = el('details', { class: 'pgroup cut' }) as HTMLDetailsElement
    group.open = seen ? cutOpenSeen : cutOpen
    group.addEventListener('toggle', () => {
      if (seen) cutOpenSeen = group.open
      else cutOpen = group.open
    })
    const row = (key: string, name: string, says: string, ctl: HTMLElement[], about = says || tr('Disconnected')) =>
      el('div', { class: 'peer', 'data-key': key }, [
        el('span', { class: 'dot', role: 'img', 'aria-label': about, title: about }),
        el('div', { class: 'avatar', text: (name.trim()[0] || '?').toUpperCase() }),
        el('div', { class: 'who' }, [el('span', { class: 'name', text: name }), ...(says ? [el('div', { class: 'peer-states muted small', text: says })] : [])]),
        el('div', { class: 'ctl' }, ctl),
      ])
    const connectButton = (key: string, who: string, able: boolean) => {
      const b = button(
        armedLink === key ? tr('Press again') : tr('Connect'),
        () => widen(key, key, who, () => connect(key)),
        `ghost small connect${armedLink === key ? ' armed' : ''}`,
        able ? tr('Connect {who} again', { who }) : tr('{who} has to reload the page first', { who }),
      )
      ;(b as HTMLButtonElement).disabled = !able
      return b
    }
    group.append(
      el('summary', { class: 'group-label' }, [
        icon(ChevronRight, 'xs'),
        tr('{label} ({n})', { label: tr('Disconnected'), n: cut.length + away.length }),
        ...(group.open ? [] : unreadMark(away.reduce((n, w) => n + (talks.get(w.key)?.unread ?? 0), 0))),
      ]),
      ...cut.map(([key, { tier, peer }]) => {
        const who = peerLabel(peer, tier)
        const theirs = peer.link === 'cut'
        if (tier === 'presence')
          return row(key, who, tr('ignored'), [
            button(
              tr('Stop ignoring'),
              () => {
                apart.delete(key)
                relink()
              },
              'ghost small connect',
              tr('{who} can invite you again', { who }),
            ),
          ])
        return row(
          key,
          who,
          theirs ? tr('by them') : '',
          [
            ...(peer.direct && !(boxFor().length === 1 && boxFor()[0].key === key) ? [privateButton(key, who)] : []),
            ...(cutKey(key) ? [connectButton(key, who, !boxFor().length || !!peer.direct)] : []),
          ],
          theirs ? tr('{who} disconnected from you', { who }) : undefined,
        )
      }),
      ...away.map((w) =>
        row(w.key, w.name, tr('not here now'), [
          ...(talks.has(w.key) && !(boxFor().length === 1 && boxFor()[0].key === w.key) ? [privateButton(w.key, w.name, false)] : []),
          ...(apart.has(w.key) ? [connectButton(w.key, w.name, true)] : []),
        ]),
      ),
    )
    return [group]
  }

  // presence starts open: the group exists to report who is online
  const groupOpen: Record<Tier, boolean> = { personal: true, nearby: true, code: true, presence: true }
  const ROSTER_FOCUSABLE = 'summary, button, input, select'
  const renderRoster = () => {
    nameTab()
    // The roster is rebuilt on every roster and transport event, which threw keyboard focus
    // back to the page whenever a peer's state changed. The focused control's position is
    // restored after the rebuild: the order is stable unless a peer joins or leaves.
    const focused = document.activeElement
    const at = focused && peersBox.contains(focused) ? [...peersBox.querySelectorAll(ROSTER_FOCUSABLE)].indexOf(focused) : -1
    // Whoever was just disconnected or connected takes the focus along: at the old place there is
    // somebody else now, whom the next Enter would disconnect.
    const moves = focused?.matches('.cut, .connect') ? focused.closest<HTMLElement>('.peer')?.dataset.key : ''
    renderRosterRows()
    if (moves) {
      const row = [...peersBox.querySelectorAll<HTMLElement>('.peer')].find((x) => x.dataset.key === moves)
      row?.querySelector<HTMLElement>('button.cut, button.connect')?.focus()
      // Folded, as while others watch this screen, or gone.
      if (!peersBox.contains(document.activeElement)) (row?.closest('details') ?? peersBox).querySelector('summary')?.focus()
    }
    if (at >= 0 && !peersBox.contains(document.activeElement)) {
      const all = peersBox.querySelectorAll<HTMLElement>(ROSTER_FOCUSABLE)
      all[Math.min(at, all.length - 1)]?.focus()
    }
  }
  peersBox.addEventListener('keydown', (e) => {
    if (e.repeat && e.key === 'Enter' && (e.target as Element).matches('button')) e.preventDefault()
  })
  const roomsOnButton = (then?: () => unknown) =>
    button(tr('Turn rooms on'), () => void setOffline(false).then(then), 'ghost small', tr('Join your own devices, nearby, the public list if it is on, and your code room again'))
  const renderRosterRows = () => {
    peersBox.replaceChildren()
    soundSyncs.clear()
    if (offline) {
      peersBox.append(el('div', { class: 'muted small', text: tr('Rooms are off. This device is connected to no one.') }), roomsOnButton())
      return
    }
    if (!sessions.size) {
      peersBox.append(el('div', { class: 'muted small' }, p2pReady ? waitingText(tr('Connecting...')) : [tr('P2P needs a newer browser.')]))
      return
    }
    const merged = mergedPeers()
    for (const tier of TIER_ORDER) {
      if (tier === 'presence') peersBox.append(...cutGroup(merged)) // before the strangers
      if (!sessions.has(tier)) continue
      const rows = merged.filter((x) => x.tier === tier)
      // Whoever is in it is listed as disconnected: "Waiting for someone" would be false.
      if (!rows.length && [...cutPeers().values()].some((x) => x.tier === tier)) continue
      const group = el('details', { class: `pgroup ${tier}` }) as HTMLDetailsElement
      group.open = groupOpen[tier]
      group.addEventListener('toggle', () => {
        groupOpen[tier] = group.open
      })
      group.append(
        el('summary', { class: 'group-label' }, [
          icon(ChevronRight, 'xs'),
          rows.length ? tr('{label} ({n})', { label: TIER_LABELS[tier](), n: rows.length }) : TIER_LABELS[tier](),
        ]),
      )
      const note = TIER_NOTE[tier]
      if (note && rows.length) group.append(el('div', { class: 'muted small pad-x' }, note()))
      if (!rows.length) group.append(el('div', { class: 'muted small pad-x' }, waitingText(TIER_EMPTY[tier])))
      for (const { peer } of rows) group.append(peerRow(peer, tier))
      peersBox.append(group)
    }
  }
  renderRoster()

  // ---------- cards ----------
  /** Where an unverified sender came from, shown beside its name. A name is self-asserted,
   *  so a stranger on the same network named like a paired device ("Ana's laptop") read
   *  exactly like it in the feed, links and files included. Paired and verified devices
   *  are shown by name alone. */
  const provenance = (tier: Tier, deviceId: string): string | undefined => {
    if (tier === 'personal') return undefined
    const p = (rosters.get(tier) ?? []).find((x) => x.deviceId === deviceId)
    if (p && verified.has(p.pubKeyHex)) return undefined
    return tr('{where}, device {id}', { where: tier === 'nearby' ? tr('nearby') : tr('code room'), id: deviceId.slice(0, 6) })
  }

  // `tier` is where it came from, which the AI chat reads: other people's nearby messages
  // reach it only when switched on.
  const chatCard = (m: ChatMessage, via?: string, tier: Tier | 'me' | 'log' | '' = '') => {
    // Hovering a message reveals when it was sent (native tooltip, no extra chrome).
    const node = el('div', {
      class: `msg ${m.mine ? 'me' : ''}`,
      title: new Date(m.ts).toLocaleString(locale()),
      'data-msg-id': m.id,
      'data-device': m.deviceId,
      'data-tier': tier || null,
      'data-asked': askedBy(m, tier),
    })
    const cover = (make: () => HTMLElement) => coveredPicture(m.mine ? null : m.peerId, m.name, make)
    node.append(...sayingOf(node, m, via ? `${saidBy(m)} · ${via}` : saidBy(m), undefined, linkPreviews ? cover : undefined))
    return node
  }
  /** Whose AI chat a message is from, '' for this browser's, and null for any other message. */
  const askedBy = (m: Pick<HistoryRecord, 'deviceId' | 'by' | 'to'>, tier: string) => (!m.by && !m.to ? null : tier === 'me' ? '' : m.deviceId)
  /** Whose words a message holds: its sender's, theirs to an AI, or an AI's answer to them. */
  const saidBy = (m: Pick<ChatMessage, 'name' | 'by' | 'to'>): string =>
    m.by ? tr('{ai}, asked by {name}', { ai: m.by, name: m.name }) : m.to ? tr('{name}, to {ai}', { name: m.name, ai: m.to }) : m.name
  /** What message `node` says under `who`. An AI's answer keeps its lists and code, and folds. */
  const sayingOf = (node: HTMLElement, m: Pick<ChatMessage, 'text' | 'by'>, who: string, when?: Node, cover?: (make: () => HTMLElement) => HTMLElement): HTMLElement[] => {
    const head = [el('span', { class: 'said-by', text: who }), ...(when ? [when] : [])]
    const bubble = el('div', { class: 'bubble' }, linked(m.text))
    if (!m.by) void drawEmotes(bubble, keepBottom)
    if (!m.by) return [el('div', { class: 'who' }, head), bubble, ...(cover ? previewsFor(m.text, cover) : [])]
    cardTexts.set(node, () => m.text)
    const first = el('span', { class: 'ai-first' })
    // Plain text stands in for it until this is here, or where a newer deploy took it away.
    void import('./ai/render').then(
      (r) =>
        keepBottom(() => {
          first.textContent = r.firstWords(m.text)
          bubble.classList.add('ai-body')
          bubble.replaceChildren(...r.answerParts(m.text))
        }),
      () => {},
    )
    return [
      el('details', { class: 'ai-fold', open: '' }, [el('summary', { class: 'who' }, [el('span', { class: 'chev', text: '>', 'aria-hidden': 'true' }), ...head, first]), bubble]),
    ]
  }

  // ---------- room log (src/p2p/log.ts) ----------
  // Loaded only for #/r/ and #/v/ links. History renders as ordinary chat cards in log
  // order; own messages carry "saved N/5" and a delete for everyone. Every field shown
  // came through the log's checks and is set as text.
  let roomLog: RoomLog | null = null
  // The log module once a log is open, so Copy as text builds its text without an await
  // between the click and the clipboard write.
  let logMod: typeof import('../p2p/log') | null = null
  // The open log once its first full read is done. A copy before then would be partial.
  let logReadFor: RoomLog | null = null
  let logOpening = false
  let stopLogLive: (() => void) | null = null
  let myDeviceId = ''
  // Whether this device's messages are actually being saved: the last read or write reached
  // at least 3 relays. An open log whose relays all fail must not read as a saved room.
  let logSaving = false
  // startLog and appendToLog only run after mount has built the top bar (router, boot pass,
  // Connect, a read link), so the chip exists by then.
  const refreshChip = () => updateCodeChip()
  const LOG_WARNINGS = [
    tr('Anyone with this link can read the whole history, now and later, without asking. Treat it like a password.'),
    tr("Stored encrypted on 5 public relays we don't run. Deleting is a request; copies may remain."),
    tr('Pasting the link into an AI tool gives that company the key.'),
    tr('History expires after 90 days.'),
  ]
  const savedText = (ok: number, total: number) => (ok >= 3 ? tr('saved {ok}/{total}', { ok, total }) : tr('not saved ({ok}/{total})', { ok, total }))
  /** `ids` the records a message was saved as: a long answer of the AI chat takes several. */
  const logMeta = (ids: string[], saved: string): { meta: HTMLElement; status: HTMLElement } => {
    const status = el('span', { class: 'log-saved', text: saved })
    const del = button(tr('Delete'), () => void deleteLogMessage(ids), 'ghost log-del', tr('Delete this message for everyone'))
    return { meta: el('div', { class: 'log-meta', 'data-log-id': ids[0] }, [status, del]), status }
  }
  /** The author key of a log record, as log-core's authorOf: the signing device, else the outer key. */
  const logKey = (rec: LogRecord) => (rec.verified ? msgKey(rec.from.deviceId, rec.id) : `k:${rec.pubkey}|${rec.id}`)
  const ownDeviceId = () => myDeviceId || selfDeviceId()
  const logChatNode = (rec: LogRecord): HTMLElement => {
    const log = roomLog
    const mine = !logView && !!myDeviceId && rec.verified && rec.from.deviceId === myDeviceId
    // The same provenance rule as live chat: a name alone only for a key whose safety number
    // was checked. A valid device signature proves which key wrote it, not whose key it is.
    const via = mine ? undefined : !rec.verified ? tr('unsigned') : verified.has(rec.from.pub) ? undefined : tr('device {id}', { id: rec.from.deviceId.slice(0, 6) })
    const node = chatCard(
      {
        id: rec.id,
        peerId: 'log',
        deviceId: rec.verified ? rec.from.deviceId : '',
        name: mine ? tr('{name} (you)', { name: rec.from.name }) : rec.from.name,
        text: rec.text ?? '',
        ts: rec.ts,
        mine,
      },
      via,
      mine ? 'me' : 'log',
    )
    if (!rec.verified) node.dataset.logKey = rec.pubkey
    node.dataset.logOrder = JSON.stringify([rec.lc, rec.ts, rec.id])
    if (mine && log?.canWrite) node.append(logMeta([rec.id], savedText(log.relaysHaving(rec.eventId), log.total)).meta)
    return node
  }
  /** The turn of the AI chat a record is, or is a part of: one this browser wrote from there. */
  const aiTurn = (rec: LogRecord) => (rec.verified && rec.from.deviceId === myDeviceId ? aiChat?.turnOf(rec.id) : undefined)
  /** Says under a turn of the AI chat what the log has of it. */
  const noteSaved = (turn: string) => {
    const log = roomLog
    const recs = log?.canWrite ? log.visible().chats.filter((r) => aiTurn(r) === turn) : []
    if (!log || !recs.length) return
    const ids = recs.map((r) => r.id)
    aiChat?.note(turn, logMeta(ids, savedText(Math.min(...recs.map((r) => log.relaysHaving(r.eventId))), log.total)).meta)
  }
  /** Whether the AI chat's card shows a record already. What the log says of it goes there too. */
  const inAiCard = (rec: LogRecord): boolean => {
    const turn = aiTurn(rec)
    if (turn) noteSaved(turn)
    return !!turn
  }
  /** Add a log card at its place in log order among the log cards already shown. History can
   *  arrive in parts (relays answer at different speeds), and a record one relay was missing
   *  belongs between two others, not at the bottom. */
  const insertLogCard = (node: HTMLElement) => {
    addCard(node)
    const wrap = node.closest('.feed-item')
    const mine = JSON.parse(node.dataset.logOrder ?? '[]') as [number, number, string]
    const after = (o: [number, number, string]) => o[0] - mine[0] || o[1] - mine[1] || (o[2] > mine[2] ? 1 : o[2] < mine[2] ? -1 : 0)
    // From the newest back: history arrives mostly in order, so one look is usually enough.
    let at: Element | null = null
    for (let item = wrap?.previousElementSibling; item; item = item.previousElementSibling) {
      const order = item.querySelector<HTMLElement>(':scope > .msg[data-log-order]')?.dataset.logOrder
      if (!order) continue
      if (after(JSON.parse(order) as [number, number, string]) <= 0) break
      at = item
    }
    if (wrap && at) feedInner.insertBefore(wrap, at)
  }
  /** Take every message its own author deleted off the feed and out of the local history, so
   *  P2P replay cannot hand it back. Only that author's copies: a signed message goes by its
   *  device, an unsigned log record by its outer key, and a different author's message with
   *  the same id stays. Its key stays in seenIds, so a replay of it is not stored again. */
  const applyLogDeletes = () => {
    if (!roomLog) return
    const { deletions } = roomLog.visible()
    const gone = new Set<string>()
    for (const d of deletions) {
      const sel = d.deviceId
        ? `[data-msg-id="${CSS.escape(d.id)}"][data-device="${CSS.escape(d.deviceId)}"]`
        : `[data-msg-id="${CSS.escape(d.id)}"][data-log-key="${CSS.escape(d.pubkey)}"]`
      for (const n of feedInner.querySelectorAll(sel)) n.closest('.feed-item')?.remove()
      if (d.deviceId) gone.add(msgKey(d.deviceId, d.id))
    }
    const kept = transcript.filter((r) => !gone.has(msgKey(r.deviceId, r.id)))
    if (kept.length !== transcript.length) {
      transcript = kept
      saveHistory()
    }
  }
  /** Of somebody who is not connected. It shows once they are. */
  const unheard = (rec: LogRecord) => (rec.verified ? cutKey(rec.from.pub) : boxFor().length > 0)
  const renderLog = (log: RoomLog) => {
    if (roomLog !== log) return
    for (const r of log.visible().chats) {
      const k = logKey(r)
      if (shownIds.has(k) || unheard(r)) continue
      shownIds.add(k)
      if (!inAiCard(r)) insertLogCard(logChatNode(r))
    }
    applyLogDeletes()
  }
  const onLogRecord = (log: RoomLog, rec: LogRecord) => {
    if (roomLog !== log) return
    if (rec.t === 'del') return applyLogDeletes()
    const k = logKey(rec)
    if (shownIds.has(k) || unheard(rec) || log.visible().deleted.has(k)) return
    shownIds.add(k)
    if (inAiCard(rec)) return
    announce(`${rec.from.name}: ${rec.text}`)
    insertLogCard(logChatNode(rec))
  }
  // Bumped by every stop and start: a start whose awaits finish after a later stop or start
  // (two member links opened in a row, rooms turned off meanwhile) closes what it opened.
  let logGeneration = 0
  function stopLog(): void {
    logGeneration++
    logSaving = false
    stopLogLive?.()
    stopLogLive = null
    roomLog?.close()
    roomLog = null
  }
  /**
   * Read the log, render what is not on screen yet, then follow it live and sync gaps.
   * History renders once 3 relays answered (or after 2 s), and what slower relays add is
   * placed in order when they finish. Returns whether the log is open.
   */
  async function startLog(link: Link): Promise<boolean> {
    stopLog()
    const generation = logGeneration
    if (offline) {
      sys(tr('Rooms are off, so this room history was not read. Turn rooms on in Connect, then open the link again.'))
      return false
    }
    let log: RoomLog
    let mod: typeof import('../p2p/log')
    logOpening = true
    try {
      mod = await import('../p2p/log')
      if (!myDeviceId && p2pReady && link.kind === 'member') myDeviceId = (await loadOrCreateIdentity()).deviceId
      log = await mod.openRoomLog(link, () => displayName)
    } catch (e) {
      if (generation !== logGeneration) return false
      logOpening = false
      sys(tr("Could not open this room's history: {error}", { error: (e as Error).message }))
      return false
    }
    if (generation !== logGeneration || offline) {
      if (generation === logGeneration) logOpening = false
      log.close()
      return false
    }
    logOpening = false
    roomLog = log
    logMod = mod
    const render = () => renderLog(log)
    const early = window.setTimeout(render, 2000)
    const { stats } = await log.fetch({ onProgress: (done) => done >= mod.SAVED_AT && render() })
    window.clearTimeout(early)
    if (roomLog !== log) {
      log.close()
      return false
    }
    render()
    logReadFor = log
    const reached = Object.values(stats).filter((x) => x.ok).length
    logSaving = !!log.canWrite && reached >= mod.SAVED_AT
    refreshChip()
    const n = log.visible().chats.length
    if (!reached) sys(tr('None of the {total} history relays answered in full, so earlier messages could not be read. New ones still show here.', { total: log.total }))
    else
      sys(
        n
          ? trp(n, 'Room history: {n} message, read from {reached} of {total} relays.', 'Room history: {n} messages, read from {reached} of {total} relays.', {
              reached,
              total: log.total,
            })
          : tr('No saved messages in this room yet ({reached} of {total} relays read).', { reached, total: log.total }),
      )
    stopLogLive = log.live((rec) => onLogRecord(log, rec))
    void log.sync().catch(() => {})
    return true
  }
  /** In a persistent room every message also goes to the log, whoever is connected, except one
   *  holding a terminal, room or pairing link (key-links.ts): the log keeps it for 90 days with no
   *  way to take it back, and serves it to every read-link holder. Nor does one said while somebody of
   *  the room is disconnected from here, away or not, since they read the log too. Whether it goes there. */
  const saveToLog = (node: HTMLElement, parts: Array<{ id: string; text: string }>): boolean => {
    if (!savedHere()) return false
    const holds = (is: (text: string) => boolean) => parts.some((p) => is(p.text))
    const unsaved = holds(carriesTermLink)
      ? tr('not saved: holds a terminal link')
      : holds(carriesKeyLink)
        ? tr('not saved: holds a room or pairing link')
        : roomIsApart()
          ? tr('not saved: you disconnected somebody here')
          : ''
    if (unsaved) node.append(el('div', { class: 'log-meta' }, [el('span', { class: 'log-saved', text: unsaved })]))
    else void appendToLog(node, parts)
    return !unsaved
  }
  /** Whether what is said now goes to a persistent room's history. */
  const savedHere = () => !!roomLog?.canWrite && !!memberRoom && codeLabel === memberRoom.code
  /** Save a message this device just sent to the log, and say on its card how many relays hold it. */
  async function appendToLog(node: HTMLElement, parts: Array<{ id: string; text: string }>): Promise<void> {
    const log = roomLog
    if (!log?.canWrite) return
    const { meta, status } = logMeta(
      parts.map((p) => p.id),
      tr('saving…'),
    )
    node.append(meta)
    try {
      const r = fewest(await Promise.all(parts.map((p) => log.post(p.text, p.id))))
      status.textContent = savedText(r.ok, r.total)
      logSaving = r.saved
      refreshChip()
      status.title = r.results.map((x) => `${x.relay.replace('wss://', '')}: ${x.ok ? tr('ok') : x.ok === false ? tr('refused') : tr('no answer')}`).join('\n')
    } catch (e) {
      status.textContent = tr('not saved')
      status.title = (e as Error).message
    }
  }
  /** What the fewest relays took, of a message in parts. */
  const fewest = <T extends { ok: number }>(all: T[]): T => all.reduce((a, b) => (b.ok < a.ok ? b : a))
  /**
   * The open room's messages, for Copy as text and page links, or null with a toast saying
   * why. A chat app cannot read a room by its link: the key is after the #, which no fetcher
   * sends, and the text is encrypted. Key links in messages and names (src/core/key-links.ts)
   * are replaced by a note, since these copies travel to whoever gets them. This is this
   * device's view of the log, so a message that reached it only over P2P is not in it.
   */
  const roomMessages = (): PageMessage[] | null => {
    const log = roomLog
    if ((!log && logOpening) || (log && logReadFor !== log)) {
      toast(tr('Still reading the room history. Try again in a moment.'))
      return null
    }
    if (!log || !logMod) {
      toast(tr("This room's history is not open"))
      return null
    }
    const max = logMod.MAX_TEXT
    return log.visible().chats.map((r) => {
      let text = maskKeyLinks(r.text ?? '')
      if (text.length > max) text = `${text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 2]) ? max - 2 : max - 1)}…`
      return { ts: r.ts, from: maskKeyLinks(r.from.name), dev: r.verified && /^[0-9a-f]{6}/.test(r.from.deviceId) ? r.from.deviceId.slice(0, 6) : '', text }
    })
  }
  /** Built without an await, so the clipboard write stays inside the click, as Safari requires. */
  const copyAsText = () => {
    const messages = roomMessages()
    if (!messages || !logMod) return
    if (!messages.length) {
      toast(tr('No messages to copy yet'))
      return
    }
    navigator.clipboard.writeText(logMod.plainTranscript(messages)).then(
      () => toast(trp(messages.length, 'Copied {n} message as text', 'Copied {n} messages as text')),
      () => toast(tr('Copy blocked')),
    )
  }
  /** `before` closes a dialog the button sits in, so the page link dialog is not stacked on it. */
  const openPageLink = (before?: () => void) => {
    const log = roomLog
    if (!roomMessages() || !log) return
    before?.()
    void import('./page-link').then((m) => m.openPageLinkDialog({ room: log.room.tag, messages: () => (roomLog === log ? (roomMessages() ?? []) : []) }))
  }
  const COPY_TEXT_TITLE = tr('Copy the messages as plain text, without the room link')
  const PAGE_LINK_TITLE = tr('Make a plain web page of the messages that anyone with its link can open')
  const roomTextRow = (before?: () => void) =>
    el('div', { class: 'stack log-share' }, [
      el('div', { class: 'muted small', text: tr('Share the messages without the room key: as text, or as a page anyone can open in any browser or app.') }),
      el('div', { class: 'row' }, [
        button(tr('Copy as text'), copyAsText, 'ghost', COPY_TEXT_TITLE),
        button(tr('Page link'), () => openPageLink(before), 'ghost', PAGE_LINK_TITLE),
      ]),
    ])

  async function deleteLogMessage(ids: string[]): Promise<void> {
    const log = roomLog
    if (!log?.canWrite) return
    if (!confirm(tr('Delete this message for everyone? The relays are asked to drop it and every copy of the app hides it, but copies may remain.'))) return
    try {
      const r = fewest(await Promise.all(ids.map((id) => log.remove(id))))
      applyLogDeletes()
      // The AI chat keeps its own copy: only this device has that one.
      for (const meta of feedInner.querySelectorAll(`.log-meta[data-log-id="${CSS.escape(ids[0])}"]`)) meta.textContent = tr('Deleted for everyone')
      toast(r.saved ? tr('Deleted for everyone') : tr('The delete reached {ok} of {total} relays', { ok: r.ok, total: r.total }))
    } catch (e) {
      toast(tr('Could not delete: {error}', { error: (e as Error).message }))
    }
  }

  const sizeText = (n: number) => (n < 1024 ? tr('{n} B', { n }) : tr('{n} KB', { n: Math.round(n / 1024) }))
  const fileCard = (f: ReceivedFile, via?: string, accepted = false) => {
    const who = via ? `${senderLabel(f.from)} · ${via}` : senderLabel(f.from)
    // Images arrive with nothing else identifying them, so a file card names its sender.
    // The sender sits in the summary rather than the body so it survives collapsing, and
    // reads like the author line over a chat bubble.
    const { card, body } = collapsibleCard([
      el('strong', { text: f.name }),
      el('span', { class: 'muted small card-size', text: sizeText(f.size) }),
      el('span', { class: 'card-from', text: tr('from {who}', { who }) }),
    ])
    if (f.ftype.startsWith('image/')) {
      const alt = tr('{name}, from {who}', { name: f.name, who })
      body.append(coveredPicture(accepted ? null : f.peerId, senderLabel(f.from), () => el('img', { class: 'preview', alt, src: f.url })))
    }
    body.append(el('a', { href: f.url, download: f.name, class: 'small with-icon' }, [icon(Download), tr('Download')]))
    return card
  }

  const copyBtn = (get: () => string) => button(tr('Copy'), () => void copyText(get()), 'ghost')

  /** With some alone connected it goes to them as what the box sends does, in private. Whether it went. */
  const sendApart = async (text: string, files: File[]): Promise<boolean> => {
    let went = false
    await withDirect((d) => {
      went = d.send(text, files)
      boxHolds() // what is still in the box was written for the same
    })
    return went
  }
  // The Clipboard card's Send to devices.
  window.addEventListener('wt:send-text', (e) => {
    const text = (e as CustomEvent<unknown>).detail
    if (typeof text !== 'string' || !text) return
    if (writeFor().length) return void sendApart(text, [])
    void sendChatAll(text, crypto.randomUUID()).then((keys) => toast(keys.length ? tr('Sent to {names}', { names: namesOf(keys) }) : tr('No one connected')))
  })

  // What was attached and has not gone anywhere yet is shown over the message box, where Enter
  // or Send sends it. A picture enters the feed as it is sent. A file has its card at once, whose
  // line says it is only on this device: people took a card in their own feed for a message the
  // others had received.
  interface Held {
    file: File
    name: string
    /** A file's card, or a picture's message while it is being sent. */
    card?: HTMLElement
    press: (() => Promise<void>) | null
    /** Its button and the line saying where it went. */
    sent?: HTMLElement
    line?: HTMLElement
  }
  const isPicture = (f: File) => f.type.startsWith('image/')
  const waiting = new Set<Held>()
  /** Sent with Enter, and not its turn yet. */
  const queued = new Set<Held>()
  const tray = el('div', { class: 'tray hidden', role: 'group', 'aria-label': tr('Attached, not sent yet') })
  opensPreviews(tray)
  const renderTray = () => {
    tray.classList.toggle('hidden', !waiting.size)
    tray.replaceChildren(
      ...[...waiting].map((w) => {
        let sign: Element = icon(isAudioFile(w.file) ? AudioLines : FileText)
        if (isPicture(w.file)) {
          const u = URL.createObjectURL(w.file)
          sign = el('img', { class: 'preview', alt: w.name, src: u, title: tr('Show at full size'), tabindex: '0', role: 'button' })
          for (const done of ['load', 'error']) sign.addEventListener(done, () => URL.revokeObjectURL(u))
        }
        return el('div', { class: 'tray-item' }, [
          sign,
          el('span', { class: 'small', text: w.name }),
          button(
            icon(X),
            () => {
              letGo(w)
              ta.focus()
            },
            'icon sm',
            tr('Do not send {name}', { name: w.name }),
          ),
        ])
      }),
    )
    syncSend()
    boxHolds()
  }
  const hold = (w: Held) => {
    if (isPicture(w.file)) {
      w.card?.remove() // not sent after all
      w.card = undefined
    } else if (w.card && !w.card.isConnected) return
    waiting.add(w)
    renderTray()
  }
  const letGo = (w: Held) => {
    if (waiting.delete(w)) renderTray()
  }
  /** Its card was removed: it goes nowhere. */
  const dropHeld = (w: Held) => {
    queued.delete(w)
    letGo(w)
  }
  /** Sends what waits one after another: a room takes a limited number of files at a time. They
   *  leave the tray at once, so nothing sent or asked meanwhile takes them along; one whose card
   *  sent it on its own is skipped, and one whose room was left meanwhile waits again. `shown` when
   *  the pictures are in the feed already, in a question to the AI. */
  let sendingHeld: Promise<void> = Promise.resolve()
  const sendHeld = (held: Held[], shown = false) => {
    const rooms = openRooms().join()
    for (const w of held) {
      letGo(w)
      queued.add(w)
      if (!isPicture(w.file) && !w.card) fileInFeed(w)
      if (w.line) w.line.textContent = tr('Sending...')
      if (isPicture(w.file) && !shown) w.card = addCard(pictureMsg(w.file, w.name, w.sent ?? null), () => dropHeld(w))
    }
    sendingHeld = sendingHeld.then(async () => {
      for (const w of held) {
        if (!queued.has(w)) continue
        if (openRooms().join() === rooms) await w.press?.()
        else {
          queued.delete(w)
          if (w.line) w.line.textContent = tr('Only on this device')
          hold(w)
        }
      }
    })
  }
  const shownName = (f: File) => cleanFileName(f.name)
  const sendFileBtn = (file: () => File, held?: Held) => {
    if (!p2pReady) return null
    const line = el('span', { class: 'sent-to muted small', text: tr('Only on this device') })
    const press = (): Promise<void> => {
      const waited = !!held && (queued.delete(held) || waiting.has(held))
      if (held) letGo(held)
      const f = file()
      const rooms = openRooms() // where it was sent from, not where this ends up when the send settles
      line.textContent = tr('Sending...')
      const only = writeFor()
      if (only.length)
        return sendApart('', [f]).then((went) => {
          line.textContent = went ? tr('Sent to {names}', { names: listOf(only.map((w) => w.name)) }) : tr('Only on this device')
          if (!went && waited) hold(held)
        })
      return sendFileAll(f)
        .catch((e: unknown) => {
          // A peer dropping mid-file rejects the whole send, and without this the
          // failure surfaces only as an unhandled rejection. Report it where the
          // click happened.
          toast(tr('Could not send {name}: {error}', { name: shownName(f) || tr('the file'), error: (e as Error).message }))
          return [] as string[]
        })
        .then((keys) => {
          const n = keys.length
          if (!n && waited) hold(held)
          // Nearby devices take a file only once someone there accepts it (FileOffer).
          const asked = keys.filter((k) => mergedPeers().find((x) => x.peer.pubKeyHex === k)?.tier === 'nearby')
          line.textContent = !n
            ? tr('Only on this device: no device is connected.')
            : asked.length === n
              ? tr('Offered to {names}, nearby. It goes once they accept it.', { names: namesOf(keys) })
              : asked.length
                ? tr('Sent to {names}. {others}, nearby, must accept it first.', { names: namesOf(keys.filter((k) => !asked.includes(k))), others: namesOf(asked) })
                : tr('Sent to {names}', { names: namesOf(keys) })
          toast(!n ? tr('No one connected') : asked.length === n ? tr('Waiting for {names} to accept it', { names: namesOf(asked) }) : tr('Sending to {n}...', { n }))
          // A reference only. Bytes are never persisted: a blob URL does not survive
          // a reload, and re-sending megabytes to every late joiner is not history.
          if (n)
            remember({
              id: crypto.randomUUID(),
              deviceId: selfDeviceId(),
              name: displayName,
              text: shownName(f),
              ts: Date.now(),
              kind: 'file',
              size: f.size,
              tier: 'me',
              rooms,
            })
        })
    }
    const sent = el('span', { class: 'row send-file' }, [
      isPicture(file()) ? button(tr('Send again'), () => void press(), 'ghost small') : button(tr('Send to devices'), () => void press(), 'ghost'),
      line,
    ])
    if (held) Object.assign(held, { press, line, sent })
    return sent
  }

  /** Reads the text in a picture under it, once asked to. */
  const ocrButton = (blob: Blob): HTMLElement => {
    const out = el('pre', { class: 'muted hidden' })
    const read = async () => {
      go.remove()
      out.classList.remove('hidden')
      out.textContent = tr('Reading text (OCR)...')
      try {
        const { recognizeImage, offerTranslation } = await import('../tools/ocr')
        const { text, confidence } = await recognizeImage(blob, (p) => {
          out.textContent = tr('Recognizing... {percent}%', { percent: Math.round(p * 100) })
        })
        const clean = text.trim()
        out.textContent = clean || tr('(no text found)')
        if (clean) out.classList.add('ocr-out') // what Copy on the card takes as the image's text
        offerTranslation(out, clean, confidence)
      } catch (e) {
        out.textContent = tr('OCR failed: {error}', { error: (e as Error).message })
      }
    }
    const go = button(tr('Run OCR'), () => void read(), 'ghost small')
    return el('div', { class: 'stack' }, [go, out])
  }
  /** A picture sent from here, as a message of its own. */
  const pictureMsg = (file: File, name: string, sent: HTMLElement | null): HTMLElement => {
    const u = URL.createObjectURL(file)
    // Shown once it has its size, or it would push the end of the feed out of view.
    const img = el('img', { class: 'preview hidden', alt: name, src: u })
    for (const done of ['load', 'error'])
      img.addEventListener(done, () => {
        URL.revokeObjectURL(u)
        keepBottom(() => img.classList.remove('hidden'))
      })
    return el('div', { class: 'msg me', title: new Date().toLocaleString(locale()), 'data-tier': 'me' }, [
      el('div', { class: 'who' }, [el('span', { class: 'said-by', text: tr('{name} (you)', { name: displayName }) })]),
      img,
      ...(sent ? [sent] : []),
      ocrButton(file),
    ])
  }

  // ---------- media / stage (VDO.ninja-style multi-source A/V) ----------
  // The console is the single owner of live streams (security-critical routing). The
  // "stage" is a shared multi-source view: the composer buttons and the Studio tool both
  // publish through here, and the Studio tool drives layout + per-source controls via the
  // exported controller (see setStudio at the end). A "source" is one published stream,
  // local or remote, labelled by kind (cam/screen/mic) carried in the stream metadata.
  interface StageTile {
    id: string
    peerId: string | null // null = a local (own) source
    kind: SourceKind
    label: string
    hasVideo: boolean
    stream: MediaStream
    media: HTMLMediaElement
    wrap: HTMLElement // the .stage-tile (video) or the bare <audio> (audio-only, in sink)
    recorder: MediaRecorder | null
    relabel: () => void // redraws the nameplate and control names from `label`
    control?: Control // this device has the mouse and keyboard of what is shown, or asks for them
  }
  const stageTiles: StageTile[] = []
  // Started here, where what it reads is there.
  if (!stageView) window.setInterval(listenTalk, 150)
  /** What a tool plays there, which is no stream of anybody: the players of Watch together. */
  const placed: Array<{ id: string; wrap: HTMLElement }> = []
  /** All that is to be seen on the stage. */
  const onStage = (): Array<{ id: string; wrap: HTMLElement }> => [...stageTiles.filter((t) => t.hasVideo), ...placed]
  let stageLayout: StageLayout = 'grid'
  let spotId: string | null = null
  const stageSubs = new Set<() => void>()
  // What each remote screen shows, by tile id, as the page that shares it says (session.ts), which
  // can be before the stream itself is here.
  const sharedScreens = new Map<string, SharedScreen>()
  const controlSubs = new Set<() => void>()
  // The sound of a whole screen from the urletc on this computer, which leaves programs out
  // (pc-sound.ts). One share has it, since the computer has one sound.
  let pcSound: { stream: MediaStream; code: string; own?: MediaStreamTrack; share?: PcSoundShare } | null = null
  const syncControls = () => {
    for (const f of [...controlSubs]) f()
  }
  const notifyStage = () => {
    renderStage()
    updateStageHead()
    for (const f of stageSubs) f()
    syncVoices()
  }

  // Without a fullscreenchange listener the button icon and its name keep saying "Full
  // screen" while already in full screen, and Esc drops back into a grid with the source you
  // were watching un-pinned. relabel() redraws the full screen button with the other names.
  document.addEventListener('fullscreenchange', () => {
    for (const t of stageTiles) {
      t.relabel()
      // Pin what you chose to watch, so leaving full screen lands on it instead of a grid.
      if (document.fullscreenElement === t.wrap && spotId !== t.id) toggleSpot(t.id)
    }
  })

  const labelIcon = (k: SourceKind): IconNode => (k === 'screen' ? Monitor : k === 'mic' ? Mic : Video)
  const kindWord = (k: SourceKind) => (k === 'screen' ? tr('screen') : k === 'mic' ? tr('mic') : tr('camera'))
  /** Validate untrusted peer stream metadata into {kind,label}, with the label capped. */
  const asMeta = (m: unknown): StreamMeta | null => {
    if (!m || typeof m !== 'object') return null
    const k = (m as Record<string, unknown>).kind
    const l = (m as Record<string, unknown>).label
    if ((k === 'cam' || k === 'screen' || k === 'mic') && typeof l === 'string') return { kind: k, label: l.slice(0, 40) }
    return null
  }

  /** The tile that actually holds focus: the pinned spotlight, or (in spotlight/solo)
   *  the first video tile. Normalizes a stale `spotId` (pinned source gone) to null.
   *  Read by both renderStage (DOM) and the studio controller's sources() (state). */
  function effectiveSpot(): string | null {
    const vids = onStage()
    if (spotId && !vids.some((t) => t.id === spotId)) {
      spotId = null
      if (placed.length) stageLayout = 'grid' // the large one ended, and of the rest none was chosen
    }
    return spotId ?? (stageLayout !== 'grid' ? (vids[0]?.id ?? null) : null)
  }

  /** Pin or unpin a source as the spotlight. Pinning promotes a grid to spotlight. */
  function toggleSpot(id: string) {
    spotId = spotId === id ? null : id
    if (spotId && stageLayout === 'grid') stageLayout = 'spotlight'
    notifyStage()
  }

  // The head carries layout, expand and a count, next to the stage they steer; Studio keeps
  // devices/resolution/recording/the OBS link. Stage controls in the Studio card rendered
  // below the feed meant scrolling away from the stage to adjust it.
  const setStageLayout = (l: StageLayout) => {
    stageLayout = l
    notifyStage()
  }
  // These ran together as "GridFocusSolo" while button.icon.sm was a fixed 28px square with
  // a 1.6px gap; the fix is in tokens.css, where the icon ladder is a min-width floor with
  // padding and a real gap.
  //
  // The labels stay as words rather than pictograms. No emoji reads as grid against focus
  // against solo: the literal candidates (a brick wall, a flashlight, a television) are
  // bright red, cyan and teal against the flat faceless set the rest of the app uses, and
  // the neutral alternatives are all variations of a square and are indistinguishable at
  // 28px. Three short words are unambiguous, they match the Tools and Connect buttons
  // beside them, and they cost one extra glyph of width each.
  const layoutBtns: Array<{ l: StageLayout; g: string; n: string; t: string }> = [
    { l: 'grid', g: tr('Grid'), n: tr('Grid'), t: tr('Grid: every source the same size') },
    { l: 'spotlight', g: tr('Focus'), n: tr('Focus'), t: tr('Focus: one source large, the others as thumbnails') },
    { l: 'solo', g: tr('Solo'), n: tr('Solo'), t: tr('Solo: only the spotlighted source') },
  ]
  const layoutEls = layoutBtns.map((b) => {
    const el0 = button(b.g, () => setStageLayout(b.l), 'icon sm', b.t)
    return { ...b, el: el0 }
  })
  // Expanded stage: the same class-driven mechanism as the chromeless #/stage route, but
  // in-document, so you keep publishing, keep the composer and keep the roster. The
  // stage is otherwise capped at the 760px feed column and 46vh, which turns a shared
  // 4K screen into a strip on a wide display.
  //
  // The class and the button that names it are set together: an arriving screen share
  // also expands the stage, and a class toggled behind the button's back leaves it
  // offering "Expand" on an already expanded stage.
  const CHAT_BESIDE = matchMedia('(min-width: 1000px) and (min-aspect-ratio: 5/4)') // the query of tokens.css
  function setStageMax(on: boolean): void {
    document.documentElement.classList.toggle('stage-max', on)
    // The collapsed state outlives the tiles: it stays on the region after a share ends, so
    // the next share expanded a stage whose tiles were still hidden and the viewer got an
    // empty window while everyone else watched the screen.
    if (on) setTilesCollapsed(false)
    // Words, not a square glyph: on a narrow window an expanded stage hides the feed and
    // the message box, and this is the way back to them.
    expandBtn.textContent = on ? tr('Shrink') : tr('Expand')
    const title = on ? tr('Shrink the stage back into the feed') : tr('Expand the stage to fill the window')
    expandBtn.title = title
    expandBtn.setAttribute('aria-label', title)
    chatMissed = 0
    syncChatBtn()
    arrange()
  }
  const stageMaxOn = () => document.documentElement.classList.contains('stage-max')
  // The chat column beside an expanded stage can be put away (tokens.css, .chat-off), and stays
  // away on this device until it is asked back. What arrives meanwhile is counted on the button.
  let chatMissed = 0
  const chatOff = () => document.documentElement.classList.contains('chat-off')
  const chatBtn = button('', () => setChatOff(!chatOff()), 'ghost small stage-chat')
  function syncChatBtn(): void {
    chatBtn.textContent = !chatOff() ? tr('Hide chat') : chatMissed ? tr('Show chat ({n})', { n: chatMissed }) : tr('Show chat')
    chatBtn.title = chatOff() ? tr('Show the messages beside the stage') : tr('Hide the messages beside the stage. New ones are counted here')
  }
  function setChatOff(off: boolean, keep = true): void {
    document.documentElement.classList.toggle('chat-off', off)
    chatMissed = 0
    syncChatBtn()
    if (keep) void setItem('stage-chat-off', off)
  }
  /** What somebody opens goes in the feed, which has to be there to show it. */
  const showFeed = () => void (chatOff() && stageMaxOn() && setChatOff(false, false))
  /** Something a person in the room sent has arrived. */
  function arrived(): void {
    markActivity()
    if (!chatOff() || !stageMaxOn()) return
    chatMissed++
    syncChatBtn()
  }
  setChatOff((await getItem<boolean>('stage-chat-off')) ?? false, false)
  // The tile whose screen share expanded the stage, or null when the expansion is the
  // user's own. Only the tile that turned it on may turn it off, so a spontaneous share
  // never undoes a choice made by hand.
  let autoMaxBy: string | null = null
  const expandBtn = button(
    tr('Expand'),
    () => {
      setStageMax(!stageMaxOn())
      autoMaxBy = null // pressing it by hand takes the state over, in both directions
      if (placed.length && CHAT_BESIDE.matches) void setItem('players-max', (playersMax = stageMaxOn()))
    },
    'ghost small stage-expand',
    tr('Expand the stage to fill the window'),
  )
  expandBtn.setAttribute('aria-label', tr('Expand the stage to fill the window'))
  tilesHead.insertBefore(
    el('span', { class: 'row tight stage-view-ctl' }, [
      el(
        'span',
        { class: 'row tight stage-layouts' },
        layoutEls.map((x) => x.el),
      ),
      chatBtn,
      expandBtn,
    ]),
    tilesCollapseBtn,
  )

  /** A screen share arriving is the one event that re-aims the stage: it pins the source
   *  and expands the stage, but only while nothing is pinned, so a spotlight the user
   *  chose is never stolen. Screen sharing is what the stage is mostly used for, and the
   *  stage is capped at the feed column, so a share that lands unexpanded is a thumbnail
   *  behind a control most people never find. The chromeless #/stage route sizes itself
   *  and is left alone. */
  function screenTookStage(tile: StageTile): void {
    if (spotId) return
    // With the chat put away, expanding would take the message box from under who is typing.
    if (chatOff() && (ta.value.trim() || document.activeElement === ta)) setChatOff(false, false)
    toggleSpot(tile.id)
    // Only where the chat stays beside the expanded stage (the same query as in tokens.css).
    // On a phone it hid the messages for a picture hardly larger than in the feed.
    if (stageView || stageMaxOn() || !CHAT_BESIDE.matches) return
    setStageMax(true)
    autoMaxBy = tile.id
  }

  /** Reflect source count and the active layout in the head. */
  function updateStageHead(): void {
    const n = onStage().length
    stageCount.textContent = n ? trp(n, '{n} source', '{n} sources') : tr('Streams')
    // One picture has nothing to be arranged beside.
    tilesRegion.classList.toggle('one', n === 1)
    // .on is the visible pressed state; aria-pressed is the same fact for a screen
    // reader, which cannot see a background change and now has no word to read either.
    for (const x of layoutEls) {
      const on = stageLayout === x.l
      x.el.classList.toggle('on', on)
      x.el.setAttribute('aria-pressed', String(on))
    }
  }

  /** Apply the current layout + spotlight to the stage (pure DOM class toggles). */
  function renderStage() {
    const effSpot = effectiveSpot()
    tiles.className = `tiles stage layout-${stageLayout}`
    for (const t of onStage()) t.wrap.classList.toggle('spot', t.id === effSpot)
    arrange()
  }
  /** How large each of several is, so that all are in sight with the least room left empty: in a grid that
   *  fills the window, and wherever a player is, which has to be seen whole for its own controls. */
  function arrange(): void {
    const all = onStage()
    const wall = stageLayout === 'grid' && all.length > 1 && (placed.length > 0 || stageMaxOn())
    tiles.classList.toggle('wall', wall)
    if (!wall) return all.forEach((x) => x.wrap.style.removeProperty('grid-column'))
    const { paddingLeft, paddingRight, paddingTop, paddingBottom, maxHeight } = getComputedStyle(tiles)
    const width = tiles.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight)
    const height = (stageMaxOn() ? tiles.clientHeight : parseFloat(maxHeight)) - parseFloat(paddingTop) - parseFloat(paddingBottom)
    if (!(width > 0) || !(height > 0)) return // put away, or not laid out yet
    const { cols, tall } = wallOf(all.length, width, height, STAGE_BAR, STAGE_GAP)
    tiles.style.setProperty('--tall', `${tall}px`)
    tiles.style.setProperty('--cols', String(cols))
    // Each takes two columns of half its width, so that a last row with fewer of them stands in the middle.
    const last = Math.floor((all.length - 1) / cols) * cols
    const empty = cols - (all.length - last)
    all.forEach((x, i) => (x.wrap.style.gridColumn = i === last && empty ? `${empty + 1} / span 2` : 'span 2'))
  }
  const STAGE_BAR = 32 // the line under a player, and the bar under a screen of one's own, as in tokens.css
  const STAGE_GAP = 8
  new ResizeObserver(() => arrange()).observe(tiles)
  window.addEventListener('resize', () => arrange()) // what it may take in the feed is a part of the window

  /** A covered screen never took the stage, so it cannot hold it either. */
  const holdsStage = (t: StageTile) => t.kind === 'screen' && t.hasVideo && !coveredMedia.has(t.media)
  function removeStageTile(tile: StageTile) {
    tile.control?.close()
    // Stop an in-progress recording first. Splicing the tile out otherwise orphans the
    // MediaRecorder (its onstop still fires and revokes/creates URLs against a dead tile).
    if (tile.recorder && tile.recorder.state !== 'inactive') {
      tile.recorder.stop()
      tile.recorder = null
    }
    // A PiP window outlives the element it came from, so a tile removed while floating
    // (peer left, source stopped, its remove control pressed) would leave a window with no
    // way back.
    if (document.pictureInPictureElement === tile.media) void document.exitPictureInPicture().catch(() => {})
    ;(tile.wrap.closest('.stage-tile') ?? tile.wrap).remove()
    if (tile.media.parentElement === sink) tile.media.remove()
    forgetSound(tile.media)
    coveredMedia.delete(tile.media)
    const i = stageTiles.indexOf(tile)
    if (i >= 0) stageTiles.splice(i, 1)
    relabelTiles() // "screen 2" becomes "screen" once the first one ends
    nameTab()
    // Release an expansion that a screen share opened, unless another screen share still
    // holds the stage. `autoMaxBy` is null once the control has been pressed by hand, so
    // a share ending never undoes a state the user set.
    if (autoMaxBy === tile.id) {
      autoMaxBy = stageTiles.find(holdsStage)?.id ?? placed[0]?.id ?? null
      if (!autoMaxBy) setStageMax(false)
    }
    endEmptyStage()
    notifyStage()
    renderRoster()
  }
  /** With no video left there is nothing to expand, and the tiles region, which the stage-max rule keeps
   *  displayed, would hold the stage column with an empty head. This also ends an expansion made by hand. */
  function endEmptyStage(): void {
    if (!stageMaxOn() || onStage().length) return
    setStageMax(false)
    autoMaxBy = null
  }
  let places = 0
  let playersMax = (await getItem<boolean>('players-max')) ?? true // how the stage was left for players
  /** A player comes as a shared screen does, and takes the window where the messages stay beside it. Several
   *  of them stand side by side, so none is pinned. One that somebody else adds to what is on the stage
   *  leaves it as large as it is, or put away. */
  function place(wrap: HTMLElement, asked: boolean): () => void {
    const id = `player-${++places}`
    const first = !onStage().length
    if (first) {
      stageLayout = 'grid'
      spotId = null
    }
    placed.push({ id, wrap })
    wrap.classList.add('stage-tile')
    tiles.append(wrap)
    if (first || asked) setTilesCollapsed(false)
    if ((first || asked) && playersMax && !stageView && !stageMaxOn() && CHAT_BESIDE.matches) {
      if (chatOff() && (ta.value.trim() || document.activeElement === ta)) setChatOff(false, false)
      setStageMax(true)
      autoMaxBy = id
    }
    notifyStage()
    return () => {
      const i = placed.findIndex((x) => x.id === id)
      if (i < 0) return
      placed.splice(i, 1)
      wrap.remove()
      if (autoMaxBy === id) autoMaxBy = placed[0]?.id ?? stageTiles.find(holdsStage)?.id ?? null
      endEmptyStage()
      notifyStage()
    }
  }

  /** A source's name: the sender's name as this device's roster has it, or this device's
   *  own name for a local source. A remote label is never the one the sender put on the
   *  stream: that is self-asserted, and it read "Your screen" on every viewer's stage. */
  function sourceLabel(peerId: string | null, kind: SourceKind, nth = 0): string {
    const name = peerId === null ? displayName : (mergedPeers().find((x) => x.peer.peerId === peerId)?.peer.name ?? '')
    const who = name || tr('peer')
    return nth ? tr("{name}'s {kind} {n}", { name: who, kind: kindWord(kind), n: nth }) : tr("{name}'s {kind}", { name: who, kind: kindWord(kind) })
  }

  /** 1, 2, ... while a sender has more than one source of a kind, else 0 (no number). Two
   *  screens from one person (a game table and a music tab) otherwise carried one name, on
   *  every stage and in Studio's source list, and numbering only the second left the first
   *  looking like the only one. */
  function sourceOrdinal(t: StageTile): number {
    const same = stageTiles.filter((x) => x.hasVideo && x.peerId === t.peerId && x.kind === t.kind)
    return same.length > 1 ? same.indexOf(t) + 1 : 0
  }

  /** Every connected device on a tier that carries media: what your own sources go to. One device
   *  reachable on two tiers counts once. */
  const audience = (): string[] => {
    const seen = new Set<string>()
    const names: string[] = []
    for (const tier of MEDIA_TIERS)
      for (const p of rosters.get(tier) ?? []) {
        const k = p.pubKeyHex || p.peerId
        if (!p.ready || seen.has(k) || isCut(p, tier)) continue
        seen.add(k)
        names.push(peerLabel(p, tier))
      }
    return names
  }
  /** Own tiles' audience counts, refreshed with the roster; a tile gone from the page drops out. */
  const audienceSyncs = new Set<() => void>()
  /** How long somebody got each screen of ours: the time so far, and since when they do now. */
  const got = new WeakMap<MediaStream, { ms: number; since: number }>()
  const countGot = (stream: MediaStream, now: boolean): number => {
    const { ms, since } = got.get(stream) ?? { ms: 0, since: 0 }
    const sum = ms + (since ? Date.now() - since : 0)
    got.set(stream, { ms: sum, since: now ? Date.now() : 0 })
    return sum
  }
  const syncAudience = () => {
    for (const f of [...audienceSyncs]) f()
    syncStageInvite()
  }
  // While something is shared and nobody is there to see it, the stage says how to bring them.
  const stageInvite = el('div', { class: 'stage-invite hidden' }, [
    el('span', { text: tr('Nobody is here to see it yet.') }),
    button([icon(LinkIcon), tr('Copy the link to send')], () => void copyRoomLink(), 'primary small'),
  ])
  tilesHead.after(stageInvite)
  const syncStageInvite = () =>
    stageInvite.classList.toggle(
      'hidden',
      !localStreams.size || boxFor().length > 0 || offline || stageView || mergedPeers().some((x) => x.peer.ready && MEDIA_TIERS.includes(x.tier)),
    )

  // ---------- how loud others are ----------
  // Someone's voice and what their screen plays are set apart: a game is turned down so that its
  // player can be heard. The volumes are kept by identity key, so a share started again is as loud
  // as it was left, on this device only.
  type Sound = 'voice' | 'screen'
  const SOUNDS: Sound[] = ['voice', 'screen']
  const soundOfKind = (kind: SourceKind): Sound => (kind === 'screen' ? 'screen' : 'voice')
  const MAX_VOLUMES = 200
  let volumes: Record<string, number> = {} // by `${identity key} ${Sound}`, those not at full
  // iOS leaves the volume to the buttons of the phone: what is set there reads as full again.
  const canSetVolume = (() => {
    const a = el('audio') as HTMLAudioElement
    a.volume = 0.5
    return a.volume === 0.5
  })()
  const volumeKey = (x: StageTile) => `${mergedPeers().find((y) => y.peer.peerId === x.peerId)?.peer.pubKeyHex || x.peerId} ${soundOfKind(x.kind)}`
  /** What of a device can be heard here: its sources of that sound that carry any. */
  const soundsOf = (peerId: string, sound: Sound) => stageTiles.filter((x) => x.peerId === peerId && soundOfKind(x.kind) === sound && x.stream.getAudioTracks().length > 0)
  /** Makes a source as loud as its device was left. */
  const applyVolume = (x: StageTile) => {
    if (x.peerId !== null) x.media.volume = volumes[volumeKey(x)] ?? 1
  }
  void getItem<Record<string, number>>('volumes').then((kept) => {
    for (const [k, v] of Object.entries(kept ?? {})) if (typeof v === 'number' && v >= 0 && v < 1) volumes[k] ??= v
    stageTiles.forEach(applyVolume)
  })
  /** By hand, which ends the roster's mute too: the next source of theirs would arrive muted while
   *  the roster says they are not. */
  const unmute = (list: StageTile[]) => {
    for (const x of list) {
      mutedSounds.delete(`${x.peerId} ${soundOfKind(x.kind)}`)
      if (!coveredMedia.has(x.media)) x.media.muted = false
    }
  }
  /** For all of a device's sources of a sound in the roster, and on a picture for its own. */
  function volumeSlider(list: () => StageTile[], label: () => string): { slider: HTMLInputElement; sync: () => void } {
    const slider = el('input', { type: 'range', class: `volume${canSetVolume ? '' : ' hidden'}`, min: '0', max: '1', step: '0.05' }) as HTMLInputElement
    const sync = () => {
      slider.title = tr('Volume: {label}', { label: label() })
      slider.setAttribute('aria-label', slider.title)
      slider.value = String(list()[0]?.media.volume ?? 1)
    }
    slider.addEventListener('input', () => {
      const v = Number(slider.value)
      for (const x of list()) {
        x.media.volume = v
        const key = volumeKey(x)
        delete volumes[key] // the newest go last
        if (v < 1) volumes[key] = v
      }
      if (v > 0) unmute(list()) // moved to be heard
    })
    slider.addEventListener('change', () => {
      volumes = Object.fromEntries(Object.entries(volumes).slice(-MAX_VOLUMES))
      void setItem('volumes', volumes)
    })
    return { slider, sync }
  }
  document.addEventListener('volumechange', () => soundSyncs.forEach((f) => f()), true)

  /** Re-read every source's name. Names change after a tile is built (a rename, or the
   *  roster catching up), and a nameplate fixed at build time kept the old one. A sender
   *  no longer in the roster keeps the last name it had. */
  function relabelTiles(): void {
    let changed = false
    for (const t of stageTiles) {
      if (t.peerId !== null && !mergedPeers().some((x) => x.peer.peerId === t.peerId)) continue
      const next = sourceLabel(t.peerId, t.kind, t.hasVideo ? sourceOrdinal(t) : 0)
      if (next === t.label) continue
      t.label = next
      t.relabel()
      changed = true
    }
    if (changed) notifyStage() // Studio's source list reads the labels
  }

  /** Build a source tile. Video becomes a .stage-tile with a nameplate and overlay
   *  controls; audio-only becomes a bare <audio> parked in the hidden sink. */
  function addStageTile(opts: { peerId: string | null; kind: SourceKind; label: string; stream: MediaStream; localMuted?: boolean }): StageTile {
    const hasVideo = opts.stream.getVideoTracks().length > 0
    const media = (hasVideo ? el('video', { class: 'tile', autoplay: '', playsinline: '' }) : el('audio', { autoplay: '' })) as HTMLMediaElement
    media.srcObject = opts.stream
    if (opts.localMuted) media.muted = true // never monitor your own mic (echo)
    const tile: StageTile = {
      id: `${opts.peerId ?? 'local'}:${opts.stream.id}`,
      peerId: opts.peerId,
      kind: opts.kind,
      label: opts.label,
      hasVideo,
      stream: opts.stream,
      media,
      wrap: media,
      recorder: null,
      relabel: () => {},
    }
    if (hasVideo) {
      // Every name on the tile is drawn by one of these, so a rename reaches all of them.
      const relabelers: Array<() => void> = []
      const named = (b: HTMLElement, title: () => string) => {
        const f = () => {
          b.title = title()
          b.setAttribute('aria-label', b.title)
        }
        relabelers.push(f)
        return b
      }
      tile.relabel = () => {
        for (const f of relabelers) f()
      }
      // Full screen targets the wrapper, not the <video>: full screen on the media element
      // alone drops the nameplate and the controls out of the full screen layer. The tile is
      // a named group so the focus stop it is (Enter or F for full screen) says whose it is.
      const wrap = el('div', { class: `stage-tile kind-${opts.kind}`, tabindex: '0', role: 'group' })
      relabelers.push(() => wrap.setAttribute('aria-label', tile.label))
      const toggleFs = () => {
        if (document.fullscreenElement === wrap) void document.exitFullscreen?.()
        else void wrap.requestFullscreen?.().catch(() => {})
      }
      const ctl = el('div', { class: 'tile-ctl' })
      // Every tile renders the same four buttons, so an unqualified label reads as N
      // identical controls to a screen reader. The label is already validated and
      // 40-char capped by asMeta, so naming them costs no extra injection surface. In full
      // screen only one tile is on screen, so its exit needs no source in its name.
      const fsBtn = button(icon(Maximize), toggleFs, 'icon sm tile-fs')
      relabelers.push(() => {
        const on = document.fullscreenElement === wrap
        setLabel(fsBtn, icon(on ? Minimize : Maximize))
        fsBtn.title = on ? tr('Exit full screen') : tr('Full screen {label}', { label: tile.label })
        fsBtn.setAttribute('aria-label', fsBtn.title)
      })
      // Ahead of the others, apart from them and gone in full screen (tokens.css): at the end of the
      // row it was where the hand goes to leave full screen.
      const leave =
        opts.peerId === null && opts.kind === 'screen'
          ? null // in the bar under it (shareBar)
          : opts.peerId === null
            ? // Per-source stop: unpublish() is otherwise only reachable through "stop everything",
              // so dropping just the screen while sharing cam + screen is impossible.
              named(
                button(icon(CircleStop), () => unpublish(opts.stream), 'icon sm tile-leave'),
                () => tr('Stop sharing {label}', { label: tile.label }),
              )
            : named(
                button(icon(X), () => removeStageTile(tile), 'icon sm tile-leave'),
                () => tr('Remove {label} from the stage (they keep sending; re-appears if they restart)', { label: tile.label }),
              )
      const zoomBtn = button(
        '',
        () => {
          zoom.reset()
          wrap.focus({ preventScroll: true }) // the button is gone
        },
        'small tile-zoom hidden',
        tr('Show the whole picture (scroll over it to zoom, drag to move)'),
      )
      // Another computer's whole screen, which its page says is one: the urletc there takes the mouse
      // and keyboard from here, by the rules of its terminal (term/control.ts).
      if (opts.peerId !== null && opts.kind === 'screen') {
        const take = named(
          button([icon(MousePointerClick), tr('Control')], () => void takeControl(tile, toggleFs), 'small tile-control hidden'),
          () => tr('Use the mouse and keyboard of the computer in {label}', { label: tile.label }),
        )
        let built = false
        const sync = () => {
          if (built && !take.isConnected) return void controlSubs.delete(sync) // the tile is gone
          built = true
          take.classList.toggle('hidden', sharedScreens.get(tile.id)?.surface !== 'monitor' || !toolCode())
        }
        controlSubs.add(sync)
        sync()
        ctl.append(take)
      }
      ctl.append(
        zoomBtn, // before the others, which stay where they are when it goes
        ...(leave ? [leave] : []),
        named(
          button(icon(Pin), () => toggleSpot(tile.id), 'icon sm tile-pin'),
          () => tr('Spotlight {label}', { label: tile.label }),
        ),
      )
      // Windowed mode: PiP floats this source above other applications, which is the one
      // thing fullscreen cannot do. It is absent in some browsers and can be turned off
      // per element, so the control is only built when it would actually work rather
      // than being rendered and left to throw on click. The button shows its state with the
      // pressed look (.on), not a second icon.
      const vid = media as HTMLVideoElement
      if (document.pictureInPictureEnabled && !vid.disablePictureInPicture) {
        const pipBtn = button(
          icon(PictureInPicture2),
          () => {
            if (document.pictureInPictureElement === vid) void document.exitPictureInPicture().catch(() => {})
            else void vid.requestPictureInPicture().catch(() => toast(tr('Windowed mode was refused')))
          },
          'icon sm tile-pip',
        )
        // The browser also leaves PiP on its own (the floating window's close button, a
        // second video taking the slot), so the state follows the element rather than the
        // click.
        const syncPip = () => {
          const on = document.pictureInPictureElement === vid
          pipBtn.classList.toggle('on', on)
          pipBtn.setAttribute('aria-pressed', String(on))
          const title = on
            ? tr('Close the floating window for {label}', { label: tile.label })
            : tr('Windowed mode for {label}: float it above other applications', { label: tile.label })
          pipBtn.title = title
          pipBtn.setAttribute('aria-label', title)
        }
        vid.addEventListener('enterpictureinpicture', syncPip)
        vid.addEventListener('leavepictureinpicture', syncPip)
        relabelers.push(syncPip)
        ctl.append(pipBtn)
      }
      const hasSound = () => opts.stream.getAudioTracks().length > 0
      if (opts.peerId) {
        const own = () => [tile]
        let saysMuted = false // what a press goes by, as in the roster
        const mb = button(icon(Volume2), () => (saysMuted ? unmute(own()) : void (media.muted = true)), 'icon sm tile-mute')
        const { slider, sync: syncSlider } = volumeSlider(own, () => tile.label)
        const volume = el('span', { class: 'tile-volume' }, [slider])
        // Driven by volumechange rather than by the click, because the roster row and a
        // playback start that had to fall back to muted also change `muted`.
        const syncMb = () => {
          saysMuted = media.muted
          setLabel(mb, icon(saysMuted ? VolumeX : Volume2))
          mb.title = saysMuted ? tr('Unmute {label}', { label: tile.label }) : tr('Mute {label}', { label: tile.label })
          mb.setAttribute('aria-label', mb.title)
          syncSlider()
          // A share can get its sound later.
          mb.classList.toggle('hidden', !hasSound())
          volume.classList.toggle('hidden', !hasSound() || !canSetVolume)
        }
        media.addEventListener('volumechange', syncMb)
        relabelers.push(syncMb)
        ctl.append(volume, mb)
      }
      ctl.append(fsBtn)
      // Double-click anywhere on the picture is the affordance people actually reach for.
      wrap.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('button, input, select, label')) return
        toggleFs()
      })
      // On the tile itself only: Enter on a control inside it (the cover's checkbox, the share
      // bar's select) is that control's own key.
      wrap.addEventListener('keydown', (e) => {
        if (e.target !== wrap || e.ctrlKey || e.metaKey || e.altKey) return
        if (e.key === 'Enter' || e.key === 'f') toggleFs()
        else if (!zoom.key(e.key)) return
        e.preventDefault()
      })
      // Your own sources carry your name too, marked, so a screenshot or a second screen
      // showing this stage still says whose feed is whose. Name and controls share one bar
      // along the bottom edge, the name on the left and the controls on the right.
      const plate = el('div', { class: 'tile-name' })
      // Your own source says who it goes to: a count on the bar, the names in its title.
      const reach = opts.peerId === null ? el('span', { class: 'tile-audience', role: 'status' }) : null
      if (reach) {
        let built = false
        const sync = () => {
          if (built && !reach.isConnected) {
            audienceSyncs.delete(sync) // the tile is gone
            return
          }
          built = true
          const names = audience()
          const chosen = boxFor().length > 0
          if (opts.kind === 'screen') countGot(opts.stream, names.length > 0)
          reach.replaceChildren(icon(chosen ? Lock : Eye, 'xs'), chosen && names.length ? listOf(names) : String(names.length))
          reach.title = names.length
            ? tr('Goes to {names}. Devices other than yours show it covered until they press Show.', {
                names: new Intl.ListFormat(locale(), { type: 'conjunction' }).format(names),
              })
            : tr('Goes to no one yet: no device is connected.')
          reach.setAttribute('aria-label', reach.title)
        }
        audienceSyncs.add(sync)
        sync()
      }
      const foot = el('div', { class: 'tile-foot' }, reach ? [plate, reach, ctl] : [plate, ctl])
      // A remote screen that carries sound says so: of two screens from one person, the one
      // with the music is the one a viewer turns down.
      const withSound = () => opts.peerId !== null && opts.kind === 'screen' && hasSound()
      relabelers.push(() =>
        plate.replaceChildren(
          icon(labelIcon(opts.kind), 'xs'),
          ...([...rosters.values()].some((l) => l.some((p) => p.peerId === opts.peerId && p.link === 'few')) ? [onlyMark()] : []),
          opts.peerId === null ? tr('{label} (you)', { label: tile.label }) : withSound() ? tr('{label} · sound', { label: tile.label }) : tile.label,
        ),
      )
      if (opts.peerId === null && opts.kind === 'screen') {
        // Your own screen gets its controls in a bar under the picture, always visible: the
        // hover overlay above is unreachable by touch, and an expanded stage hides the
        // composer, which left no visible way to add a second screen or to tell two apart.
        wrap.classList.add('own-screen')
        wrap.append(el('div', { class: 'tile-media' }, [media, foot]), shareBar(tile, relabelers))
      } else {
        wrap.append(media, foot)
      }
      const zoom = zoomable(media.parentElement as HTMLElement, vid, {
        allowed: () => !wrap.classList.contains('covered'),
        changed: ({ scale }) => {
          zoomBtn.classList.toggle('hidden', scale === 1)
          zoomBtn.textContent = `${Math.round(scale * 100)}%`
        },
      })
      tile.wrap = wrap
      tiles.append(wrap)
    } else {
      sink.append(media)
    }
    stageTiles.push(tile)
    tile.relabel() // after the push: the share bar's Main state reads the tile list
    relabelTiles()
    nameTab()
    return tile
  }

  const madeByTool = new WeakSet<MediaStream>() // what a tool plays, with nothing to pick in its place
  const CHANGE_TITLE = tr('Show another screen, window or tab in the place of this one, with nothing ending for who watches')
  const SURFACE_WORD: Record<string, string> = { browser: tr('Tab'), window: tr('Window'), monitor: tr('Entire screen') }
  /** "Screen 2 · Tab · sound": the number (sourceOrdinal), the surface the browser reports,
   *  and sound when the share carries an audio track and `withSound` asks for it. */
  function shareName(nth: number, stream: MediaStream, withSound = true): string {
    const v = stream.getVideoTracks()[0]
    const surface = SURFACE_WORD[(v?.getSettings() as MediaTrackSettings & { displaySurface?: string })?.displaySurface ?? ''] ?? ''
    const screen = nth ? tr('Screen {n}', { n: nth }) : tr('Screen')
    return [screen, surface, withSound && stream.getAudioTracks().length ? tr('sound') : ''].filter(Boolean).join(' · ')
  }
  /** What each "Optimize for" choice is called; what it does is p2p/uplink.ts. */
  const SHARE_MODES: Record<ShareMode, string> = {
    auto: tr('Auto'),
    detail: tr('Text and detail'),
    motion: tr('Games and video'),
    max: tr('Maximum quality'),
  }

  /** The control bar under one of your own screens: which surface it is, stop, sound on or off
   *  for the room and what to optimize for. What changes or adds a screen is in the stage's
   *  head. None of it needs the far end to cooperate: the sound switch sends silence on the
   *  same track, and the mode is a capture setting. */
  function shareBar(tile: StageTile, relabelers: Array<() => void>): HTMLElement {
    const stream = tile.stream
    const video = () => stream.getVideoTracks()[0] // another one once the screen was changed
    const name = el('span', { class: 'share-name' })
    relabelers.push(() => (name.textContent = shareName(sourceOrdinal(tile), stream, false)))

    const sound = el('span', { class: 'share-pc' })
    const mute = button(
      '',
      () => {
        const s = soundOf(stream)
        if (s.muted === 'page') s.asked = true
        s.muted = s.muted ? undefined : 'person'
        if (!s.muted) offerPcSound()
        syncControls()
      },
      'ghost small share-sound',
    )
    // The audio checkbox is in the browser's picker, and only for some surfaces, so a
    // share without sound says where it would have come from.
    const why = screenShareSupport().audio
      ? tr('No sound was captured. To share sound, pick a tab (or, from Chrome 141, a window) and tick its audio box in the picker.')
      : tr('No sound was captured. This browser shares picture only.')
    const none = el('span', { class: 'muted small share-nosound', text: tr('No sound'), title: why })
    const program = button(
      '',
      () =>
        controlled.sound
          ? void startPcSound(stream, true)
          : toast(tr('This takes the newest urletc app, on Windows 10 or 11: open it on this computer, in this room. Download App in Tools has it.')),
      'ghost small share-fromprogram',
    )
    let soundBuilt = false
    const syncSound = () => {
      if (soundBuilt && !sound.isConnected) return void controlSubs.delete(syncSound)
      soundBuilt = true
      applySound(stream)
      const audio = liveSound(stream)
      const loading = pcSound?.stream === stream && !pcSound.share
      const mine = pcSound?.stream === stream ? pcSound.share : null
      const { by, muted } = soundOf(stream)
      const off = !!muted
      // Silenced by the page, nobody here has heard yet what pressing it sends.
      mute.textContent = muted === 'page' ? tr("Use the browser's sound") : off ? tr('Muted for viewers') : tr('Viewers hear it')
      mute.setAttribute('aria-pressed', String(off))
      mute.title =
        muted === 'page'
          ? tr('Everything this computer plays, with every program in it')
          : off
            ? tr('Send the sound of {label} again', { label: tile.label })
            : tr('Mute the sound of {label} for everyone watching', { label: tile.label })
      if (!off && silentForCall(stream)) {
        mute.textContent = tr('Silent during your private call')
        mute.title = tr('Viewers would hear the other person through the sound of this computer. It comes back when the call ends.')
      }
      mute.classList.toggle('off', off)
      const offered = !mine && !loading && surfaceOf(stream) === 'monitor' && (controlled.sound ? !pcSound?.share?.on() : !!audio && onWindows)
      program.textContent = audio ? tr('Leave programs out') : tr("Share this computer's sound")
      program.title = tr('urletc on this computer sends its sound without the programs you leave out, such as Discord')
      const parts = [
        ...(audio && (by === 'browser' || mine?.on()) ? [mute] : !audio && !mine && !loading && !offered ? [none] : []),
        ...(mine ? [mine.bar] : offered ? [program] : []),
      ]
      // Only when it changed: what is put in again loses the focus.
      if (parts.length !== sound.children.length || parts.some((p, i) => sound.children[i] !== p)) sound.replaceChildren(...parts)
    }
    controlSubs.add(syncSound)
    relabelers.push(syncSound)
    syncSound()

    const mode = el('select', { class: 'share-mode', 'aria-label': tr('Optimize this screen for') }) as HTMLSelectElement
    for (const [k, name] of Object.entries(SHARE_MODES)) mode.append(el('option', { value: k, text: name }))
    if (video()) mode.value = shareMode(video())
    mode.title = tr(
      'Auto tells a game or a video from a page. Text and detail keeps small text sharp at a lower frame rate. Games and video keeps movement smooth and gives up size first. Maximum quality sends up to 60 frames a second and half as many bits again: it takes a fast upload, and work from this computer.',
    )
    mode.addEventListener('change', () => {
      if (!video()) return
      setShareMode(video(), mode.value as ShareMode)
      // Text is what one share is about. The other choices are about this computer and its link,
      // so the next share starts with them.
      if (mode.value !== 'detail') void setItem('share-mode', mode.value)
    })
    // What viewers get now, for whoever wonders why a game looks bad over there.
    const rate = el('span', { class: 'muted small share-rate' })
    const LIMITS = { cpu: tr('This computer is the limit now.'), bandwidth: tr('The connection is the limit now.'), none: '' }
    let surface = surfaceOf(stream)
    const rateTimer = window.setInterval(() => {
      if (!stageTiles.includes(tile)) return window.clearInterval(rateTimer)
      // Something else picked in the browser's own bar.
      if (surface !== surfaceOf(stream)) {
        surface = surfaceOf(stream)
        describeScreens()
        void watchOwnScreen()
        offerPcSound()
        syncControls()
      }
      const least = video() && sentRates(video()).sort((a, b) => a.width * a.fps - b.width * b.fps)[0]
      rate.textContent = least ? tr('{height}p · {fps} fps · {mbps} Mb/s', { height: least.height, fps: least.fps, mbps: (least.bps / 1e6).toFixed(1) }) : ''
      rate.title = least
        ? [
            tr('What the viewer with the least gets from here: {width}x{height}.', { width: least.width, height: least.height }),
            least.hardware ? tr('Encoded by the graphics card.') : tr('Encoded by the processor.'),
            LIMITS[least.limit],
          ]
            .filter(Boolean)
            .join(' ')
        : ''
    }, 2000)

    const stop = button(tr('Stop'), () => unpublish(stream), 'ghost small share-stop')
    relabelers.push(() => {
      stop.title = tr('Stop sharing {label}', { label: tile.label })
      stop.setAttribute('aria-label', stop.title)
    })
    // Who has the mouse and keyboard here, with the way to take them back.
    const hands = el('span', { class: 'share-hands small', role: 'status' })
    const takeBack = button(tr('Stop control'), () => ownScreen?.watch?.stopControl(), 'small share-takeback hidden')
    let built = false
    const syncHands = () => {
      if (built && !hands.isConnected) return void controlSubs.delete(syncHands)
      built = true
      const on = !!controlled.by && surfaceOf(stream) === 'monitor'
      hands.textContent = !on ? '' : tr('{name} has your mouse and keyboard', { name: controlled.name ? `${controlled.name} (${controlled.by})` : controlled.by })
      takeBack.classList.toggle('hidden', !on)
    }
    controlSubs.add(syncHands)
    syncHands()
    return el('div', { class: 'tile-bar', role: 'group', 'aria-label': tr('Screen share controls') }, [
      name,
      stop,
      hands,
      takeBack,
      sound,
      el('label', { class: 'share-mode-label small muted' }, [el('span', { text: tr('Optimize for') }), mode]),
      rate,
    ])
  }

  // Remote media is started with play() as well as the autoplay attribute. Autoplay with
  // sound is refused on a page the viewer has not interacted with, the normal state of
  // anyone who arrived through an invite link, and a refused <video> never paints a frame:
  // a black tile for that one viewer while everyone else watches. Muted playback is never
  // refused, so a refused start plays muted and the sound returns on the first click or key
  // press anywhere on the page, which is the activation the browser was waiting for.
  const soundHeld = new Set<HTMLMediaElement>()
  let soundCard: HTMLElement | null = null
  function releaseSound(): void {
    // Escape and modifier keys dispatch keydown without granting activation, and a release
    // attempted then is refused again. Wait for an input that counts.
    if (navigator.userActivation && !navigator.userActivation.isActive) return
    document.removeEventListener('click', releaseSound, true)
    document.removeEventListener('keydown', releaseSound, true)
    soundCard?.closest('.feed-item')?.remove() // the wrapper, or its delete control stays behind
    soundCard = null
    tiles.querySelectorAll('.tile-sound').forEach((b) => b.remove())
    const held = [...soundHeld]
    soundHeld.clear()
    for (const m of held) {
      if (!m.isConnected || coveredMedia.has(m)) continue
      m.muted = false
      void m.play().catch(() => holdSound(m))
    }
    renderRoster()
  }
  function holdSound(m: HTMLMediaElement): void {
    m.muted = true
    void m.play().catch(() => {})
    soundHeld.add(m)
    // Registering the same listener twice is a no-op, so re-arming needs no flag.
    document.addEventListener('click', releaseSound, true)
    document.addEventListener('keydown', releaseSound, true)
    const tile = m.closest('.stage-tile')
    if (tile && !tile.querySelector('.tile-sound')) tile.append(button([icon(VolumeX), tr('Sound held by the browser. Click to play it')], releaseSound, 'tile-sound'))
    if (!soundCard) {
      soundCard = el('div', { class: 'sys' }, [
        el('span', { text: tr('The browser holds back the sound of live streams until you interact with this page.') + ' ' }),
        button(tr('Turn sound on'), releaseSound, 'ghost small'),
      ])
      addCard(soundCard)
    }
    renderRoster()
  }
  function forgetSound(m: HTMLMediaElement): void {
    if (!soundHeld.delete(m) || soundHeld.size) return
    soundCard?.closest('.feed-item')?.remove() // the wrapper, or its delete control stays behind
    soundCard = null
  }
  function startRemote(m: HTMLMediaElement): void {
    void m.play().catch((e: unknown) => {
      if (e instanceof DOMException && e.name === 'NotAllowedError' && m.isConnected) holdSound(m)
    })
  }

  // ---------- covered video ----------
  // A room link shown on a stream is a way in for anyone watching it, and what they share
  // lands on the stage being broadcast. Video from a device that is not one of your own
  // paired devices, and whose safety number you have not verified, therefore arrives
  // blurred and silent behind a cover until Show is pressed, unless the room was opened from
  // a private link (privateCode). Showing one source shows every source from that device for
  // the rest of the page, keyed by its identity key so a reconnect under a new peerId does
  // not cover it again.
  const shownFrom = new Set<string>()
  // This device's identity key. A #/stage tab in the same browser profile meets the main tab
  // as a code-room peer under this key, and what it shows is this device's own. Only a
  // holder of the private key can present it, since the handshake signature is bound to
  // the connection it is made on.
  let ownKeyHex = ''
  if (p2pReady)
    void loadOrCreateIdentity()
      .then((i) => (ownKeyHex = i.publicKeyHex))
      .catch(() => {})
  const coveredMedia = new Map<HTMLMediaElement, () => void>() // covered media to its reveal
  /** The key of somebody this device has no reason to know, or null. */
  function strangerKey(peerId: string): string | null {
    const hit = mergedPeers().find((x) => x.peer.peerId === peerId)
    const key = hit?.peer.pubKeyHex ?? `peer:${peerId}`
    if (hit && (hit.tier === 'personal' || (ownKeyHex && hit.peer.pubKeyHex === ownKeyHex) || verified.has(hit.peer.pubKeyHex))) return null
    // Looked up in the code tier itself: the merged roster lists a device met twice under
    // the tier it reached first, which may be nearby.
    if (privateRoomOpen() && (rosters.get('code') ?? []).some((p) => p.peerId === peerId)) return null
    return shownFrom.has(key) ? null : key
  }
  const needsCover = (peerId: string): string | null => (coverVideo ? strangerKey(peerId) : null)
  const pictureKey = (peerId: string): string | null => {
    const key = coverPictures ? strangerKey(peerId) : null
    return key && !letFrom.has(key) ? key : null
  }
  const MAX_LET = 300
  /** From now on without asking: pictures under the key of whoever sends them. */
  function letShow(key: string): void {
    letFrom.add(key)
    // One without an identity is somebody else at the next visit.
    void setItem('let-from', [...letFrom].filter((k) => !k.includes('peer:')).slice(-MAX_LET))
    showPictures()
  }
  const pictures = new Set<{ from: string; cover: HTMLElement; was: boolean; show: () => void }>()
  /** Shows what no longer has to wait. */
  function showPictures(): void {
    for (const x of [...pictures]) if (!coverPictures || letFrom.has(x.from)) x.show()
  }
  /** `picture` in place, or for somebody new what stands for it until it is asked for. */
  function coveredPicture(peerId: string | null, who: string, picture: () => HTMLElement): HTMLElement {
    return coverPicture(peerId === null ? null : pictureKey(peerId), who, picture)
  }
  function coverPicture(from: string | null, who: string, picture: () => HTMLElement): HTMLElement {
    if (!from) return picture()
    // Drawn anew, what was in the page before is not there any more.
    for (const x of pictures) {
      if (x.cover.isConnected) x.was = true
      else if (x.was) pictures.delete(x)
    }
    const cover = el('div', { class: 'pic-cover' }, [
      el('span', { text: tr('Hidden: you have not opened a picture from {who} before.', { who }) }),
      button(tr('Show'), () => letShow(from), 'ghost small', tr('Show this picture and the next ones from {who}', { who })),
    ])
    const waits = {
      from,
      cover,
      was: false,
      show: () => {
        pictures.delete(waits)
        cover.replaceWith(picture())
      },
    }
    pictures.add(waits)
    return cover
  }
  /** Cover what now needs it and show what no longer does, after the setting or a room's
   *  private flag changed. A source shown by hand stays shown. */
  function recover(): void {
    for (const t of [...stageTiles]) {
      const key = t.peerId === null ? null : needsCover(t.peerId)
      if (key && !coveredMedia.has(t.media)) coverTile(t, key)
      else if (!key) coveredMedia.get(t.media)?.()
    }
    notifyStage()
  }
  function coverTile(tile: StageTile, key: string): void {
    if (!tile.hasVideo) return // audio alone has no tile to cover; voice is what rooms are for
    const media = tile.media
    tile.wrap.classList.add('covered')
    media.muted = true
    // Covering again (the setting turned back on) must reach a floating window too: it is
    // outside the tile, so the blur does not, and the tile's PiP control is hidden.
    if (document.pictureInPictureElement === media) void document.exitPictureInPicture().catch(() => {})
    const text = el('div', { class: 'tile-cover-text' })
    // Ticked by default: most people pressing Show are not streaming, and covering every
    // later screen again only gets in their way. Ticked, Show turns the setting off for every
    // tile and every screen still to come (Settings turns it back on); unticked, it shows
    // this device's video only.
    const stopCovering = el('input', { type: 'checkbox', class: 'cover-off-chk' }) as HTMLInputElement
    stopCovering.checked = true
    const show = button(tr('Show'), () => {
      if (stopCovering.checked) {
        void setItem('cover-video', false)
        window.dispatchEvent(new CustomEvent('wt:cover-video', { detail: false }))
        sys(tr('Video from other devices is no longer hidden. Settings, under What others share, hides it again.'))
        return
      }
      shownFrom.add(key)
      for (const [m, reveal] of [...coveredMedia]) if (m.closest('.stage-tile')?.getAttribute('data-cover-key') === key) reveal()
    })
    const cover = el('div', { class: 'tile-cover' }, [
      text,
      show,
      el('label', { class: 'row small cover-off' }, [stopCovering, el('span', { text: tr("Don't cover screens again (I'm not streaming)") })]),
    ])
    tile.wrap.setAttribute('data-cover-key', key)
    tile.wrap.append(cover)
    const relabel = tile.relabel
    const sync = () => {
      text.replaceChildren(el('strong', { text: tile.label }), el('span', { text: tr('Hidden: not from one of your devices.') }))
      show.title = stopCovering.checked
        ? tr('Show {label} and all other hidden video, and stop hiding video', { label: tile.label })
        : tr('Show {label}, and any other video from the same device', { label: tile.label })
      show.setAttribute('aria-label', show.title)
    }
    stopCovering.addEventListener('change', sync)
    tile.relabel = () => {
      relabel()
      sync()
    }
    sync()
    coveredMedia.set(media, () => {
      coveredMedia.delete(media)
      // The pressed Show goes with the cover: keep keyboard focus on the tile it showed.
      const hadFocus = cover.contains(document.activeElement)
      cover.remove()
      if (hadFocus) tile.wrap.focus()
      tile.wrap.classList.remove('covered')
      tile.wrap.removeAttribute('data-cover-key')
      tile.relabel = relabel
      if (tile.kind === 'screen' && stageTiles.includes(tile)) screenTookStage(tile)
      notifyStage() // Studio offers recording once a source is shown
      if (soundHeld.has(media)) return // the autoplay notice gives the sound back
      media.muted = mutedSounds.has(`${tile.peerId} ${soundOfKind(tile.kind)}`)
      startRemote(media)
    })
  }

  // A device reachable on two media tiers publishes to both, and each room has a connection of
  // its own (session.ts), so the same stream arrives once per tier. One copy is shown; the
  // others wait here, keyed like the tile, and the next live one takes over when the shown
  // copy ends or its room is left while the device is still in the other.
  const streamTier = new WeakMap<MediaStream, Tier>()
  const spareStreams = new Map<string, Array<{ stream: MediaStream; meta?: unknown }>>()
  const liveStream = (s: MediaStream) => s.getTracks().some((t) => t.readyState === 'live')
  function promoteSpare(peerId: string, id: string) {
    const spares = (spareStreams.get(id) ?? []).filter((x) => liveStream(x.stream) && (!streamTier.has(x.stream) || sessions.has(streamTier.get(x.stream)!)))
    const next = spares.shift()
    if (spares.length) spareStreams.set(id, spares)
    else spareStreams.delete(id)
    if (next && !stageTiles.some((t) => t.id === id)) attachPeerStream(peerId, next.stream, next.meta)
  }
  /** Take a left tier's copies off the stage, and put a copy from a tier still joined back. */
  function dropTierMedia(tier: Tier) {
    for (const [id, spares] of [...spareStreams]) {
      const kept = spares.filter((x) => streamTier.get(x.stream) !== tier)
      if (kept.length) spareStreams.set(id, kept)
      else spareStreams.delete(id)
    }
    for (const tile of stageTiles.filter((t) => t.peerId && streamTier.get(t.stream) === tier)) {
      removeStageTile(tile)
      promoteSpare(tile.peerId!, tile.id)
    }
  }
  function attachPeerStream(peerId: string, stream: MediaStream, meta?: unknown) {
    const id = `${peerId}:${stream.id}`
    const shown = stageTiles.find((t) => t.id === id)
    if (shown) {
      if (shown.stream !== stream) {
        const spares = spareStreams.get(id) ?? []
        if (!spares.some((x) => x.stream === stream)) spares.push({ stream, meta })
        spareStreams.set(id, spares)
      }
      return
    }
    const m = asMeta(meta)
    const kind: SourceKind = m?.kind ?? (stream.getVideoTracks().length ? 'cam' : 'mic')
    const tile = addStageTile({ peerId, kind, label: sourceLabel(peerId, kind), stream })
    applyVolume(tile)
    const coverKey = needsCover(peerId)
    if (coverKey) coverTile(tile, coverKey)
    else if (mutedSounds.has(`${peerId} ${soundOfKind(kind)}`)) tile.media.muted = true
    startRemote(tile.media)
    // A covered screen takes the stage only once shown (coverTile's reveal), so a stranger
    // sharing cannot rearrange the stage, or hide the feed, before anyone chose to see it.
    if (kind === 'screen' && !coverKey) screenTookStage(tile)
    // Drop the tile once the sender stops. Otherwise a stopped screen-share stays frozen on
    // its last frame.
    const gone = () => {
      if (stream.getTracks().some((t) => t.readyState === 'live' && !t.muted)) return
      if (!stageTiles.includes(tile)) return
      removeStageTile(tile)
      promoteSpare(peerId, tile.id)
    }
    const watchTrack = (t: MediaStreamTrack) => {
      t.addEventListener('ended', gone)
      t.addEventListener('mute', () => window.setTimeout(gone, 3000)) // transient mutes shouldn't tear it down
    }
    stream.getTracks().forEach(watchTrack)
    stream.addEventListener('addtrack', (e) => {
      watchTrack(e.track)
      tile.relabel()
      syncVoices()
      renderRoster()
    })
    stream.addEventListener('removetrack', () => window.setTimeout(gone, 0))
    notifyStage()
    markActivity() // a peer going live is the loudest thing that can happen off screen
    renderRoster()
  }

  /** Only render streams from handshake-authenticated peers; buffer the race window.
   *  Metadata (kind/label) rides alongside so it survives the buffering. */
  function maybeAttachStream(peerId: string, stream: MediaStream, meta?: unknown) {
    // When both sides start a source at once, the sound of a screen can come in an answer, ahead of
    // the picture, and Trystero names the stream for its first track alone.
    const kind = asMeta(meta)?.kind
    if ((kind === 'screen' || kind === 'cam') && !stream.getVideoTracks().length)
      return stream.addEventListener('addtrack', () => maybeAttachStream(peerId, stream, meta), { once: true })
    if (mergedPeers().some((x) => x.peer.peerId === peerId && x.peer.ready)) {
      attachPeerStream(peerId, stream, meta)
      return
    }
    if (pendingStreams.size >= MAX_PENDING_STREAMS) return
    const arr = pendingStreams.get(peerId) ?? []
    arr.push([stream, meta])
    pendingStreams.set(peerId, arr)
  }
  // ---------- private messages and calls (ARCHITECTURE 5.10) ----------
  const privatePeople = (): Person[] => {
    const seen = new Set<string>()
    const out: Person[] = []
    for (const tier of BROADCAST_TIERS)
      for (const p of rosters.get(tier) ?? []) {
        if (!p.ready || seen.has(p.peerId) || isCut(p, tier) || p.pubKeyHex === ownKeyHex) continue
        seen.add(p.peerId)
        out.push({
          key: p.pubKeyHex,
          peerId: p.peerId,
          via: tier,
          name: p.name,
          deviceId: p.deviceId,
          verified: verified.has(p.pubKeyHex),
          own: (rosters.get('personal') ?? []).some((x) => x.pubKeyHex === p.pubKeyHex),
          can: !!p.direct,
          fresh: !p.direct && !!p.fresh,
          calls: MEDIA_TIERS.includes(tier),
        })
      }
    return out
  }
  const directHost: DirectHost = {
    people: privatePeople,
    apart: () => [...cutPeers()].map(([key, { peer }]) => ({ key, name: peer.name, deviceId: peer.deviceId, theirs: peer.link === 'cut' })),
    cut: (key) => cutKey(key) || cutPeers().get(key)?.peer.link === 'cut',
    offline: () => offline,
    send: (to, m) => sessions.get(to.via as Tier)?.sendDirect(to, m) ?? Promise.resolve(false),
    sendFile: async (to, file, id, others) => !!(await sessions.get(to.via as Tier)?.sendFile(file, undefined, { key: to.key, peerId: to.peerId, id, ...others }))?.length,
    publish: (to, stream, meta) => void sessions.get(to.via as Tier)?.addMedia(stream, meta, to),
    swap: (to, stream, old, track) => sessions.get(to.via as Tier)?.swapTrack(stream, old, track),
    unpublish: (to, stream) => sessions.get(to.via as Tier)?.removeMedia(stream),
    callChanged: () => syncPrivate(),
    covered: (from) => !!needsCover(from.peerId),
    uncover: (from) => void shownFrom.add(needsCover(from.peerId) ?? from.key),
    screenShared: () => watched(),
    previews: () => linkPreviews,
    picture: (key, who, make) => {
      const here = mergedPeers().find((x) => x.peer.pubKeyHex === key)
      const from = here ? pictureKey(here.peer.peerId) : coverPictures && !verified.has(key) && !letFrom.has(key) ? key : null
      return coverPicture(from, who, make)
    },
    captureScreen: screenCapture ? captureScreen : null,
    changed: () => {
      renderRoster()
      updateStatus()
      const n = (direct?.heads() ?? []).reduce((sum, h) => sum + h.unread, 0)
      peopleBtn?.classList.toggle('news', n > 0)
    },
    attention: markActivity,
    myName: () => displayName,
    card: (node, quiet, gone) => addCard(node, (closed) => gone(!!closed), quiet ? 'quiet' : 'bottom'),
    fold: collapsibleCard,
    keepEnd: keepBottom,
    reading: () => document.visibilityState === 'visible' && document.hasFocus() && feed.clientHeight > 0 && !watched(),
    arrived(says) {
      announce(says)
      arrived()
    },
    toChanged: () => relink(),
    noneApart() {
      for (const [key, w] of apart) if (!w.ignored) apart.delete(key)
    },
    gives: (keys) => (keys.some(cutKey) ? liveNow() : ''),
    live() {
      const what = [...cutPeers().values()].some((x) => x.tier !== 'presence') ? liveNow() : ''
      return what && tr('Press again: everyone gets {what}', { what })
    },
    boxHolds: () => boxFull(),
    aiOn: () => aiOpen,
    roomKeeps: () => savedHere(),
    boxChanged() {
      syncAi()
      syncMediaButtons()
    },
    resend: () => send(),
    focusBox: () => focusBox(),
    async copy(text) {
      await navigator.clipboard.writeText(text)
      lastClipboardSig = clipboardSignature(await readClipboardIfGranted())
    },
  }
  let directRun: Promise<Direct> | null = null
  /** In the order they came, also while the window is still loading. */
  const withDirect = async (then: (d: Direct) => void): Promise<void> => {
    if (direct) return then(direct)
    directRun ??= import('./direct/private')
      .then((m) => m.mountPrivate(directHost, [...boxWasFor]))
      .then((d) => {
        direct = d
        toSlot.append(d.bar)
        composer.prepend(d.call)
        boxHolds()
        syncAi()
        syncMediaButtons()
        directHost.changed()
        return d
      })
    return directRun.then(then, () => {
      directRun = null
      toast(tr('Private messages could not be loaded. Reload the page and try again.'))
    })
  }
  const inPrivate = () => callElsewhere || !!direct?.inCall()
  const guardTab = () => setTransientGuard(localStreams.size > 0 || !!direct?.inCall())
  /** What is private says less while others watch this screen, which shows every tab: the room, or the
   *  one in a private call. */
  const showing = () => localScreens().length > 0 || !!direct?.shows()?.has('screen')
  const watched = () => screenElsewhere || showing()
  let shown = false
  const screenSeen = () => {
    shown = showing()
    nameTab()
    holdScreen(shown)
    if (!direct) return
    direct.redraw()
    renderRoster()
  }
  const ROOM_MIC_OFF = () => tr('The microphone of the room stays off while you are in a private call.')
  let wasInPrivate = false
  let offForCall: ('audio' | 'video')[] = []
  /** The room hears neither side of a private call and does not see this one. Neither comes back by
   *  itself when it ends: what is said in the first moments after it is not meant for the room either. */
  function syncPrivate(): void {
    const on = inPrivate()
    if (on !== wasInPrivate) {
      wasInPrivate = on
      if (on) {
        offForCall = (['audio', 'video'] as const).filter((k) => localTracksOf(k).some((t) => t.enabled))
        for (const k of offForCall) setLocalEnabled(k, false)
      } else {
        const off = offForCall.filter((k) => localTracksOf(k).some((t) => !t.enabled))
        offForCall = []
        if (off.length)
          toast(
            off.length > 1
              ? tr('The call is over. Your microphone and camera in the room are still off.')
              : off[0] === 'audio'
                ? tr('The call is over. Your microphone in the room is still off.')
                : tr('The call is over. Your camera in the room is still off.'),
            6000,
          )
      }
      for (const s of localScreens()) applySound(s)
      syncVoices()
      syncControls()
      guardTab()
    }
    if (shown !== showing()) screenSeen()
    syncMediaButtons()
  }
  onScreenElsewhere((on) => {
    screenElsewhere = on
    screenSeen()
  })
  onCallElsewhere((on) => {
    callElsewhere = on
    syncPrivate()
  })

  function flushPendingStreams() {
    for (const [peerId, streams] of pendingStreams) {
      if (!mergedPeers().some((x) => x.peer.peerId === peerId && x.peer.ready)) continue
      pendingStreams.delete(peerId)
      for (const [s, meta] of streams) if (s.getTracks().some((x) => x.readyState === 'live')) attachPeerStream(peerId, s, meta)
    }
  }
  /** Takes what came from somebody off the page. With `keep` it waits, for them to be connected again. */
  function dropPeerMedia(peerId: string, keep = false) {
    const was: Array<[MediaStream, unknown]> = [
      ...(pendingStreams.get(peerId) ?? []),
      ...stageTiles.flatMap((t): Array<[MediaStream, unknown]> => (t.peerId === peerId ? [[t.stream, { kind: t.kind, label: '' }]] : [])),
      ...[...spareStreams].flatMap(([id, all]) => (id.startsWith(`${peerId}:`) ? all.map((x): [MediaStream, unknown] => [x.stream, x.meta]) : [])),
    ]
    for (const id of [...sharedScreens.keys()]) if (id.startsWith(`${peerId}:`)) sharedScreens.delete(id)
    for (const id of [...spareStreams.keys()]) if (id.startsWith(`${peerId}:`)) spareStreams.delete(id)
    for (const t of stageTiles.filter((t) => t.peerId === peerId)) removeStageTile(t)
    if (keep && was.length) pendingStreams.set(peerId, was)
    else pendingStreams.delete(peerId)
  }
  /** Brings the page to who is connected: what came from somebody who is not goes out of sight and out
   *  of earshot, and is back as it was with them. */
  function syncLinks(): void {
    const here = new Set(privatePeople().map((p) => p.key))
    // Every page of theirs, and not only the one their row stands for.
    for (const tier of LISTING_ORDER)
      for (const peer of rosters.get(tier) ?? []) {
        if (!peer.ready || !isCut(peer, tier)) continue
        const { peerId, pubKeyHex: key } = peer
        if (tier === 'presence') {
          void withdrawInvites((pend) => pend.peerId === peerId)
          dismissInvite(peerId)
          continue
        }
        // One that has only just met this page has not said yet what it takes: a call that waits for it
        // goes on.
        if (!here.has(key) && !peer.fresh) direct?.hangUp(key)
        if (!peer.fresh) direct?.gone({ peerId, via: tier })
        if (isPresent(peerId)) continue
        const asked = historyPrompts.get(peerId)
        if (asked) promptsHeld.set(peerId, asked.tier)
        dropHistoryPrompt(peerId)
        dropPeerMedia(peerId, true)
      }
    for (const [peerId, tier] of promptsHeld) {
      const p = (rosters.get(tier) ?? []).find((x) => x.peerId === peerId)
      if (p && isCut(p, tier)) continue
      promptsHeld.delete(peerId)
      if (p) askToShareHistory(peerId, tier)
    }
    noteApart()
    flushPendingStreams()
  }
  const promptsHeld = new Map<string, Tier>() // questions that wait for who asked to be connected again
  let shut = new Set<string>() // whom this tab had disconnected
  /** Who this device is connected to changed. */
  function relink(): void {
    for (const w of boxFor()) apart.delete(w.key)
    keep('cut', [...apart.values()])
    for (const s of sessions.values()) s.relink()
    syncLinks()
    // Control goes over a connection of its own to the program of this computer, which knows nobody of
    // the room, only the name they give: whoever has it asks for it again.
    const now = new Set([...cutPeers().keys()].filter(cutKey))
    if (controlled.by && [...now].some((key) => !shut.has(key))) ownScreen?.watch?.stopControl()
    shut = now
    direct?.peopleChanged()
    if (roomLog) renderLog(roomLog)
    syncAi()
    syncMediaButtons()
    renderRoster()
    updateStatus()
    syncAudience()
    void flushOutbox()
  }

  /** Local cam/mic/screen go to trusted tiers (personal + code), never to nearby. */
  const mediaTiers = () => MEDIA_TIERS.map((t) => sessions.get(t)).filter((s): s is RoomSession => !!s)

  // ---------- live captions, on-device Whisper (ARCHITECTURE section 4.3) ----------
  // Proactive: once enabled (below or in Settings) every mic/cam share is
  // transcribed locally from then on. The first share offers it exactly once.
  // The running captioner and the share it records, so stopping that share or muting the
  // mic reaches the cloned track it holds.
  let captions: { stream: MediaStream; handle: CaptionsHandle } | null = null
  let captionsDispose: (() => void) | null = null
  let captionsOffered = false
  let capIdle = 0
  let capLines: string[] = []
  const capText = el('span', { class: 'cap-text' })
  // Minimize collapses to just the CC pill but keeps transcribing. Delete turns
  // captions off for this share (and free the Whisper worker).
  const capMinBtn = button(
    icon(ChevronDown),
    () => {
      const min = captionsEl.classList.toggle('cap-min')
      setLabel(capMinBtn, icon(min ? ChevronUp : ChevronDown))
    },
    'icon sm',
    tr('Minimize captions (keeps transcribing)'),
  )
  const captionsEl = el('div', { class: 'captions hidden', role: 'status', 'aria-live': 'polite' }, [
    el('span', { class: 'badge', text: 'CC' }),
    capText,
    capMinBtn,
    button(icon(CaptionsOff), () => endCaptions(), 'icon sm', tr('Turn captions off for this share')),
  ])
  const captionsRow = el('div', { class: 'captions-row' }, [captionsEl])
  const showCaption = (t: string, status = false) => {
    captionsEl.classList.remove('hidden')
    capText.classList.toggle('muted', status)
    if (status) capText.textContent = t
    else {
      capLines = [...capLines, t].slice(-2)
      capText.textContent = capLines.join(' ')
    }
    window.clearTimeout(capIdle)
    capIdle = window.setTimeout(() => captionsEl.classList.add('hidden'), 12000)
  }
  function stopCaptions() {
    captions?.handle.stop()
    captions = null
    capLines = []
    captionsEl.classList.add('hidden')
    captionsEl.classList.remove('cap-min')
    setLabel(capMinBtn, icon(ChevronDown))
  }
  // Stop and free the Whisper worker/decoder. Used when the user turns captions off or
  // stops sharing, so the model doesn't stay resident for the page's life.
  function endCaptions() {
    stopCaptions()
    captionsDispose?.()
    captionsDispose = null
  }
  async function beginCaptions(stream: MediaStream) {
    stopCaptions()
    try {
      const cap = await import('./captions')
      if (!localStreams.has(stream)) return // the share ended first, or the offer outlived it
      const handle = cap.startCaptions(
        stream,
        (line) => showCaption(line),
        (s) => showCaption(s, true),
      )
      captions = { stream, handle }
      captionsDispose = cap.disposeCaptions
      showCaption(tr('Live captions on. Your speech is transcribed on this device only.'), true)
    } catch (e) {
      showCaption(tr('Captions failed: {error}', { error: (e as Error).message }), true)
    }
  }
  let dictation: BoxDictation | null = null
  /** What is said goes into the message box, and is sent by whoever said it. */
  async function dictate(): Promise<void> {
    if (!dictation) {
      const made = await import('../dictate/box').then((m) => m.mountBoxDictation(ta)).catch(() => null)
      if (!made) return void toast(tr('Dictation could not be loaded. Reload the page and try again.'))
      if (!dictation) composer.insertBefore((dictation = made).row, ta)
    }
    noteUse('dictate/box')
    if (composerCollapsed) composerCollapseBtn.click()
    if (!matchMedia('(pointer: coarse)').matches) ta.focus() // which brings up a keyboard over what is heard
    dictation.start()
  }
  let offer: HTMLElement | null = null
  const offOffer = () => {
    const node = offer
    offer = null
    if (node) takeOff(node)
  }
  /** A microphone that goes on can write as well. Asked once for each page, and each time while the box
   *  is the AI chat's, where what is said is likely a question to type. */
  async function offerWriting(stream: MediaStream) {
    const captioned = (await getItem<boolean>('live-captions')) ?? false
    if (captioned) void beginCaptions(stream)
    if ((captionsOffered && !aiOpen) || dictation?.on()) return
    captionsOffered = true
    const enable = button(
      tr('As live captions'),
      () => {
        void setItem('live-captions', true)
        void beginCaptions(stream)
        enable.replaceWith(el('span', { class: 'muted small', text: tr('Captions on. They auto-start with your mic from now on (Settings turns them off).') }))
      },
      'ghost small',
      tr('Transcribe your mic on this device (a small model downloads once); auto-on for future shares'),
    )
    const write = button(
      [icon(Speech), tr('In the message box')],
      () => {
        offOffer()
        void dictate()
      },
      'ghost small',
      tr('What you say is typed there, and sent only when you send it'),
    )
    const node = el('div', { class: 'sys mic-writes' }, [el('span', { text: tr('Your microphone is on. Write what you say?') }), write, ...(captioned ? [] : [enable])])
    offOffer()
    offer = node
    addCard(node)
  }

  // Mute/blank toggles. They only appear once you actually publish a track of that kind,
  // so the bar stays empty until there is something to mute.
  // `live-toggle` keeps these two on screen when an expanded stage hides the rest of the
  // composer (tokens.css): a running mic has to stay mutable during a share. Stopping is
  // left to the topbar's screen button and each of your own tiles' stop control.
  const micToggle = button(
    icon(Mic),
    () => {
      // In a private call this is that call's microphone: whoever reaches for it wants not to be heard.
      const off = direct?.muted() ?? null
      if (off !== null) direct!.mute(!off)
      else setLocalEnabled('audio', !localTracksOf('audio').some((t) => t.enabled))
    },
    'icon live-toggle',
    tr('Mute your microphone'),
  )
  const showMicLevel = micLevel(micToggle)
  const camToggle = button(icon(Video), () => setLocalEnabled('video', !localTracksOf('video').some((t) => t.enabled)), 'icon live-toggle', tr('Turn your camera off'))
  const micStart = button(
    icon(Mic),
    () => void startMedia('audio'),
    'icon beside-stage',
    tr('Share your microphone with your room and your paired devices, never with nearby ones. It can also caption what you say, on this device'),
  )
  const camStart = button(
    icon(Video),
    () => void startMedia('video'),
    'icon',
    tr('Share your camera and microphone with your room and your paired devices, never with nearby ones'),
  )
  const screenStart = screenCapture ? button(icon(ScreenShare), () => void startMedia('screen'), 'icon') : null
  /** In a private call a screen goes where what is written goes, so that one meant for the other person
   *  is not the room's. The microphone and the camera are the call's either way. */
  const screenOfCall = () => !!direct && (direct.shows()?.has('screen') || direct.boxOfCall())
  const callScreenTitle = () => (direct?.shows()?.has('screen') ? tr('Stop showing your screen in the private call') : tr('Show your screen in the private call'))
  const shareScreen = () => void (screenOfCall() ? direct!.show('screen') : startMedia('screen'))
  /** For a button that only starts one, where the same press would end that of a call. */
  const startScreen = () => (direct?.shows()?.has('screen') ? toast(tr('Your screen already shows in the private call')) : shareScreen())
  const callCam = button(icon(Video), () => direct?.show('cam'), 'icon call-toggle beside-stage hidden')
  const callScreen = screenCapture ? button(icon(ScreenShare), () => direct?.show('screen'), 'icon call-toggle beside-stage hidden') : null
  micStart.addEventListener('pointerenter', () => void warmMic())
  const micMore = button(icon(SlidersHorizontal), () => openMicSettings(), 'icon mic-more beside-stage hidden', tr('Microphone settings'))
  const openMicSettings = () => {
    const { box, close } = openModal(tr('Microphone settings'), { cls: 'modal stack', returnTo: micMore })
    box.append(
      el('div', { class: 'row modal-head' }, [el('h4', { text: tr('Microphone') }), el('span', { class: 'spacer' }), button(icon(X), close, 'icon sm', tr('Close'))]),
      micSettings(),
      el('div', { class: 'row' }, [testGear(close)]),
    )
    box.querySelector('button')?.focus()
  }
  /** One click into the Device Check tool. */
  const testGear = (first: () => void) =>
    button(
      [icon(SlidersHorizontal), tr('Test mic & camera')],
      () => {
        first()
        const man = registry.get('device-check')
        if (man) void launchTool(man)
      },
      'ghost',
      tr('Preview your camera, meter your mic and record a test clip, all on-device'),
    )
  const stopAll = button(icon(CircleStop), stopMedia, 'icon', tr('Stop sharing cam/mic/screen'))
  /** Reflect real track state in the bar: the buttons are a view of the tracks. One live gives
   *  its start button's place to the toggle with the same icon, and stopping shows with
   *  something to stop. */
  function syncMediaButtons(): void {
    const a = localTracksOf('audio')
    const v = localTracksOf('video')
    const calling = direct?.muted() ?? null
    const aOn = calling === null ? a.some((t) => t.enabled) : !calling
    const vOn = v.some((t) => t.enabled)
    micToggle.classList.toggle('hidden', !a.length && calling === null)
    camToggle.classList.toggle('hidden', !v.length || calling !== null)
    micMore.classList.toggle('hidden', !a.length && calling === null)
    micStart.classList.toggle('hidden', !!a.length || calling !== null)
    camStart.classList.toggle('hidden', !!v.length || calling !== null)
    screenStart?.classList.toggle('hidden', calling !== null && screenOfCall())
    stopAll.classList.toggle('hidden', !localStreams.size)
    stopAll.title = calling === null ? tr('Stop sharing cam/mic/screen') : tr('Stop sharing with the room')
    const shows = direct?.shows()
    for (const [b, kind] of [
      [callCam, 'cam'],
      [callScreen, 'screen'],
    ] as const) {
      if (!b) continue
      const on = !!shows?.has(kind)
      b.classList.toggle('hidden', calling === null || (kind === 'screen' && !screenOfCall()))
      b.title = kind === 'screen' ? callScreenTitle() : on ? tr('Turn your camera off in the private call') : tr('Show your camera in the private call')
      b.setAttribute('aria-label', b.title)
      b.setAttribute('aria-pressed', String(on))
    }
    setLabel(micToggle, aOn ? [icon(Mic), micFill()] : icon(MicOff))
    showMicLevel(a)
    setLabel(camToggle, icon(vOn ? Video : VideoOff))
    micToggle.title =
      calling !== null
        ? aOn
          ? tr('Mute your microphone in the private call')
          : tr('Unmute your microphone in the private call')
        : aOn
          ? tr('Mute your microphone')
          : tr('Unmute your microphone')
    camToggle.title = vOn ? tr('Turn your camera off') : tr('Turn your camera on')
    const only = boxFor()
    micStart.title = only.length
      ? tr('Speak only to {names}', { names: listOf(only.map((w) => w.name)) })
      : tr('Share your microphone with your room and your paired devices, never with nearby ones. It can also caption what you say, on this device')
    camStart.title = only.length
      ? tr('Show your camera only to {names}', { names: listOf(only.map((w) => w.name)) })
      : tr('Share your camera and microphone with your room and your paired devices, never with nearby ones')
    if (screenStart)
      screenStart.title = only.length
        ? tr('Share your screen only with {names}', { names: listOf(only.map((w) => w.name)) })
        : tr('Share your screen with your room and your paired devices, never with nearby ones')
    for (const b of [micStart, camStart, screenStart]) b?.setAttribute('aria-label', b.title)
    micToggle.setAttribute('aria-label', micToggle.title)
    camToggle.setAttribute('aria-label', camToggle.title)
    micToggle.setAttribute('aria-pressed', String(!aOn))
    camToggle.setAttribute('aria-pressed', String(!vOn))
    syncScreenBtn()
    syncStageInvite()
    direct?.redraw()
  }

  let reachSaid = false // who gets what is shared, once for each page
  /** Publish one local source (camera / screen / mic) to the trusted tiers (personal +
   *  code, NEVER nearby), tagging it with {kind,label} metadata and adding a stage tile.
   *  This is the single publish path for both the composer buttons and the Studio tool. */
  async function publishLocal(kind: SourceKind, opts: LiveOptions = {}): Promise<void> {
    if (stageView) return // a chromeless stage viewer never publishes
    if (kind !== 'screen' && inPrivate() && !opts.off?.includes('audio')) return toast(ROOM_MIC_OFF(), 5000)
    const only = boxFor()
    const here = privatePeople().filter((p) => only.some((w) => w.key === p.key))
    if (only.length && !here.some((p) => p.calls))
      return toast(
        here.length
          ? tr('{names}, nearby, can get messages and files, not your voice or a picture. Join a room together first.', { names: listOf(here.map((p) => p.name)) })
          : tr('{names} is not here now', { names: listOf(only.map((w) => w.name)) }),
        6000,
      )
    const before = stops
    let line: MicLine | null = null
    if (kind !== 'screen') {
      const again = () => {
        if (!line || !localStreams.has(line.stream)) return
        const off = line.stream.getTracks().flatMap((t) => (t.enabled ? [] : [t.kind]))
        unpublish(line.stream)
        void startMedia(kind === 'cam' ? 'video' : 'audio', { ...opts, off })
      }
      line = await openMic({ ...opts, onStale: again })
    }
    const stream = line?.stream ?? opts.stream ?? (await captureScreen())
    if (opts.stream) {
      markSound(stream)
      madeByTool.add(stream)
    }
    if (stops !== before) return stream.getTracks().forEach((t) => t.stop())
    for (const t of stream.getTracks()) if (opts.off?.includes(t.kind)) t.enabled = false
    if (opts.off?.includes('audio')) line?.mute(true)
    // A private call can have begun while the browser asked.
    if (line && inPrivate()) {
      for (const t of stream.getTracks()) t.enabled = false
      line.mute(true)
    }
    if (line) micLines.set(stream, line)
    // Receivers name a source from their own roster, in their own language. The label on the
    // wire is for a client that shows it as sent: English, naming this device in the third person.
    const meta: StreamMeta = { kind, label: `${displayName}'s ${kind === 'cam' ? 'camera' : kind}` } // i18n-ignore
    localStreams.set(stream, meta)
    if (kind === 'screen') {
      const kept = await getItem<ShareMode>('share-mode')
      for (const t of stream.getVideoTracks()) setShareMode(t, kept && kept in SHARE_MODES ? kept : 'auto')
    }
    // Silent from the start where the program carried the last one: what the browser captured has
    // every program in it.
    if (kind === 'screen' && surfaceOf(stream) === 'monitor' && stream.getAudioTracks().length) {
      if (pcSound) soundOf(stream).muted = 'page' // its viewers would hear the computer twice
      applySound(stream)
      if (!pcSound && toolCode() && (await getItem('pc-sound'))) await startPcSound(stream)
    }
    guardTab() // a live source dies with the tab, so closing it asks first
    if (kind === 'screen') screenSeen()
    const targets = mediaTiers()
    for (const s of targets) await s.addMedia(stream, meta)
    const tile = addStageTile({ peerId: null, kind, label: sourceLabel(null, kind), stream, localMuted: true })
    if (kind === 'screen') {
      describeScreens()
      void watchOwnScreen()
      screenTookStage(tile)
      countView(SCREEN_ENTRY)
    }
    for (const t of stream.getTracks()) endsWith(stream, t)
    if (!localStreams.has(stream)) return // it ended while the sessions were being offered it
    notifyStage()
    syncMediaButtons()
    if (!targets.length) sys(tr('Started locally. Pair a device or share a code to stream it.'))
    else if (!only.length && sessions.has('nearby') && !reachSaid) {
      reachSaid = true
      sys(tr('Only your devices and this room get it, not people nearby.'))
    }
    if (kind !== 'screen' && stream.getAudioTracks().length) void offerWriting(stream)
  }

  /** The browser ends a source on its own: the "Stop sharing" bar, the OS sharing indicator, an
   *  unplugged camera. None of those pass through the stop controls, and a source left published there
   *  stays tiled and guarded here, and is re-offered as a dead track to every peer that joins later.
   *  track.stop() fires no `ended`, so this only runs for an end the page did not ask for. */
  function endsWith(stream: MediaStream, track: MediaStreamTrack): void {
    const ended = () => {
      // A screen is its picture: its sound may come from the program, which goes on.
      const lives = localStreams.get(stream)?.kind === 'screen' ? stream.getVideoTracks() : stream.getTracks()
      if (!localStreams.has(stream) || lives.some((t) => t.readyState === 'live')) return
      if (localStreams.get(stream)?.kind === 'mic') toast(tr('Your microphone closed, so nobody hears you. Press the microphone to use another one.'), 8000)
      unpublish(stream)
    }
    track.addEventListener('ended', ended)
    ended()
  }

  // ---------- mouse and keyboard of a shared screen (ARCHITECTURE 5.8) ----------
  /** Asks the computer in a remote tile for its mouse and keyboard. */
  async function takeControl(tile: StageTile, fullScreen: () => void): Promise<void> {
    const code = toolCode()
    if (!code || tile.control) return
    const mod = await import('../term/control').catch(() => null)
    if (!mod) return toast(tr('The control could not be loaded. Reload the page and try again.'))
    const screen = sharedScreens.get(tile.id)
    if (!screen || tile.control || !stageTiles.includes(tile)) return
    noteUse('control')
    tile.control = mod.startControl({
      wrap: tile.wrap,
      video: tile.media as HTMLVideoElement,
      code,
      relayOnly,
      screen,
      who: mergedPeers().find((x) => x.peer.peerId === tile.peerId)?.peer.name ?? '',
      as: displayName,
      fullScreen,
      onClose: () => (tile.control = undefined),
    })
  }

  const surfaceOf = (stream: MediaStream) => (stream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface ?? ''
  // The urletc on this computer, while a page here shares a whole screen: which of the room's
  // computers it is, for the viewers, and who has its mouse and keyboard.
  let ownScreen: { code: string; watch?: { stopControl(): void; close(): void } } | null = null
  let controlled = { pc: '', off: '', by: '', name: '', sound: '' }
  /** Tells the viewers what each screen shared from here shows. */
  function describeScreens(): void {
    for (const stream of localScreens()) {
      const surface = surfaceOf(stream)
      // Chromium numbers the monitors as Windows does.
      const mon = Number(/^screen:(\d+):/.exec(stream.getVideoTracks()[0]?.label ?? '')?.[1] ?? -1)
      const { pc, off } = surface === 'monitor' ? controlled : { pc: '', off: '' }
      for (const s of mediaTiers()) s.describeScreen(stream, { surface, mon, pc, off })
    }
  }
  async function watchOwnScreen(): Promise<void> {
    const code = localScreens().some((s) => surfaceOf(s) === 'monitor') ? toolCode() : null
    if (code === (ownScreen?.code ?? null)) return
    ownScreen?.watch?.close()
    const mine = (ownScreen = code ? { code } : null) as typeof ownScreen
    const set = (now: typeof controlled) => {
      if (ownScreen !== mine) return
      const elsewhere = now.pc !== controlled.pc || now.off !== controlled.off
      controlled = now
      if (elsewhere) describeScreens()
      offerPcSound()
      syncControls()
    }
    set({ pc: '', off: '', by: '', name: '', sound: '' })
    if (!mine) return
    const mod = await import('../term/controlled').catch(() => null)
    if (mod && ownScreen === mine) mine.watch = mod.watchControlled(mine.code, relayOnly, set)
  }
  roomSubs.add(() => {
    void watchOwnScreen()
    syncControls()
  })

  const onWindows = /^win/i.test((navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '')
  /** What a share sends as its sound. Once the program was asked for it, what the browser captured,
   *  with every program in it, stays silent whatever becomes of the program, until somebody here asks
   *  for that instead (`asked`). A mute of the page's own is told from a person's, which nothing lifts
   *  but that person. */
  const soundOf = (stream: MediaStream): { by: 'browser' | 'program'; asked?: boolean; muted?: 'person' | 'page' } => {
    const s = shareSounds.get(stream) ?? { by: 'browser' }
    shareSounds.set(stream, s)
    return s
  }
  const shareSounds = new WeakMap<MediaStream, ReturnType<typeof soundOf>>()
  /** Its sound, but for a track the program ended, which keeps the place of the next one. */
  const liveSound = (stream: MediaStream) => stream.getAudioTracks().find((t) => t.readyState === 'live')
  function applySound(stream: MediaStream): void {
    const { by, muted } = soundOf(stream)
    const heard = !muted && !silentForCall(stream) && (by === 'browser' || (pcSound?.stream === stream && !!pcSound.share?.on()))
    for (const t of stream.getAudioTracks()) t.enabled = heard
  }
  /** In a private call the sound of this computer has the other person in it, unless what captures it
   *  is known to leave that out. No button and no new share lifts this. */
  const silentForCall = (stream: MediaStream): boolean => {
    if (!inPrivate()) return false
    if (soundOf(stream).by === 'program') return !pcSound?.share?.browserOut()
    const settings = liveSound(stream)?.getSettings() as { restrictOwnAudio?: boolean } | undefined
    return callElsewhere || (surfaceOf(stream) !== 'browser' && settings?.restrictOwnAudio !== true)
  }
  const playsVoices = () => inPrivate() || stageTiles.some((t) => t.peerId !== null && !t.media.muted && t.stream.getAudioTracks().length > 0)
  function syncVoices(): void {
    pcSound?.share?.sync()
  }
  document.addEventListener('volumechange', syncVoices, true)
  /** Puts a track in the place of the one of its kind, for the viewers too: nothing ends for them. */
  function swapTrack(stream: MediaStream, next: MediaStreamTrack): void {
    const old = stream.getTracks().find((t) => t.kind === next.kind)
    if (old === next || !localStreams.has(stream)) return
    if (old) stream.removeTrack(old)
    stream.addTrack(next)
    if (next.kind === 'audio') applySound(stream)
    for (const s of mediaTiers()) s.swapTrack(stream, old, next)
    relabelTiles()
  }
  /** Another screen, window or tab in the place of a shared one. The browser asks which, and until it is
   *  answered the viewers go on with the old one. */
  async function changeScreen(stream: MediaStream): Promise<void> {
    let next: MediaStream
    try {
      next = await captureScreen()
    } catch (e) {
      return toast((e as DOMException).name === 'NotAllowedError' ? tr('Nothing changed. The same screen is still shared.') : mediaErrorText('screen', ''))
    }
    const [was] = stream.getVideoTracks()
    const [picture] = next.getVideoTracks()
    if (!localStreams.has(stream)) return next.getTracks().forEach((t) => t.stop())
    setShareMode(picture, shareMode(was))
    endsWith(stream, picture)
    swapTrack(stream, picture)
    was.stop()
    const [heard] = next.getAudioTracks()
    if (pcSound?.stream === stream) {
      pcSound.own?.stop()
      pcSound.own = heard // taken once the program's sound ends
    } else {
      // One that ended keeps the place of the next.
      liveSound(stream)?.stop()
      if (heard) swapTrack(stream, heard)
    }
    if (heard) endsWith(stream, heard)
    noteUse('screen/change')
    describeScreens()
    void watchOwnScreen()
    offerPcSound()
    syncControls()
    syncMediaButtons()
  }
  /** Takes the program's sound for a share, in the place of what the browser captured. */
  async function startPcSound(stream: MediaStream, pressed = false): Promise<void> {
    const code = toolCode() ?? ''
    const state = soundOf(stream)
    state.by = 'program'
    state.asked = false
    if (pressed) state.muted = undefined
    if (pcSound && pcSound.stream !== stream) Object.assign(soundOf(pcSound.stream), { by: 'browser', muted: 'page' })
    endPcSound(true)
    const mine: NonNullable<typeof pcSound> = (pcSound = { stream, code, own: liveSound(stream) })
    noteUse('pc-sound')
    applySound(stream)
    const mod = await import('./pc-sound').catch(() => null)
    const share = await mod?.sharePcSound({
      code,
      relayOnly,
      own: mine.own,
      swap: (track) => swapTrack(stream, track),
      voices: playsVoices,
      useOwn: () => {
        Object.assign(state, { by: 'browser', asked: true, muted: undefined })
        endPcSound(true)
        syncControls()
      },
      placeMenu,
      tell: sys,
    })
    if (pcSound !== mine) return share?.close()
    if (!share) {
      pcSound = null
      Object.assign(state, { by: 'browser', muted: 'page' })
      syncControls()
      return toast(tr('The sound of this computer could not be loaded, so viewers hear nothing. Reload the page and try again.'))
    }
    mine.share = share
    share.changed = syncControls
    share.found(controlled.sound)
    syncControls()
  }
  /** Ends it; `back` puts what the browser captured in its place again. */
  function endPcSound(back: boolean): void {
    const was = pcSound
    if (!was) return
    pcSound = null
    was.share?.close()
    if (back && was.own) swapTrack(was.stream, was.own)
    else was.own?.stop()
  }
  /** Starts it by itself for a whole screen shared with its sound, and ends it with that. */
  function offerPcSound(): void {
    const whole = (s: MediaStream) => surfaceOf(s) === 'monitor'
    if (pcSound && !(localStreams.has(pcSound.stream) && whole(pcSound.stream))) {
      soundOf(pcSound.stream).by = 'browser' // what it captures now is the sound of that window or tab
      endPcSound(true)
    }
    if (pcSound && pcSound.code !== (toolCode() ?? '')) void startPcSound(pcSound.stream)
    if (pcSound) return pcSound.share?.found(controlled.sound)
    const next = controlled.sound && localScreens().find((s) => whole(s) && liveSound(s) && !soundOf(s).asked && !soundOf(s).muted)
    if (next) void startPcSound(next)
  }

  /** Picking a tab normally switches the browser to it. Sharing a second tab (music beside
   *  a game table) then left the app, and with it the controls for the share just made, so
   *  focus stays here where the browser allows choosing (Chrome's CaptureController). */
  async function captureScreen(): Promise<MediaStream> {
    const Controller = (globalThis as { CaptureController?: new () => { setFocusBehavior(b: string): void } }).CaptureController
    const controller = Controller ? new Controller() : undefined
    const stream = await navigator.mediaDevices.getDisplayMedia({ ...DISPLAY_MEDIA_OPTIONS, ...(controller ? { controller } : {}) } as DisplayMediaStreamOptions)
    markSound(stream)
    try {
      controller?.setFocusBehavior('no-focus-change')
    } catch {
      // an entire screen has no focus to keep, and the call is refused once the moment passes
    }
    return stream
  }

  // The button pressed says so while the browser asks and the noise model loads, and a second press
  // would send a second microphone.
  const opening: string[] = []
  /** Stopping counts for what is still opening too: it is closed instead of sent. */
  let stops = 0
  interface LiveOptions extends MicOptions {
    /** The kinds of track that start turned off. */
    off?: string[]
    /** What a tool plays, in the place of a screen the browser asks for. */
    stream?: MediaStream
  }
  /** `again` opens anew what was live, as it was. */
  async function startMedia(mode: 'audio' | 'video' | 'screen', again?: LiveOptions) {
    const pressed = mode === 'audio' ? micStart : mode === 'video' ? camStart : null
    if (pressed && !again && (opening.includes(mode) || (mode === 'audio' && opening.includes('video')))) return
    opening.push(mode)
    pressed?.setAttribute('aria-busy', 'true')
    try {
      await openMedia(mode, again)
    } finally {
      opening.splice(opening.indexOf(mode), 1)
      if (!opening.includes(mode)) pressed?.removeAttribute('aria-busy')
    }
  }
  async function openMedia(mode: 'audio' | 'video' | 'screen', again?: LiveOptions) {
    const kind: SourceKind = mode === 'screen' ? 'screen' : mode === 'video' ? 'cam' : 'mic'
    mediaNote?.remove()
    mediaNote = null
    const opts: LiveOptions = again ?? { video: mode === 'video' }
    try {
      await publishLocal(kind, opts)
    } catch (e) {
      const name = (e as DOMException).name
      // Closing the browser's picker is an answer, not a failure.
      if (mode === 'screen' && name === 'NotAllowedError') return toast(tr('Nothing was shared.'))
      mediaNote = addCard(
        el('div', { class: 'sys media-note', role: 'alert' }, [
          icon(TriangleExclamationPoint),
          el('span', { text: mediaErrorText(mode, name) }),
          button(tr('Try again'), () => void startMedia(mode, opts), 'ghost small'),
        ]),
      )
    }
  }
  let mediaNote: HTMLElement | null = null
  const mediaErrorText = (mode: 'audio' | 'video' | 'screen', name: string): string => {
    if (mode === 'screen') return tr('The screen could not be shared. Close other apps that record it, then try again.')
    if (name === 'NotAllowedError')
      return mode === 'audio'
        ? tr('The microphone is blocked for this site. Allow it from the icon beside the address, then try again.')
        : tr('The camera or the microphone is blocked for this site. Allow them from the icon beside the address, then try again.')
    if (name === 'NotFoundError') return mode === 'audio' ? tr('No microphone was found.') : tr('No camera, or no microphone, was found.')
    return mode === 'audio'
      ? tr('Another app is using the microphone. Close it, then try again.')
      : tr('Another app is using the camera or the microphone. Close it, then try again.')
  }
  /** Every local track of one kind across the camera and mic streams. A screen share is left
   *  out: its video track is not a camera, and "Turn your camera off" blanked the shared
   *  screen for every viewer. A screen share is stopped, not blanked. */
  const localTracksOf = (k: 'audio' | 'video') =>
    [...localStreams].filter(([, m]) => m.kind !== 'screen').flatMap(([st]) => (k === 'audio' ? st.getAudioTracks() : st.getVideoTracks()))
  const localScreens = () => [...localStreams].filter(([, m]) => m.kind === 'screen').map(([st]) => st)

  // Screen sharing as a launcher entry. It is not a registered tool: it opens no card, so
  // its button goes straight to the browser's picker, and while a screen is shared the
  // same button stops it. Listed and pinnable like a tool, and seeded onto the bar.
  // Offered only where the browser exposes screen capture at all, which leaves it off
  // Android and iOS before 27.
  const SCREEN_ENTRY = 'screen'
  // With one screen live the button stops it. With more, it asks which: stopping every
  // screen at once took the game table down along with the music tab beside it.
  const toggleScreen = (anchor?: HTMLElement) => {
    const live = localScreens()
    if (live.length === 1) unpublish(live[0])
    else if (live.length > 1) openStopMenu(anchor ?? screenBtn)
    else shareScreen()
  }
  /** A list of the screens shared, to do something to one of them, and `more` after a line. */
  function screenMenu(
    anchor: HTMLElement,
    name: string,
    live: MediaStream[],
    entry: (st: MediaStream, tile?: StageTile) => { text: string; title: string; act: () => void },
    more?: { text: string; act: () => void },
  ): void {
    const menu = el('div', { class: 'menu stop-menu', role: 'menu', 'aria-label': name })
    const close = () => {
      menu.remove()
      anchor.setAttribute('aria-expanded', 'false')
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', onKey, true)
    }
    const outside = (e: Event) => {
      if (!menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) close()
    }
    // A menu's keys: arrows and Home/End move between the entries, Escape closes it onto its
    // button, and Tab leaves it from that button.
    const onKey = (e: KeyboardEvent) => {
      const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      const at = items.indexOf(document.activeElement as HTMLElement)
      const to = ({ ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 } as Record<string, number | undefined>)[e.key]
      if (to !== undefined) {
        e.preventDefault()
        items[(to + items.length) % items.length]?.focus()
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        if (e.key === 'Escape') e.preventDefault()
        close()
        anchor.focus()
      }
    }
    const item = (label: string, act: () => void, title?: string) => {
      const b = button(label, () => (close(), act()), 'ghost menu-item', title)
      b.setAttribute('role', 'menuitem')
      return b
    }
    for (const st of live) {
      const x = entry(
        st,
        stageTiles.find((t) => t.peerId === null && t.stream === st),
      )
      menu.append(item(x.text, x.act, x.title))
    }
    if (more) menu.append(el('hr', { class: 'menu-sep' }), item(more.text, more.act))
    document.body.append(menu)
    placeMenu(menu, anchor.getBoundingClientRect())
    anchor.setAttribute('aria-expanded', 'true')
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', onKey, true)
    ;(menu.querySelector('button') as HTMLElement | null)?.focus()
  }
  // Each entry names the surface and whether it carries sound, the two things that tell a
  // game table from a music tab, so the wrong one is not ended mid-session.
  const nameInMenu = (st: MediaStream, tile?: StageTile) => shareName(tile ? sourceOrdinal(tile) : 0, st)
  function openStopMenu(anchor: HTMLElement): void {
    const live = localScreens()
    screenMenu(
      anchor,
      tr('Stop sharing'),
      live,
      (st, tile) => ({
        text: tr('Stop {name}', { name: nameInMenu(st, tile) }),
        title: tr('Stop sharing {label}', { label: tile?.label ?? tr('screen') }),
        act: () => unpublish(st),
      }),
      { text: tr('Stop all screens'), act: () => live.forEach(unpublish) },
    )
  }
  // The same label on the bar and in Tools, icon included: the share icon to start, the
  // crossed one while pressing it stops something. The text sits in its own span so a narrow
  // bar can hide it from sight while it stays the button's name.
  const screenLabel = (): Label => {
    const n = localScreens().length
    const text = (s: string) => el('span', { class: 'lbl', text: s })
    return n > 1
      ? [icon(ScreenShareOff), text(trp(n, 'Sharing {n} screen', 'Sharing {n} screens')), icon(ChevronDown)]
      : n || direct?.shows()?.has('screen')
        ? [icon(ScreenShareOff), text(tr('Stop sharing'))]
        : [icon(MonitorUp), text(tr('Share screen'))]
  }
  const screenTitle = () => {
    const n = localScreens().length
    if (!n && screenOfCall()) return callScreenTitle()
    return n > 1 ? tr('Stop one of your {n} screens, or all of them', { n }) : n ? tr('Stop sharing your screen') : tr('Share your screen with paired and code devices')
  }
  const screenBtn = button(screenLabel(), () => toggleScreen(screenBtn), 'ghost tool-pin screen-share', screenTitle())
  screenBtn.dataset.tool = SCREEN_ENTRY
  // In the stage's head: another screen in the place of one, and another beside it.
  const changeable = () => localScreens().filter((st) => !madeByTool.has(st))
  const stageChangeBtn = button(
    tr('Change screen'),
    () => {
      const live = changeable()
      if (live.length < 2) return void (live[0] && void changeScreen(live[0]))
      screenMenu(stageChangeBtn, tr('Change screen'), live, (st, tile) => ({ text: nameInMenu(st, tile), title: CHANGE_TITLE, act: () => void changeScreen(st) }))
    },
    'ghost small stage-change',
    CHANGE_TITLE,
  )
  const stageAddBtn = button(tr('Add screen'), () => void startMedia('screen'), 'ghost small stage-add', tr('Share another screen, window or tab alongside the current one'))
  const stageShare = el('span', { class: 'row tight stage-share hidden' }, [stageChangeBtn, stageAddBtn])
  tilesHead.prepend(stageShare)
  // A screen shown in a private call is on no stage here, so its button is beside the one that stops it.
  const callChangeBtn = button([icon(Replace), el('span', { class: 'lbl', text: tr('Change screen') })], () => direct?.changeScreen(), 'ghost screen-change hidden', CHANGE_TITLE)
  function syncScreenBtn(): void {
    const on = localScreens().length > 0
    const pressed = on || !!direct?.shows()?.has('screen')
    setLabel(screenBtn, screenLabel())
    screenBtn.title = screenTitle()
    // With two or more live it opens a menu of them instead of stopping one.
    if (localScreens().length > 1) screenBtn.setAttribute('aria-haspopup', 'menu')
    else {
      screenBtn.removeAttribute('aria-haspopup')
      screenBtn.removeAttribute('aria-expanded')
    }
    screenBtn.setAttribute('aria-pressed', String(pressed))
    screenBtn.classList.toggle('on', pressed)
    startShare.classList.toggle('hidden', pressed)
    stageShare.classList.toggle('hidden', !on || !screenCapture || !!stageView)
    const several = changeable().length > 1
    stageChangeBtn.classList.toggle('hidden', !changeable().length)
    if (several) stageChangeBtn.setAttribute('aria-haspopup', 'menu')
    else {
      stageChangeBtn.removeAttribute('aria-haspopup')
      stageChangeBtn.removeAttribute('aria-expanded')
    }
    setLabel(stageChangeBtn, several ? [tr('Change screen'), icon(ChevronDown)] : tr('Change screen'))
    callChangeBtn.classList.toggle('hidden', on || !direct?.shows()?.has('screen'))
    if (screenBtn.isConnected && callChangeBtn.parentElement !== screenBtn.parentElement) screenBtn.after(callChangeBtn)
    if (!screenBtn.isConnected) callChangeBtn.remove()
  }

  // Connect as a launcher entry, for the same reason: it opens a dialog rather than a card,
  // and it is pinned by default. Its pin keeps the place the fixed button had, right after
  // Tools, and is the one pin kept on the narrowest bars, since joining a room is what a
  // phone opens the app for.
  const CONNECT_ENTRY = 'connect'
  const connectTitle = tr('Join a room, rejoin a recent one, pair devices, test mic & cam, device name')
  // Icon and text, and a narrow bar shows the icon alone (tokens.css): the Portuguese and
  // Spanish words pushed the drawer toggle off a phone's bar.
  const connectBtn = button([icon(Plug), el('span', { class: 'lbl', text: tr('Connect') })], () => void openConnect(), 'ghost tool-pin', connectTitle)
  connectBtn.dataset.tool = CONNECT_ENTRY

  /** Mute the mic / blank the camera by flipping `track.enabled`, deliberately not by
   *  stopping the track: stopping tears the source down, removes it from every session and
   *  forces a new stream id on resume, so peers watch you disappear and come back. Flipping
   *  `enabled` keeps the transport and the id; you go quiet/black. The microphone behind the
   *  track is let go meanwhile (mic.ts). */
  let turnedOff = new Set<MediaStreamTrack>() // by the last press that turned some off
  function setLocalEnabled(k: 'audio' | 'video', on: boolean): void {
    if (k === 'audio' && on && inPrivate()) return toast(ROOM_MIC_OFF(), 5000)
    const tracks = localTracksOf(k)
    // What was off before stays off: the room's microphone does not come on with that of a camera
    // which is for one person.
    const back = tracks.filter((t) => turnedOff.has(t))
    if (!on && tracks.some((t) => t.enabled)) turnedOff = new Set([...[...turnedOff].filter((t) => t.kind !== k), ...tracks.filter((t) => t.enabled)])
    for (const t of tracks) t.enabled = on && (!back.length || back.includes(t))
    if (k === 'audio') {
      const heard = (s: MediaStream) => s.getAudioTracks().some((t) => t.enabled)
      if (captions) captions.handle.setEnabled(heard(captions.stream))
      if (!on) offOffer()
      for (const [s, line] of [...micLines]) line.mute(!heard(s))
    }
    syncMediaButtons()
  }

  // A screen somebody got for this long was a stream, and not a try.
  const STREAM_MS = 60_000
  /** Stop one own stream (leave others running). */
  function unpublish(stream: MediaStream) {
    if (countGot(stream, false) >= STREAM_MS) void streamed()
    for (const sess of mediaTiers()) sess.removeMedia(stream)
    stream.getTracks().forEach((t) => t.stop())
    if (pcSound?.stream === stream) endPcSound(false)
    if (captions?.stream === stream) endCaptions() // its clone would keep the mic open
    if (stream.getAudioTracks().length && localStreams.get(stream)?.kind !== 'screen') offOffer()
    localStreams.delete(stream)
    micLines.delete(stream)
    void watchOwnScreen()
    guardTab()
    screenSeen()
    for (const t of stageTiles.filter((t) => t.peerId === null && t.stream === stream)) removeStageTile(t)
    syncMediaButtons()
  }
  /** Stops everything, and says whether there was anything. */
  function stopMedia(): boolean {
    const any = localStreams.size + opening.length > 0
    stops++
    for (const s of [...localStreams.keys()]) unpublish(s)
    endCaptions() // sharing ended, so also free the caption worker
    return any
  }
  /** What is watched together goes to everybody in the room too, whichever room that is by now. */
  const stopAllMine = (): boolean => [stopMedia(), endMine()].some(Boolean)

  // ---------- tool launcher (anchored panel: hover to open, drag to reorder) ----------
  const storedOrder = await getItem<string[]>('tool-order')
  let toolOrder: string[] = Array.isArray(storedOrder) ? storedOrder.map(currentId) : []
  // Tools pinned to the topbar, by id, in bar order. A stored array is obeyed even when it
  // is empty, so an unpinned entry stays off the bar. PIN_SEEDS are put on the bar once
  // per profile, including a profile that saved its pins before the seed existed, and
  // 'pin-seeds' records which were offered so an unpinned seed never comes back.
  const PIN_SEEDS = [SCREEN_ENTRY, CONNECT_ENTRY]
  // A generator pinned from its row: 'gen:<id>' (tools/generators.ts GEN_PIN, kept as a
  // literal so the generators chunk loads only when one is pinned).
  const GEN_PIN = 'gen:'
  const storedPins = await getItem<string[]>('tool-pins')
  let toolPins: string[] = Array.isArray(storedPins) ? [...new Set(storedPins.filter((id) => typeof id === 'string').map(currentId))] : []
  {
    const seeded = (await getItem<string[]>('pin-seeds')) ?? []
    const fresh = PIN_SEEDS.filter((id) => !seeded.includes(id))
    if (fresh.length) {
      toolPins = [...toolPins, ...fresh.filter((id) => !toolPins.includes(id))]
      void setItem('tool-pins', toolPins)
      void setItem('pin-seeds', [...seeded, ...fresh])
    }
  }
  // The tools for particular work (ToolManifest.more) are left out of the list until asked for.
  let moreTools = (await getItem<boolean>('more-tools')) === true
  /** This browser met a computer that runs urletc: in a room, or as the one that opened the page. */
  let computerMet = (await getItem<boolean>('computer-met')) === true
  const meetComputer = () => {
    if (computerMet) return
    computerMet = true
    void setItem('computer-met', true)
  }
  let toolsInstalled = false
  const readInstalled = async () => {
    toolsInstalled = !!(await getItem<unknown[]>('tool:workshop:installed'))?.length
  }
  await readInstalled()
  const orderedTools = () => {
    const all = registry.list()
    const pos = (m: ToolManifest) => {
      const i = toolOrder.indexOf(m.id)
      return i === -1 ? toolOrder.length + all.indexOf(m) + (m.more ? all.length : 0) : i
    }
    return all.slice().sort((a, b) => pos(a) - pos(b))
  }

  let launcher: HTMLElement | null = null
  // The button the open launcher belongs to: it says so (aria-expanded), and keyboard focus
  // leaving the launcher goes back through it.
  let launcherAnchor: HTMLElement | null = null
  let launcherCloseTimer = 0
  // Hover preview: a values flyout for the Generators launcher item (declared here so
  // closeLauncher can dismiss it in the same gesture).
  let genFlyout: HTMLElement | null = null
  let genCloseTimer = 0
  const closeGenFlyout = () => {
    genFlyout?.remove()
    genFlyout = null
  }
  // Generous grace so the pointer can travel from the launcher item to the flyout
  // (crossing sibling items and the gap) without the list vanishing underway.
  const scheduleGenClose = () => {
    window.clearTimeout(genCloseTimer)
    genCloseTimer = window.setTimeout(closeGenFlyout, 450)
  }
  // Opened by a "/" typed in the message box, which keeps the focus.
  let typedLauncher = false
  const closeLauncher = () => {
    typedLauncher = false
    launcher?.remove()
    launcher = null
    launcherAnchor?.setAttribute('aria-expanded', 'false')
    launcherAnchor = null
    closeGenFlyout()
  }
  const scheduleLauncherClose = () => {
    window.clearTimeout(launcherCloseTimer)
    launcherCloseTimer = window.setTimeout(closeLauncher, 450)
  }

  /** Position a floating menu below an anchor (flipping above in the lower half of the
   *  viewport). Per-property CSSOM only: no inline style attribute, so it stays within
   *  CSP style-src 'self'. */
  const placeMenu = (menu: HTMLElement, r: DOMRect) => {
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8))}px`
    const above = r.top > window.innerHeight / 2
    if (above) menu.style.bottom = `${window.innerHeight - r.top + 6}px`
    else menu.style.top = `${r.bottom + 6}px`
    // Capped to the room between the anchor and the far edge, and scrolled inside it: on a
    // short landscape phone the full grid is taller than that room, and the rows past the
    // edge could not be reached.
    menu.style.maxHeight = `${(above ? r.top : window.innerHeight - r.bottom) - 6 - 8}px`
  }

  /** Place a submenu beside the open launcher (left if it fits, else right), vertically
   *  aligned to the hovered item, never over the launcher, so its items stay clickable. */
  const placeSideMenu = (menu: HTMLElement, itemRect: DOMRect) => {
    const lr = launcher?.getBoundingClientRect()
    const w = menu.offsetWidth
    let left = lr ? lr.left - w - 8 : itemRect.right + 8
    if (left < 8) left = lr ? lr.right + 8 : itemRect.right + 8
    menu.style.left = `${Math.max(8, Math.min(left, window.innerWidth - w - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(itemRect.top, window.innerHeight - menu.offsetHeight - 8))}px`
  }

  // Hovering the Generators launcher item opens a scrollable, region-aware list of freshly
  // generated values; click any value to copy (no need to open the full tool).
  async function openGenValues(item: HTMLElement) {
    closeGenFlyout()
    window.clearTimeout(genCloseTimer)
    const head = el('div', { class: 'gen-fly-head' }, [el('strong', { class: 'with-icon' }, [icon(Dices), tr('Quick copy')])])
    const listEl = el('div', { class: 'gen-fly-list', text: tr('Loading...') })
    const menu = el('div', { class: 'gen-flyout' }, [head, listEl])
    menu.addEventListener('mouseenter', () => {
      window.clearTimeout(genCloseTimer)
      window.clearTimeout(launcherCloseTimer)
    })
    menu.addEventListener('mouseleave', scheduleGenClose)
    document.body.append(menu)
    placeSideMenu(menu, item.getBoundingClientRect())
    genFlyout = menu
    try {
      const gen = await import('../tools/generators')
      if (genFlyout !== menu) return // hover moved on while the chunk loaded
      await gen.mountQuickCopy(listEl, () => placeSideMenu(menu, item.getBoundingClientRect()))
      if (genFlyout !== menu) return
      placeSideMenu(menu, item.getBoundingClientRect()) // re-place now that the height is known
    } catch (e) {
      listEl.textContent = tr('Could not load: {error}', { error: (e as Error).message })
    }
  }

  document.addEventListener(
    'click',
    (e) => {
      const t = e.target as Node
      if (!genFlyout?.contains(t) && !launcher?.contains(t)) {
        closeLauncher()
        closeGenFlyout()
      }
    },
    true,
  )

  function openTools(filter = '', anchor?: HTMLElement, focusFirst = false, beside = anchor) {
    closeLauncher()
    window.clearTimeout(launcherCloseTimer)
    const menu = el('div', { class: 'menu tool-grid' })
    let dragId: string | null = null
    const pinToggle = (id: string, name: string) => {
      // The pin toggle is a sibling of the entry's button, not a child: a button cannot
      // nest another one, and the wrapper is what the grid lays out.
      // An icon, filled while pinned: one word per entry read as clutter down the grid. The
      // name stays fixed and aria-pressed carries the state; the title says what a click does.
      const pinned = toolPins.includes(id)
      const pin = button(
        icon(Pin, pinned ? 'filled' : ''),
        () => {
          savePins(pinned ? toolPins.filter((x) => x !== id) : [...toolPins, id])
          renderItems()
          // The rows are new ones: with the focus gone, a list opened by typing "/" would close.
          const row = [...menu.querySelectorAll<HTMLElement>('.tool-open')].find((x) => x.dataset.tool === id)
          ;(row?.nextElementSibling as HTMLElement | null | undefined)?.focus()
        },
        'ghost icon sm pin-toggle',
        pinned ? tr('Take {name} off the topbar', { name }) : tr('Put {name} on the topbar', { name }),
      )
      pin.setAttribute('aria-label', tr('Pin {name}', { name }))
      pin.setAttribute('aria-pressed', String(pinned))
      return pin
    }
    // The English names stay as aliases beside the visible, translated ones, so "/conectar"
    // and "/connect" both find Connect.
    const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    const wanted = fold(filter)
    const has = (...names: string[]) => names.some((n) => fold(n).includes(wanted))
    // By name first. What a tool is for ("terminal", "traduzir") counts only when no name
    // matches, so one that does still opens at once.
    const named =
      has(
        'share screen',
        tr('Share screen'),
        'dictate',
        'dictation',
        tr('Dictate'),
        'go offline',
        'reconnect',
        'offline',
        'rooms off',
        tr('Go offline'),
        'connect',
        tr('Connect'),
      ) || orderedTools().some((m) => has(m.name, m.id))
    const hit = (...names: string[]) => has(...names)
    const about = (words: string) => !named && has(words)
    // A pinned tool stays listed, to be unpinned here; taken once, so that it does not leave from
    // under the pointer. The Workshop card is the only way to the tools installed in it.
    const kept = new Set(toolPins.map((id) => (id.startsWith(GEN_PIN) ? 'generators' : id)))
    if (toolsInstalled) kept.add('workshop')
    const listed = (m: ToolManifest) => !m.more || moreTools || !!wanted || kept.has(m.id) || (m.more === 'computer' && computerMet)
    const renderItems = () => {
      menu.replaceChildren()
      if (screenCapture && hit('share screen', tr('Share screen'), tr('Stop sharing'), screenTitle())) {
        const b = button(
          screenLabel(),
          () => {
            closeLauncher()
            toggleScreen(toolsBtn)
          },
          'ghost tool-open',
          screenTitle(),
        )
        b.addEventListener('mouseenter', scheduleGenClose)
        b.dataset.tool = SCREEN_ENTRY
        menu.append(el('div', { class: 'tool-item' }, [b, pinToggle(SCREEN_ENTRY, tr('Share screen'))]))
        if (localScreens().length) {
          const add = button(
            [icon(ScreenShare), tr('Add screen')],
            () => {
              closeLauncher()
              void startMedia('screen')
            },
            'ghost tool-open',
            tr('Share another screen, window or tab alongside the current one'),
          )
          add.addEventListener('mouseenter', scheduleGenClose)
          menu.append(el('div', { class: 'tool-item' }, [add]))
        }
      }
      if (p2pReady && hit('go offline', 'reconnect', 'offline', 'rooms off', tr('Go offline'), offlineLabel())) {
        const b = button(
          [icon(Power), offlineLabel()],
          () => {
            if (pressOffline()) closeLauncher()
          },
          'ghost tool-open',
          offlineTitle(),
        )
        b.addEventListener('mouseenter', scheduleGenClose)
        b.dataset.tool = OFFLINE_ENTRY
        menu.append(el('div', { class: 'tool-item' }, [b, pinToggle(OFFLINE_ENTRY, tr('Go offline'))]))
      }
      if (hit('dictate', 'dictation', tr('Dictate'))) {
        const b = button(
          [icon(Speech), tr('Dictate')],
          () => {
            closeLauncher()
            void dictate()
          },
          'ghost tool-open',
          tr('What you say is typed into the message box, and sent only when you send it'),
        )
        b.addEventListener('mouseenter', scheduleGenClose)
        menu.append(el('div', { class: 'tool-item' }, [b]))
      }
      if (hit('connect', tr('Connect')) || about(tr('room code join leave invite pair phone link nearby'))) {
        const b = button(
          [icon(RadioTower), tr('Connect')],
          () => {
            closeLauncher()
            void openConnect(toolsBtn)
          },
          'ghost tool-open',
          connectTitle,
        )
        b.addEventListener('mouseenter', scheduleGenClose)
        b.dataset.tool = CONNECT_ENTRY
        menu.append(el('div', { class: 'tool-item' }, [b, pinToggle(CONNECT_ENTRY, tr('Connect'))]))
      }
      const list = orderedTools().filter((m) => listed(m) && (hit(m.name, m.id) || about(`${m.keywords ?? ''} ${m.description ?? ''}`)))
      for (const m of list) {
        const b = button(
          [icon(m.icon ?? Wrench), m.name],
          () => {
            closeLauncher()
            void launchTool(m, true)
          },
          'ghost tool-open',
          tr('{description} (drag to reorder)', { description: m.description ?? m.name }),
        )
        b.dataset.tool = m.id
        b.draggable = true
        b.addEventListener('dragstart', () => {
          dragId = m.id
        })
        b.addEventListener('dragend', (e) => {
          dragId = null
          if (!menu.contains(document.elementFromPoint(e.clientX, e.clientY))) scheduleLauncherClose()
        })
        b.addEventListener('dragover', (e) => e.preventDefault())
        b.addEventListener('drop', (e) => {
          e.preventDefault()
          if (!dragId || dragId === m.id) return
          const order = orderedTools()
            .map((t) => t.id)
            .filter((id) => id !== dragId)
          order.splice(order.indexOf(m.id), 0, dragId)
          dragId = null // its button goes with the redraw, before it could say that the drag is over
          toolOrder = order
          void setItem('tool-order', toolOrder)
          renderItems()
        })
        // Generators shows a live value list on hover (click a value to copy); other
        // items *schedule* its dismissal. Never instant, or the flyout would vanish
        // while the mouse crosses siblings on its way over to the values.
        if (m.id === 'generators') {
          b.addEventListener('mouseenter', () => void openGenValues(b))
          b.addEventListener('mouseleave', scheduleGenClose)
        } else {
          b.addEventListener('mouseenter', scheduleGenClose)
        }
        menu.append(el('div', { class: 'tool-item' }, [b, pinToggle(m.id, m.name)]))
      }
      if (!menu.children.length) menu.append(el('div', { class: 'muted small', text: tr('No tool matches.') }))
      if (wanted) return
      const more = button(
        [
          el('span', { text: moreTools ? tr('Show fewer tools') : tr('Show more tools') }),
          ...(moreTools ? [] : [el('span', { class: 'muted small', text: tr('For text, code, links, files and live video') })]),
        ],
        () => {
          moreTools = !moreTools
          void setItem('more-tools', moreTools)
          renderItems()
          menu.querySelector<HTMLElement>('.tool-more')?.focus()
        },
        'ghost tool-more',
      )
      more.addEventListener('mouseenter', scheduleGenClose)
      menu.append(more)
    }
    renderItems()
    menu.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && window.clearTimeout(launcherCloseTimer))
    // The browser ends the pointer's events where a drag begins, which is no leaving.
    menu.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && !dragId && scheduleLauncherClose())
    document.body.append(menu)
    // Under the bar as it is once unfolded: it may still be on its way.
    const at = (beside ?? topbar).getBoundingClientRect()
    if (beside && topbar.contains(beside)) at.y -= topbar.getBoundingClientRect().y
    placeMenu(menu, at)
    launcher = menu
    launcherAnchor = anchor ?? null
    launcherAnchor?.setAttribute('aria-expanded', 'true')
    void readInstalled().then(() => {
      if (!toolsInstalled || kept.has('workshop')) return
      kept.add('workshop')
      if (launcher === menu) renderItems()
    })
    // Opened by a press rather than a hover, focus goes into the menu: it is appended at the
    // end of the page, so a keyboard user otherwise had to Tab past every card to reach it.
    // Tabbing out of either end closes it and hands focus to its button before the browser
    // moves it, so the next stop is the one after (or before) that button, as if the menu
    // sat right beside it.
    if (focusFirst) menu.querySelector<HTMLElement>('button')?.focus()
    menu.addEventListener('keydown', (e) => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key]
      if (step || e.key === 'Home' || e.key === 'End') {
        const entries = [...menu.querySelectorAll<HTMLElement>('.tool-open, .tool-more')]
        const at = entries.findIndex((x) => (x.closest('.tool-item') ?? x).contains(document.activeElement))
        e.preventDefault()
        const next = step ? at + step : e.key === 'Home' ? 0 : entries.length - 1
        // Up from the first entry goes back to a filter being typed.
        if (next < 0 && typedLauncher) ta.focus()
        else entries[(next + entries.length) % entries.length]?.focus()
        return
      }
      if (e.key !== 'Tab' || !anchor) return
      const f = menu.querySelectorAll<HTMLElement>('button')
      if (document.activeElement !== (e.shiftKey ? f[0] : f[f.length - 1])) return
      closeLauncher()
      anchor.focus()
    })
  }
  /** Give a button hover-open behavior for the launcher, for a mouse only: a tap on a touch
   *  screen also fires mouseenter and then a mouseleave at (0, 0), which closed the launcher
   *  its own click had just opened. A tap opens it with the click and leaves it open. */
  const hoverTools = (b: HTMLElement) => {
    b.setAttribute('aria-expanded', 'false')
    b.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && openTools('', b))
    b.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && scheduleLauncherClose())
    return b
  }

  // ---------- the Clipboard card ----------
  // One card shows whatever is pasted and, where the browser lets a page read the clipboard, what
  // was copied elsewhere. Closed by the person, it stays closed until they open it again.
  const clipboardTool = registry.get('clipboard')
  const clipboardCardOpen = () => feedInner.querySelector<HTMLDetailsElement>('details.card[data-tool="clipboard"]')
  const keepClipboardClosed = (closed: boolean) => {
    if (closed === clipboardClosed) return
    clipboardClosed = closed
    void setItem('clipboard-closed', closed).catch(() => {})
  }
  /** The app's own link (a room invite, Download App's link, a page link) just copied from
   *  here: opening the Clipboard card for it ran a phishing check on urletc's own address. */
  const ownLink = (items: Detected[]) => {
    const text = items.length === 1 ? items[0].text?.trim() : undefined
    if (!text || /\s/.test(text)) return false
    try {
      return new URL(text).origin === location.origin
    } catch {
      return false
    }
  }
  /** Shows `items` in the card, opened for them unless the person closed it. */
  async function toClipboardCard(items: Detected[]): Promise<void> {
    if (!items.length) return
    if (clipboardCardOpen()) handPasted(items)
    else if (clipboardTool && !clipboardClosed) {
      handPasted(items)
      await launchTool(clipboardTool, false, true)
    }
  }

  /** Open a tool's card. `focus` puts keyboard focus on it, for a launch from the launcher,
   *  whose entry goes away with the launcher and would otherwise drop focus to the body. */
  // Each live tool card's module and container, for the AI chat to call its context hook.
  const toolCards = new WeakMap<HTMLElement, { mod: ToolModule; container: HTMLElement }>()
  /** `byItself` when nobody asked for the card: one the page opened over a paste. */
  async function launchTool(m: ToolManifest, focus = false, byItself = false): Promise<HTMLElement | void> {
    // Built-in tools only: a Workshop tool's id is whatever its author typed.
    if (m.source === 'builtin' && !byItself) countView(m.id)
    if (!byItself) showFeed()
    // The AI chat is on or off: its links, pins and launcher entry turn it on.
    if (m.id === 'ask-ai' && m.source === 'builtin') return pressAi()
    const isClipboard = m.id === 'clipboard' && m.source === 'builtin'
    if (isClipboard && !byItself) {
      keepClipboardClosed(false)
      const open = clipboardCardOpen()
      if (open) {
        open.open = true
        open.scrollIntoView({ block: 'nearest' })
        if (focus) open.querySelector('summary')?.focus()
        return
      }
    }
    // One card holds all that is watched.
    const watchCard = m.id === 'watch' && m.source === 'builtin' && feedInner.querySelector<HTMLDetailsElement>('details.card[data-tool="watch"]')
    if (watchCard) {
      watchCard.open = true
      bringIntoView(watchCard)
      watchCard.dispatchEvent(new Event('wt:again'))
      if (focus && !watchCard.contains(document.activeElement)) watchCard.querySelector('summary')?.focus()
      return watchCard
    }
    let mod: ToolModule | null = null
    const container = el('div')
    // No copy-link button: on a phone it landed on top of the card's delete control, and
    // shared history already carries a tool card to the other device. #/t/<id> deep links
    // still work; only the button is gone.
    const { card, body } = collapsibleCard([el('strong', { class: 'with-icon' }, [icon(m.icon ?? Wrench), m.name])])
    // Which tool this card is, in the DOM. The clipboard boot/refocus path has to be able to
    // ask whether a Clipboard card is already open before it considers opening another.
    card.dataset.tool = m.id
    body.append(container)
    // A card removed while its chunk loads or its activate awaits has nothing to deactivate
    // yet, so the module is held only once it is live, and a late removal is caught after.
    // Activating regardless left the Whiteboard subscribed and polling on a detached card.
    let removed = false
    addCard(card, (closed) => {
      removed = true
      if (closed && isClipboard) {
        if (!clipboardClosed) toast(tr('The Clipboard card stays closed now. Open it under Tools to have it back.'), 5000)
        keepClipboardClosed(true)
      }
      mod?.deactivate?.(container)
    })
    if (focus) card.querySelector('summary')?.focus()
    try {
      const loaded = await m.load()
      if (removed) return
      const tool = 'default' in loaded ? loaded.default : loaded
      await tool.activate(container, createContext(m, roomCaps))
      if (removed) tool.deactivate?.(container)
      else {
        mod = tool
        toolCards.set(card, { mod: tool, container })
        // addCard scrolled to the card while it held only its title; the body filled in after,
        // which left a new card below the fold with its title alone showing.
        if (focus && card.isConnected) bringIntoView(card)
      }
    } catch (e) {
      // A chunk gone after a deploy reloads into the tool (null) or says why in the card.
      const stale = isStaleChunk(e) ? staleToolNotice(m) : undefined
      if (m.id === 'watch') delete card.dataset.tool // the next press tries anew
      if (stale !== null) container.append(stale ?? el('pre', { text: tr('Failed: {error}', { error: (e as Error).message }) }))
    }
    return card
  }
  const bringIntoView = (card: HTMLElement) => card.scrollIntoView({ block: card.offsetHeight > inSight() ? 'start' : 'nearest' })
  /** Takes the feed item that holds `node` off the feed. */
  function takeOff(node: HTMLElement): void {
    const item = node.closest('.feed-item')
    if (!item) return
    // Of the keyboard: a finger's would bring up the one on the screen.
    const held = item.contains(document.activeElement) && document.activeElement?.matches(':focus-visible')
    const beside = item.nextElementSibling ?? item.previousElementSibling
    removers.get(item)?.()
    item.remove()
    if (held) (beside?.querySelector<HTMLElement>('button, a[href], summary, input, textarea') ?? ta).focus()
  }

  /** Rebuild the pinned tool buttons in the topbar, ahead of Tools so they stay in the
   *  text group. Called on every pin change, so the bar follows the launcher without a
   *  reload. tokens.css sheds them below 560px, where the bar has no room for them and
   *  Tools reaches the same tool. */
  /** Store the pins, redraw the bar, and tell the generator rows (tools/generators.ts). */
  function savePins(next: string[]): void {
    toolPins = next
    void setItem('tool-pins', toolPins)
    renderPins()
    window.dispatchEvent(new CustomEvent('wt:pins', { detail: [...toolPins] }))
  }
  window.addEventListener('wt:toggle-pin', (e) => {
    const id = (e as CustomEvent<unknown>).detail
    if (typeof id !== 'string' || !id.startsWith(GEN_PIN)) return
    savePins(toolPins.includes(id) ? toolPins.filter((x) => x !== id) : [...toolPins, id])
  })
  /** A pinned generator: one press copies a new value. The module is loaded with the bar,
   *  so the press writes the clipboard while it still counts as the user's gesture. */
  const genPin = (id: string): HTMLElement => {
    const key = id.slice(GEN_PIN.length)
    const b = button(key.toUpperCase(), () => void copyGenerated(), 'ghost tool-pin')
    b.dataset.tool = id
    const gens = import('../tools/generators')
    const found = gens.then((g) => g.pinnedGenerator(key))
    const describe = (label: string) => {
      b.textContent = label
      b.title = tr('Copy a new {label}. Pinned to the bar; unpin it in Generators under Tools.', { label })
    }
    void found.then((g) => (g ? describe(g.label) : b.remove())).catch(() => {})
    async function copyGenerated() {
      const g = await found
      if (!g) return
      const value = g.gen()
      try {
        await navigator.clipboard.writeText(value)
        toast(tr('Copied {label}: {value}', { label: g.label, value: value.length > 40 ? `${value.slice(0, 40)}…` : value }))
      } catch {
        toast(tr('Could not copy. {label}: {value}', { label: g.label, value }), 8000)
      }
    }
    return b
  }

  function renderPins() {
    topbar.querySelectorAll<HTMLElement>('button.tool-pin').forEach((old) => old.remove())
    for (const id of toolPins) {
      if (id.startsWith(GEN_PIN)) {
        topbar.insertBefore(genPin(id), toolsBtn)
        continue
      }
      if (id === SCREEN_ENTRY) {
        if (screenCapture) topbar.insertBefore(screenBtn, toolsBtn)
        continue
      }
      if (id === CONNECT_ENTRY) {
        toolsBtn.after(connectBtn)
        continue
      }
      if (id === OFFLINE_ENTRY) {
        if (p2pReady) topbar.insertBefore(offlineBtn, toolsBtn)
        continue
      }
      const m = registry.get(id)
      if (!m) continue // a pin left behind by a tool that is no longer registered
      // The AI chat is on or off, so its pin does both.
      const press = () => (m.id === 'ask-ai' && aiOpen ? setAiOpen(false) : void launchTool(m))
      const b = button(m.name, press, 'ghost tool-pin', tr('{description}. Pinned to the bar; unpin it under Tools.', { description: m.description ?? m.name }))
      b.dataset.tool = m.id
      topbar.insertBefore(b, toolsBtn)
    }
  }

  // ---------- composer ----------
  // While the AI chat is on, what is typed goes to it too.
  let aiOpen = false
  let aiOffered = (await getItem<boolean>('ai-offered')) ?? false
  const ROUTINE_ASKED = 'ai-routine-asked'
  let aiChat: AiChat | null = null
  let aiLoading: Promise<AiChat> | null = null
  const ta = el('textarea', {
    rows: '1',
    placeholder: p2pReady ? tr('Message your devices, or type / for tools') : tr('Type, or / for tools'),
  }) as HTMLTextAreaElement
  // Collapsing drops the typing area and keeps the control row, so a long screen share can
  // have the height without putting mic/cam/stop and Send out of reach. Manual only: a
  // share never collapses it, because only some viewers want the space back.
  let composerCollapsed = (await getItem<boolean>('composer-collapsed')) ?? false
  const autosize = () => {
    // A display:none textarea reports scrollHeight 0, so running this while collapsed
    // would leave `height: 0px` inline and expand to a box with no room to type.
    if (composerCollapsed || !ta.isConnected) return
    // Measuring it collapses the box for a moment, which moves the feed.
    keepBottom(() => {
      ta.style.height = 'auto'
      ta.style.height = `${Math.min(ta.scrollHeight, window.innerHeight * 0.38)}px`
    })
  }
  // The box names who gets what is typed, people nearby above all: they connect by themselves.
  onStatus = (connected) => {
    const only = writeFor()
    const to = mergedPeers().filter((x) => x.peer.ready && BROADCAST_TIERS.includes(x.tier))
    // The AI chat is one more that gets it, or the only one.
    const ai = aiOpen && aiChat ? [aiChat.who()] : []
    const names = listOf([...ai, ...to.map((x) => (x.tier === 'nearby' ? tr('{name} (nearby)', { name: nameOf(x.peer.pubKeyHex) }) : nameOf(x.peer.pubKeyHex)))])
    if (only.length)
      ta.placeholder = tr('Private message') // the names stand over it
    else if (aiOpen && !aiChat) ta.placeholder = tr('Ask the AI')
    else if (ai.length && (!to.length || !aiChat?.shares())) ta.placeholder = tr('Ask {name} about this page, or anything', { name: ai[0] })
    else if (!p2pReady) ta.placeholder = tr('Type, or / for tools')
    else if (!to.length) ta.placeholder = tr('Message your devices, or type / for tools')
    else if (ai.length) ta.placeholder = tr('Message {names}', { names })
    else ta.placeholder = tr('Message {names}, or type / for tools', { names })
    // The narrow top bar has no room for the status words: the people button carries the count.
    if (peopleBtn) peopleBtn.dataset.count = offline ? '×' : connected ? String(connected) : ''
    syncStageInvite()
  }
  const fileInput = el('input', { type: 'file', multiple: '', class: 'hidden' }) as HTMLInputElement
  const imgInput = el('input', { type: 'file', accept: 'image/*', multiple: '', class: 'hidden' }) as HTMLInputElement

  let asked: string | null = null
  /** The private half asks before a text goes to more people than it was written for. */
  const boxFull = () => !!ta.value.trim() || waiting.size > 0
  const boxHolds = () => direct?.typed(boxFull())
  const emptied = () => {
    ta.value = ''
    autosize()
    syncSend()
    boxHolds()
  }
  const focusBox = () => {
    if (composerCollapsed) composerCollapseBtn.click()
    ta.focus()
  }
  const send = (e?: Event): void => {
    // Pressed while another room is being joined, it is for the people there.
    if (switching) return void codeSwitch.then(() => send(e))
    if (!dictation?.on()) return sendNow(e)
    void dictation.finish().then((read) => (read ? sendNow(e) : toast(tr('The last words are still being written. Read them, then send.'), 5000)))
  }
  const sendNow = (e?: Event): void => {
    const text = ta.value.trim()
    const held = [...waiting]
    // Whoever gets it cuts it there, and nobody would be told.
    if (text.length > MAX_CHAT_CHARS && !text.startsWith('/') && (!aiOpen || writeFor().length))
      return toast(
        tr('A message holds {max} characters and this one has {n}. Send it in parts, or as a file.', {
          max: MAX_CHAT_CHARS.toLocaleString(locale()),
          n: text.length.toLocaleString(locale()),
        }),
        6000,
      )
    if ((text || held.length) && !text.startsWith('/')) {
      if (boxFor().length && !direct) return void withDirect(() => sendNow())
      if (direct?.unsure()) return
      if (direct?.only()) {
        if (
          !direct.send(
            text,
            held.map((w) => w.file),
          )
        )
          return
        for (const w of held) {
          letGo(w)
          // Its card says it is only on this device, unless it was read out there.
          const item = w.card?.closest('.feed-item')
          if (!item || item.querySelector('.stt-out')) continue
          removers.get(item)?.()
          item.remove()
        }
        return emptied()
      }
      direct?.roomSpoke()
    } else if (writeFor().length && !text) return
    const found = p2pReady ? chatCodeCandidate(text) : null
    const c = found && found.code !== codeLabel ? found : null
    // Never switch rooms under people who are in the current one: they would lose you
    // mid-conversation, and your live media would follow you into the new room.
    const auto = !!c?.auto && !(rosters.get('code') ?? []).length
    // A room's code alone joins that room with the AI chat on too.
    if (aiOpen && !text.startsWith('/') && (!auto || held.length)) {
      // With nothing to send the button says Stop while an answer is being written.
      if (!text && !held.length) return void (e && aiChat?.busy() && aiChat.stop())
      // Pressed while the chat is still opening: asked once it is, if the box still says this.
      if (!aiChat?.send(text, held)) return void (asked = text)
      if (aiChat.shares() && reachableCount()) sendHeld(held, true)
      else for (const w of held) letGo(w)
      return emptied()
    }
    if (!text) {
      if (held.length && reachableCount()) sendHeld(held)
      else if (held.length) toast(tr('No one connected'))
      return
    }
    if (text.startsWith('/')) {
      // One match opens at once; several open the filtered launcher with focus in it, so the
      // keyboard can pick one (focus left in the emptied field reached nothing).
      openTools(text.slice(1).trim(), slashBtn, true)
      const entries = launcher?.querySelectorAll<HTMLElement>('.tool-item > button.tool-open') ?? []
      emptied()
      if (entries.length === 1) entries[0].click()
      return
    }
    // The placeholder invites typing a join code right here: a generated-shape code
    // (CODE_LENGTH characters with a digit) auto-joins; any other digit-bearing token, and
    // a digit-less one of that shape, gets a Join button (could be a word).
    const id = crypto.randomUUID()
    const ts = Date.now()
    const node = chatCard({ id, peerId: 'self', deviceId: ownDeviceId(), name: tr('{name} (you)', { name: displayName }), text, ts, mine: true }, undefined, 'me')
    remember({ id, deviceId: selfDeviceId(), name: displayName, text, ts, kind: 'chat', tier: 'me', rooms: openRooms() })
    shownIds.add(msgKey(ownDeviceId(), id))
    const logged = saveToLog(node, [{ id, text }])
    const join = (code: string) =>
      void setCode(code).then((ok) => {
        if (!ok) return
        toast(tr('Joined code {code}', { code: code.toUpperCase() }))
        lookForOthers(code)
      })
    if (c && !auto) node.append(button(tr('Join code {code}', { code: c.code.toUpperCase() }), () => join(c.code), 'ghost small', tr('Connect using this as a join code')))
    const reachable = !(c && auto) && reachableCount() > 0
    // A token shaped like a generated code is never queued: whoever arrives first, a nearby
    // stranger included, would be handed it. Other digit-bearing words ("10min") are ordinary
    // replies.
    const queued = !(c && auto) && !reachable && (!c || c.code.length !== CODE_LENGTH || !/^[2-9a-hj-km-np-z]+$/.test(c.code))
    // The delivery line goes in before the card is added: appended after, it grew the card
    // past the bottom the feed had just scrolled to.
    const line = reachable || queued ? deliveryLine(tr('Sending...')) : null
    if (line) {
      if (queued) setDelivery(line, null)
      node.append(line)
    }
    addCard(node)
    if (c && auto) {
      // Joining, not sharing: the code goes to this person's own devices only, so they can
      // follow. Broadcast, it reached nearby strangers as a Join button for the room this
      // device was about to enter, before anyone it was meant for.
      void sessions.get('personal')?.sendChat(text, undefined, id)
      sys(tr('"{code}" is a join code. Connecting...', { code: c.code }))
      join(c.code)
    } else if (reachable && line) {
      void sendChatAll(text, id).then((keys) => setDelivery(line, keys))
    } else if (queued && line) {
      outbox.push({ text, id, code: codeLabel, line })
      // Once per queue: the line under each message says it already, and a toast per message
      // stacked over the composer on a phone.
      if (outbox.length === 1)
        toast(logged ? tr('Saving to the room history. No device is connected right now.') : tr('No one connected. Message queued; sends when a device joins'))
    }
    emptied()
    if (reachable) sendHeld(held)
  }
  // The list opens as soon as "/" is typed and narrows with each letter.
  ta.addEventListener('input', () => {
    emotes.typed()
    autosize()
    syncSend()
    boxHolds()
    if (aiOpen && !writeFor().length) aiChat?.typing()
    if (/^\/[^/\n]*$/.test(ta.value)) {
      openTools(ta.value.slice(1).trim(), slashBtn, false, composer) // above the box, not over what is typed
      typedLauncher = true
    } else if (typedLauncher) closeLauncher()
  })
  ta.addEventListener('blur', () => setTimeout(() => typedLauncher && !launcher?.contains(document.activeElement) && document.hasFocus() && closeLauncher()))
  const emotes = emoteList(
    ta,
    () => composer.getBoundingClientRect(),
    () => aiOpen && !writeFor().length,
  )
  ta.addEventListener('keydown', (e) => {
    if (emotes.key(e)) return
    if (e.key === 'ArrowDown' && typedLauncher) {
      e.preventDefault()
      launcher?.querySelector<HTMLElement>('.tool-open')?.focus()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      // A held Enter arriving from elsewhere (a delete that moved focus here) sends nothing.
      if (!e.repeat) send()
    }
  })

  async function handleAttach(file: File | null | undefined) {
    if (!file) return
    const name = shownName(file) // as the other side will read it
    if (isPicture(file)) {
      const held: Held = { file, name: name || tr('the file'), press: null }
      sendFileBtn(() => file, held)
      if (p2pReady || aiOpen) hold(held)
      else addCard(pictureMsg(file, held.name, null))
      return
    }
    const held: Held = { file, name: name || tr('the file'), press: null }
    // For chosen people it is over the message box alone: its card has a button that sends it to all.
    if (!writeFor().length) fileInFeed(held)
    if (p2pReady || aiOpen) hold(held)
  }
  /** The card of a file that is not a picture. */
  function fileInFeed(held: Held): void {
    const { file } = held
    const { card, body } = collapsibleCard([el('strong', { text: shownName(file) }), el('span', { class: 'muted small card-size', text: sizeText(file.size) })])
    const actions = el('div', { class: 'row' })
    held.card = card
    if (isAudioFile(file)) {
      // A voice note or other audio file transcribes on arrival, on this device. The first
      // one asks for the model download; once allowed, later ones start at once.
      const u = URL.createObjectURL(file)
      body.append(el('audio', { controls: '', preload: 'metadata', src: u, class: 'feed-audio' }))
      const out = el('pre', { class: 'muted' })
      const stt: SttCardParts = {
        out,
        lang: el('span', { class: 'muted small stt-lang' }),
        retry: button(tr('Transcribe'), () => void runSttInto(file, stt), 'ghost hidden', tr('Transcribe this audio on your device')),
        redo: el('div', { class: 'row small stt-redo hidden' }),
      }
      actions.append(
        stt.retry,
        copyBtn(() => textOf(out)),
      )
      const sf = sendFileBtn(() => file, held)
      if (sf) actions.append(sf)
      body.append(actions, el('div', { class: 'row small stt-meta' }, [stt.lang, stt.redo]), out)
      addCard(card, () => {
        URL.revokeObjectURL(u)
        dropHeld(held)
      })
      void runSttInto(file, stt)
      return
    }
    const sf = sendFileBtn(() => file, held)
    if (sf) actions.append(sf)
    body.append(actions)
    addCard(card, () => dropHeld(held))
  }
  /** File names from a paste that carries file locations rather than files: text/uri-list,
   *  or text/plain made only of file:// URIs. At most 10, names only, decoded. */
  function pastedFileLocations(dt: DataTransfer): string[] {
    const raw = dt.getData('text/uri-list') || dt.getData('text/plain')
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    // A bare absolute path counts only for an audio or image file: GNOME Files puts the
    // path, not a file:// URI, in text/plain, and a path to anything else is more likely
    // text meant for the message box.
    const media = /\.(ogg|oga|opus|mp3|m4a|aac|wav|flac|weba|amr|png|jpe?g|gif|webp|bmp|avif)$/i
    const located = (l: string) => /^file:\/\/\S+$/i.test(l) || ((/^\/[^\0]+$/.test(l) || /^[A-Za-z]:\\[^\0]+$/.test(l)) && media.test(l))
    if (!lines.length || !lines.every(located)) return []
    return lines.slice(0, 10).map((l) => {
      const last = l.split(/[\\/]/).pop() ?? l
      try {
        return decodeURIComponent(last).slice(0, 120)
      } catch {
        return last.slice(0, 120)
      }
    })
  }
  /** What to do with a pasted file location: the browser will not read the file from its
   *  path, so the card offers the picker (filtered to the file's kind) and says that
   *  dragging works. A file chosen there goes through handleAttach like a dropped one. */
  function fileLocationCard(names: string[]): HTMLElement {
    const audio = names.every((n) => AUDIO_NAME.test(n))
    const image = !audio && names.every((n) => /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(n))
    const pick = el('input', { type: 'file', class: 'hidden', accept: audio ? 'audio/*,.ogg,.oga,.opus,.m4a,.amr' : image ? 'image/*' : '' }) as HTMLInputElement
    pick.addEventListener('change', () => {
      for (const f of [...(pick.files ?? [])].slice(0, 10)) void handleAttach(f)
    })
    const label = names.length === 1 ? names[0] : trp(names.length, '{n} file', '{n} files')
    return el('div', { class: 'sys stack file-location' }, [
      el('span', {
        text: tr('The clipboard holds where {label} is, not the file itself, and a web page cannot open a file from its location. Drag the file into this window, or choose it:', {
          label,
        }),
      }),
      el('div', { class: 'row' }, [
        button(audio ? tr('Choose the audio file') : image ? tr('Choose the image') : tr('Choose the file'), () => pick.click(), 'primary small'),
        pick,
      ]),
    ])
  }
  /** Audio by type, or by name when the source gave no type (a file copied in a file manager
   *  often arrives as ''), so a WhatsApp .ogg or .opus voice note is recognised. */
  const AUDIO_NAME = /\.(ogg|oga|opus|mp3|m4a|aac|wav|flac|weba|amr)$/i
  const isAudioFile = (f: File) => f.type.startsWith('audio/') || (f.type === '' && AUDIO_NAME.test(f.name))
  interface SttCardParts {
    out: HTMLElement
    lang: HTMLElement
    retry: HTMLElement
    /** Language override and the more accurate model, shown once a transcript exists. */
    redo: HTMLElement
  }
  async function runSttInto(file: File, p: SttCardParts, opts: { model?: string; language?: string } = {}): Promise<void> {
    const { out, lang, retry, redo } = p
    retry.classList.add('hidden')
    redo.classList.add('hidden')
    out.classList.add('muted')
    out.classList.remove('stt-out')
    out.textContent = tr('Transcribing on this device...')
    try {
      const { transcribeFile, languageName, LANGS, MODEL_SMALL, modelLabel } = await import('../tools/stt')
      const t = await transcribeFile(file, (s) => (out.textContent = s), opts)
      if (t === null) {
        out.textContent = tr('Not transcribed: the speech model download was declined.')
        retry.classList.remove('hidden')
        return
      }
      out.classList.remove('muted')
      out.textContent = t.text || tr('(no speech detected)')
      if (t.text) out.classList.add('stt-out') // what Copy on the card takes as the audio's text
      lang.textContent = [t.language ? (t.detected ? tr('{language}, detected', { language: languageName(t.language) }) : languageName(t.language)) : '', modelLabel(t.model)]
        .filter(Boolean)
        .join(' · ')
      // A wrong guess or a weak result is fixed here rather than in the STT card: the
      // language can be set by hand, and the larger model reads accents and names better.
      const pick = el('select', { 'aria-label': tr('Transcribe again in this language') }) as HTMLSelectElement
      pick.append(...LANGS.map((l) => el('option', { value: l.v, text: l.v ? l.label : tr('Language: auto') })))
      pick.value = opts.language ?? ''
      pick.addEventListener('change', () => void runSttInto(file, p, { ...opts, language: pick.value }))
      redo.replaceChildren(pick)
      if (t.model !== MODEL_SMALL) {
        redo.append(
          button(
            tr('More accurate'),
            () => void runSttInto(file, p, { ...opts, model: MODEL_SMALL }),
            'ghost small',
            tr('Transcribe again with whisper-small: better with accents and names, a 252 MB download and slower'),
          ),
        )
      }
      redo.classList.remove('hidden')
    } catch (e) {
      out.textContent = tr('Transcription failed: {error}', { error: (e as Error).message })
      retry.classList.remove('hidden')
    }
  }
  /** One card per file, in the order chosen. The input is emptied, or choosing the same file
   *  again changes nothing and attaches nothing. */
  const attachAll = async (files: Iterable<File> | null | undefined) => {
    const all = [...(files ?? [])]
    for (const f of all.slice(0, MAX_ATTACH)) await handleAttach(f)
    if (all.length > MAX_ATTACH) toast(tr('Only the first {n} files were added.', { n: MAX_ATTACH }))
  }
  const MAX_ATTACH = 20
  for (const input of [fileInput, imgInput])
    input.addEventListener('change', () => {
      const files = [...(input.files ?? [])]
      input.value = ''
      void attachAll(files)
    })
  // The empty feed says files can be dropped. With nothing taking the drop, the browser
  // opened the file in place of the app, leaving every room and losing the outbox.
  document.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
  })
  document.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files
    if (!files?.length) return
    e.preventDefault()
    void attachAll(files)
  })

  const slashBtn = hoverTools(button('/', () => openTools('', slashBtn, true), 'icon', tr('Tools (hover to open, drag to reorder)')))
  const composerCollapseBtn = button(
    icon(ChevronDown),
    () => {
      composerCollapsed = !composerCollapsed
      void setItem('composer-collapsed', composerCollapsed)
      applyComposerCollapsed()
    },
    'icon composer-toggle',
    tr('Collapse / expand the message box (the controls stay)'),
  )
  const sendBtn = button(tr('Send'), send, 'primary', tr('Send to every connected device (Enter)'))
  const toSlot = el('div', { class: 'to-slot' })
  // Hidden until this device has used the AI chat or met a computer with urletc: Tools has it too.
  const aiBtn = button(
    icon(BotMessageSquare),
    () => (!aiOpen || writeFor().length ? pressAi() : setAiOpen(false)),
    'icon ai-toggle beside-stage hidden',
    tr('Ask the AI from this box'),
  )
  aiBtn.setAttribute('aria-label', tr('AI chat'))
  aiBtn.setAttribute('aria-pressed', 'false')
  // Two presses, like each card's delete: beside buttons pressed all the time, one stray tap emptied
  // the feed with no undo. Not there while the feed is empty (tokens.css).
  let clearArmed = 0
  const clearBtn = button(
    icon(Trash),
    () => {
      if (clearArmed) {
        window.clearTimeout(clearArmed)
        disarmClear()
        clearFeed()
        return
      }
      clearBtn.classList.add('armed')
      clearBtn.title = tr('Press again to clear everything in the feed')
      clearBtn.setAttribute('aria-label', clearBtn.title)
      clearArmed = window.setTimeout(disarmClear, 3000)
    },
    'icon clear-feed',
    tr('Clear everything in the feed'),
  )
  function disarmClear(): void {
    clearArmed = 0
    clearBtn.classList.remove('armed')
    clearBtn.title = tr('Clear everything in the feed')
    clearBtn.setAttribute('aria-label', clearBtn.title)
  }
  const aiSlot = el('div', { class: 'ai-slot hidden' })
  const composer = el('div', { class: 'composer' }, [
    toSlot,
    aiSlot,
    tray,
    ta,
    el('div', { class: 'bar' }, [
      button(icon(Paperclip), () => fileInput.click(), 'icon beside-stage', tr('Attach a file')),
      button(icon(ImageIcon), () => imgInput.click(), 'icon', tr('Attach an image')),
      micStart,
      micToggle,
      micMore,
      camStart,
      camToggle,
      // Not where the browser cannot capture a screen (most phones), as in the top bar: the press
      // ended in a toast that read as a refused permission.
      ...(screenStart ? [screenStart] : []),
      callCam,
      ...(callScreen ? [callScreen] : []),
      stopAll,
      slashBtn,
      aiBtn,
      clearBtn,
      el('span', { class: 'spacer' }),
      composerCollapseBtn,
      sendBtn,
    ]),
  ])
  const composerWrap = el('div', { class: 'composer-wrap' }, [composer, fileInput, imgInput])
  // Notices sit above it (tokens.css), or in the corner where that is clear of it.
  const TOASTS_W = 352 // px, with their margins
  if ('ResizeObserver' in window)
    new ResizeObserver(() => {
      const beside = window.innerWidth - composer.getBoundingClientRect().right >= TOASTS_W
      document.documentElement.style.setProperty('--composer-h', beside ? '0px' : `${composerWrap.offsetHeight}px`)
    }).observe(composerWrap)
  for (const x of [feedInner, feed, captionsRow, composerWrap]) sizes?.observe(x)
  function applyComposerCollapsed() {
    composerWrap.classList.toggle('composer-collapsed', composerCollapsed)
    setLabel(composerCollapseBtn, icon(composerCollapsed ? ChevronUp : ChevronDown))
    composerCollapseBtn.setAttribute('aria-expanded', String(!composerCollapsed))
    // Re-measure on the way back out: Send clears the draft while collapsed, so the inline
    // height left behind belongs to text that is no longer in the box.
    autosize()
  }
  applyComposerCollapsed()
  syncMediaButtons() // nothing is published yet, so the mute/blank toggles start hidden

  // ---------- broken connections ----------
  /** How a failed connection names the other end when no verified name exists: a peer that
   *  never authenticated has no name this device has any reason to believe. */
  const TIER_ANON: Record<Tier, () => string> = {
    personal: () => tr('one of your devices'),
    nearby: () => tr('a device on this network'),
    code: () => tr('a device in this room'),
    presence: () => tr('a device'),
  }

  /** Forget a connection that came back, so the chip stops counting it. A device that
   *  reloads returns under a new peerId with the same identity key, which is why the key
   *  is the identity key wherever the handshake got far enough to establish one. */
  const clearFailure = (peerId: string, pubKeyHex: string) => {
    failures.delete(peerId)
    if (pubKeyHex) lost.delete(pubKeyHex)
  }

  /**
   * Record a connection that will not come back, and say so once. Only one cause is ever
   * named, and only where the code establishes it: with no TURN relay configured a peer
   * behind symmetric or carrier-grade NAT cannot be reached at all, and that is what a
   * connection that never authenticated looks like, so the copy says none is set. With a
   * relay configured the relay did not carry it either, which points at the relay, so the
   * copy says where to check it.
   * Nothing else is guessed at.
   */
  const noteFailure = (tier: Tier, t: PeerTransport) => {
    noteConn(tier, t.authed ? 'lost' : 'never')
    if (!(t.authed ? BROADCAST_TIERS : UNREACHABLE_TIERS).includes(tier)) return
    const key = t.pubKeyHex || t.peerId
    const seen = t.authed ? lost : failures
    if (seen.has(key)) return // one report per connection, however often it is retried
    if (seen.size >= MAX_FAILURES) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    seen.set(key, tier)
    if (t.authed) sys(tr('Lost the connection to {name}.', { name: t.name || TIER_ANON[tier]() }), undefined, 'quiet')
    else {
      // Read now rather than when the engine loaded: the relay can change in Settings.
      // Until the engine is loaded nothing is claimed, so an unknown cause is never named.
      const relay = engine?.hasTurnRelay()
      const why =
        relay === false
          ? tr(' Some networks can only be reached through a relay, and none is set in Settings.')
          : relay
            ? tr(' The relay did not carry it either: Check relay in Settings tests it from this network.')
            : ''
      sys(tr('Could not connect to {who}.{why}', { who: TIER_ANON[tier](), why }), undefined, 'quiet')
    }
  }

  // ---------- watching together (ARCHITECTURE 4.7) ----------
  // What somebody plays for the room opens here too. It gets a line with a button instead, and nothing of
  // the site is loaded before that is pressed, where opening it would be a surprise.
  let watchOpens = (await getItem<boolean>('watch-opens')) ?? true
  window.addEventListener('wt:watch-opens', (e) => (watchOpens = !!(e as CustomEvent).detail))
  const watchWaits = new Map<string, Offer>() // for a press, by their key
  const lateWatch = new Set<string>() // of those, what came while nobody looked at the page
  const watchLines = new Map<string, HTMLElement>() // one for each person
  let openedWatch: number[] = []
  const MAX_OPENED = 8 // by themselves within a minute, or a page could start one after another here
  const opensItself = (o: Offer): boolean => {
    const hit = mergedPeers().find((x) => x.peer.peerId === o.from)
    if (!watchOpens || !hit || !framesPlay()) return false
    // Another device of this person, or another tab here, plays it already.
    const key = hit.peer.pubKeyHex
    if (key === ownKeyHex || (rosters.get('personal') ?? []).some((p) => p.pubKeyHex === key)) return false
    if (wasClosed(o.id) || refusedLately(o.from) || inPrivate()) return false
    const here = [...playing.values(), ...wantedNow()]
    if (here.length >= MAX_PLAYERS || here.some((v) => v && sameVideo(v, o))) return false
    // Another tab of this browser plays it.
    if ([...watchTabs.values()].some((keys) => keys.includes(keyOf(o)))) return false
    openedWatch = openedWatch.filter((at) => Date.now() - at < 60_000)
    if (openedWatch.length >= MAX_OPENED) return false
    // Nowhere to be seen, or a new card below what is being read. Beside others it is on the stage.
    if (!here.length && (!feed.offsetHeight || (!atBottom && follows()))) return false
    return !(navigator as { connection?: { saveData?: boolean } }).connection?.saveData
  }
  let watchLoading = false
  const openWatch = async (os: Offer[], byItself = false) => {
    const man = registry.get('watch')
    // Several started at once go to the one card that is being opened.
    if (!man || os.map((o) => want(o, byItself)).every(Boolean) || watchLoading) return
    watchLoading = true
    tellTabs([...playing.keys(), ...os.map(keyOf)]) // at once: another window here heard of it as well
    const card = await launchTool(man, false, byItself).finally(() => (watchLoading = false))
    tellTabs()
    if (!card) return takeWanted().offers.forEach((o) => noteClosed(o.id)) // taken off before it was ready
    // Over by then, and nobody asked for the empty card.
    if (byItself && cardOpen() && !playing.size) return takeOff(card)
    bringIntoView(card) // the feed followed it while it held its title alone
  }
  /** What was playing here for this room before the page went, unless another tab plays it. */
  const watchAgain = async () => {
    const man = registry.get('watch')
    if (!man || stageView || logView || !navigator.locks) return
    if (document.hidden) await new Promise<void>((seen) => document.addEventListener('visibilitychange', () => seen(), { once: true }))
    await navigator.locks.request(KEPT, { ifAvailable: true }, async (free) => {
      const all = free ? keptOf(await getItem(KEPT).catch(() => undefined), roomPlace()) : []
      if (!all.length || bringBack(all) || watchLoading) return
      watchLoading = true
      const card = await launchTool(man, false, true).finally(() => (watchLoading = false))
      if (card) bringIntoView(card)
    })
  }
  /** Draws the line of one person, a new one where there is `news`. */
  const drawWatch = (from: string, news: boolean) => {
    const os = [...watchWaits.values()].filter((o) => o.from === from)
    const was = watchLines.get(from)
    if (!os.length || news) {
      if (was) takeOff(was)
      watchLines.delete(from)
    }
    if (!os.length || (!news && !was?.isConnected)) return
    const name = mergedPeers().find((x) => x.peer.peerId === from)?.peer.name ?? tr('peer')
    const said = tr('{name} is watching {what}', { name, what: listOf([...new Set(os.map(whatOf))]) })
    const site = listOf([...new Set(os.map((o) => SITES[o.site].name))])
    const parts = [
      el('span', { text: `${said} ` }),
      button(tr('Watch along'), () => void openWatch(os), 'ghost small', tr('Loads it from {site}, which sees your address as on its own site', { site })),
    ]
    if (!news) return was?.replaceChildren(...parts)
    const line = el('div', { class: 'sys' }, parts)
    watchLines.set(from, line)
    addCard(line, undefined, 'quiet')
    announce(said)
    arrived()
  }
  const watchNews = new Map<string, boolean>() // whose line to draw, once all of a message was heard
  const watchDraws = (from: string, news = false) => {
    if (!watchNews.size)
      queueMicrotask(() => {
        const all = [...watchNews]
        watchNews.clear()
        for (const [who, is] of all) drawWatch(who, is)
      })
    watchNews.set(from, news || !!watchNews.get(from))
  }
  onOffer((o, what) => {
    const key = keyOf(o)
    if (what === 'same' || !registry.get('watch')) return
    if (what !== 'new') return void (watchWaits.delete(key) && watchDraws(o.from))
    if (playing.has(key) || isAgain(o)) return // back after its page was not heard for a while, or was loaded again
    if (!document.hidden && opensItself(o)) {
      openedWatch.push(Date.now())
      announce(tr('{name} is watching {what}', { name: mergedPeers().find((x) => x.peer.peerId === o.from)?.peer.name ?? tr('peer'), what: whatOf(o) }))
      return void openWatch([o], true)
    }
    watchWaits.set(key, o)
    if (document.hidden) lateWatch.add(key)
    watchDraws(o.from, true)
  })
  const watchTabs = new Map<string, string[]>() // what the other tabs of this browser play
  const watchChannel = stageView || logView || typeof BroadcastChannel !== 'function' ? null : new BroadcastChannel('wt-watch')
  const thisTab = crypto.randomUUID()
  const tellTabs = (keys = [...playing.keys()]) => watchChannel?.postMessage({ tab: thisTab, keys })
  watchChannel?.addEventListener('message', (e: MessageEvent<{ tab: string; keys?: string[] }>) => {
    if (e.data.keys) watchTabs.set(e.data.tab, e.data.keys)
    else tellTabs()
  })
  watchChannel?.postMessage({ tab: thisTab })
  window.addEventListener('pagehide', () => tellTabs([]))
  window.addEventListener('pageshow', () => tellTabs())
  onPlaying(() => {
    tellTabs()
    for (const [key, o] of watchWaits) if (playing.has(key) && watchWaits.delete(key)) watchDraws(o.from)
    // With the card gone, what goes on in the room has no way back here but a line.
    if (!cardOpen())
      for (const o of offersNow())
        if (!watchWaits.has(keyOf(o)) && !playing.has(keyOf(o))) {
          watchWaits.set(keyOf(o), o)
          watchDraws(o.from, true)
        }
  })
  // A tab in the background would start to talk; what came meanwhile opens once it is looked at.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return
    for (const [key, o] of [...watchWaits]) {
      if (!lateWatch.delete(key) || !opensItself(o)) continue
      openedWatch.push(Date.now())
      void openWatch([o], true)
    }
  })
  if (!stageView && !logView) window.setInterval(() => sweepOffers(), 5_000)
  /** What somebody chose about this device, in place of the last line about them. Once, over however
   *  many rooms their page says it. */
  const linkLine = (p: RosterPeer, was: RosterPeer['link']) => {
    const { name, link } = p
    if (linkSaid.has(p.pubKeyHex) && linkSaid.get(p.pubKeyHex) === link) return
    linkSaid.set(p.pubKeyHex, link)
    if (link === 'cut') presenceLine(p.pubKeyHex, tr('{name} is not connected to you now. Nothing passes between you until they connect again.', { name }), undefined, privateSys)
    else if (link) presenceLine(p.pubKeyHex, tr('You are one of the few {name} is connected to now.', { name }), Lock, privateSys)
    else
      presenceLine(p.pubKeyHex, was === 'cut' ? tr('{name} is connected to you again.', { name }) : tr('{name} is connected to everyone again.', { name }), undefined, privateSys)
  }

  const linkSaid = new Map<string, RosterPeer['link']>() // of those who are here

  // ---------- sessions ----------
  // The history room is fixed when the session is made: an event arriving late from a code
  // room already left would otherwise be filed under the room joined after it.
  const makeEvents = (tier: Tier, histRoom = roomOf(tier) ?? undefined): SessionEvents => ({
    onRoster: (list) => {
      if (!sessions.has(tier)) return // late event from a session we already left
      const known = new Map((rosters.get(tier) ?? []).map((p) => [p.peerId, p]))
      for (const p of list) if (known.get(p.peerId)?.ready && known.get(p.peerId)?.link !== p.link && !cutKey(p.pubKeyHex)) linkLine(p, known.get(p.peerId)?.link)
      for (const p of list) {
        if (p.ready && !known.get(p.peerId)?.ready) noteConn(tier, 'ok')
        if (p.relay && !known.get(p.peerId)?.relay) noteConn(tier, 'relay')
      }
      rosters.set(tier, list)
      for (const key of linkSaid.keys()) if (![...rosters.values()].some((all) => all.some((p) => p.pubKeyHex === key))) linkSaid.delete(key)
      for (const p of list) if (p.ready) clearFailure(p.peerId, p.pubKeyHex)
      noteArrivals()
      syncLinks()
      settleInvites()
      direct?.peopleChanged()
      renderRoster()
      relabelTiles()
      syncAudience()
      updateStatus()
      void flushOutbox()
    },
    onChat: (m) => {
      remember({ id: m.id, deviceId: m.deviceId, name: m.name, text: m.text, ts: m.ts, kind: 'chat', tier, room: histRoom, by: m.by, to: m.to })
      // Already on screen from the room log, or deleted there by its author.
      if (shownIds.has(msgKey(m.deviceId, m.id)) || roomLog?.isDeleted(m.id, m.deviceId)) return
      shownIds.add(msgKey(m.deviceId, m.id))
      // Another tab of this browser asked it, and the AI chat's card has it here too.
      if (m.deviceId === ownDeviceId() && aiChat?.turnOf(m.id)) return
      if (!m.mine) announce(`${saidBy(m)}: ${m.text}`)
      const node = chatCard(m, provenance(tier, m.deviceId), tier)
      // A persistent-room link in a message gets a Join button and never moves anyone on its
      // own, like a code: switching rooms is the user's decision.
      const roomLink = m.mine || m.by || logView ? null : /#\/r\/([A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/.exec(m.text)
      if (roomLink && roomLink[1] !== memberRoom?.secret)
        node.append(
          button(
            tr('Join persistent room'),
            () => {
              if (tier !== 'personal' && stopAllMine()) sys(tr('Stopped sharing before joining their room.'))
              void openMemberRoom(roomLink[1])
            },
            'ghost small',
            tr('Open this persistent room and its history'),
          ),
        )
      // A code that arrives in a peer's message always requires an explicit click,
      // never the auto-join branch the composer uses for text you typed yourself.
      // Auto-joining on inbound text let any peer who can chat you (including an
      // untrusted `nearby` stranger) send one digit-bearing word to pull you out of
      // your current code room and into one they control; because `code` is a media
      // tier, joinTier would then republish your live camera/mic/screen into it.
      // Switching rooms is a user decision, so it takes a user gesture.
      const c = m.mine || m.by ? null : chatCodeCandidate(m.text)
      if (c && c.code !== codeLabel) {
        addCode(c.code)
        // A code from anyone but a paired device names a room someone else chose, so live
        // sources stop instead of following the switch into it, as with an invite.
        const stranger = tier !== 'personal'
        const join = () => {
          if (stranger && stopAllMine()) sys(tr('Stopped sharing before joining their room.'))
          void setCode(c.code).then((ok) => {
            if (ok) toast(tr('Joined code {code}', { code: c.code.toUpperCase() }))
          })
        }
        node.append(
          button(
            tr('Join code {code}', { code: c.code.toUpperCase() }),
            join,
            'ghost small',
            stranger ? tr('Use this message as a join code. Anything you are sharing stops first') : tr('Use this message as a join code'),
          ),
        )
      }
      addCard(node)
      arrived()
    },
    // A device met on two tiers at once (paired, and in the same code room) completes a
    // handshake on each. The second says nothing new, so it is left out when that same
    // identity key is already connected on another tier; a new channel on this tier, or
    // another key under the same name, still prints.
    onSystem: (t, about) => {
      // Private: its line belongs in that conversation, if it is open.
      if (about?.direct) return direct?.said(about.direct, t)
      const key = about?.secureWith
      if (cutKey(key ?? about?.leftWith ?? '')) return // its row says it
      const elsewhere = (other: Tier, list: RosterPeer[]) => other !== tier && BROADCAST_TIERS.includes(other) && list.some((p) => p.ready && p.pubKeyHex === key)
      if (key && [...rosters].some(([other, list]) => elsewhere(other, list))) {
        // Except that a device met nearby or by code first is one of this person's own.
        if (tier !== 'personal') return
        presenceLines.get(key)?.pop()?.remove()
      }
      const who = key ?? about?.leftWith
      if (who) presenceLine(who, t, key ? Lock : undefined)
      else if (about?.warn) sys(t, TriangleExclamationPoint)
      else sys(t, undefined, 'quiet')
    },
    onDirect: (peerId, key, m) => {
      if (key === ownKeyHex) return
      withDirect((d) => d.signal({ key, peerId, via: tier }, m))
    },
    onFileProgress: (id, _name, done, total) => direct?.fileMoved(id, done, total),
    onFileOffer: (o) => {
      if (o.direct) return withDirect((d) => d.offer(o.pubKeyHex, o))
      // Taken by hand, it was asked for.
      const accept = (byHand = true) => {
        if (byHand) acceptedFiles.add(`${o.peerId}:${o.id}`)
        return o.accept().catch(() => {
          toast(tr('{who} left before the file could be sent.', { who: senderLabel(o.from) }))
          return true
        })
      }
      const ask = () => {
        const who = `${senderLabel(o.from)} · ${provenance(tier, o.from) ?? ''}`
        const card = el('div', { class: 'sys file-offer' }, [
          icon(Download),
          el('span', { text: tr('{who} wants to send you "{name}" ({size}).', { who, name: o.name, size: sizeText(o.size) }) }),
          button(tr('Accept'), () => void accept().then((ok) => ok || toast(tr('Too much is arriving at once. Accept this one when the others finish.'))), 'primary small'),
          button(tr('Decline'), () => o.decline(), 'ghost small'),
        ])
        offerCards.set(`${o.peerId}:${o.id}`, card)
        addCard(card, () => o.decline())
        announce(tr('{who} wants to send you a file: {name}', { who: senderLabel(o.from), name: o.name }))
        arrived()
      }
      if (verified.has(o.pubKeyHex)) void accept(false).then((ok) => ok || ask())
      else ask()
    },
    onFileOver: (id, refused) => direct?.fileOver(id, refused),
    onFileOfferEnd: (peerId, id) => {
      direct?.offerEnd(id)
      const key = `${peerId}:${id}`
      offerCards.get(key)?.closest('.feed-item')?.remove()
      offerCards.delete(key)
    },
    onFileReceived: (f) => {
      if (f.direct) return withDirect((d) => d.file(f.direct!, f))
      remember({ id: f.id, deviceId: f.from, name: senderLabel(f.from), text: f.name, ts: Date.now(), kind: 'file', size: f.size, tier, room: histRoom })
      // The card owns the blob URL: the session hands it over and never revokes it, so a
      // Download link keeps working after the room that delivered the file is left.
      addCard(fileCard(f, provenance(tier, f.from), acceptedFiles.delete(`${f.peerId}:${f.id}`)), () => URL.revokeObjectURL(f.url))
      announce(tr('File received: {name}', { name: f.name }))
      arrived()
    },
    onHistoryRequest: (peerId) => askToShareHistory(peerId, tier),
    // Inbound media is taken only on the tiers local media is published to. No stock client
    // publishes into nearby, so a stream arriving there is a modified client behind the
    // same public IP, and a 'screen' one would take over the stage.
    onPeerStream: (peerId, stream, meta) => {
      if (!MEDIA_TIERS.includes(tier)) return
      // A call's stream never reaches the stage, where the studio, the captions and a recording are.
      const labelled = typeof (meta as { call?: unknown } | null | undefined)?.call === 'string'
      const from = { key: rosters.get(tier)?.find((p) => p.peerId === peerId)?.pubKeyHex ?? '', peerId, via: tier }
      if (direct?.stream(from, stream, labelled) || labelled) return
      streamTier.set(stream, tier)
      maybeAttachStream(peerId, stream, meta)
    },
    onScreen: (peerId, stream, screen) => {
      if (!MEDIA_TIERS.includes(tier)) return
      const id = `${peerId}:${stream}`
      const theirs = [...sharedScreens.keys()].filter((k) => k.startsWith(`${peerId}:`))
      if (!sharedScreens.has(id) && theirs.length >= MAX_PENDING_STREAMS) sharedScreens.delete(theirs[0])
      sharedScreens.set(id, screen)
      stageTiles.find((x) => x.id === id)?.control?.update(screen)
      syncControls()
    },
    onPeerTransport: (t) => {
      if (!sessions.has(tier)) return
      const key = transportKey(tier, t.peerId)
      // Stored only for a peer on this tier's roster, since `transports` exists to paint
      // rows. A peer that never joined has no row and no onPeerLeave to clear its entry, and
      // any peerId announced on a relay can produce one; `failures` carries those, bounded.
      const listed = (rosters.get(tier) ?? []).some((p) => p.peerId === t.peerId)
      if (t.state === 'connected' || !listed) transports.delete(key)
      else transports.set(key, { tier, state: t.state })
      if (t.state === 'failed') noteFailure(tier, t)
      renderRoster()
      updateStatus()
    },
    onPeerLeave: (peerId) => {
      transports.delete(transportKey(tier, peerId)) // the session reports a broken transport ahead of this
      dropHistoryPrompt(peerId)
      direct?.gone({ peerId, via: tier })
      if (!onMediaTier(peerId)) dropOffers(peerId)
      if (!isPresent(peerId)) dropPeerMedia(peerId)
      renderRoster()
      updateStatus()
    },
    // The presence tier's one channel. `offer` is presented and waits for a click;
    // nothing here joins a room.
    onInvite: (sig: InviteSignal) => {
      if (apart.has(sig.pubKeyHex)) return
      if (sig.kind === 'withdraw') {
        dismissInvite(sig.peerId)
        return
      }
      if (sig.kind === 'decline') {
        const pend = pendingInvites.get(sig.pubKeyHex)
        if (!pend) return
        window.clearTimeout(pend.timer)
        pendingInvites.delete(sig.pubKeyHex)
        renderRoster()
        sys(tr('device {id} declined your invite.', { id: sig.deviceId.slice(0, 6) }))
        return
      }
      if (sig.code === codeLabel) return // already in the room they are offering
      showInvite(sig)
    },
  })

  /** Lazy-load the P2P engine (Trystero/zod/manifest) so it stays out of the initial
   *  bundle. The UI has already painted; rooms connect a moment later. */
  async function loadEngine(): Promise<typeof import('../p2p/session')> {
    const mod = await import('../p2p/session')
    // Before the first room is joined, so its first connection already has the relay.
    if (!engine) mod.setTurnServers(turnServers)
    engine = mod
    return mod
  }
  /** Relay only is on and there is no relay to route through, so nothing may connect. */
  function relayMissing(mod: typeof import('../p2p/session')): boolean {
    if (!relayOnly || mod.hasRelay()) return false
    if (!relayMissingSaid) sys(tr('Relay only is on, but no relay server is set, so no room connects. Set a relay, or turn relay only off, in Settings.'))
    relayMissingSaid = true
    relayHeld = true
    return true
  }

  // One join per tier and room at a time. A boot join still loading the engine when rooms
  // went off and on again was joined a second time by the on, and the two sessions shared
  // one Trystero room, the first left registered and never left.
  const joining = new Map<Tier, { roomId: string; run: Promise<RoomSession | null> }>()
  // The room each tier should be in. A join that resolves for another room (the pairing link
  // was reset, or the tier left, while it was still connecting) leaves again rather than
  // taking the tier's place unseen by leaveTier.
  const wanted = new Map<Tier, string>()
  function joinTier(tier: Tier, room: { roomId: string; password: string }): Promise<RoomSession | null> {
    if (offline) return Promise.resolve(null)
    wanted.set(tier, room.roomId)
    const existing = sessions.get(tier)
    if (existing) return Promise.resolve(existing)
    const pending = joining.get(tier)
    if (pending?.roomId === room.roomId) return pending.run
    const run = joinTierOnce(tier, room).finally(() => {
      if (joining.get(tier)?.run === run) joining.delete(tier)
    })
    joining.set(tier, { roomId: room.roomId, run })
    return run
  }
  // Joins that failed for want of a connection, made together once it is back.
  let joinOnline = false
  window.addEventListener('online', () => {
    if (!joinOnline) return
    joinOnline = false
    offlineSwitch = offlineSwitch.then(() => connectRooms(false)).catch(() => {})
  })
  async function joinTierOnce(tier: Tier, room: { roomId: string; password: string }): Promise<RoomSession | null> {
    try {
      const mod = await loadEngine()
      if (offline || relayMissing(mod)) return null
      const joinedAs = displayName
      const s = await mod.joinRoomSession({
        ...room,
        displayName: joinedAs,
        relayOnly,
        primary: tier === 'personal',
        presenceOnly: tier === 'presence',
        allowHistory: HISTORY_TIERS.includes(tier),
        // Not in a stage view: what rings there rings on somebody's broadcast.
        allowDirect: stageView || logView || tier === 'presence' ? undefined : MEDIA_TIERS.includes(tier) ? 'calls' : 'text',
        linkTo: tier === 'presence' ? undefined : linkTo,
        askFiles: tier === 'nearby',
        ownDevices: tier === 'personal',
        stillWanted: () => !offline,
        events: makeEvents(tier),
      })
      // Rooms went off after this join reached the relays. The snapshot of tiers they left
      // did not hold it, so it leaves here, and takes the relay sockets it reopened with it
      // unless rooms came back on during the leave.
      if (offline) {
        await s.leave()
        if (offline) mod.disconnectAll()
        return null
      }
      if (wanted.get(tier) !== room.roomId || sessions.has(tier)) {
        await s.leave()
        return null
      }
      sessions.set(tier, s)
      if (displayName !== joinedAs) void s.setName(displayName) // renamed on the way
      rosters.set(tier, [])
      if (MEDIA_TIERS.includes(tier) && !stageView && !logView) addGameHandler(s, hearOffer)
      applyHistory() // before any handshake completes, so the first peer is already governed
      if (MEDIA_TIERS.includes(tier)) {
        for (const [ls, meta] of localStreams) await s.addMedia(ls, meta)
      }
      describeScreens()
      renderRoster()
      updateStatus()
      return s
    } catch (e) {
      if ((e as Error).name === 'JoinCancelled') return null // rooms went off on the way
      sys(
        e instanceof CryptoUnsupportedError
          ? tr('P2P unavailable on this browser. Local tools still work.')
          : navigator.onLine
            ? tr('Could not connect ({tier}): {error}', { tier: TIER_LABELS[tier](), error: (e as Error).message })
            : tr('No internet: {tier} connects once it is back.', { tier: TIER_LABELS[tier]() }),
      )
      if (!navigator.onLine) joinOnline = true
      return null
    }
  }

  async function leaveTier(tier: Tier) {
    wanted.delete(tier)
    const s = sessions.get(tier)
    if (!s) return
    const held = (rosters.get(tier) ?? []).map((p) => p.peerId)
    const told = direct?.leaving(tier)
    sessions.delete(tier)
    rosters.delete(tier)
    // A tier that was left has no connections to be in trouble, and a code room is usually
    // replaced by another, so its trouble must not outlive it in the chip.
    for (const [k, v] of [...transports]) if (v.tier === tier) transports.delete(k)
    for (const [k, v] of [...failures]) if (v === tier) failures.delete(k)
    for (const [k, v] of [...lost]) if (v === tier) lost.delete(k)
    if (tier === 'code') setCodeLabel('')
    // Leaving a room emits no peer-leave for the peers it held, and their removed tracks
    // have no signalling path left to arrive on, so media from a peer no other media tier
    // reaches would stay on the stage on its last frame.
    for (const id of held) if (!onMediaTier(id)) dropPeerMedia(id)
    if (MEDIA_TIERS.includes(tier)) dropTierMedia(tier)
    direct?.peopleChanged()
    renderRoster()
    updateStatus()
    await told
    await s.leave()
  }

  /** Put the active code in the address bar as #/join/<code>, so copying the URL out of
   *  the address bar is already an invite: no button, no explanation. replaceState leaves
   *  no history entry and fires no hashchange, so the router never re-dispatches.
   *  Only a hash we own is written: nothing, root, or a #/join/... A #/t/<tool> deep link
   *  and the view-only #/stage/<code> route are left exactly as the visitor typed them,
   *  and since nothing in the app navigates by hash, "own" is decided per write.
   *
   *  The flags ride along from our own state: `p=1` when this device is on the public list,
   *  so copying the address bar propagates that opt-in as a question, and `private` while
   *  the room open is the one a private link named. Declining an inbound p=1 sticks: the
   *  next write drops it. */
  const syncCodeUrl = () => {
    if (stageView || logView) return
    const persistent = !!memberRoom && codeLabel === memberRoom.code
    const h = location.hash
    if (persistent && h === `#/r/${memberRoom!.secret}`) linkedSecret = memberRoom!.secret
    const path = persistent ? (linkedSecret === memberRoom!.secret ? `/r/${linkedSecret}` : '') : codeLabel ? `/join/${codeLabel}${joinQuery(codeLabel)}` : ''
    keepForTab(path)
    if (h && h !== '#' && h !== '#/' && !JOIN_PATH.test(h.replace(/^#/, '')) && !/^#\/r\/[A-Za-z0-9_-]{22}$/.test(h)) return
    const base = `${location.pathname}${location.search}`
    // A persistent room never puts its live code in the address bar (that code opens the live
    // room without its history), and never writes its member link there either: the secret
    // would land in browser history and synced history on a silent restore. The address
    // keeps #/r/<S> only when the room was opened from that very link; 'log-room' restores
    // the room on reload.
    const next = path && !codesHidden() ? `${base}#${path}` : base
    if (`${base}${h}` !== next) history.replaceState(null, '', next)
  }

  /** A room's own path out of the address at once where codes are hidden: joining takes a while, and may
   *  have to wait for rooms to be on. */
  const offAddress = (path: string) => {
    if (!codesHidden() || stageView || logView) return
    keepForTab(path)
    history.replaceState(null, '', `${location.pathname}${location.search}`)
  }

  /** The flags a #/join link to `code` carries from this device's own state. */
  const joinQuery = (code: string) => {
    const q = [presenceWanted ? 'p=1' : '', code === privateCode ? 'private' : ''].filter(Boolean).join('&')
    return q ? `?${q}` : ''
  }
  /** The link that is the invite: it opens urletc already joined to our code room. */
  const inviteLink = (code: string) =>
    memberRoom && code === memberRoom.code
      ? `${location.origin}${location.pathname}#/r/${memberRoom.secret}`
      : `${location.origin}${location.pathname}#/join/${code}${joinQuery(code)}`

  // ---------- recent rooms ----------
  // Every code room this device joined, newest first, so going back to one (the room a
  // friend saved and keeps reopening, say) is one press in Connect rather than a request
  // for the code. Read and written whole on each change, encrypted like everything else.
  interface RecentRoom {
    code: string
    ts: number
    name?: string
  }
  const MAX_RECENT_ROOMS = 12
  const MAX_ROOM_NAME = 40
  async function recentRooms(): Promise<RecentRoom[]> {
    // An unreadable list is an empty one: it must not take the Connect dialog down with it.
    const raw = await getItem<unknown>('recent-rooms').catch(() => undefined)
    if (!Array.isArray(raw)) return []
    const out: RecentRoom[] = []
    for (const r of raw) {
      const code = normalizeJoinCode(String((r as RecentRoom)?.code ?? ''))
      const ts = Number((r as RecentRoom)?.ts)
      if (code.length < 4 || !Number.isFinite(ts) || out.some((x) => x.code === code)) continue
      const name = typeof (r as RecentRoom).name === 'string' ? (r as RecentRoom).name!.trim().slice(0, MAX_ROOM_NAME) : ''
      out.push(name ? { code, ts, name } : { code, ts })
    }
    return out.slice(0, MAX_RECENT_ROOMS)
  }
  // Edits run one at a time. Each one reads, changes and writes the whole list, so two that
  // overlapped (a rename committed by the blur of the click that joins another room) both
  // read the old list and the second write dropped the first.
  let recentEdits: Promise<unknown> = Promise.resolve()
  function editRecentRooms(fn: (list: RecentRoom[]) => RecentRoom[]): Promise<void> {
    const run = recentEdits.then(async () => setItem('recent-rooms', fn(await recentRooms()).slice(0, MAX_RECENT_ROOMS)))
    recentEdits = run.catch(() => {})
    return run
  }
  const rememberRoom = (code: string) =>
    editRecentRooms((list) => {
      const prev = list.find((r) => r.code === code)
      return [{ ...prev, code, ts: Date.now() }, ...list.filter((r) => r.code !== code)]
    })
  /** "5 min ago" style, coarse on purpose: it only has to tell rooms apart. */
  const ago = (ts: number) => {
    const m = Math.round((Date.now() - ts) / 60000)
    if (m < 1) return tr('just now')
    if (m < 60) return tr('{n} min ago', { n: m })
    const h = Math.round(m / 60)
    if (h < 24) return tr('{n} h ago', { n: h })
    const d = Math.round(h / 24)
    return d < 30 ? trp(d, '{n} day ago', '{n} days ago') : new Date(ts).toLocaleDateString(locale())
  }

  /** Switch the code room: null = just leave; a code = leave current + join that one.
   *  The active code is persisted so it survives a reload: same code next visit,
   *  whether it was auto-generated, self-chosen, or one you joined.
   *
   *  Switches run one at a time. A second one issued while the first was still leaving
   *  (a double click, a repeating Enter) found the tier empty and joined its own room;
   *  the first then took that session as its own, so the chip named one room while the
   *  device sat in another, or both stayed joined with the live media joinTier adds. */
  let codeSwitch: Promise<unknown> = Promise.resolve()
  let switching = 0 // how many of them are not done
  // Set as soon as anything asks for a code room, so the boot pass that restores the stored
  // one cannot overtake an invite link whose switch is still on its way.
  let codeAsked = false
  // A mistyped code or an old link opens a room like any other, only empty: said once there has
  // been time to connect.
  const LOOK_MS = 15_000
  /** Rooms where a computer runs urletc, which no roster lists. */
  const withComputer = new Set<string>()
  let looking = 0
  function lookForOthers(code: string): void {
    waitFor()
    window.clearTimeout(looking)
    looking = window.setTimeout(() => {
      if (codeLabel === code && !offline && !withComputer.has(code) && !(rosters.get('code') ?? []).length)
        sys(tr('Nobody is in room {code} yet. Check the code with whoever sent it, or leave this page open for them.', { code: code.toUpperCase() }))
    }, LOOK_MS)
  }
  // The public list, offered to whoever sits alone in a room somebody was to come to: after a while, or
  // once they look for everyone again and again. No more by itself after an answer.
  const ALONE_MS = 180_000
  const AGAIN_MS = 5 * 60_000
  const FOUND_MS = 8_000 // to connect after a press, before it is one that found nobody
  let alonePresses: number[] = []
  let aloneTimer = 0
  let listOffered = false
  const isAlone = () =>
    !!codeLabel &&
    !offline &&
    !presenceWanted &&
    !withComputer.has(codeLabel) &&
    !(rosters.get('code') ?? []).some((p) => p.pubKeyHex !== ownKeyHex && !(rosters.get('personal') ?? []).some((x) => x.pubKeyHex === p.pubKeyHex))
  /** Who sees what is said before the press, and one answer is for both places that ask. */
  const listQuestion = (first: string, over: () => void) => {
    const answer = () => {
      startListDue = false
      void setItem('list-offered', true)
      over()
    }
    const says = relayOnly
      ? tr('On the public list, others who use urletc see your name and can invite you, and you them.')
      : tr('On the public list, others who use urletc see your name and IP address and can invite you, and you them.')
    return [
      el('span', { text: `${first} ${says} ` }),
      button(tr('Go on the list'), () => (answer(), setPresence(true)), 'ghost small', tr('Join the public list, so other users can see you and invite you to connect')),
      button(tr('Not now'), answer, 'ghost small', tr('Stay invisible to other users')),
    ]
  }
  const offerList = () => {
    // Nor while the start screen asks it.
    if (listOffered || !isAlone() || startList.offsetHeight) return
    listOffered = true
    listOffer = el(
      'div',
      { class: 'sys list-offer' },
      listQuestion(tr('Nobody has come yet.'), () => {
        if (listOffer) takeOff(listOffer)
        listOffer = null
      }),
    )
    addCard(listOffer)
  }
  // On the start screen of whoever came by themselves: at once the first time, and else once whoever is in
  // the room had time to connect. Until it is answered, or somebody was here.
  let startListDue = false
  void (async () => {
    if (!p2pReady || stageView || logView || !(await cameAlone())) return
    const answered = await Promise.all(['list-offered', 'presence-invite'].map((k) => getItem(k))).catch(() => [true])
    if (answered.some((x) => (x ?? null) !== null)) return
    window.setTimeout(
      () => {
        startListDue = true
        syncList()
      },
      (await roomBefore) ? FOUND_MS : 0,
    )
  })()
  /** The line that says the public list is on, with how many are there and the way off it. */
  let listLine: { now: HTMLElement; who: HTMLElement; off: HTMLElement; looked: boolean } | null = null
  syncList = () => {
    if (refreshing) return
    // Somebody else, in the room or nearby: not another tab, nor another device of theirs.
    if (mergedPeers().some((x) => x.peer.ready && x.peer.pubKeyHex !== ownKeyHex && (x.tier === 'code' || x.tier === 'nearby'))) startListDue = false
    const asks = startListDue && isAlone() && !memberRoom
    if (asks && !startList.childElementCount)
      startList.append(
        ...listQuestion(tr('Nobody to try it with?'), () => {
          const held = startList.contains(document.activeElement)
          syncList()
          if (held) allTools.focus()
        }),
      )
    startList.classList.toggle('hidden', !asks)
    if (!listLine) return
    const { now, who, off, looked } = listLine
    if (!presenceWanted || offline) {
      listLine = null
      for (const x of [now, who, off]) x.remove()
      return
    }
    const there = (rosters.get('presence') ?? []).filter((p) => p.ready && p.pubKeyHex !== ownKeyHex && !apart.has(p.pubKeyHex))
    const n = new Set(there.map((p) => p.pubKeyHex)).size
    now.textContent = n ? trp(n, '{n} other is on it now.', '{n} others are on it now.') : looked ? tr('No one else has joined it.') : ''
    who.classList.toggle('hidden', !n || (sidebarOpen && !sideHovered))
  }
  const sayListOn = () => {
    if (listLine?.off.isConnected) return
    const line = sys(tr('Public list on: you see who else joined it, and they see you. No messages, files or media cross this list.')).firstElementChild!
    const seeWho = () => {
      groupOpen.presence = true
      setSidebarOpen(true)
      renderRoster()
      peersBox.querySelector<HTMLElement>('.pgroup.presence > summary')?.focus()
    }
    const mine = {
      now: el('span'),
      who: button(tr('See who'), seeWho, 'ghost small'),
      off: button(tr('Leave the list'), () => setPresence(false), 'ghost small', tr('Stay invisible to other users')),
      looked: false,
    }
    listLine = mine
    line.append(el('div', { class: 'list-now' }, [mine.now, mine.who, mine.off]))
    syncList()
    window.setTimeout(() => {
      mine.looked = true
      syncList()
    }, FOUND_MS)
  }
  /** Somebody is to come to this room: its link was copied, or it is theirs. */
  function waitFor(): void {
    window.clearTimeout(aloneTimer)
    const code = codeLabel
    const due = async () => {
      if (codeLabel !== code || (await getItem<boolean>('list-offered').catch(() => true))) return
      if (!document.hidden) return offerList()
      // Asked again then: another tab may have had the answer meanwhile.
      document.addEventListener('visibilitychange', () => void due(), { once: true })
    }
    aloneTimer = window.setTimeout(() => void due(), ALONE_MS)
  }
  const pressedAgain = () => {
    alonePresses = [...alonePresses.filter((at) => Date.now() - at < AGAIN_MS), Date.now()]
    if (alonePresses.length < 2) return
    if (!listOffer) listOffered = false
    window.setTimeout(offerList, FOUND_MS)
  }
  function setCode(code: string | null): Promise<boolean> {
    if (code) codeAsked = true
    switching++
    const run = codeSwitch.then(() => switchCode(code)).finally(() => switching--)
    codeSwitch = run.catch(() => {})
    return run
  }
  async function switchCode(raw: string | null): Promise<boolean> {
    // Normalised here, at the one place every route goes through, so the chip, the address
    // bar and the recent-rooms list always hold the same spelling of a code.
    const code = raw ? normalizeJoinCode(raw) : null
    if (code) noteCode(code)
    // Joins held back (rooms off, or relay only with no relay): the request is refused out
    // loud before anything is left, and kept to be joined once they can be. Joining nothing
    // would otherwise have cleared the stored code and the #/join link.
    if (code && (offline || (relayOnly && relayMissing(await loadEngine())))) {
      pendingCode = code
      if (offline) sys(tr('Rooms are off, so this device did not join {code}. It joins once rooms are back on in Connect.', { code: code.toUpperCase() }))
      return false
    }
    pendingCode = ''
    // Any other code leaves the persistent room, its log and its stored link, so the next
    // load returns to the room used last, as with join-code.
    if (code !== memberRoom?.code) {
      memberRoom = null
      stopLog()
      if (!stageView) await removeItem('log-room').catch(() => {})
    }
    // An invite to the room being left would send its invitee into a room nobody is in.
    void withdrawInvites((pend) => pend.code !== code)
    await leaveTier('code')
    // One typed with no code room open was meant for this person's own devices: joining a
    // code room would hand it to whoever is there, so it is dropped too.
    const stale = outbox.filter((m) => (m.code || code) && m.code !== (code ?? ''))
    for (const m of stale) outbox.splice(outbox.indexOf(m), 1)
    const forRoom = stale.filter((m) => m.code)
    if (forRoom.length)
      sys(
        trp(forRoom.length, 'Dropped {n} queued message typed for {code}.', 'Dropped {n} queued messages typed for {code}.', {
          n: forRoom.length,
          code: forRoom[0].code.toUpperCase(),
        }),
      )
    const outside = stale.length - forRoom.length
    if (outside) sys(trp(outside, 'Dropped {n} queued message typed outside a code room.', 'Dropped {n} queued messages typed outside a code room.'))
    if (code) {
      setCodeLabel(code)
      if (!(await joinTier('code', await codeRoom(code)))) {
        setCodeLabel('')
        // Held back while it was joining, or no internet: kept like a refusal above, and the
        // code stays stored.
        if (offline || relayHeld || joinOnline) {
          pendingCode = code
          updateCodeChip()
          return false
        }
      }
    }
    // A #/stage view (an OBS browser source, often in the same profile) only watches, so
    // it leaves the room this device rejoins and its recent-rooms list as they were.
    // A persistent room is restored from 'log-room' instead: its live code is never stored or
    // listed, since rejoining by that code alone would bring back the room without its log.
    const persistent = !!memberRoom && codeLabel === memberRoom.code
    if (!stageView) await (codeLabel && !persistent ? setItem('join-code', codeLabel) : removeItem('join-code'))
    updateCodeChip()
    syncCodeUrl()
    if (codeLabel && !stageView && !persistent) await rememberRoom(codeLabel).catch(() => {}) // the list is a convenience; the join stands without it
    return !!codeLabel
  }

  /** Open a persistent room from its member secret: read the log first, then join the live
   *  room its derived code names. The secret is checked to be 16 random bytes, so a join
   *  code typed into a #/r/ link is never used as a log secret. */
  async function openMemberRoom(secret: string): Promise<void> {
    if (!p2pReady || logView) return
    // Claimed before the first await, so the boot pass does not mint and join a random code
    // room (and put it in the address bar) while the log loads.
    if (/^[A-Za-z0-9_-]{22}$/.test(secret)) codeAsked = true
    const mod = await import('../p2p/log')
    if (!mod.memberSecret(secret)) {
      sys(tr('That is not a persistent room link: one carries 22 characters after #/r/.'))
      return
    }
    if (memberRoom?.secret === secret && roomLog) return
    const [code, tag] = await Promise.all([mod.liveCodeFor(secret), mod.tagFor(secret)])
    // Kept even with rooms off, so turning them on opens this room and its log instead of
    // minting a random code room and dropping the stored link.
    memberRoom = { secret, code, tag }
    void setItem('log-room', secret).catch(() => {})
    if (offline) {
      sys(tr('Rooms are off, so this persistent room opens when they are turned back on in Connect.'))
      return
    }
    const logOpen = await startLog({ kind: 'member', secret })
    if (memberRoom?.secret !== secret) return
    if (await setCode(code))
      sys(
        logOpen && logSaving
          ? tr('Persistent room open. Messages sent here are saved for anyone with its link.')
          : tr('Joined this persistent room live, but its history could not be opened, so messages sent here are not being saved.'),
      )
  }

  /** Make a new persistent room with a fresh 16-byte secret and move this device into it.
   *  The devices present get the member link over the authenticated chat, as a message they
   *  have to press Join on. */
  async function makePersistent(): Promise<void> {
    const mod = await import('../p2p/log')
    const secret = mod.newMemberSecret()
    const text = tr('This room is now persistent, with its history saved. Join it here: {link}', { link: mod.memberLink(secret) })
    const id = crypto.randomUUID()
    const sent = new Set<string>()
    for (const tier of ['code', 'personal'] as Tier[]) {
      const sess = sessions.get(tier)
      if (sess) for (const k of await sess.sendChat(text, sent, id)) sent.add(k)
    }
    const told = sent.size
    await openMemberRoom(secret)
    if (told)
      sys(
        trp(
          told,
          'Sent the member link to {n} device in the old room. They join when they press Join.',
          'Sent the member link to {n} devices in the old room. They join when they press Join.',
        ),
      )
  }

  // ---------- visible to reachable: invites on the presence tier ----------
  /** Ask a presence peer to join our code room. We join nothing new (a code room is
   *  already open) and send them nothing but the code, over the invite channel. */
  async function invitePeer(p: RosterPeer): Promise<void> {
    const presence = sessions.get('presence')
    if (!presence) return
    if (memberRoom && codeLabel === memberRoom.code) {
      toast(tr('A persistent room is shared by its member link, from Connect, not by invite.'))
      return
    }
    const who = peerLabel(p, 'presence')
    if (!codeLabel && !(await setCode(generateJoinCode()))) {
      toast(tr('Could not open a room to invite them to'))
      return
    }
    const code = codeLabel
    if (!(await presence.sendInvite(p.peerId, code))) {
      toast(tr('Could not reach {who}', { who }))
      return
    }
    const timer = window.setTimeout(() => {
      if (!pendingInvites.delete(p.pubKeyHex)) return
      // The code already reached them, so the invite is withdrawn, or their Connect card
      // would stay live and walk them into this room whenever they pressed it.
      void sessions.get('presence')?.withdrawInvite(p.peerId)
      renderRoster()
      sys(tr('{who} did not answer your invite, so it was withdrawn.', { who }))
    }, INVITE_TIMEOUT)
    pendingInvites.set(p.pubKeyHex, { peerId: p.peerId, code, timer })
    renderRoster()
    sys(tr('Invited {who} to code {code}. Waiting for them to accept.', { who, code: code.toUpperCase() }))
  }

  /** Withdraw an invite: their prompt disappears and we stay where we are. */
  async function cancelInvite(p: RosterPeer): Promise<void> {
    const pend = pendingInvites.get(p.pubKeyHex)
    if (!pend) return
    window.clearTimeout(pend.timer)
    pendingInvites.delete(p.pubKeyHex)
    renderRoster()
    await sessions.get('presence')?.withdrawInvite(pend.peerId)
    toast(tr('Invite cancelled'))
  }

  /** An invite lands when the peer turns up in a tier that actually carries traffic, so
   *  "accepted" is read off the roster rather than trusted from a message saying so. */
  function settleInvites(): void {
    if (!pendingInvites.size) return
    let changed = false
    for (const [key, pend] of pendingInvites) {
      const hit = mergedPeers().find((x) => x.peer.pubKeyHex === key && x.peer.ready && BROADCAST_TIERS.includes(x.tier))
      if (!hit) continue
      window.clearTimeout(pend.timer)
      pendingInvites.delete(key)
      changed = true
      sys(tr('device {id} accepted. You can message each other now.', { id: hit.peer.deviceId.slice(0, 6) }))
    }
    if (changed) renderRoster()
  }

  /** Take an inbound invite prompt off screen. */
  function dismissInvite(peerId: string): void {
    const card = inboundInvites.get(peerId)
    inboundInvites.delete(peerId)
    card?.closest('.feed-item')?.remove()
  }

  /**
   * Render an inbound invite. It NEVER joins on its own. An invite is a request, and any
   * peer who can see the public list can send one, so acting on it without a click would
   * let a stranger move this device into a room they control (and `code` is a media tier).
   * The prompt names them by key fingerprint, which they cannot spoof, and demotes the
   * name they claim.
   */
  function showInvite(sig: InviteSignal): void {
    dismissInvite(sig.peerId)
    if (inboundInvites.size >= MAX_INBOUND_INVITES) return
    const who = tr('device {id}', { id: sig.deviceId.slice(0, 6) })
    addCode(sig.code)
    const card = el('div', { class: 'sys' })
    const join = button(
      tr('Connect to {code}', { code: sig.code.toUpperCase() }),
      () => {
        dismissInvite(sig.peerId)
        // joinTier republishes every live source into a code room. That suits a code you
        // chose, but this room belongs to a stranger from the public list, so live sources
        // stop before the switch instead of following it.
        if (stopAllMine()) sys(tr('Stopped sharing before joining their room.'))
        void setCode(sig.code).then((ok) => {
          if (ok) sys(tr('Joined {code}. You and {who} can message each other now.', { code: sig.code.toUpperCase(), who }))
        })
      },
      'ghost small',
      tr('Join their room, leaving any code room you are in. Anything you are sharing stops first; camera, mic and screen stay off until you start them'),
    )
    const no = button(
      tr('Ignore'),
      () => {
        dismissInvite(sig.peerId)
        void sessions.get('presence')?.declineInvite(sig.peerId)
      },
      'ghost small',
      tr('Refuse this invite and tell them so'),
    )
    card.append(el('span', { text: tr('{who}, calling itself "{name}", wants to connect.', { who, name: sig.name.slice(0, 24) }) + ' ' }), join, no)
    inboundInvites.set(sig.peerId, card)
    addCard(card, () => inboundInvites.delete(sig.peerId))
    announce(tr('{who} wants to connect.', { who }))
  }

  /** Drop a peer locally: the row goes, their media is torn down through the same path
   *  the stage uses (so the row's mute/volume controls stay consistent),
   *  and anything they send from now on is ignored. */
  /** End invites this device sent without an answer, retracting each from its invitee. */
  function withdrawInvites(which: (pend: { peerId: string; code: string }) => boolean): Promise<unknown> {
    const done: Promise<unknown>[] = []
    for (const [key, pend] of [...pendingInvites]) {
      if (!which(pend)) continue
      window.clearTimeout(pend.timer)
      pendingInvites.delete(key)
      done.push(sessions.get('presence')?.withdrawInvite(pend.peerId) ?? Promise.resolve())
    }
    return Promise.allSettled(done)
  }

  /** Find everyone again: every room is left and joined anew, over fresh relay sockets and
   *  peer connections. A device is announced to a room when it joins, so a peer whose
   *  announcement was lost (a relay that dropped it, a connection that died half-way) stays
   *  out of the list until one side rejoins; this is that rejoin without reloading the page.
   *  Queued with the rooms on/off switch, so the two never interleave. */
  let refreshing = false
  function refreshRooms(): Promise<void> {
    const run = offlineSwitch.then(async () => {
      if (refreshing || logView || stageView) return
      if (offline) {
        toast(tr('Rooms are off. Turn them on first.'))
        return
      }
      refreshing = true
      refreshBtn.classList.add('busy')
      refreshBtn.setAttribute('aria-busy', 'true')
      try {
        await codeSwitch
        // leaveTier('code') clears the label; held so connectRooms joins the same room again.
        if (codeLabel) pendingCode = codeLabel
        for (const tier of [...sessions.keys()]) await leaveTier(tier)
        engine?.disconnectAll()
        engine?.reconnect()
        sys(tr('Looking for everyone again...'))
        await connectRooms(false)
      } finally {
        refreshing = false
        refreshBtn.classList.remove('busy')
        refreshBtn.removeAttribute('aria-busy')
        renderRoster()
        updateStatus()
      }
    })
    offlineSwitch = run.catch(() => {})
    return run
  }

  // ---------- this device's name ----------
  // Shown in the roster as well as in Connect: the sidebar is where you look at who you
  // are among, so it is where you change how you appear. Every field stays in sync.
  const nameFields = new Set<HTMLInputElement>()
  const setDisplayName = (raw: string): void => {
    const v = raw.trim().slice(0, 32)
    if (!v || v === displayName) {
      for (const f of nameFields) f.value = displayName
      return
    }
    displayName = v
    void setItem('display-name', v)
    relabelTiles()
    for (const s of sessions.values()) void s.setName(v)
    for (const f of [...nameFields]) {
      if (f.isConnected || startWho.contains(f)) f.value = v
      else nameFields.delete(f) // the Connect modal re-renders, so its old field goes stale
    }
    toast(tr('You now appear as "{name}"', { name: v }))
  }
  const nameField = (cls = 'full'): HTMLInputElement => {
    const f = el('input', {
      type: 'text',
      class: cls,
      value: displayName,
      maxlength: '32',
      placeholder: tr('Device name'),
      title: tr('The name other devices see'),
      'aria-label': tr('This device name'),
    }) as HTMLInputElement
    f.addEventListener('change', () => setDisplayName(f.value))
    nameFields.add(f)
    return f
  }

  /** The room's code, to be changed where it shows: another one typed over it becomes the room with
   *  `use`, on Enter, a button, or `left`: the person went on elsewhere in the page. The change and blur
   *  events would join half a code: they also come when the window is left to read the rest of it, when
   *  the field goes off the page, and when something else takes the focus. */
  const codeField = (cls: string, joined: (code: string, was: string) => void, left: () => void): { field: HTMLInputElement; use: () => Promise<boolean> } => {
    let going = false
    const f = el('input', {
      type: 'text',
      class: cls,
      value: codeLabel.toUpperCase(),
      maxlength: '20',
      spellcheck: 'false',
      autocomplete: 'off',
      autocapitalize: 'characters',
      enterkeyhint: 'go',
      'aria-label': tr('Your join code'),
    }) as HTMLInputElement
    /** Whether it is the code of the room now. */
    const use = async () => {
      const code = normalizeJoinCode(f.value)
      const was = going ? codeLabel : ''
      going = false
      if (f.readOnly) return false
      if (code === codeLabel) return true
      if (code.length < 4) {
        toast(tr('Use at least 4 letters or digits'))
        f.value = codeLabel.toUpperCase()
        return false
      }
      f.readOnly = true // the old room is left before there is a new one, and the field stays meanwhile
      const moved = await setCode(code).finally(() => (f.readOnly = false))
      f.value = codeLabel.toUpperCase()
      if (moved) joined(code, was)
      return moved
    }
    const within = (x: unknown) => x instanceof Node && (f.closest('label') ?? f).contains(x)
    const go = () => {
      stop()
      if (!f.isConnected || f.readOnly) return
      if (!normalizeJoinCode(f.value)) f.value = codeLabel.toUpperCase()
      going = true
      left()
    }
    // Text selected by dragging past the edge of the field ends in a click outside it, with the field in use.
    const press = (e: Event) => e.isTrusted && !within(e.target) && document.activeElement !== f && go()
    const tab = (e: KeyboardEvent) => e.key === 'Tab' && within(e.target) && setTimeout(() => !within(document.activeElement) && go())
    const stop = () => {
      document.removeEventListener('click', press, true)
      document.removeEventListener('keydown', tab, true)
    }
    f.addEventListener('focus', () => {
      document.addEventListener('click', press, true)
      document.addEventListener('keydown', tab, true)
    })
    return { field: f, use }
  }
  /** Adds the way back to the line about a room joined by leaving the field: its code can be half typed. */
  let back: HTMLElement | null = null
  const wayBack = (item: HTMLElement, was: string) => {
    back?.remove() // one at a time, for the last change
    back = null
    if (!was) return
    back = button(
      tr('Back to {code}', { code: was.toUpperCase() }),
      () => {
        back?.remove()
        void setCode(was).then((ok) => ok && saidJoined(was))
      },
      'ghost small',
    )
    item.firstElementChild?.append(' ', back)
  }
  const saidJoined = (code: string, was = '') => {
    wayBack(sys(tr('Joined room {code}. Whoever is in it shows up here in a few seconds.', { code: code.toUpperCase() })), was)
    lookForOthers(code)
  }
  const { field: startCode, use: useStartCode } = codeField('caps veil', saidJoined, () => void joinTyped())
  let joinTyped = async () => {}
  /** Join with a code: typed where this room's own stands. */
  const askCode = () => {
    if (!startCode.offsetParent) return void openConnect(toolsBtn)
    startCode.value = ''
    startCode.placeholder = tr('Their code')
    startCode.focus()
  }
  {
    // As wide as what is in them, for the engine that cannot do it in CSS (field-sizing).
    const fit = (f: HTMLInputElement) => (f.size = Math.max(6, f.value.length))
    const name = nameField('')
    const chip = (label: string, f: HTMLInputElement) => {
      fit(f)
      f.addEventListener('input', () => fit(f))
      return el('label', { class: 'start-field', title: tr('Type over it to change it') }, [el('span', { text: label }), f, icon(Pencil, 'xs')])
    }
    const room = chip(tr('room'), startCode)
    // Something else than the room's code stands in it: it stays until it is used or taken out.
    const typed = (on: boolean) => room.classList.toggle('typed', on)
    const syncRoom = () => {
      if (startCode.readOnly) return
      const code = toolCode() // none in a persistent room, whose code is never shown
      room.classList.toggle('hidden', !code)
      if (!code || startCode === document.activeElement || room.classList.contains('typed')) return
      startCode.value = code.toUpperCase()
      fit(startCode)
    }
    joinTyped = async () => {
      const done = useStartCode()
      typed(false)
      await done
      fit(startCode)
    }
    startCode.addEventListener('input', () => typed(!['', codeLabel].includes(normalizeJoinCode(startCode.value))))
    startCode.addEventListener('keydown', (e) => void (e.key === 'Enter' && joinTyped()))
    // Opened to be typed in and left as it was.
    startCode.addEventListener('blur', () => setTimeout(syncRoom))
    room.append(button(tr('Join'), () => void joinTyped(), 'small', tr('Join with a code')))
    name.addEventListener('change', () => fit(name))
    roomSubs.add(syncRoom)
    syncRoom()
    startWho.append(chip(tr('name'), name), room)
  }

  /** The public list switch for Connect, beside the other ways to reach people. Connect
   *  leaves it out while rooms are off, when the switch alone is shown. */
  const presenceBlock = (): HTMLElement[] => {
    const chk = el('input', { type: 'checkbox', class: 'presence-chk' }) as HTMLInputElement
    chk.checked = presenceWanted
    chk.addEventListener('change', () => setPresence(chk.checked))
    return [
      el('div', { class: 'group-label', text: tr('Public list') }),
      el('label', { class: 'row small' }, [
        chk,
        el('span', {
          text: tr('Public list. Be seen by anyone else who joined it, and see them. Presence only: no messages, files or media travel over it.'),
        }),
      ]),
    ]
  }

  /** Shows and hides `text` as a QR code in `box`: a phone's camera opens the link with nothing
   *  typed or sent. Behind a button, since a code on a shared screen can be read by whoever is
   *  watching. */
  const qrButton = (text: string, label: string, box: () => HTMLElement) => {
    const b = button(
      [icon(QrCode), tr('QR code')],
      () => {
        const open = box().childElementCount > 0
        b.setAttribute('aria-expanded', String(!open))
        if (open) return box().replaceChildren()
        void import('./qr').then(({ qrImage }) => {
          const img = qrImage(text, label)
          box().replaceChildren(...(img ? [img, el('div', { class: 'muted small', text: tr("Point the other device's camera at it.") })] : []))
          box().scrollIntoView({ block: 'nearest' })
        })
      },
      'ghost',
      label,
    )
    b.setAttribute('aria-expanded', 'false')
    return b
  }

  window.addEventListener('wt:computers', (e) => {
    withComputer.add((e as CustomEvent<{ code: string }>).detail.code)
    meetComputer()
  })
  void removeItem('open-computers').catch(() => {}) // of versions up to 2026-12-31, which went on warning of computers long gone
  /** Tells `say` which computers in `code`'s room are open now to anyone holding the code, their terminal
   *  or their mouse and keyboard (no password, no question), and '' once none is, until the returned stop.
   *  The link that invites to a call is that code, so it is said where it is copied. Looking joins one
   *  more room, which only a browser that has met such a computer does. */
  const openComputers = (code: string, say: (text: string) => void): (() => void) => {
    let over = false
    let stop = () => {}
    if (computerMet && !offline)
      void import('../term/shells').then(
        ({ watchShells }) => {
          if (over) return
          stop = watchShells(code, relayOnly, (list) => {
            const names = list.filter((a) => (a.shell || a.control) && !a.pw && !a.ask).map((a) => a.name)
            say(
              names.length
                ? tr('This link also lets people into {names} through urletc. To invite people, use a new code, or make urletc there ask first or require a password.', {
                    names: new Intl.ListFormat(locale(), { type: 'conjunction' }).format(names),
                  })
                : '',
            )
          })
        },
        () => {},
      )
    return () => {
      over = true
      stop()
    }
  }

  // ---------- connect modal ----------
  async function openConnect(returnTo?: HTMLElement) {
    // The public list switch here and the one in Settings write the same key and send the
    // same event; this one follows the event while the dialog is open.
    const { box: content, close } = openModal(tr('Connect'), {
      cls: 'modal stack',
      returnTo,
      onClose: () => {
        window.removeEventListener('wt:presence', onPresence)
        looked.stop()
      },
    })
    // The dialog is drawn again at each change in it, and looks on in the same room.
    const looked = { code: '', stop: () => {} }
    const openLine = el('div', { class: 'small warn-line', role: 'status' })
    const lookIn = (code: string) => {
      if (looked.code === code) return
      looked.stop()
      openLine.textContent = ''
      Object.assign(looked, { code, stop: code ? openComputers(code, (text) => (openLine.textContent = text)) : () => {} })
    }
    const onPresence = (e: Event) => {
      const chk = content.querySelector<HTMLInputElement>('input.presence-chk')
      if (chk) chk.checked = !!(e as CustomEvent).detail
    }
    window.addEventListener('wt:presence', onPresence)

    const render = async () => {
      lookIn(offline ? '' : codeLabel)
      // The only Close used to be the last control, after a long scroll on a phone.
      content.replaceChildren(
        el('div', { class: 'row modal-head' }, [el('h4', { text: tr('Connect') }), el('span', { class: 'spacer' }), button(icon(X), close, 'icon sm', tr('Close'))]),
      )

      // Rooms off: for using the tools alone, with no way for anyone to reach this device. It
      // comes first only while it is on, when it is the one thing here that matters.
      const offSwitch = () => {
        const offChk = el('input', { type: 'checkbox', class: 'offline-chk' }) as HTMLInputElement
        offChk.checked = offline
        offChk.addEventListener('change', () => void setOffline(offChk.checked).then(render))
        return el('label', { class: 'row small' }, [
          offChk,
          el('span', {
            text: tr(
              'Go offline: stay unreachable and use the tools alone. Nothing connects to your devices, nearby, the public list or a code room, and no relay or discovery server is contacted, until you switch this back.',
            ),
          }),
        ])
      }
      if (p2pReady && offline) {
        content.append(offSwitch(), el('div', { class: 'row' }, [el('span', { class: 'spacer' }), button(tr('Close'), close, 'ghost')]))
        if (!content.contains(document.activeElement)) content.querySelector<HTMLElement>('.offline-chk')?.focus()
        return
      }

      // A read link reads one room's history and joins nothing; joining starts from a member
      // link or a code in a normal tab.
      if (logView) {
        content.append(
          el('div', {
            class: 'muted small',
            text: tr('This tab is a read-only link to one room. It joins no room and connects to no device. To post, open the member link instead.'),
          }),
          roomTextRow(close),
          el('div', { class: 'row' }, [el('span', { class: 'spacer' }), button(tr('Close'), close, 'ghost')]),
        )
        return
      }

      // Code is the fast path to reach anyone. Joining someone comes first, sharing yours
      // follows. All routes go through setCode(), so either side's code becomes the room
      // for both.
      content.append(
        el('div', { class: 'group-label', text: tr('Join someone with their code') }),
        el('div', {
          class: 'muted small',
          text: tr('Ask them for the code at the top of their page, or send them yours below. Typing it in the message box joins it too.'),
        }),
      )
      const codeInput = el('input', {
        type: 'text',
        class: 'full mono-input veil',
        placeholder: tr('Code from the other device, e.g. X3172B7B'),
        maxlength: '20',
        'aria-label': tr('Join code'),
      }) as HTMLInputElement
      const use = async () => {
        const code = normalizeJoinCode(codeInput.value)
        if (code.length < 4) {
          toast(tr('Use at least 4 letters or digits'))
          return
        }
        if (!(await setCode(code))) return void render()
        close()
        saidJoined(code)
      }
      codeInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void use()
      })
      content.append(el('div', { class: 'row' }, [codeInput, button(tr('Join'), () => void use(), 'primary', tr('Connect with whoever uses this code; it becomes your code too'))]))

      content.append(el('div', { class: 'group-label', text: codeLabel ? tr('Or have them join you') : tr('Or create a code to share') }))
      if (inPersistentRoom()) {
        // The live code is derived from the member secret and opens the live room without
        // its history, so it is never shown or handed out: the member link is the invite.
        content.append(
          el('div', { class: 'muted small', text: tr('They join with the member link below, which also carries the history.') }),
          el('div', { class: 'row' }, [
            button(tr('Copy member link'), () => void copyText(inviteLink(codeLabel)), 'ghost', tr('Anyone with it can read the whole history and post')),
            button(
              tr('Leave persistent room'),
              () => {
                void setCode(null).then(render)
              },
              'ghost',
              tr('Leave this room. Its history stays on the relays for anyone with its links'),
            ),
          ]),
        )
      } else if (codeLabel) {
        // The invite link spares the other person any typing: it opens urletc
        // already joined to this room (#/join/<code>, see the router).
        const invite = inviteLink(codeLabel)
        const inviteQr = el('div', { class: 'qr-box' })
        const { field: mine, use: useMine } = codeField(
          'code-big veil',
          (code, was) => {
            wayBack(sys(tr('Your join code is now {code}.', { code: code.toUpperCase() })), was)
            void render()
          },
          () => void useMine(),
        )
        mine.addEventListener('keydown', (e) => void (e.key === 'Enter' && useMine()))
        mine.setAttribute('aria-describedby', 'code-edit-hint')
        content.append(
          mine,
          el('div', { class: 'muted small', id: 'code-edit-hint', text: tr('Type your own code over it and press Enter.') }),
          el('div', { class: 'row' }, [
            button(tr('Copy code'), () => (waitFor(), void codeSwitch.then(() => copyText(codeLabel))), 'ghost', tr('Send it over any channel, then they type it on their device')),
            button(
              tr('Copy invite link'),
              () => (waitFor(), void codeSwitch.then(() => copyText(inviteLink(codeLabel)))),
              'primary',
              tr('Zero typing for them: the link opens urletc already joined to your room'),
            ),
            qrButton(invite, tr('Invite link as a QR code'), () => inviteQr),
            button(
              tr('New random code'),
              async () => {
                const code = generateJoinCode()
                if (await setCode(code)) sys(tr('New join code: {code}.', { code: code.toUpperCase() }))
                void render()
              },
              'ghost',
              tr('Generate a fresh code (the old one stops working)'),
            ),
            button(
              tr('Leave room'),
              () => {
                const left = codeLabel.toUpperCase()
                void setCode(null).then(() => {
                  if (!codeLabel) sys(tr('You left room {code}.', { code: left }))
                  return render()
                })
              },
              'ghost',
              tr('Leave this room. Nobody reaches you by code until you join or create another'),
            ),
          ]),
          inviteQr,
          openLine,
        )
      } else {
        content.append(
          el('div', { class: 'row' }, [
            button(
              tr('Create a code'),
              async () => {
                const code = generateJoinCode()
                if (await setCode(code)) sys(tr('New join code: {code}.', { code: code.toUpperCase() }))
                void render()
              },
              'ghost',
              tr('Generate a random join code to share'),
            ),
          ]),
        )
      }

      // Personal pairs your own devices for good (cross-network). Auto-share lives
      // here because it only ever targets these paired devices.
      content.append(el('div', { class: 'group-label', text: tr('My devices (pair once)') }))
      try {
        const link = pairLink(await ensurePersonalSecret())
        const pairQr = el('div', { class: 'qr-box' })
        const field = el('input', { type: 'text', class: 'full veil', value: link, readonly: '', 'aria-label': tr('Pairing link') }) as HTMLInputElement
        const autoChk = el('input', { type: 'checkbox' }) as HTMLInputElement
        autoChk.checked = autoShare
        autoChk.addEventListener('change', () => {
          autoShare = autoChk.checked
          void setItem('auto-share', autoShare)
        })
        content.append(
          el('div', {
            class: 'muted small',
            text: tr('Open this link on your other device, or point its camera at the QR code. From then on the two connect by themselves, on any network.'),
          }),
          field,
          el('div', { class: 'row' }, [
            button(tr('Copy link'), () => void copyText(link), 'ghost', tr('Copy the pairing link')),
            qrButton(link, tr('Pairing link as a QR code'), () => pairQr),
            button(
              tr('Reset link'),
              async () => {
                if (!confirm(tr('Reset the pairing link? Devices paired with the old link disconnect until you pair them with the new one.'))) return
                const secret = await resetPersonalSecret()
                await leaveTier('personal')
                await joinTier('personal', await personalRoom(secret))
                toast(tr('New pairing link ready'))
                void render()
              },
              'ghost',
              tr('Rotate the secret; old links stop working'),
            ),
          ]),
          pairQr,
          el('label', { class: 'row small' }, [autoChk, el('span', { text: tr('Auto-share my clipboard with these paired devices') })]),
        )
      } catch {
        content.append(el('div', { class: 'muted small', text: tr('Pairing needs a newer browser (crypto).') }))
      }

      // Rooms this device was in before. Joining one switches the code room, the same as
      // typing its code; the others in it see you arrive as usual.
      const rooms = await recentRooms()
      if (rooms.length) {
        content.append(el('div', { class: 'group-label', text: tr('Rooms you were in') }))
        rooms.forEach((r) => addCode(r.code))
        const list = el('div', { class: 'recent-rooms stack' })
        for (const r of rooms) {
          const CODE = r.code.toUpperCase()
          const here = r.code === codeLabel
          const nameIn = el('input', {
            type: 'text',
            class: 'room-name',
            placeholder: tr('Name'),
            maxlength: String(MAX_ROOM_NAME),
            'aria-label': tr('Name for room {code}', { code: CODE }),
          }) as HTMLInputElement
          nameIn.value = r.name ?? ''
          nameIn.addEventListener('change', () => {
            const name = nameIn.value.trim().slice(0, MAX_ROOM_NAME)
            void editRecentRooms((all) => all.map((x) => (x.code === r.code ? (name ? { ...x, name } : { code: x.code, ts: x.ts }) : x)))
          })
          const join = async () => {
            if (await setCode(r.code)) {
              const roomName = nameIn.value.trim() ? tr('{name} ({code})', { name: nameIn.value.trim(), code: CODE }) : CODE
              sys(tr('Back in room {room}.', { room: roomName }))
            }
            void render()
          }
          list.append(
            el('div', { class: `recent-room${here ? ' current' : ''}`, 'data-code': r.code }, [
              el('span', { class: 'room-code', text: CODE }),
              nameIn,
              el('span', { class: 'muted small room-when', text: here ? tr('You are here') : ago(r.ts) }),
              ...(here ? [] : [button(tr('Join'), () => void join(), 'ghost small', tr('Join room {code}', { code: CODE }))]),
              button(icon(LinkIcon), () => void copyText(inviteLink(r.code)), 'icon sm', tr('Copy the invite link for room {code}', { code: CODE })),
              button(
                icon(Trash),
                () => {
                  void editRecentRooms((all) => all.filter((x) => x.code !== r.code)).then(render)
                },
                'icon sm',
                tr('Forget room {code}', { code: CODE }),
              ),
            ]),
          )
        }
        content.append(list)
      }

      // "This device" is the name peers see. Renames propagate live to connected peers.
      // The same field is in the roster, so both are built by nameField().
      content.append(el('div', { class: 'group-label', text: tr('This device') }), nameField())
      const namesChk = el('input', { type: 'checkbox', class: 'side-names-chk' }) as HTMLInputElement
      namesChk.checked = namesOn
      namesChk.addEventListener('change', () => {
        namesOn = namesChk.checked
        void setItem('side-names', namesOn)
        showNames()
      })
      content.append(el('label', { class: 'row small' }, [namesChk, el('span', { text: tr('Name who is connected beside the page while Devices & people is closed') })]))

      // Nearby is automatic; just report state.
      const nearbyText =
        nearbyState === 'on'
          ? tr('On: anyone on this network running urletc appears under "Nearby". They stay untrusted until you verify them.')
          : nearbyState === 'searching'
            ? tr('Checking this network...')
            : nearbyState === 'off'
              ? tr('Off. Turn on Nearby discovery in Settings to find devices on this network.')
              : tr('Unavailable on this network (WebRTC/UDP blocked).')
      content.append(el('div', { class: 'group-label', text: tr('Nearby (automatic)') }), el('div', { class: 'muted small', text: nearbyText }), ...presenceBlock())

      // A persistent room keeps its history on relays for anyone holding its link. Made here,
      // never from a code: the secret is 16 fresh random bytes (makePersistent).
      content.append(el('div', { class: 'group-label', text: tr('Persistent room') }))
      const warnings = el(
        'ul',
        { class: 'log-warnings small' },
        LOG_WARNINGS.map((t) => el('li', { text: t })),
      )
      const linkRow = (label: string, url: string) => {
        const field = el('input', {
          type: 'text',
          class: 'log-link-input full veil',
          readonly: 'readonly',
          value: url,
          'aria-label': label,
          spellcheck: 'false',
        }) as HTMLInputElement
        return el('div', { class: 'log-link stack' }, [
          el('div', { class: 'small', text: label }),
          el('div', { class: 'row' }, [field, button(tr('Copy'), () => void copyText(url), 'ghost', tr('Copy the {label}', { label: label.toLowerCase() }))]),
        ])
      }
      if (inPersistentRoom() && memberRoom) {
        const mod = await import('../p2p/log')
        const room = roomLog?.room
        content.append(
          el('div', {
            class: 'muted small',
            text: logSaving
              ? tr('This room keeps its history. Whoever opens one of these links reads it, with nobody online and nobody asked.')
              : tr("This room's history could not be opened, so nothing sent now is saved. Opening the member link again retries."),
          }),
          linkRow(tr('Member link (read and post)'), mod.memberLink(memberRoom.secret)),
          ...(room ? [linkRow(tr('Read link (read only)'), mod.readLink(room))] : []),
          warnings,
          ...(room ? [roomTextRow(close)] : []),
        )
      } else {
        content.append(
          el('div', {
            class: 'muted small',
            text: tr(
              "Save this room's messages so anyone with its link can read them later, with nobody online. You get a new link; the devices here are sent it and join if they choose.",
            ),
          }),
          warnings,
          el('div', { class: 'row' }, [
            button(
              tr('Make this room persistent'),
              async () => {
                await makePersistent()
                void render()
              },
              'ghost log-make',
              tr('Create a persistent room with a new random link and move this device into it'),
            ),
          ]),
        )
      }

      // Sending and receiving are two checkboxes, not one, and the one that can leak is
      // the one that starts off.
      content.append(el('div', { class: 'group-label', text: tr('Earlier messages') }))
      const chk = (on: boolean) => {
        const c = el('input', { type: 'checkbox' }) as HTMLInputElement
        c.checked = on
        return c
      }
      const devChk = chk(shareToDevices)
      const codeChk = chk(shareToCode)
      const askChk = chk(askOnJoin)
      devChk.addEventListener('change', () => {
        shareToDevices = devChk.checked
        void setItem('history-share-devices', shareToDevices)
        applyHistory()
      })
      codeChk.addEventListener('change', () => {
        shareToCode = codeChk.checked
        void setItem('history-share-code', shareToCode)
        applyHistory()
      })
      askChk.addEventListener('change', () => {
        askOnJoin = askChk.checked
        void setItem('history-ask', askOnJoin)
        applyHistory()
      })
      const oldest = transcript.length ? new Date(transcript[0].ts).toLocaleDateString(locale()) : ''
      content.append(
        el('div', {
          class: 'muted small',
          text: transcript.length
            ? tr('{n} kept on this device, encrypted, back to {oldest}. Capped at {max} messages and 30 days; file names are kept, file contents never are.', {
                n: transcript.length,
                oldest,
                max: HISTORY_MAX,
              })
            : tr('Nothing stored yet. Messages are kept on this device, encrypted, capped at {max} and 30 days; file names are kept, file contents never are.', {
                max: HISTORY_MAX,
              }),
        }),
        el('label', { class: 'row small' }, [devChk, el('span', { text: tr('Send them to my own paired devices when they join') })]),
        el('label', { class: 'row small' }, [codeChk, el('span', { text: tr('Send them to people who join by code') })]),
        el('div', {
          class: 'muted small',
          text: tr('Off by default: anyone holding the code, including whoever it was forwarded to, would receive everything said in the room before they arrived.'),
        }),
        el('label', { class: 'row small' }, [askChk, el('span', { text: tr('Ask for earlier messages when I join a room') })]),
        el('div', { class: 'row' }, [
          button(
            tr('Show what is stored'),
            () => {
              if (!transcript.length) {
                toast(tr('Nothing stored'))
                return
              }
              close()
              if (!storedCards()) toast(tr("They are in the AI chat's card."))
            },
            'ghost',
            tr('Open the stored messages in the feed'),
          ),
          button(
            tr('Delete stored history'),
            () => {
              if (!transcript.length) {
                toast(tr('Nothing stored'))
                return
              }
              if (
                !confirm(
                  trp(
                    transcript.length,
                    'Delete {n} stored message from this device? They stop being replayed to anyone.',
                    'Delete {n} stored messages from this device? They stop being replayed to anyone.',
                  ),
                )
              )
                return
              void forgetHistory().then(() => {
                toast(tr('Stored history deleted'))
                void render()
              })
            },
            'ghost',
            tr('Erase the stored messages on this device'),
          ),
        ]),
      )

      // Pre-call gear check: one click into the Device Check tool.
      content.append(el('div', { class: 'group-label', text: tr('Before a call') }), el('div', { class: 'row' }, [testGear(close)]))

      if (p2pReady) content.append(el('div', { class: 'group-label', text: tr('Go offline') }), offSwitch())

      content.append(el('div', { class: 'row' }, [el('span', { class: 'spacer' }), button(tr('Close'), close, 'ghost')]))
      // A re-render replaces the element that had focus, and focus falls to the body, where
      // a screen reader loses its place. Bring it back to the room list, the part a re-render
      // is usually about.
      if (!content.contains(document.activeElement)) content.querySelector<HTMLElement>('.recent-rooms button, input, button')?.focus()
    }
    await render()
    content.querySelector<HTMLElement>('input, button, select, textarea')?.focus()
  }

  // ---------- topbar + sidebar ----------
  // Unpinned, the bar leaves a strip of itself at the top edge and comes back when pointed at, tapped
  // or reached with the keyboard (tokens.css, .bar-folds).
  let barFolds = (await getItem<boolean>('bar-folds')) ?? false
  const barPin = button(icon(Pin), () => setBarFolds(!barFolds), 'icon bar-pin')
  function setBarFolds(folds: boolean, byHand = true): void {
    barFolds = folds
    document.documentElement.classList.toggle('bar-folds', folds)
    barPin.setAttribute('aria-pressed', String(!folds))
    barPin.title = folds ? tr('Keep this bar in place') : tr('Unpin this bar: it folds away and shows when you point at the top edge')
    barPin.setAttribute('aria-label', folds ? tr('Keep this bar in place') : tr('Unpin this bar'))
    barPin.firstElementChild?.classList.toggle('filled', !folds)
    if (!byHand) return
    void setItem('bar-folds', folds)
    // Said once it is gone, or a press by mistake would leave no way back to it.
    if (folds) toast(matchMedia('(hover: none)').matches ? tr('Tap the top edge to see the bar again') : tr('Point at the top edge to see the bar again'), 5000)
  }
  setBarFolds(barFolds && !stageView, false)
  const CODE_CHIP_TITLE = tr('Your join code. Anyone who types it under Connect reaches you. Click to copy.')
  const inPersistentRoom = () => !!memberRoom && codeLabel === memberRoom.code
  const codeChip = button(
    '',
    () => {
      if (!codeLabel) return
      // In a persistent room the chip hands over the member link, which carries the history.
      const persistent = inPersistentRoom()
      void navigator.clipboard
        .writeText(persistent ? inviteLink(codeLabel) : codeLabel)
        .then(() => {
          toast(persistent ? tr('Member link copied. Anyone with it can read the whole history.') : tr('Code copied'))
          waitFor()
        })
        .catch(() => toast(tr('Copy blocked')))
    },
    'code-chip hidden',
    CODE_CHIP_TITLE,
  )
  const updateCodeChip = () => {
    const persistent = inPersistentRoom()
    const saving = persistent && logSaving
    const privateCode = privateRoomOpen()
    codeChip.textContent = persistent
      ? saving
        ? tr('saved room')
        : tr('room, not saving')
      : codeLabel
        ? privateCode
          ? tr('{code} · private', { code: codeLabel.toUpperCase() })
          : codeLabel.toUpperCase()
        : ''
    codeChip.dataset.label = tr('code')
    codeChip.classList.toggle('hidden', !codeLabel)
    codeEye.classList.toggle('hidden', !codeLabel)
    codeEdit.classList.toggle('hidden', !codeLabel || persistent)
    codeChip.classList.toggle('saved-room', persistent)
    codeChip.title = saving
      ? tr('Persistent room: its history is saved encrypted on 5 public relays. Click to copy the member link.')
      : persistent
        ? tr('Persistent room, but its history could not be opened, so nothing sent now is saved. Click to copy the member link.')
        : privateCode
          ? tr('{title} Opened from a private link, so video here shows without a cover.', { title: CODE_CHIP_TITLE })
          : CODE_CHIP_TITLE
  }
  const codeEye = button(
    '',
    () => {
      chooseHidden(!codesHidden())
      codesChosen()
      if (codesHidden()) toast(tr('The code is off the page and out of the address bar. Copying it still works.'), 4000)
    },
    'icon sm quiet code-eye hidden',
  )
  /** The code typed over where it stands. Enter and going on elsewhere join it; Escape leaves it as it was. */
  const codeEdit = button(
    icon(Pencil),
    () => {
      const { field, use } = codeField('code-edit veil', saidJoined, () => void use().then(() => over(false)))
      const fit = () => (field.size = Math.max(8, field.value.length))
      let closed = false // taken out, it loses the focus and gets here again
      const over = (focus: boolean) => {
        if (closed) return
        closed = true
        for (const x of [codeChip, codeEdit]) x.classList.remove('gone')
        field.remove()
        if (focus) codeEdit.focus()
      }
      field.addEventListener('input', fit)
      field.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') over(true)
        if (e.key === 'Enter') void use().then((done) => done && over(true))
      })
      for (const x of [codeChip, codeEdit]) x.classList.add('gone')
      codeChip.before(field)
      fit()
      field.select()
      field.focus()
    },
    'icon sm quiet code-pencil hidden',
    tr('Change the room code'),
  )
  const drawEye = () => {
    const title = codesHidden() ? tr('Show the room code') : tr('Hide the room code, for when others see this screen')
    setLabel(codeEye, icon(codesHidden() ? EyeOff : Eye))
    codeEye.title = title
    codeEye.setAttribute('aria-label', title)
    codeEye.classList.toggle('on', codesHidden())
  }
  codesChosen = () => {
    drawEye()
    syncCodeUrl()
  }
  drawEye()
  let linkLooked = () => {} // ends the look for computers of the last copy
  /** The room link, minted on demand. A code is created if there is not one yet, so the
   *  button always has something to hand over instead of being disabled on a fresh load. */
  const copyRoomLink = async () => {
    // A read-only page joins nothing, so its link is the read link it was opened with.
    if (logView) {
      await copyText(location.href, undefined, tr('Read link copied'))
      return
    }
    await codeSwitch // the press that left a code typed in a field is often this one
    let code = codeLabel
    if (!code) {
      // Held back, a minted code would only be queued, and replace the stored room once
      // rooms can connect again.
      if (offline || (relayOnly && !(await loadEngine()).hasRelay())) {
        toast(offline ? tr('Rooms are off. Turn them on in Connect.') : tr('Relay only is on with no relay set, so no room can open.'))
        return
      }
      code = generateJoinCode()
      if (!(await setCode(code))) {
        toast(tr('Could not open a room'))
        return
      }
    }
    // In a persistent room the link is the member link, which carries write access and the
    // whole history: said as the code chip says it.
    const persistent = inPersistentRoom()
    await copyText(inviteLink(code), undefined, persistent ? tr('Member link copied. Anyone with it can read the whole history.') : tr('Room link copied'))
    waitFor()
    linkLooked()
    let said = false
    const stop = openComputers(code, (text) => {
      if (!text || said) return
      said = true
      sys(text, TriangleExclamationPoint)
    })
    const over = window.setTimeout(stop, 12_000)
    linkLooked = () => (clearTimeout(over), stop())
  }
  const shareBtn = button(icon(LinkIcon), () => void copyRoomLink(), 'icon room-link', tr('Copy the room link to share'))
  const toolsBtn = hoverTools(
    button(
      [icon(LayoutGrid), el('span', { class: 'lbl', text: tr('Tools') })],
      () => openTools('', toolsBtn, true),
      'ghost tools-btn',
      tr('Tools (hover to open, drag to reorder)'),
    ),
  )

  // Above the roster: the name it shows for you. The public list is opted into in Connect or
  // Settings, or from an invitation; a switch here read as the opposite of Go offline.
  const sideTools = el('div', { class: 'stack pad-x own' }, [
    el('label', { class: 'start-field own-name', title: tr('Type over it to change it') }, [el('span', { text: tr('name') }), nameField(''), icon(Pencil, 'xs')]),
  ])

  // ---------- AI chat (src/shell/ai, ARCHITECTURE 4.6) ----------
  // Loaded when first turned on. It reads the page through this host when a message is sent:
  // the feed in order, the room without its code, and the codes to hide.
  const msgItem = (m: HTMLElement): FeedItem => ({
    kind: 'message',
    from: m.querySelector('.said-by')?.textContent?.trim() ?? '',
    tier: m.dataset.tier ?? '',
    text: cardTexts.get(m)?.() ?? m.querySelector('.bubble')?.textContent ?? '',
  })
  /** What this browser asked an AI, and the answers. The model gets those of a conversation as its
   *  turns: read off the feed too, one room's would go with another's. */
  const askedHere = (msg: HTMLElement) => ['', ownDeviceId()].includes(msg.dataset.asked ?? '-')
  /** Who got a question asked on this page, by its id. */
  const reached = new Map<string, string[]>()
  const AI_TIER: Record<Tier, string> = { personal: 'Your paired devices', code: 'In the code room', nearby: 'Nearby, on the same network', presence: 'On the public list' }
  const aiHost: AiHost = {
    feed: () => {
      const out: FeedItem[] = []
      for (const item of feedInner.querySelectorAll<HTMLElement>(':scope > .feed-item')) {
        const node = item.firstElementChild as HTMLElement | null
        if (!node || node.dataset.ai === 'chat' || 'private' in node.dataset || askedHere(node)) continue
        if (node.classList.contains('sys')) {
          const text = node.textContent?.trim()
          if (text) out.push({ kind: 'line', text })
        } else if (node.classList.contains('msg')) out.push(msgItem(node))
        else if (node.dataset.tool) {
          const live = toolCards.get(node)
          const hook = live?.mod.context
          out.push({
            kind: 'card',
            title: node.querySelector('summary strong')?.textContent?.trim() || node.dataset.tool,
            tool: node.dataset.tool,
            body: live?.container,
            read: live && hook ? () => hook.call(live.mod, live.container) : undefined,
            text: '',
          })
        } else {
          const msgs = [...node.querySelectorAll<HTMLElement>('.msg')]
          if (msgs.length) out.push(...msgs.filter((m) => !askedHere(m)).map(msgItem))
          else out.push({ kind: 'card', title: node.querySelector('summary strong, summary')?.textContent?.trim() ?? '', text: cardText(node) })
        }
      }
      return out
    },
    // In English: it goes to the model, whose wire text is English (ARCHITECTURE 2.1).
    people: () => {
      const where = memberRoom ? 'a persistent room (members only, with a saved log)' : codeLabel ? 'a code room' : 'no code room'
      const lines = [`This device is named "${displayName}" and is in ${where}. Nearby discovery: ${nearbyState}.`]
      for (const [tier, all] of rosters) {
        const list = all.filter((p) => !isCut(p, tier))
        if (list.length) lines.push(`${AI_TIER[tier]}: ${list.map((p) => `${p.name}${verified.has(p.pubKeyHex) ? ' (verified)' : ''}`).join(', ')}`)
      }
      return lines.join('\n')
    },
    names: () => (rosters.get('code') ?? []).filter((p) => !isCut(p, 'code')).map((p) => peerLabel(p, 'code')),
    codes: () => [...new Set([codeLabel, memberRoom?.code ?? '', pendingCode, ...knownCodes])].filter(Boolean),
    room: roomCaps,
    routineAsked: () => void (aiOpen || setItem(ROUTINE_ASKED, true)),
    place: roomPlace,
    relayOnly,
    offline: () => offline,
    company: () => reachableCount() > 0 || savedHere(),
    share: ({ parts, by, to, asked: question }) => {
      // Asked with everyone connected and answered after that: it stays on this page.
      if (boxFor().length) return el('div', { class: 'ai-sent muted small', text: tr('Not sent: only some are connected.') })
      const out = el('div', { class: 'ai-sent' })
      for (const { id, text } of parts) {
        // Kept as any message is, so whoever comes later can ask for it.
        remember({ id, deviceId: selfDeviceId(), name: displayName, text, ts: Date.now(), kind: 'chat', tier: 'me', rooms: openRooms(), by, to })
        shownIds.add(msgKey(ownDeviceId(), id))
      }
      // The log has no field for whose words they are.
      saveToLog(out, by ? parts.map(({ id, text }) => ({ id, text: `${by}: ${text}` })) : parts)
      const before = reached.get(question ?? '')
      if (!reachableCount() && !before?.length) return out
      const line = deliveryLine(tr('Sending...'))
      if (to) out.append(line)
      void (async () => {
        const got = new Set<string>()
        for (const { id, text } of parts) for (const key of await sendChatAll(text, id, BROADCAST_TIERS, { by, to })) got.add(key)
        const keys = [...got]
        if (to) reached.set(parts[0].id, keys)
        // An answer says who got it where those are not the ones its question names.
        else if (before?.length === keys.length && before.every((k) => got.has(k))) return
        setDelivery(line, keys)
        if (!to) keepBottom(() => out.append(line))
      })()
      return out
    },
    forget: forgetOwn,
    drawn: () => {
      for (const msg of feedInner.querySelectorAll<HTMLElement>(':scope > .feed-item > .msg[data-msg-id]')) {
        const turn = msg.dataset.device === ownDeviceId() ? aiChat?.turnOf(msg.dataset.msgId ?? '') : undefined
        if (!turn) continue
        msg.closest('.feed-item')?.remove()
        noteSaved(turn)
      }
      for (const card of feedInner.querySelectorAll<HTMLElement>(`.${HISTORY_CARD_CLASS}`)) {
        const all = [...card.querySelectorAll<HTMLElement>('.msg')]
        const rest = all.filter((m) => !aiChat?.turnOf(m.dataset.keptId ?? ''))
        if (rest.length === all.length) continue
        for (const m of all) if (!rest.includes(m)) m.remove()
        const title = card.querySelector('summary strong')
        if (title) title.textContent = tr('Earlier messages ({n})', { n: rest.length })
        if (!rest.length) card.closest('.feed-item')?.remove()
      }
    },
    ready: () => {
      const text = asked
      asked = null
      if (aiOpen && text !== null && ta.value.trim() === text) send()
    },
    card: (content, { text, gone, quiet }) => {
      const { card, body } = collapsibleCard([el('strong', { class: 'with-icon' }, [icon(BotMessageSquare), tr('AI chat')])])
      Object.assign(card.dataset, { tool: 'ask-ai', ai: 'chat' })
      body.append(content)
      cardTexts.set(card, text)
      const item = addCard(card, gone, quiet ? 'quiet' : 'bottom')
      return {
        toEnd() {
          ;(card as HTMLDetailsElement).open = true
          // Moved whole where the browser can: an append loses what is scrolled or typed in it.
          const list = feedInner as HTMLElement & { moveBefore?: (node: Node, before: Node | null) => void }
          if (item.nextElementSibling && list.moveBefore) list.moveBefore(item, null)
          else if (item.nextElementSibling) list.append(item)
          feed.scrollTop = feed.scrollHeight
          syncJumpLatest()
        },
        passed() {
          for (let next = item.nextElementSibling; next; next = next.nextElementSibling) if (next.querySelector(':scope > .msg')) return true
          return false
        },
        remove() {
          item.remove()
          if ([...feedInner.querySelectorAll('.feed-item')].every((x) => x.firstElementChild?.classList.contains('sys'))) feedInner.append(empty)
          syncJumpLatest()
        },
      }
    },
    draft: (take) => {
      if (writeFor().length) return ''
      const text = ta.value
      if (take) {
        ta.value = ''
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      }
      return text
    },
    keepEnd: keepBottom,
    changed: () => syncAi(),
    announce,
    close: () => setAiOpen(false, false),
  }
  const loadAi = () =>
    (aiLoading ??= import('./ai/chat')
      .then((m) => {
        aiChat = m.mountAiChat(aiHost)
        aiSlot.append(aiChat.bar)
        return aiChat
      })
      .catch((e: unknown) => {
        aiLoading = null
        throw e
      }))
  const syncAi = () => {
    const on = aiOpen && !writeFor().length
    aiBtn.setAttribute('aria-pressed', String(on))
    aiBtn.title = on ? tr('Turn the AI chat off') : tr('Ask the AI from this box')
    aiBtn.classList.toggle('hidden', !aiOffered)
    aiSlot.classList.toggle('hidden', !on)
    syncSend()
    updateStatus()
  }
  /** Send says Stop while an answer is being written and there is nothing to send. */
  function syncSend(): void {
    const only = writeFor()
    const ai = aiOpen && !only.length
    const stops = ai && !!aiChat?.busy() && !ta.value.trim() && !waiting.size
    const says = stops ? tr('Stop') : tr('Send')
    if (sendBtn.textContent !== says) setLabel(sendBtn, says)
    sendBtn.title = only.length
      ? tr('Send only to {names} (Enter)', { names: listOf(only.map((w) => w.name)) })
      : stops
        ? tr('Stop the answer')
        : ai && !aiChat?.shares()
          ? tr('Ask the AI (Enter)')
          : tr('Send to every connected device (Enter)')
  }
  const offerAi = () => {
    if (aiOffered) return
    aiOffered = true
    void setItem('ai-offered', true)
    syncAi()
  }
  window.addEventListener('wt:computers', offerAi)
  function pressAi() {
    if (boxFor().length) return toast(tr('The AI chat answers in the room. Connect everyone to use it.'))
    direct?.aiTakes(true)
    setAiOpen(true)
  }
  function setAiOpen(v: boolean, focus = true) {
    if (v) offerAi()
    aiOpen = v
    asked = null
    void setItem('ai-open', v)
    void removeItem(ROUTINE_ASKED)
    syncAi()
    if (!v) {
      aiChat?.closed()
      direct?.aiTakes(false)
    } else
      void loadAi().then(
        async (chat) => {
          if (!aiOpen) return
          // The rooms used before this visit, which the clipboard or a card can still name.
          // A word chosen as a code stays readable once its room is left.
          for (const r of await recentRooms()) if (/\d/.test(r.code) || (r.code.length === CODE_LENGTH && /^[a-hj-km-np-z]+$/.test(r.code))) knownCodes.add(r.code)
          if (!aiOpen) return
          void chat.open(focus)
          syncAi()
        },
        (e: unknown) => {
          if (isStaleChunk(e)) location.reload()
          else toast(tr('Failed: {error}', { error: (e as Error).message }))
        },
      )
    if (focus) focusBox()
  }
  if (aiOffered) syncAi()
  // Asked while a page is open in their room, with the AI chat on or off. One asked with it off
  // leaves its card for the pages opened after it too, until the chat is turned on or off.
  let askingRoutines = false
  const askRoutines = async () => {
    if (askingRoutines) return
    askingRoutines = true
    try {
      for (const r of await dueRoutines(aiHost.place())) await (await loadAi()).routine(r)
    } finally {
      askingRoutines = false
    }
  }
  // One that fails (the page is older than the site, or offline) is due the next time too.
  if (!stageView && !logView) window.setInterval(() => void askRoutines().catch(() => {}), 15_000)

  // Sidebar is collapsible (and an overlay drawer on small screens). Auto-share stays in
  // the Connect modal because it only concerns paired devices; the sidebar carries the
  // roster and the name above it, collapsed by default everywhere (the people
  // button opens it).
  void readSites()
  // The conversations of before show in the people panel, and what waits in them goes.
  if (boxWasFor.length) void withDirect(() => {})
  else if (!stageView && !logView) void getItem<unknown[]>('direct').then((had) => (had?.length ? withDirect(() => renderRoster()) : undefined))
  // Unpinned it lies over the page while it is pointed at or was pressed for, and what is watched has its
  // width the rest of the time.
  let sideFloats = !stageView && ((await getItem<boolean>('side-floats')) ?? false)
  let sidebarOpen = !sideFloats && ((await getItem<boolean>('sidebar-open')) ?? false)
  let sideHovered = false // open for as long as the mouse is on it
  let sideLeaves = 0
  let sideDone = false // closed by a press where the mouse would bring it again
  const small = matchMedia('(max-width: 820px)')
  const sideStays = () => {
    clearTimeout(sideLeaves)
    sideLeaves = 0
  }
  const setSidebarOpen = (v: boolean, hovered = false) => {
    sideStays()
    sideDone = !v && sidebar.matches(':hover')
    // Over the page, it opens under an unpinned bar that is down, which stays as long as the panel does.
    if (!v || !sidebarOpen) topbar.classList.toggle('held', v && barFolds && (sideFloats || small.matches) && topbar.getBoundingClientRect().top > -1)
    sidebarOpen = v
    sideHovered = v && hovered
    if (!sideFloats) void setItem('sidebar-open', v)
    applySidebar()
    syncList()
  }
  const sidePin = button(
    icon(Pin),
    () => {
      sideFloats = !sideFloats
      void setItem('side-floats', sideFloats)
      setSidebarOpen(true, sideFloats && sidebar.matches(':hover'))
      if (sideFloats) toast(matchMedia('(hover: none)').matches ? tr('Tap the right edge to see this panel again') : tr('Point near the right edge to see this panel again'), 5000)
    },
    'icon sm side-pin',
  )
  /** A dialog or a menu it opened, or a name being typed in it, is no way out of it. */
  const sideBusy = () => !!document.querySelector('.menu, .modal') || (sidebar.contains(document.activeElement) && document.activeElement!.matches('input'))
  const sideLeft = () => {
    sideStays()
    if (sideFloats && sideHovered) sideLeaves = window.setTimeout(() => (sideBusy() ? sideLeft() : setSidebarOpen(false)), 400)
  }
  // On the way back where rooms are off, and otherwise on no button that a second press would set off.
  const sideTitle = el('h4', { text: tr('Devices & people'), tabindex: '-1' })
  statusChip.addEventListener('click', () => {
    setSidebarOpen(true)
    ;(offline ? sideOffline : sideTitle).focus()
  })
  namesOn = (await getItem<boolean>('side-names')) ?? true
  showNames()
  const refreshBtn = button(icon(RefreshCw), () => (pressedAgain(), void refreshRooms()), 'icon sm refresh-rooms', tr('Find everyone again: rejoin every room'))
  const sidebar = el('aside', { class: 'sidebar', 'aria-label': tr('Devices & people') }, [
    el('div', { class: 'side-head' }, [
      sideTitle,
      el('span', { class: 'spacer' }),
      ...(p2pReady ? [sideOffline] : []),
      refreshBtn,
      sidePin,
      button(icon(PanelRightClose), () => setSidebarOpen(false), 'icon sm', tr('Hide this panel')),
    ]),
    sideTools,
    peersBox,
  ])
  // Landmarks: the bar is the banner, the stage, feed and composer the main region, the
  // roster a complementary one, so a screen reader can jump between them.
  const center = el('main', { class: 'center' }, [tilesRegion, stageSide, feed, captionsRow, composerWrap])
  if (!stageView) await followWidth()
  // What it leaves of itself on the right while it is unpinned, as the folded bar does at the top. The
  // people button does the same for the keyboard and a screen reader.
  const sideEdge = el('div', { class: 'side-edge', 'aria-hidden': 'true' })
  const sideRail = el('div', { class: 'side-rail' }, [sideEdge])
  const bodyEl = el('div', { class: 'body' }, [center, sideRail, sideWho, sidebar])
  // Pressed while the mouse alone keeps it open, it stays.
  const peersBtn = button(icon(Users), () => setSidebarOpen(!sidebarOpen || sideHovered), 'icon roster-toggle', tr('Show / hide devices & people'))
  for (const x of [peersBtn, sidebar]) {
    x.addEventListener('pointerenter', (e) => {
      sideStays()
      if (sideFloats && !sidebarOpen && e.pointerType === 'mouse') setSidebarOpen(true, true)
    })
    x.addEventListener('pointerleave', sideLeft)
  }
  // The mouse brings it from anywhere along the right of the page, once it rests there or has been there for a
  // moment. One that only crosses, on its way to the scrollbar or another screen or with something in hand,
  // brings nothing. Followed over the page rather than on an element of its own, which would take the presses
  // and the wheel from what it lies over.
  const SIDE_MARGIN = 88 // px of the page's empty margin
  const SIDE_EDGE = 24 // px of whatever is shown there
  let sideComes = 0
  let sideNear = 0 // since when the mouse is there
  const besideEdge = (e: PointerEvent) => {
    const on = e.target as Element
    const line = sideEdge.getBoundingClientRect()
    const from = line.right - e.clientX
    if (from < 0) return e.clientX < sideRail.getBoundingClientRect().right && !(on === feed && feed.scrollHeight > feed.clientHeight) // the scrollbar
    if (from <= SIDE_EDGE) return !on.closest('button, a, input, select, textarea')
    return from <= SIDE_MARGIN && !on.closest('.feed-item, .composer, .tiles-region, .captions-row > *')
  }
  const sidePassed = () => {
    clearTimeout(sideComes)
    sideNear = 0
  }
  bodyEl.addEventListener('pointermove', (e) => {
    if (!sideFloats || small.matches || e.pointerType !== 'mouse') return
    if (sidebarOpen) {
      // Brought and left within one move, the panel never had the mouse on it.
      if (sideHovered && !sideLeaves && !sidebar.contains(e.target as Node)) sideLeft()
      return
    }
    const beside = besideEdge(e)
    if (!beside) sideDone = false
    if (!beside || sideDone || e.buttons) return sidePassed()
    clearTimeout(sideComes)
    sideNear ||= performance.now()
    sideComes = window.setTimeout(() => (sidePassed(), setSidebarOpen(true, true)), Math.max(0, Math.min(100, sideNear + 350 - performance.now())))
  })
  bodyEl.addEventListener('pointerleave', () => {
    sideDone = false
    sidePassed()
    sideLeft()
  })
  // A press on the line keeps it, also one that comes when the panel already lies over it.
  const sideKept = () => {
    sidePassed()
    setSidebarOpen(true)
  }
  sideEdge.addEventListener('click', sideKept)
  sidebar.addEventListener('click', (e) => sideFloats && sideHovered && e.clientX >= sideEdge.getBoundingClientRect().left && sideKept())
  document.addEventListener(
    'pointerdown',
    (e) => {
      const on = e.target as Element
      if (sideFloats && sidebarOpen && !sidebar.contains(on) && !peersBtn.contains(on) && !on.closest?.('.menu, .modal-back, #toasts')) setSidebarOpen(false)
    },
    true,
  )
  sidebar.addEventListener('keydown', (e) => {
    if (!sideFloats || e.key !== 'Escape' || e.defaultPrevented) return
    setSidebarOpen(false)
    peersBtn.focus()
  })
  peopleBtn = peersBtn
  updateStatus()
  const applySidebar = () => {
    sidebar.classList.toggle('open', sidebarOpen)
    bodyEl.classList.toggle('side-collapsed', !sidebarOpen || sideFloats)
    bodyEl.classList.toggle('side-floats', sideFloats)
    sidePin.title = sideFloats ? tr('Keep this panel beside the page') : tr('Unpin this panel: it lies over the page and goes when you leave it')
    sidePin.setAttribute('aria-label', sideFloats ? tr('Keep this panel beside the page') : tr('Unpin this panel'))
    sidePin.firstElementChild?.classList.toggle('filled', !sideFloats)
    peersBtn.setAttribute('aria-expanded', String(sidebarOpen)) // the drawer's state, for a screen reader
  }
  applySidebar()
  small.addEventListener('change', () => topbar.classList.remove('held'))

  const topbar = el('header', { class: 'topbar' }, [
    el('h1', { class: 'brand', text: 'urletc' }), // i18n-ignore product name
    statusChip,
    codeChip,
    codeEdit,
    codeEye,
    el('span', { class: 'spacer' }),
    // Text buttons first, then every icon button in one run. Splitting the four icon
    // controls around Tools and Connect made two of them read as part of the text group.
    toolsBtn,
    shareBtn,
    barPin,
    peersBtn,
  ])

  // A finger does not hover: a tap on the strip shows the bar until the next press elsewhere. A press that
  // finds the bar folded is for nothing in it, whatever slides under it meanwhile.
  let unfolding = false
  let finger = false
  let tabbed = false // the last thing done was to move the focus with Tab
  let leftByKeys = false // for a dialog, which gives the focus back
  document.addEventListener(
    'pointerdown',
    (e) => {
      const on = topbar.contains(e.target as Node)
      finger = e.pointerType !== 'mouse'
      unfolding = on && barFolds && topbar.getBoundingClientRect().top < -1
      tabbed = leftByKeys = false
      topbar.classList.remove('keys')
      if (!on && !(e.target as Element).closest?.('.menu, .gen-flyout')) topbar.classList.remove('peek')
    },
    true,
  )
  topbar.addEventListener(
    'click',
    (e) => {
      if (!e.detail) return // of the keyboard
      if (finger && barFolds) topbar.classList.add('peek')
      if (!unfolding) return
      unfolding = false
      e.preventDefault()
      e.stopPropagation()
    },
    true,
  )
  // The keyboard's focus holds the bar, and one that a dialog closed by hand gives back does not.
  document.addEventListener('keydown', (e) => void (tabbed = e.key === 'Tab'), true)
  topbar.addEventListener('focusin', () => (tabbed || leftByKeys) && topbar.classList.add('keys'))
  topbar.addEventListener('focusout', (e) => {
    if (topbar.contains(e.relatedTarget as Node | null)) return
    leftByKeys = topbar.classList.contains('keys')
    topbar.classList.remove('keys')
  })

  // Pinned prices and weather follow the code chip, or sit in a rail under the bar on a
  // phone. Never mounted in stage view, which must make no request of its own.
  const tickers = stageView
    ? null
    : mountTickers({
        topbar,
        after: codeEye,
        placeMenu,
        launch: (id) => {
          const m = registry.get(id)
          if (m) void launchTool(m)
        },
        sources: [weatherTicker(), marketTickers()],
      })
  renderPins()
  tickers?.render()

  app.append(sink, announcer, el('div', { class: 'app-shell' }, [topbar, ...(tickers ? [tickers.rail] : []), bodyEl]))
  // Sized only now: detached, the textarea measures 0 and loaded as an 11px sliver.
  autosize()
  if (stageView) document.documentElement.classList.add('stage-view') // chromeless: CSS shows only the stage

  // ---------- on-screen keyboard ----------
  // .app-shell is a fixed grid that clips its overflow; the sheet insets it by the keyboard,
  // which keeps the feed on screen too instead of trading one for the other.
  trackKeyboardInset()
  // What this device already holds, restored on load, so closing the tab is not the same
  // as losing the thread. Collapsed and at the top, exactly like a peer's backfill.
  // A read link shows one room's log, not what this device holds from other rooms.
  if (!stageView && !logView && transcript.length) storedCards()

  // ---------- Studio controller ----------
  // Implements the seam declared in studio.ts so the Studio tool (a lazy module) can drive
  // the shared stage. All media routing stays here; the tool only asks.
  const studioController: StudioController = {
    isStageView: () => stageView,
    hasLocal: () => localStreams.size > 0,
    async listDevices() {
      let cameras: { deviceId: string; label: string }[] = []
      let mics: { deviceId: string; label: string }[] = []
      try {
        const devs = await navigator.mediaDevices.enumerateDevices()
        const map = (kind: MediaDeviceKind, word: string) =>
          devs.filter((d) => d.kind === kind).map((d, i) => ({ deviceId: d.deviceId, label: d.label || tr('{kind} {n}', { kind: word, n: i + 1 }) }))
        cameras = map('videoinput', tr('Camera'))
        mics = map('audioinput', tr('Microphone'))
      } catch {
        /* enumeration blocked until a permission is granted */
      }
      return { cameras, mics }
    },
    async publish(opts) {
      if (opts.kind === 'screen') return publishLocal('screen', { stream: opts.stream })
      if (opts.kind === 'mic') return publishLocal('mic', { device: opts.micId })
      const video: MediaTrackConstraints = {}
      if (opts.cameraId) video.deviceId = { exact: opts.cameraId }
      if (opts.width) video.width = { ideal: opts.width }
      return publishLocal('cam', { device: opts.micId, video })
    },
    unpublishAll: () => void stopMedia(),
    unpublish: (stream) => void (localStreams.has(stream) && unpublish(stream)),
    sources() {
      const effSpot = effectiveSpot()
      return stageTiles.map((t): StudioSource => ({
        id: t.id,
        kind: t.kind,
        label: t.label,
        local: t.peerId === null,
        hasVideo: t.hasVideo,
        spotlighted: t.id === effSpot,
        recording: !!t.recorder,
        covered: coveredMedia.has(t.media),
      }))
    },
    layout: () => stageLayout,
    setLayout(l) {
      stageLayout = l
      notifyStage()
    },
    spotlight(id) {
      toggleSpot(id)
    },
    place,
    pinned: (node) => placed.some((x) => x.wrap === node && x.id === spotId),
    pin(node, on) {
      const at = placed.find((x) => x.wrap === node)
      if (!at || (spotId === at.id) === on) return
      if (on) return toggleSpot(at.id)
      spotId = null
      setStageLayout('grid')
    },
    beside(node) {
      stageSide.append(node)
      const show = (on: boolean) => {
        sideWanted = on
        syncSide()
      }
      return {
        show,
        leave() {
          node.remove()
          show(false)
        },
      }
    },
    toggleRecord(id) {
      const tile = stageTiles.find((t) => t.id === id)
      if (!tile) return
      // A recording holds the untouched tracks, so it would keep exactly what the cover hides.
      if (coveredMedia.has(tile.media)) {
        toast(tr('Show this source on the stage before recording it'))
        return
      }
      if (tile.recorder && tile.recorder.state !== 'inactive') {
        tile.recorder.stop()
        return
      }
      const chunks: Blob[] = []
      noteUse('record')
      const rec = new MediaRecorder(new MediaStream(tile.stream.getTracks())) // of its own: a track changed in it ends the recording
      tile.recorder = rec
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data)
      }
      rec.onstop = () => {
        tile.recorder = null
        const blob = new Blob(chunks, { type: chunks[0]?.type || (tile.hasVideo ? 'video/webm' : 'audio/webm') })
        const url = URL.createObjectURL(blob)
        const a = el('a', { href: url, download: `studio-${tile.kind}-${new Date().toISOString().replace(/[:.]/g, '-')}.webm` }) as HTMLAnchorElement
        a.click()
        // The download holds its own copy once started; kept on the tile, the URL pinned the
        // whole recording in memory until the tile went or the next one replaced it.
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
        notifyStage()
      }
      rec.start()
      notifyStage()
    },
    // None in a persistent room: #/stage/<code> would carry its live code.
    stageLink: () => (codeLabel && !inPersistentRoom() ? `${location.origin}${location.pathname}#/stage/${codeLabel}` : null),
    onChange(cb) {
      stageSubs.add(cb)
      return () => stageSubs.delete(cb)
    },
  }
  setStudio(studioController)

  // ---------- deep-link router ----------
  // #/t/<tool-id> opens that tool, so a tool is bookmarkable/shareable. Runs before
  // the P2P auto-pilot's tools-only early return, so links work without crypto too.
  // (#/pair is consumed in main.ts before mount and never reaches here.)
  // A reload made to open a tool whose chunk had gone (stale-tool.ts) opens it now.
  const reopen = toolToReopen()
  const reopenMan = reopen ? registry.get(reopen) : undefined
  if (reopenMan) void launchTool(reopenMan)
  // Back from an OpenRouter sign-in this tab started (ai/providers.ts): its code leaves the
  // address bar at once and buys the chat a key. Otherwise the chat reopens if it was open.
  const signInCode = new URLSearchParams(location.search).get('code')
  if (signInCode && sessionStorage.getItem('urletc-ai-pkce')) {
    history.replaceState(history.state, '', `${location.pathname}${location.hash}`)
    setAiOpen(true)
    void loadAi().then((p) => p.signedIn(signInCode))
  } else if (!stageView && !logView) {
    if (await getItem<boolean>('ai-open')) setAiOpen(true, false)
    // Not waited for: the card of the page's address opens next, and the prices in the bar would ask
    // for what that card asks for.
    else void getItem<boolean>(ROUTINE_ASKED).then((on) => on && loadAi().then((chat) => void (aiOpen || chat.show())))
  }
  new Router((path) => {
    const m = /^\/t\/([A-Za-z0-9_-]+)$/.exec(path)
    if (m) {
      const man = registry.get(m[1])
      if (man) void launchTool(man)
      // The AI chat is part of the message box of whatever room this is, so the address is
      // the room's.
      if (man?.id === 'ask-ai' && !stageView && !logView) {
        history.replaceState(null, '', `${location.pathname}${location.search}`)
        syncCodeUrl()
      }
      return
    }
    // A read-only page joins nothing, so arriving at a member or code link from it, or at a
    // read link from a normal page, starts the page over in the right mode.
    if (logView ? /^\/(r|join|stage)\//.test(path) : /^\/v\//.test(path)) {
      location.reload()
      return
    }
    // #/r/<S> opens a persistent room: its log first, then its live room.
    const pr = /^\/r\/([A-Za-z0-9_-]{1,64})$/.exec(path)
    if (pr) {
      linkedSecret = pr[1]
      offAddress(path)
      if (p2pReady) void openMemberRoom(pr[1])
      return
    }
    // #/join/<code> is the "Copy invite link" target: the recipient lands already
    // connected to the sender's code room, zero typing. A "p=1" flag says the sender is on
    // the public list; it is captured at mount (invitedToPresence) and asked about, never
    // applied here. "private" is applied: it only decides how that room's video is shown.
    const j = JOIN_PATH.exec(path)
    if (j && p2pReady) {
      const code = normalizeJoinCode(j[1])
      addCode(code)
      offAddress(path)
      const wasPrivate = privateCode
      // The urletc app opens its room with "app" (scripts/urletc.mjs, openRoom); "ai" turns
      // the AI chat on.
      const flags = joinFlags(j[2])
      if (flags.app || flags.ai) {
        withComputer.add(code)
        meetComputer()
      }
      if (flags.ai) setAiOpen(true)
      else if (flags.app) offerAi()
      if (joinFlags(j[2]).private) privateCode = code
      else if (privateCode === code) privateCode = ''
      if (privateCode !== wasPrivate) {
        recover()
        updateCodeChip()
      }
      // The same room with only its flags changed is not left and joined again; the address
      // is still rewritten from this device's own state, as a join would.
      if (code === codeLabel && sessions.has('code')) syncCodeUrl()
      else if (code.length >= 4) {
        void (async () => {
          // A reload or a language switch lands on the #/join/ address this device wrote for
          // its own room, which is not an invite from anyone.
          const own = (await getItem<string>('join-code').catch(() => undefined)) === code
          if ((await setCode(code)) && !own) {
            sys(tr('Joined room {code}. Whoever is in it shows up here in a few seconds.', { code: code.toUpperCase() }))
            lookForOthers(code)
          }
        })()
      } else sys(tr('That link has no valid room code. Ask for it again, or type the code in Connect.'))
    }
  }).start()

  // Escape dismisses the tool launcher, and focus inside it goes back to its button.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !launcher) return
    const back = launcher.contains(document.activeElement) ? launcherAnchor : null
    closeLauncher()
    back?.focus()
  })

  // ---------- global paste (image capture; text routed when not typing) ----------
  document.addEventListener('paste', (e) => {
    const dt = e.clipboardData
    if (!dt || e.defaultPrevented) return
    // Never hijack a paste aimed at another text field (the Connect modal's inputs,
    // a tool's textarea...). Those pastes belong to the browser rather than the feed.
    const ae = document.activeElement as HTMLElement | null
    if (ae !== ta && isTextField(ae)) return
    // Images can arrive via .files or only via .items depending on the source app.
    const files: File[] = [...dt.files]
    for (const it of dt.items) {
      if (it.kind === 'file') {
        const f = it.getAsFile()
        if (f) files.push(f)
      }
    }
    // An image first, since a copied image often arrives alongside a file of another type;
    // otherwise any file, so a copied PDF lands as an attachment like a dropped one.
    const file = files.find((f) => f.type.startsWith('image/')) ?? files.find(isAudioFile) ?? files[0]
    if (file) {
      e.preventDefault()
      void handleAttach(file).then(() => {
        // Enter sends it. A phone's keyboard would cover what was pasted.
        if (document.activeElement === document.body && !matchMedia('(pointer: coarse)').matches) ta.focus()
      })
      if (isPicture(file) && !writeFor().length) void toClipboardCard(detectPaste(dt, [file]))
      return
    }
    // A file copied in a Linux file manager (and some others) reaches the page as its
    // location, file:///home/..., and never as the file: a page cannot open a path. Pasted
    // into the message box it read like a link and nothing was transcribed or attached.
    const located = pastedFileLocations(dt)
    if (located.length) {
      e.preventDefault()
      addCard(fileLocationCard(located))
      return
    }
    const items = detectPaste(dt, [])
    if (!items.length) return
    // Typed into the message box as well, where that has the focus; pasted anywhere else, it is on
    // the card, or in the box once the card was closed for good.
    if (ae !== ta) {
      e.preventDefault()
      if (clipboardClosed && !clipboardCardOpen()) {
        ta.focus()
        document.execCommand('insertText', false, items[0].text ?? '')
        return
      }
      // Auto-share goes to this account's paired devices only, never to nearby/code peers.
      const personal = sessions.get('personal')
      if (autoShare && personal && personal.peerCount() > 0 && items[0].text) void personal.sendChat(items[0].text)
    } else if (writeFor().length || chatCodeCandidate(items[0].text ?? '')?.auto || ownLink(items)) return
    void toClipboardCard(items)
  })

  // ---------- auto-pilot ----------
  // Chromeless stage view (#/stage/<code>, e.g. an OBS browser source): join only that
  // code room, as a pure viewer (publishes nothing), and skip clipboard/personal/nearby.
  if (stageView && p2pReady) {
    // A stage view has no Connect of its own, so it follows Rooms off from the app's tabs by
    // loading again in the new state. With rooms off it would otherwise sit black with
    // nothing to say why.
    roomsChannel?.addEventListener('message', () => location.reload())
    // A change made while this tab was booting reached no listener; the stored value has it.
    void getItem<boolean>('p2p-off')
      .then((v) => {
        if ((v ?? false) !== offline) location.reload()
      })
      .catch(() => {})
    if (offline)
      app.append(
        el('div', {
          class: 'stage-notice',
          text: tr('Rooms are off on this device, so this stage shows nothing. Turn them on in Connect and it fills.'),
        }),
      )
    else void setCode(normalizeJoinCode(stageViewCode!))
    return
  }

  // Read link (#/v/<R>): the room log, read only, with a live tail. No room is joined, so
  // nothing composed here could reach anyone, and the composer says so instead of taking
  // text it cannot send.
  if (logView) {
    document.documentElement.classList.add('log-view')
    ta.disabled = true
    ta.placeholder = tr('Read-only link')
    for (const b of composer.querySelectorAll('button')) (b as HTMLButtonElement).disabled = true
    composerWrap.classList.add('log-readonly')
    composerWrap.prepend(
      el('div', { class: 'log-banner' }, [
        el('span', { role: 'status', text: tr('Read-only link: you can read this room, not post in it.') }),
        button(tr('Copy as text'), copyAsText, 'ghost small', COPY_TEXT_TITLE),
        button(tr('Page link'), () => openPageLink(), 'ghost small', PAGE_LINK_TITLE),
      ]),
    )
    // Rooms off holds for the device: this tab follows a change made in another tab, and one
    // made while it was loading, and closes its log sockets like any other relay socket.
    roomsChannel?.addEventListener('message', (e) => {
      const off = (e.data as { off?: unknown } | null)?.off
      if (typeof off === 'boolean') void setOffline(off, true)
    })
    void getItem<boolean>('p2p-off')
      .then((v) => {
        if ((v ?? false) !== offline) void setOffline(v ?? false, true)
      })
      .catch(() => {})
    void startLog({ kind: 'read', secret: logView })
    return
  }

  // 1) Open with the clipboard already read, but only where the browser has already granted
  //    clipboard-read. Calling read() unconditionally makes merely loading the page fire a
  //    permission prompt, so state 'prompt' is treated as a no. Firefox and Safari do not
  //    expose this permission at all, and there the paste listener covers it. Every failure
  //    is silent: a blocked clipboard is not worth reporting.
  //
  //    What opens is the Clipboard tool card. The tool re-scans on focus (on by default), so
  //    it keeps itself current, while a per-item detection card is a snapshot of one moment
  //    that goes stale as soon as anything else is copied.
  /** Detected clipboard content, but only where clipboard-read is already granted. Every
   *  other outcome is an empty array and never a throw: no Permissions API, state 'prompt' or
   *  'denied', a rejected read, an empty clipboard.
   *
   *  The Clipboard tool exports the same gate, and this is deliberately not that import: the
   *  tool is a lazy chunk, and naming any of its exports here would pull the whole module
   *  into the entry bundle that only wanted eleven lines of permission check. */
  const readClipboardIfGranted = async (): Promise<Detected[]> => {
    try {
      const perms = navigator.permissions as { query?: (d: { name: string }) => Promise<{ state: string }> } | undefined
      if (!perms?.query || !navigator.clipboard?.read) return []
      if ((await perms.query({ name: 'clipboard-read' }).catch(() => null))?.state !== 'granted') return []
      return await detectItems(await navigator.clipboard.read())
    } catch {
      return [] // blocked or unsupported; the paste listener covers it
    }
  }
  /** What the last read found, so a refocus can tell new content from the content already on
   *  screen. A blob is identified by its size and type rather than its bytes: two different
   *  images of the same size and type read as unchanged, which costs a card that would have
   *  been a duplicate anyway and never opens the wrong one. */
  const clipboardSignature = (items: Detected[]) => JSON.stringify(items.map((d) => [d.kind, d.text ?? '', d.blob ? `${d.blob.size}/${d.blob.type}` : '']))
  let lastClipboardSig = ''
  /** The tool owns keeping an open card current (its own re-scan-on-focus switch, on by default),
   *  so this only opens one where there is none. */
  const openClipboardTool = async (items: Detected[]) => {
    lastClipboardSig = clipboardSignature(items)
    if (!clipboardCardOpen() && !ownLink(items)) await toClipboardCard(items)
  }
  const bootClipboard = await readClipboardIfGranted()
  if (bootClipboard.length) void openClipboardTool(bootClipboard)
  // Returning to the tab re-reads under the identical gate, so content copied after load is
  // not lost to a one-shot boot read, which never surfaced an image copied later.
  // Deduplicated against the last content seen, so refocusing an unchanged clipboard
  // appends nothing.
  // The Clipboard card's "Re-scan ... when this tab regains focus" box (on unless unticked)
  // governs this too: unticked, a closed card must not come back with what was copied meanwhile.
  window.addEventListener('focus', () => {
    void (async () => {
      if ((await getItem<boolean>('tool:clipboard:watch-on-focus').catch(() => false)) === false) return
      const items = await readClipboardIfGranted()
      if (!items.length) return
      if (clipboardSignature(items) === lastClipboardSig) return
      await openClipboardTool(items)
    })()
  })
  if (!p2pReady) return

  // 2) personal room: your paired devices connect anywhere (never auto-runs peer scripts).
  void (async () => {
    try {
      const room = await personalRoom(await ensurePersonalSecret())
      await joinTier('personal', room)
    } catch (e) {
      sys(
        e instanceof CryptoUnsupportedError
          ? tr('P2P unavailable on this browser. Local tools still work.')
          : tr('Could not open your room: {error}', { error: (e as Error).message }),
      )
    }
  })()
  // Another tab reset or imported the pairing link: follow it out of the old room.
  onSecretReplaced(() => {
    void (async () => {
      await leaveTier('personal')
      if (await joinTier('personal', await personalRoom(await ensurePersonalSecret()))) sys(tr('Pairing link changed in another tab; your room moved with it.'))
    })()
  })

  // 3) nearby: same-public-IP rendezvous. Open the app on two devices on one Wi-Fi
  //    and they find each other (section 5.4). Nearby peers are untrusted by default,
  //    and the whole tier can be switched off in Settings (it is the one tier that
  //    announces you to strangers). `nearbyWanted` re-checks after each await so a
  //    quick opt-out can't race the slow join (publicIp alone may take seconds).
  let nearbyWanted = true
  // A busy or lossy network can lose every answer to the address lookup for longer than its 8 s
  // (3 of 180 loads with other tabs and tests running). The page then had no nearby room until a
  // reload, or sat alone in the one named after its IPv6 address, so it asks again, less and less
  // often, until it knows the IPv4 one. After a change of network it asks at once and moves:
  // the old network's room would go on showing this device to whoever is there.
  const NEARBY_AGAIN = [5_000, 15_000, 60_000, 300_000]
  let nearbyMisses = 0
  let nearbyTimer = 0
  let nearbyIn = ''
  let nearbyRun: Promise<void> | null = null
  /** `announce` is off for the boot pass: a fresh load already says the room is open, and
   *  three more cards announcing tiers is noise. A later Settings toggle does
   *  announce, so turning it back on is acknowledged the same way turning it off is.
   *
   *  Relay only keeps it off too: the nearby room is derived from the public IP alone, so a
   *  peer who knows this device's key from any other room finds its IP by computing the
   *  nearby room for candidate addresses and seeing the key there. */
  const startNearby = (announce = true): Promise<void> => (nearbyRun ??= findNearby(announce).finally(() => (nearbyRun = null)))
  const stopNearbyRetry = () => {
    window.clearTimeout(nearbyTimer)
    nearbyMisses = 0
  }
  async function findNearby(announce: boolean): Promise<void> {
    window.clearTimeout(nearbyTimer)
    if (offline || relayOnly) {
      nearbyState = 'off'
      return // not even the STUN probe for the public address
    }
    if (!sessions.has('nearby')) nearbyState = 'searching'
    const ip = await publicIp()
    if (!nearbyWanted || offline) {
      nearbyState = 'off'
      return
    }
    if (ip && !ip.includes(':')) nearbyMisses = 0
    else nearbyTimer = window.setTimeout(() => void startNearby(announce && !ip), NEARBY_AGAIN[Math.min(nearbyMisses++, NEARBY_AGAIN.length - 1)])
    if (!ip) {
      if (!sessions.has('nearby')) nearbyState = 'unavailable'
      return
    }
    const room = await nearbyRoom(ip)
    if (nearbyIn !== room.roomId) await leaveTier('nearby')
    nearbyIn = room.roomId
    if (await joinTier('nearby', room)) {
      if (!nearbyWanted) {
        nearbyState = 'off'
        void leaveTier('nearby')
        return
      }
      nearbyState = 'on'
      if (announce) sys(tr('Nearby discovery on. Devices on this network appear automatically.'))
    } else {
      nearbyState = offline ? 'off' : 'unavailable'
    }
  }
  window.addEventListener('online', () => {
    if (nearbyWanted) void startNearby(false)
  })
  void (async () => {
    nearbyWanted = (await getItem<boolean>('nearby-on')) ?? true
    if (nearbyWanted) await startNearby(false)
    else nearbyState = 'off'
  })()

  // Presence tier: one fixed room, opt-in and off by default because joining it
  // announces that you are online to everyone else running the app. `presenceWanted`
  // (declared with the other console state, since syncCodeUrl reads it) is re-checked
  // after the await so a fast opt-out cannot race the join.
  const startPresence = async () => {
    const { presenceRoom } = await import('../p2p/discovery')
    const room = await presenceRoom()
    if (!presenceWanted) return
    if (await joinTier('presence', room)) {
      if (!presenceWanted) {
        void leaveTier('presence')
        return
      }
      sayListOn()
    }
  }
  /**
   * A link carrying ?p=1 propagates the sender's opt-in and stops at a question. Being on
   * the public list makes this device visible to every stranger running the app, so a URL
   * somebody else authored must never flip it directly. Carrying the flag still saves the
   * hunt through Settings: one click. Declining propagates nothing either, because
   * syncCodeUrl writes the flag from our own state, so the link we hand on drops it.
   *
   * The question has to outlive the URL that carried it: syncCodeUrl rewrites the address
   * bar from our own state once the code room is joined, so ?p=1 vanishes from the hash and
   * a reload would otherwise drop the invitation in silence. 'presence-invite' carries it
   * instead: a count of the times it may still be raised, where 0 means closed. Once the
   * key exists the flag in the URL no longer arms anything, so reopening or reloading the
   * same link cannot reset the count and turn one invitation into an endless prompt.
   */
  const PRESENCE_INVITE_OFFERS = 3
  const offerPresence = () => {
    const card = el('div', { class: 'sys presence-offer' })
    // Both answers close the question. Declining writes the terminal 0 rather than clearing
    // the key, so the same link reopened cannot ask again; accepting clears it because
    // 'presence-on' then holds the answer, and turning the list off later is a fresh start.
    const decided = (text: string, record: () => Promise<void>) => {
      enable.remove()
      no.remove()
      card.append(el('span', { class: 'muted small', text }))
      void record()
    }
    const enable = button(
      tr('Turn it on'),
      () => {
        setPresence(true)
        decided(tr('Public list on.'), () => removeItem('presence-invite'))
      },
      'ghost small',
      tr('Join the public list, so other users can see you and invite you to connect'),
    )
    const no = button(tr('Not now'), () => decided(tr('Staying off the public list.'), () => setItem('presence-invite', 0)), 'ghost small', tr('Stay invisible to other users'))
    card.append(el('span', { text: tr('Whoever sent this link is on the public list. Join it too?') + ' ' }), enable, no)
    addCard(card)
  }
  void (async () => {
    presenceWanted = (await getItem<boolean>('presence-on')) ?? false
    if (presenceWanted) {
      await removeItem('presence-invite') // already on: the question no longer has an answer to give
      await startPresence()
      return
    }
    // An unanswered invitation survives a reload but not indefinitely: it is raised at most
    // PRESENCE_INVITE_OFFERS times, so ignoring it ends the asking instead of making every
    // visit carry a prompt. ?p=1 only sets the count when there is none, and the count is
    // spent down to the terminal 0, because a reload is indistinguishable from reopening
    // the link and either would otherwise re-arm it forever.
    const left = (await getItem<number>('presence-invite')) ?? (invitedToPresence ? PRESENCE_INVITE_OFFERS : 0)
    if (left <= 0) return
    await setItem('presence-invite', left - 1)
    offerPresence()
  })()
  if (!stageView && !logView) startOccasions((line, onRemove) => void addCard(line, onRemove))
  window.addEventListener('wt:presence', (e) => {
    presenceWanted = !!(e as CustomEvent).detail
    syncList()
    syncCodeUrl() // the address bar is the invite, so it carries the current opt-in
    const has = sessions.get('presence')
    if (presenceWanted && offline) sys(tr('Public list on. Rooms are off, so you join it once they are back on.'))
    else if (presenceWanted && !has) void startPresence()
    else if (!presenceWanted && has) {
      for (const peerId of [...inboundInvites.keys()]) dismissInvite(peerId)
      // Withdrawals go out on the presence session, so it is left once they are sent. A
      // switch flipped back on meanwhile found the session still there and started nothing,
      // and the leave then took it away; it stays instead.
      void withdrawInvites(() => true).then(async () => {
        if (presenceWanted) return
        await leaveTier('presence')
        sys(tr('Public list off, so you no longer appear to other users.'))
      })
    }
  })
  window.addEventListener('wt:cover-pictures', (e) => {
    coverPictures = !!(e as CustomEvent).detail
    showPictures()
  })
  window.addEventListener('wt:link-previews', (e) => {
    linkPreviews = !!(e as CustomEvent).detail
    if (!linkPreviews) for (const x of feedInner.querySelectorAll('.link-looks')) x.remove()
  })
  window.addEventListener('wt:cover-video', (e) => {
    coverVideo = !!(e as CustomEvent).detail
    recover()
  })
  /** Join every room this device wants: its own devices, nearby and the public list as
   *  switched, and its code room. A tier already joined is left as it is, and each join
   *  reports its own failure. The code room is the one held back, else the stored one;
   *  `mint` makes a fresh one where there is neither, as a first load does. */
  const connectRooms = async (mint: boolean) => {
    if (offline) return
    // A code held back wins over the room still open: it was asked for after that one.
    const held = pendingCode && pendingCode !== codeLabel ? pendingCode : ''
    const stored = normalizeJoinCode((await getItem<string>('join-code')) ?? '')
    const joinCode = held || (sessions.has('code') ? null : memberRoom ? memberRoom.code : stored.length >= 4 ? stored : mint ? generateJoinCode() : null)
    if (!held) pendingCode = ''
    await Promise.all([
      (async () => {
        try {
          await joinTier('personal', await personalRoom(await ensurePersonalSecret()))
        } catch {
          // reported by joinTier, or crypto is missing and the boot pass already said so
        }
      })(),
      nearbyWanted && !sessions.has('nearby') ? startNearby(false) : Promise.resolve(),
      presenceWanted && !sessions.has('presence') ? startPresence() : Promise.resolve(),
      joinCode ? setCode(joinCode) : Promise.resolve(),
    ])
  }
  /** Turn rooms off or back on, in every tab of this device: the others follow over
   *  'wt-rooms', since a tab left joined would keep the device reachable. Off leaves every
   *  room, withdraws what this device offered on the public list, closes the relay sockets
   *  and peer connections a left room keeps (session.ts disconnectAll), and keeps the code
   *  room's name for when they come back on. Changes run one at a time: an off issued while
   *  an on was still joining, or the reverse, otherwise left rooms joined under "Rooms off"
   *  or nothing joined under "Rooms on". */
  function setOffline(on: boolean, fromOtherTab = false): Promise<void> {
    const run = offlineSwitch.then(() => switchOffline(on, fromOtherTab))
    offlineSwitch = run.catch(() => {})
    return run
  }
  async function switchOffline(on: boolean, fromOtherTab: boolean): Promise<void> {
    if (on === offline) return
    offline = on
    holdReports(on)
    if (!fromOtherTab) {
      await setItem('p2p-off', on).catch(() => {})
      roomsChannel?.postMessage({ off: on })
    }
    if (on) {
      // With nobody left to get them, a microphone or a camera that stays open only makes one wonder what for.
      const shared = stopMedia()
      for (const peerId of [...inboundInvites.keys()]) dismissInvite(peerId)
      await withdrawInvites(() => true)
      // A code switch on its way finishes, or is held, before the rooms are left.
      await codeSwitch
      for (const tier of [...sessions.keys()]) await leaveTier(tier)
      stopLog() // the log relays are relays too: rooms off contacts none
      direct?.peopleChanged() // nor for letters
      engine?.disconnectAll()
      stopNearbyRetry()
      abortProbes() // nearby's STUN request for the public address, if one is still running
      nearbyState = 'off'
      updateCodeChip()
      syncCodeUrl()
      sys(
        [
          tr('Rooms off. This device is connected to no one: no paired devices, no nearby, no public list and no code room. Tools keep working.'),
          ...(shared ? [tr('What you were sharing has ended.')] : []),
        ].join(' '),
      )
    } else {
      engine?.reconnect()
      direct?.peopleChanged()
      sys(tr('Rooms on. Reconnecting...'))
      // A read-only tab joins no room: it only reopens its log.
      if (logView) await startLog({ kind: 'read', secret: logView })
      else {
        if (memberRoom && !roomLog) await startLog({ kind: 'member', secret: memberRoom.secret })
        await connectRooms(true)
      }
    }
    renderRoster()
    updateStatus()
  }
  roomsChannel?.addEventListener('message', (e) => {
    const off = (e.data as { off?: unknown } | null)?.off
    if (typeof off === 'boolean') void setOffline(off, true)
  })
  // A change made in another tab while this one was booting reached no listener; the stored
  // value carries it. Read inside the queue, so a switch made here meanwhile is written
  // before the read and a message that lands during it applies after.
  offlineSwitch = offlineSwitch.then(async () => switchOffline((await getItem<boolean>('p2p-off')) ?? false, true)).catch(() => {})

  // From Settings: this device's relay changed (null: removed). Rooms already joined use it
  // for every connection they build from now on; see ICE_SERVERS in session.ts.
  window.addEventListener('wt:turn', (e) => {
    const d = (e as CustomEvent<unknown>).detail
    turnServers = Array.isArray(d) ? (d as RTCIceServer[]) : null
    engine?.setTurnServers(turnServers)
    relayMissingSaid = false
    // A relay just set lets the rooms relay only held back connect now. Only those: rooms
    // already joined stay, and a code room stopped on purpose stays stopped.
    if (relayHeld && engine?.hasRelay()) {
      relayHeld = false
      void connectRooms(false)
    }
  })
  window.addEventListener('wt:nearby', (e) => {
    nearbyWanted = !!(e as CustomEvent).detail
    const has = sessions.get('nearby')
    if (nearbyWanted && !has) void startNearby()
    else if (!nearbyWanted) {
      stopNearbyRetry()
      nearbyState = 'off'
      if (has) void leaveTier('nearby').then(() => sys(tr('Nearby discovery off. You are invisible outside your rooms.')))
    }
  })

  // 4) join code: ready the moment you enter, so "let me give you my code" needs
  //    zero clicks. Reuse the code from last visit if there is one; only mint a fresh
  //    one for a first-timer. It announces nothing beyond setCode() putting it in the
  //    topbar chip and in the address bar.
  void (async () => {
    if (codeAsked) return // an invite link (#/join/...) already claimed the code room
    const saved = normalizeJoinCode(tabCode?.[1] ?? (await getItem<string>('join-code')) ?? '')
    const savedRoom = tabSecret || (tabCode ? undefined : await getItem<string>('log-room').catch(() => undefined))
    if (codeAsked) return
    // With rooms off the stored persistent room is still restored, joinless, so turning
    // rooms on opens it (openMemberRoom stops before any socket while offline).
    if (offline) {
      if (typeof savedRoom === 'string' && /^[A-Za-z0-9_-]{22}$/.test(savedRoom)) await openMemberRoom(savedRoom)
      else if (tabCode) pendingCode = saved
      return
    }
    if (typeof savedRoom === 'string' && /^[A-Za-z0-9_-]{22}$/.test(savedRoom)) {
      await openMemberRoom(savedRoom)
      if (memberRoom) return
    }
    await setCode(saved.length >= 4 ? saved : generateJoinCode())
  })().then(watchAgain)
}
