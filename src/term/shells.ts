// The computers in a room (ARCHITECTURE 5.8): Tools > Shells (src/tools/shells.ts) and the
// #/shell list (view.ts). urletc on a computer sits in the shell room of a join code and sends
// a signed hello to every peer that connects, naming the computer and its OS and saying whether
// it requires a password and asks before each connection; a watcher reads those hellos and
// never answers with a join, so no agent opens a channel, starts anything, asks anyone or
// writes an audit line for it. Each hello is verified over the DTLS fingerprints of the
// connection it came on, as view.ts does before it connects, so a hello replayed from another
// connection is not listed. An agent sends a fresh hello on every connection when its name or
// options change, and the list follows the latest. No xterm here: the console's Shells card
// loads this alone.

import type { Room } from 'trystero/nostr'
import { ExternalLink, Lock } from 'lucide'
import { t } from '../core/i18n'
import * as core from '../p2p/term-core.mjs'
import { icon, namedIcon } from '../shell/icons'
import { button, copyText, el, waitingText } from '../shell/ui'

type Derived = Awaited<ReturnType<typeof core.deriveShellRoom>>
/** A code's shell room, or its answers room, where its computers answer the AI chat (ask.ts). */
type Kind = core.RoomKind

/** One computer whose urletc answered in the room. `id` is its agent id (16 hex); `pw` is
 *  set when it requires a password, `ask` when someone there approves each device. */
export interface ShellAgent {
  id: string
  name: string
  os: string
  pw: boolean
  ask: boolean
  /** Whether it answers the AI chat, as it says itself: 'no-browser' when it has none to ask in,
   *  absent from a version that does not say. */
  answers?: 'on' | 'off' | 'no-browser'
  /** Whether its terminal opens at all; a version that does not say is there only with it on. */
  shell: boolean
  /** Whether it takes control of its mouse and keyboard, as it says itself; absent from a version
   *  that does not say, which closes a connection that sends it anything but a join. */
  control?: boolean
  /** It could, and somebody there turned that off. */
  controlOff: boolean
  /** Whether it sends its sound to a page on it, without the programs left out there. */
  sound: boolean
  /** Whether it says this page is open on that same computer. */
  here: boolean
  peerId: string
}

const bytes = (s: unknown, n: number): Uint8Array<ArrayBuffer> | null => {
  try {
    const b = core.fromB64u(String(s ?? ''))
    return b.length === n ? b : null
  } catch {
    return null
  }
}

// deriveShellRoom runs 200k PBKDF2 iterations, which a phone feels, and a list, its pins and
// the terminal it opens all need the same derivation.
const derivations = new Map<string, Promise<Derived>>()
const MAX_DERIVATIONS = 16

export function shellRoom(code: string): Promise<Derived> {
  let d = derivations.get(code)
  if (!d) {
    if (derivations.size >= MAX_DERIVATIONS) derivations.delete(derivations.keys().next().value as string)
    d = core.deriveShellRoom(code)
    d.catch(() => derivations.delete(code))
    derivations.set(code, d)
  }
  return d
}

/** An agent's hello, verified. `fps` are the connection's DTLS fingerprints, this side's
 *  first; `transcript` is what the agent signed, which the channel keys are bound to. */
export interface Hello {
  ak: Uint8Array<ArrayBuffer>
  eph: Uint8Array<ArrayBuffer>
  id: string
  name: string
  os: string
  pw: boolean
  ask: boolean
  fps: [string, string]
  transcript: Uint8Array<ArrayBuffer>
}

// pw and ask are 0 or 1; an absent one reads as 0, which the signature covers either way.
const flag = (v: unknown): boolean | null => (v === undefined || v === 0 ? false : v === 1 ? true : null)

/** The hello that came on connection `pc` in shell room `roomId`, or null when it is not one
 *  or its signature does not cover this connection, name, OS and options. */
export async function readHello(data: unknown, pc: RTCPeerConnection | undefined, roomId: string, kind: Kind = core.TERM_KIND): Promise<Hello | null> {
  const h = data as { [k: string]: unknown } | null
  const ak = bytes(h?.ak, 32)
  const eph = bytes(h?.eph, 32)
  const sig = bytes(h?.sig, 64)
  const name = typeof h?.name === 'string' ? h.name : ''
  const os = typeof h?.os === 'string' ? h.os : ''
  const pw = flag(h?.pw)
  const ask = flag(h?.ask)
  if (h?.t !== 'hello' || h.v !== core.TERM_VERSION || h.kind !== kind || !ak || !eph || !sig || pw === null || ask === null) return null
  if (core.normName(name) !== name || !core.OSES.includes(os)) return null
  const fps = core.dtlsFingerprints(pc)
  if (!fps) return null
  const transcript = core.helloTranscript(kind, roomId, eph, fps[1], fps[0], name, os, pw, ask)
  if (!(await core.verifyWith(ak, sig, transcript))) return null
  return { ak, eph, id: await core.agentId(ak), name, os, pw, ask, fps, transcript }
}

// ---------- pins ----------
//
// Anyone in a room can run urletc there under any name, so a device opening a computer by name
// accepts one agent for that name: the one it first opened under it, by pinKey (a hash of the
// derived room id and the name). The key keeps its first name, so pins already stored stay in
// one map; entries from before shell rooms hold an agent key, not an id, and are dropped on the
// next write.
const PINS_KEY = 'urletc-term-pins'
export const AGENT_ID = /^[0-9a-f]{16}$/

function readPins(): Record<string, string> {
  try {
    return (JSON.parse(localStorage.getItem(PINS_KEY) ?? '{}') as Record<string, string> | null) ?? {}
  } catch {
    return {}
  }
}

/** The agent id pinned for `name` in `code`'s shell room, or ''. */
export async function pinnedId(code: string, name: string): Promise<string> {
  const v = readPins()[await core.pinKey(await shellRoom(code), name)]
  return typeof v === 'string' && AGENT_ID.test(v) ? v : ''
}

/** Pins agent `id` for `name` in `code`'s shell room. A stored pin is kept unless `replace`,
 *  which only a person's confirm in the list passes. */
export async function pin(code: string, name: string, id: string, replace = false): Promise<void> {
  const key = await core.pinKey(await shellRoom(code), name)
  const pins = Object.fromEntries(Object.entries(readPins()).filter(([, v]) => typeof v === 'string' && AGENT_ID.test(v)))
  if (pins[key] && !replace) return
  pins[key] = id
  localStorage.setItem(PINS_KEY, JSON.stringify(pins))
}

// ---------- one room per code ----------

type Th = { [k: string]: string | number }

/** A list's or a terminal's way into `code`'s shell room. Trystero hands out one Room per room
 *  id, so every list and terminal of one code in a page shares it: frames, hellos and leaves go
 *  to each user, and a user that sets onHello is handed the latest hello of each peer connected
 *  already, which the agent sent as that connection opened. */
export interface ShellRoomUse {
  /** Resolves to the derived room once it is joined; rejects with why it could not be. */
  ready: Promise<core.DerivedRoom>
  peers(): Record<string, RTCPeerConnection>
  sendTh(data: Th, target: string): Promise<unknown>
  sendTf(data: Uint8Array<ArrayBuffer>, target: string): Promise<unknown>
  onHello: ((data: unknown, peerId: string) => void) | null
  /** What a computer says that is no hello: who has its mouse and keyboard (controlled.ts). */
  onNote: ((data: unknown, peerId: string) => void) | null
  onFrame: ((data: unknown, peerId: string) => void) | null
  onLeave: ((peerId: string) => void) | null
  /** Takes connection `peerId` for a join of this user's. The agent takes one join per hello,
   *  and a frame from it reaches every user, so a terminal and a command must never answer the
   *  same one: false when another user of the page holds it. */
  claim(peerId: string): boolean
  unclaim(peerId: string): void
  /** Asks the user that holds connection `peerId` for it, for a moment. */
  want(peerId: string): void
  onWanted: (() => void) | null
  /** Marks connection `peerId` as spent: a command's join answered its hello, or this page is
   *  about to close it. The computer's next hello comes on that connection once the command
   *  ends, or on a new one within seconds, so lists keep the computer meanwhile. */
  spend(peerId: string): void
  spent(peerId: string): boolean
  /** Stops this user. The room is left STAY_MS after its last list or terminal of the page. */
  release(): void
}

interface Joined {
  room: Room
  derived: core.DerivedRoom
  th: { send(data: Th, o: { target: string }): Promise<unknown> }
  tf: { send(data: Uint8Array<ArrayBuffer>, o: { target: string }): Promise<unknown> }
}
interface Hub {
  users: Set<ShellRoomUse>
  hellos: Map<string, unknown>
  claims: Map<string, ShellRoomUse>
  spent: Set<string>
  joined: Joined | null
  ready: Promise<Joined>
  /** Leaves the room, unless something uses it. */
  leave(): void
  timer: number
}

// How long a room nothing here uses stays joined. A computer that hears of this page through a relay
// just after the page left takes it back, and then waits 13 s for an answer it already missed, so a
// room left and joined again at once, as from a list to what was chosen in it, was that slow.
const STAY_MS = 5_000

// A computer that closes this page's connection says so, which the browser would notice only 10 s
// later. This end follows once the computer is out of the room, if that is why: an offer it makes on
// its way out, answered here, is waited for 15 s.
const BYE_MS = 1_000

const hubs = new Map<string, Hub>()
const leaving = new Map<string, Promise<void>>()

function openHub(code: string, relayOnly: boolean, kind: Kind): Hub {
  const key = `${kind}/${code}`
  let closed = false
  const hub: Hub = {
    users: new Set(),
    hellos: new Map(),
    claims: new Map(),
    spent: new Set(),
    joined: null,
    ready: Promise.resolve(null as unknown as Joined),
    leave() {
      if (closed || hub.users.size) return
      closed = true
      clearTimeout(hub.timer)
      if (hubs.get(key) === hub) hubs.delete(key)
      const done = hub.ready.then(
        (j) => j.room.leave().catch(() => {}),
        () => {},
      )
      leaving.set(key, done)
      void done.then(() => {
        unhook()
        if (leaving.get(key) === done) leaving.delete(key)
      })
    },
    timer: 0,
  }
  let unhook = () => {}
  hub.ready = (async () => {
    await leaving.get(key)
    const engine = await import('../p2p/session')
    const [both] = await Promise.all([shellRoom(code), engine.clockSynced()])
    const derived = kind === core.TERM_KIND ? both : both.answers
    if (closed) throw new Error(t('This room could not be joined.'))
    unhook = engine.beforeDisconnect(() => hub.leave())
    const room = engine.joinTermRoom(derived.roomId, derived.password, relayOnly)
    const th = room.makeAction<Th>('th')
    const tf = room.makeAction<Uint8Array<ArrayBuffer>>('tf')
    th.onMessage = (data, ctx) => {
      const what = (data as Partial<Th> | null)?.t
      if (what === 'bye') {
        const pc = room.getPeers()[ctx.peerId]
        return void setTimeout(() => pc?.close(), BYE_MS)
      }
      if (what !== 'hello') {
        for (const u of [...hub.users]) u.onNote?.(data, ctx.peerId)
        return
      }
      hub.hellos.set(ctx.peerId, data)
      hub.spent.delete(ctx.peerId)
      for (const u of [...hub.users]) u.onHello?.(data, ctx.peerId)
    }
    tf.onMessage = (data, ctx) => {
      for (const u of [...hub.users]) u.onFrame?.(data, ctx.peerId)
    }
    room.onPeerLeave = (peerId) => {
      hub.hellos.delete(peerId)
      hub.claims.delete(peerId)
      for (const u of [...hub.users]) u.onLeave?.(peerId)
      hub.spent.delete(peerId)
    }
    return (hub.joined = { room, derived, th, tf })
  })()
  return hub
}

/** Joins `code`'s shell room, or its answers room, for one list or terminal, or shares this
 *  page's join of it. */
export function useShellRoom(code: string, relayOnly: boolean, kind: Kind = core.TERM_KIND): ShellRoomUse {
  const key = `${kind}/${code}`
  let hub = hubs.get(key)
  if (!hub) {
    const made = openHub(code, relayOnly, kind)
    hubs.set(key, made)
    // The next one to try joins anew.
    made.ready.catch(() => hubs.get(key) === made && hubs.delete(key))
    hub = made
  }
  const h = hub
  clearTimeout(h.timer)
  let onHello: ShellRoomUse['onHello'] = null
  let released = false
  const use: ShellRoomUse = {
    ready: h.ready.then((j) => j.derived),
    peers: () => (released ? {} : (h.joined?.room.getPeers() ?? {})),
    sendTh: (data, target) => h.ready.then((j) => (released ? undefined : j.th.send(data, { target }))),
    sendTf: (data, target) => h.ready.then((j) => (released ? undefined : j.tf.send(data, { target }))),
    get onHello() {
      return onHello
    },
    set onHello(fn) {
      onHello = fn
      void h.ready.then(
        () =>
          queueMicrotask(() => {
            if (released || onHello !== fn || !fn) return
            for (const [peerId, data] of [...h.hellos]) fn(data, peerId)
          }),
        () => {},
      )
    },
    onNote: null,
    onFrame: null,
    onLeave: null,
    onWanted: null,
    want: (peerId) => h.claims.get(peerId)?.onWanted?.(),
    claim(peerId) {
      const holder = h.claims.get(peerId)
      if (released || (holder && holder !== use)) return false
      h.claims.set(peerId, use)
      return true
    },
    unclaim(peerId) {
      if (h.claims.get(peerId) !== use) return
      h.claims.delete(peerId)
      // Its hello was never answered, or another came since: the others passed it over meanwhile.
      if (h.hellos.has(peerId) && !h.spent.has(peerId)) for (const u of [...h.users]) if (u !== use) u.onHello?.(h.hellos.get(peerId), peerId)
    },
    spend(peerId) {
      h.spent.add(peerId)
    },
    spent: (peerId) => h.spent.has(peerId),
    release() {
      if (released) return
      released = true
      for (const peerId of [...h.claims.keys()]) use.unclaim(peerId)
      onHello = null
      use.onNote = null
      use.onFrame = null
      use.onLeave = null
      use.onWanted = null
      h.users.delete(use)
      clearTimeout(h.timer)
      if (!h.users.size) h.timer = window.setTimeout(() => h.leave(), STAY_MS)
    },
  }
  h.users.add(use)
  return use
}

// ---------- watching a room ----------

interface Sub {
  onChange(list: ShellAgent[]): void
  onError(message: string): void
}
interface Watch {
  subs: Set<Sub>
  list: ShellAgent[]
  error: string
  close(): void
}

// How long a list keeps a computer whose connection this page closed, or a command's agent did. It
// is back in 1 to 5 s, but one offer in a hundred or so fails, and Trystero makes the next one
// only 23 s later.
const REJOIN_MS = 45_000

// Every list of one room in this page shares a watch.
const watches = new Map<string, Watch>()

function openWatch(code: string, relayOnly: boolean, kind: Kind): Watch {
  let closed = false
  const use = useShellRoom(code, relayOnly, kind)
  const w: Watch = {
    subs: new Set(),
    list: [],
    error: '',
    close() {
      closed = true
      use.release()
    },
  }
  const byPeer = new Map<string, ShellAgent>()
  // One verification at a time per peer, then the latest hello that came meanwhile: a rename
  // sends a fresh one, and a peer sending many costs one verification each in turn. A leave
  // drops the peer's inbox, so a verification that ends after it lists nothing.
  const inbox = new Map<string, { next: unknown; has: boolean }>()
  const update = () => {
    // An agent that rejoined can briefly hold two connections; it is listed once.
    const byId = new Map<string, ShellAgent>()
    for (const a of byPeer.values()) byId.set(a.id, a)
    w.list = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    for (const s of [...w.subs]) s.onChange(w.list)
  }
  const hear = async (data: unknown, peerId: string, roomId: string) => {
    if (closed) return
    const busy = inbox.get(peerId)
    if (busy) {
      busy.next = data
      busy.has = true
      return
    }
    const box = { next: data, has: true }
    inbox.set(peerId, box)
    try {
      while (box.has && !closed && inbox.get(peerId) === box) {
        const d = box.next
        box.has = false
        const h = await readHello(d, use.peers()[peerId], roomId, kind)
        if (!h || closed || inbox.get(peerId) !== box) continue
        // Unsigned: what a computer says of itself, and which page is on it.
        const { ai, sh, ctl, snd, here } = d as { ai?: unknown; sh?: unknown; ctl?: unknown; snd?: unknown; here?: unknown }
        const answers = ai === 1 ? 'on' : ai === 0 ? 'off' : ai === 2 ? 'no-browser' : undefined
        byPeer.set(peerId, {
          id: h.id,
          name: h.name,
          os: h.os,
          pw: h.pw,
          ask: h.ask,
          answers,
          shell: sh !== 0,
          control: ctl === 1 ? true : ctl === 0 || ctl === 2 ? false : undefined,
          controlOff: ctl === 2,
          sound: snd === 1,
          here: here === 1,
          peerId,
        })
        update()
      }
    } finally {
      if (inbox.get(peerId) === box) inbox.delete(peerId)
    }
  }
  use.ready.then(
    (derived) => {
      use.onHello = (data, peerId) => void hear(data, peerId, derived.roomId).catch(() => {})
      use.onLeave = (peerId) => {
        inbox.delete(peerId)
        // The next connection has the same peer id: only an entry no hello has replaced by then
        // goes.
        const was = byPeer.get(peerId)
        if (was && use.spent(peerId))
          setTimeout(() => {
            if (closed || byPeer.get(peerId) !== was) return
            byPeer.delete(peerId)
            update()
          }, REJOIN_MS)
        else if (byPeer.delete(peerId)) update()
      }
    },
    (e: unknown) => {
      if (closed) return
      w.error = (e as Error).message || t('This room could not be joined.')
      for (const s of [...w.subs]) s.onError(w.error)
    },
  )
  return w
}

/**
 * Reports the computers in `code`'s shell room, sorted by name, to `onChange` until the
 * returned stop is called; `onError` gets why the room could not be joined (relay only without
 * a relay, for one). `relayOnly` is the device's setting, as the console and view.ts read it.
 * With `kind` it is the computers that answer the AI chat.
 */
export function watchShells(
  code: string,
  relayOnly: boolean,
  onChange: (list: ShellAgent[]) => void,
  onError: (message: string) => void = () => {},
  kind: Kind = core.TERM_KIND,
): () => void {
  const key = `${kind}/${code}`
  let w = watches.get(key)
  if (!w) {
    w = openWatch(code, relayOnly, kind)
    watches.set(key, w)
  }
  const watch = w
  const sub: Sub = {
    onChange: (list) => {
      // For the console, which says so where the room's link is copied.
      if (list.length && kind === core.TERM_KIND)
        window.dispatchEvent(new CustomEvent('wt:computers', { detail: { code, open: list.filter((a) => (a.shell || a.control) && !a.pw && !a.ask).map((a) => a.name) } }))
      onChange(list)
    },
    onError,
  }
  watch.subs.add(sub)
  // A second list of the same room starts from what the first has heard.
  queueMicrotask(() => {
    if (!watch.subs.has(sub)) return
    if (watch.error) onError(watch.error)
    else sub.onChange(watch.list)
  })
  return () => {
    if (!watch.subs.delete(sub) || watch.subs.size) return
    if (watches.get(key) === watch) watches.delete(key)
    watch.close()
  }
}

// ---------- the list ----------

const OS_LABEL: Record<string, string> = { linux: 'Linux', windows: 'Windows' } // i18n-ignore
// Rendezvous takes seconds, so an empty list reads as "looking" for a while before it says the
// room has no computer.
const LOOK_MS = 12_000
const looking = () => t('Looking for computers in this room…')
const empty = () => t('No computer in this room has urletc running with terminal access on. Download App puts it there.')

export interface ListOptions {
  /** Opens that computer's terminal. */
  open(agent: ShellAgent): void
  /** Opens it in a tab of its own instead, where the list offers that: the console's. */
  openTab?(agent: ShellAgent): void
  /** The clipboard write Copy link uses: a tool passes its ctx.clipboard.write. */
  write(text: string): Promise<void>
  /** In the console, whose router opens #/t/download in place; elsewhere it opens a tab. */
  inConsole?: boolean
}

/** Fills `host` with the computers in `code`'s shell room, each with Open and Copy link, until
 *  the returned stop is called; the stop resolves once the room is left. */
export function mountShellList(host: HTMLElement, code: string, relayOnly: boolean, o: ListOptions): () => void {
  const status = el('p', { class: 'small shell-status muted', role: 'status' }, waitingText(looking()))
  const rows = el('div', { class: 'shell-list' })
  // The way to put a computer here, from the start rather than after the wait.
  const get = el('p', { class: 'small shell-get' }, [el('a', { href: '/#/t/download', ...(o.inConsole ? {} : { target: '_blank', rel: 'noopener' }) }, [t('Download App')])])
  host.append(status, get, rows)
  let list: ShellAgent[] = []
  let error = ''
  let waited = false
  let stopped = false
  let seq = 0

  const open = async (a: ShellAgent, changed: boolean, inTab = false) => {
    if (changed) {
      const ok = confirm(
        t(
          '{name} is not the computer this device opened under that name before. urletc may have been installed again there, or another computer took the name.\n\nOpen it and trust it under this name from now on?',
          { name: a.name },
        ),
      )
      if (!ok) return
      await pin(code, a.name, a.id, true).catch(() => {})
    }
    if (stopped) return
    if (inTab && o.openTab) o.openTab(a)
    else o.open(a)
  }
  const row = (a: ShellAgent, changed: boolean): HTMLElement => {
    const openButton = button(t('Open'), () => void open(a, changed), 'small')
    openButton.setAttribute('aria-label', t('Open {name}', { name: a.name }))
    const tab = o.openTab ? button(icon(ExternalLink), () => void open(a, changed, true), 'ghost icon sm', t('Open {name} in a new tab', { name: a.name })) : null
    const copy = button(t('Copy link'), () => void copyText(core.shellLink(location.origin, code, a.id), o.write), 'ghost small')
    copy.setAttribute('aria-label', t('Copy link to {name}', { name: a.name }))
    return el('div', { class: 'shell-row' }, [
      el('strong', { class: 'shell-name', text: a.name }),
      ...(a.pw ? [namedIcon(Lock, t('Needs a password'), 'shell-lock')] : []),
      // The agent id's first 8 hex: `urletc status` and the tray's link show it in full.
      el('span', { class: 'muted small', text: `${OS_LABEL[a.os] ?? a.os} · ${a.id.slice(0, 8)}` }),
      ...(a.ask ? [el('span', { class: 'muted small shell-ask', text: t('Asks first') })] : []),
      el('span', { class: 'spacer' }),
      ...(a.shell ? [openButton, ...(tab ? [tab] : []), copy] : [el('span', { class: 'muted small', text: t('Terminal access is off there') })]),
      ...(changed ? [el('span', { class: 'shell-changed small', text: t('Not the computer that had this name before') })] : []),
    ])
  }
  const render = async () => {
    const mine = ++seq
    const changed = await Promise.all(
      list.map(async (a) => {
        const pinned = await pinnedId(code, a.name).catch(() => '')
        return !!pinned && pinned !== a.id
      }),
    )
    if (stopped || mine !== seq) return
    rows.replaceChildren(...list.map((a, i) => row(a, changed[i])))
    get.classList.toggle('hidden', list.length > 0)
    status.classList.toggle('muted', !error)
    status.classList.toggle('term-error', !!error)
    status.replaceChildren(...waitingText(error || (list.length ? '' : waited ? empty() : looking())))
  }
  const timer = setTimeout(() => {
    waited = true
    void render()
  }, LOOK_MS)
  const stop = watchShells(
    code,
    relayOnly,
    (next) => {
      list = next
      void render()
    },
    (message) => {
      error = message
      void render()
    },
  )
  return () => {
    stopped = true
    clearTimeout(timer)
    stop()
  }
}
