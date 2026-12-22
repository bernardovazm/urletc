// Terminal access, browser end (ARCHITECTURE section 5.8). #/shell/<code>/<agent> joins the
// shell room of that join code and waits for urletc (scripts/urletc.mjs) on that computer to
// speak first; <agent> is its agent id or its name. Its output is drawn by xterm; keystrokes
// and the window size go back. #/shell/<code> lists the room's computers (shells.ts), and
// bare #/shell asks for a room's link or code.
//
// A computer that requires a password (its hello says so) gets it typed here before the
// device answers: the channel's pre-shared key is then core.passwordPsk, so a first sealed
// frame that does not open means a wrong password. A computer that asks before each
// connection sends WAIT once the device's first frame has opened, and the view says who to
// ask until the shell's output starts.
//
// The code leaves the address bar at once and lives on only in this tab's sessionStorage,
// with the computer's password if one was typed and the tab's device key, so a reload
// reattaches to the same shell and closing the tab forgets them. Browser history still holds
// a link as first opened.

import '@xterm/xterm/css/xterm.css'
import './xterm-style'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { createStore, del, entries, get, set } from 'idb-keyval'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from 'lucide'
import { t, tp } from '../core/i18n'
import { getItem, setItem } from '../core/store'
import { holdUpdateWhile } from '../core/update-hold'
import * as core from '../p2p/term-core.mjs'
import type { TermChannel } from '../p2p/term-core.mjs'
import { icon } from '../shell/icons'
import { trackKeyboardInset } from '../shell/kb-inset'
import { button, el, setLabel, waitingText, type Label } from '../shell/ui'
import { AGENT_ID, mountShellList, pin, pinnedId, readHello, useShellRoom, type Hello } from './shells'

// These keys keep their first names, so a tab's device key still counts.
const TARGET_KEY = 'urletc-term-shell'
const DEV_KEY = 'urletc-term-device'
const HINT_MS = 30_000
const MAX_SHELLS = 3 // the agent's limit, named in its busy message
const oldLink = () =>
  t('This link was made by an earlier version of urletc and no longer works. Download the app again on that computer from the room you use; it then shows under Tools > Shells.')
const notARoom = () => t('That is not a room link or code.')

/** What this tab opens: a room's list (id and name ''), or one computer in it. A set id admits
 *  that agent only, and the name is then what it was listed under. `password` is the
 *  computer's, normalized, or ''. */
interface Target {
  code: string
  id: string
  name: string
  password: string
}

const store = (target: Target) =>
  sessionStorage.setItem(TARGET_KEY, JSON.stringify({ code: target.code, id: target.id, name: target.name, ...(target.password ? { password: target.password } : {}) }))

/** Moves a #/shell/… link into this tab's sessionStorage and leaves #/shell in the address
 *  bar. A link from before shell rooms holds a password, so it leaves too, as a marker. */
export function takeShellLink(): void {
  const hash = location.hash
  const fresh = core.parseShellLink(hash)
  if (fresh) store({ ...fresh, password: '' })
  else if (core.isOldShellLink(hash)) sessionStorage.setItem(TARGET_KEY, JSON.stringify({ old: true }))
  if (hash !== '#/shell') history.replaceState(null, '', `${location.pathname}#/shell`)
}

/** The stored target, 'old' for an earlier version's link or values, or null. */
function storedTarget(): Target | 'old' | null {
  let v: unknown
  try {
    v = JSON.parse(sessionStorage.getItem(TARGET_KEY) ?? 'null')
  } catch {
    return null
  }
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  // An earlier version stored {room, name, password, agent}.
  if (o.old === true || 'room' in o) return 'old'
  const code = core.normCode(o.code)
  if (!code || code !== o.code) return null
  const id = typeof o.id === 'string' && AGENT_ID.test(o.id) ? o.id : ''
  const name = typeof o.name === 'string' && core.normName(o.name) === o.name ? o.name : ''
  const password = (id || name) && core.normPassword(o.password) === o.password ? (o.password as string) : ''
  return { code, id, name, password }
}

/** Back to the list of `code`'s computers, on a fresh page: a terminal holds xterm, listeners
 *  and an update hold that a reload drops at once. */
function backToList(code: string): void {
  store({ code, id: '', name: '', password: '' })
  location.reload()
}

/** What a terminal does that depends on where it is. A page of its own (#/shell) keeps its
 *  target in the tab's storage, so a reload reattaches, and goes back to the room's list; one
 *  in the console (Tools > Shells) keeps nothing and closes. */
interface Place {
  remember(target: Target): void
  back(): void
  backLabel(): string
  /** Set by connect: ends the terminal without a goodbye, as closing its tab would. */
  dispose?: () => void
}
const pagePlace = (code: string): Place => ({ remember: store, back: () => backToList(code), backLabel: () => t('Back to the list') })

/** A terminal inside the console (Tools > Shells): the session a tab of its own would hold,
 *  with this page's device key, so it reattaches like a reload when opened again within the
 *  2 minutes the shell there waits. `done` removes it once left. The returned function ends it
 *  without a goodbye, as closing a tab does, for a card that goes away. */
export function openTerminal(host: HTMLElement, agent: { code: string; id: string; name: string }, done: () => void): () => void {
  // Leaving disposes too: the Terminal holds window listeners for the page's life, and a leave
  // pressed before the room was ready has to stop the connect still on its way.
  const place: Place = {
    remember: () => {},
    back: () => {
      place.dispose?.()
      done()
    },
    backLabel: () => t('Close'),
  }
  void connect(host, { ...agent, password: '' }, place)
  return () => place.dispose?.()
}

/** This tab's device key, which the agent keeps a shell under: a reload is the same device,
 *  another tab is not. Non-extractable, in IndexedDB under a random id that only this tab's
 *  sessionStorage holds. A key is marked in use as it loads, as a STATE opens and every hour
 *  while its page is open; one unmarked for a day and claimed by no open page is deleted as
 *  a terminal tab opens. */
const keyStore = createStore('wt-term', 'keys')
const KEY_LIFE = 24 * 3_600_000
type Held = { pair: CryptoKeyPair; pub: Uint8Array<ArrayBuffer>; ts: number }
type Device = { id: string; privateKey: CryptoKey; pub: Uint8Array<ArrayBuffer> }

// Duplicate tab copies sessionStorage, device id included, and the agent hands a device's
// shell to its newest connection, so two pages on one id would take it from each other every
// few seconds. Each page holds a Web Lock on its id for its whole life; a reloaded page waits
// a moment for the lock the old document releases as it unloads.
const DEV_LOCK = 'urletc-term-dev:'
const CLAIM_WAIT = 1_500
const lockManager = () => (navigator as { locks?: LockManager }).locks

/** Holds the lock on device id `id` until this page goes away; false if another open page
 *  holds it. Without Web Locks every claim succeeds, as before them. */
async function claim(id: string): Promise<boolean> {
  const locks = lockManager()
  if (!locks) return true
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), CLAIM_WAIT)
  try {
    await new Promise<void>((granted, refused) => {
      locks
        .request(DEV_LOCK + id, { signal: stop.signal }, () => {
          granted()
          return new Promise<never>(() => {})
        })
        .catch(refused)
    })
    return true
  } catch {
    return !stop.signal.aborted
  } finally {
    clearTimeout(timer)
  }
}

/** Device ids an open page holds or is waiting for. */
async function claimedIds(): Promise<Set<string>> {
  const snap = await lockManager()
    ?.query()
    .catch(() => undefined)
  return new Set([...(snap?.held ?? []), ...(snap?.pending ?? [])].flatMap((l) => (l.name?.startsWith(DEV_LOCK) ? [l.name.slice(DEV_LOCK.length)] : [])))
}

async function touch(id: string): Promise<void> {
  const held = await get<Held>(id, keyStore)
  if (held) await set(id, { ...held, ts: Date.now() } satisfies Held, keyStore)
}

async function loadDevice(): Promise<Device> {
  let id = sessionStorage.getItem(DEV_KEY)
  if (id && !(await claim(id))) id = null
  const claimed = await claimedIds()
  for (const [k, v] of await entries<string, Held>(keyStore)) if (k !== id && !claimed.has(k) && !(Date.now() - (v?.ts ?? 0) < KEY_LIFE)) await del(k, keyStore)
  let held = id ? await get<Held>(id, keyStore) : undefined
  if (held && id) await set(id, (held = { ...held, ts: Date.now() }), keyStore)
  else {
    const pair = (await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])) as CryptoKeyPair
    held = { pair, pub: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)), ts: Date.now() }
    id = crypto.randomUUID()
    await claim(id)
    await set(id, held, keyStore)
    sessionStorage.setItem(DEV_KEY, id)
  }
  const mine = id
  setInterval(() => void touch(mine).catch(() => {}), 3_600_000)
  return { id, privateKey: held.pair.privateKey, pub: held.pub }
}

// Once per page: a second claim would wait on this page's own lock and take a new id.
let device: Promise<Device> | undefined
const deviceKey = (): Promise<Device> =>
  (device ??= loadDevice().catch((e: unknown) => {
    device = undefined
    throw e
  }))

type Frame = { bar: HTMLElement; note: HTMLElement; say: (text: string, hint?: string, title?: string) => void }

/** The page's frame: a bar with a status line, a note under it, and the body. */
function frame(app: HTMLElement, body: HTMLElement): Frame {
  const status = el('span', { class: 'term-status' })
  const note = el('div', { class: 'term-note muted' })
  const bar = el('div', { class: 'term-bar' }, [el('strong', { text: t('Terminal') }), status])
  app.replaceChildren(el('div', { class: 'term-view' }, [bar, note, body]))
  const say = (text: string, hint = '', title = '') => {
    status.replaceChildren(...waitingText(text))
    status.title = title
    note.textContent = hint
  }
  return { bar, note, say }
}

/** The device's Rooms off and relay settings, applied as the console applies them. Rooms off
 *  makes this page contact no one: it says so, offers to turn them on, and gives null; else
 *  whether relay only is on. */
async function network(f: Frame, where: 'list' | 'terminal'): Promise<boolean | null> {
  if ((await getItem<boolean>('p2p-off')) ?? false) {
    f.say(t('Rooms are off'))
    f.note.replaceChildren(
      el('span', {
        text:
          where === 'terminal'
            ? t('Rooms are off on this device, so it contacts no one. Turn them on to open this terminal. ')
            : t("Rooms are off on this device, so it contacts no one. Turn them on to see this room's computers. "),
      }),
      button(t('Turn rooms on'), () => void setItem('p2p-off', false).then(() => location.reload()), 'small'),
    )
    return null
  }
  const engine = await import('../p2p/session')
  engine.setTurnServers((await getItem<RTCIceServer[]>('turn-servers')) ?? null)
  return (await getItem<boolean>('relay-only')) ?? false
}

export async function mountTerm(app: HTMLElement): Promise<void> {
  takeShellLink()
  // The page is 100dvh with the touch key row at its foot, which the keyboard would cover
  // whenever it is up, the only time the row is needed.
  trackKeyboardInset()
  document.title = t('Terminal · urletc')
  const target = storedTarget()
  if (target === 'old' || !target) showField(app, target === 'old')
  else if (target.id || target.name) await connect(app, target)
  else await showList(app, target.code)
}

/** One field for a room's link or code. A link that names a computer opens it at once. */
function showField(app: HTMLElement, old: boolean): void {
  const input = el('input', { name: 'room', class: 'full', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }) as HTMLInputElement
  const error = el('p', { class: 'term-error small', role: 'alert' })
  const form = el('form', { class: 'term-form stack' }, [
    ...(old ? [el('p', { class: 'term-elsewhere small', text: oldLink() })] : []),
    el('label', { class: 'stack' }, [el('span', { text: t('Room link or code') }), input]),
    el('p', { class: 'muted small', text: t("Paste the link of the room the computer is in, or type the room's code.") }),
    error,
    el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'primary', text: t('Show computers') })]),
  ])
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const shell = core.parseShellLink(input.value)
    const code = shell?.code ?? core.parseRoomInput(input.value)
    if (!code) {
      error.textContent = core.isOldShellLink(input.value) ? oldLink() : notARoom()
      input.focus()
      return
    }
    store({ ...(shell ?? { code, id: '', name: '' }), password: '' })
    void mountTerm(app)
  })
  frame(app, form).say(t('Open a computer'))
  input.focus()
}

/** The computers in `code`'s shell room. Open connects in this tab once the list has left
 *  the room, which the terminal then joins again. */
async function showList(app: HTMLElement, code: string): Promise<void> {
  const body = el('div', { class: 'term-form term-list stack' })
  const f = frame(app, body)
  f.say(t('Computers in {code}', { code: code.toUpperCase() }))
  let stop = async (): Promise<void> => {}
  let gone = false
  const change = () => {
    gone = true
    void stop()
    sessionStorage.removeItem(TARGET_KEY)
    showField(app, false)
  }
  f.bar.append(el('span', { class: 'spacer' }), button(t('Change room'), change, 'ghost small'))
  const relayOnly = await network(f, 'list')
  if (relayOnly === null || gone) return
  stop = mountShellList(body, code, relayOnly, {
    open: (a) => {
      if (gone) return
      gone = true
      void stop().then(() => {
        store({ code, id: a.id, name: a.name, password: '' })
        return mountTerm(app)
      })
    },
    write: (text) => navigator.clipboard.writeText(text),
  })
}

async function connect(app: HTMLElement, target: Target, place: Place = pagePlace(target.code)): Promise<void> {
  let disposed = false
  place.dispose = () => {
    disposed = true
  }
  const screen = el('div', { class: 'term-screen' })
  const f = frame(app, screen)
  const { bar, note, say } = f
  let label = target.name || t('the computer {id}', { id: target.id.slice(0, 8) })
  const looking = () => t('Looking for {name}…', { name: label })
  // Leaving is open from the start: a computer that never answers is left without waiting.
  let onLeave = () => place.back()
  const leaveButton = button(t('Leave'), () => onLeave(), 'ghost small')
  bar.append(el('span', { class: 'spacer' }), leaveButton)
  say(looking())

  const relayOnly = await network(f, 'terminal')
  if (relayOnly === null) return void setLabel(leaveButton, place.backLabel())
  const dev = await deviceKey()
  const mark = await core.deviceCode(dev.pub)
  // By id, that agent only. By name, the agent pinned under that name in this room, or else
  // the first of that name to complete.
  const required = target.id || (await pinnedId(target.code, target.name))
  if (disposed) return
  // Shared with a list of the same room on this page, which Trystero joins once.
  const room = useShellRoom(target.code, relayOnly)
  let derived: Awaited<typeof room.ready>
  try {
    derived = await room.ready
  } catch (e) {
    void room.release()
    say(t('Not connected'), (e as Error).message)
    setLabel(leaveButton, place.backLabel())
    return
  }
  if (disposed) return void room.release()

  const term = new Terminal({
    cursorBlink: true,
    scrollback: 5000,
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'monospace',
    fontSize: 14,
    theme: { background: '#060707', foreground: '#e8e8e8', cursor: '#ffffff' },
    linkHandler: {
      allowNonHttpProtocols: false,
      activate: (_e, uri) => openLink(uri),
    },
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  // FitAddon sizes the terminal to its parent's computed height and width, which under
  // border-box include the parent's padding, so a padded parent got a terminal about one
  // row and one column too large and two scrollbars of its own beside xterm's. The padding
  // stays on .term-screen and the terminal goes in an unpadded box inside it.
  const host = el('div', { class: 'term-host' })
  screen.append(host)
  term.open(host)
  fit.fit()

  // The password of a computer that requires one: kept from this tab's storage, or typed here
  // when its hello says pw. The hello waits in `held` meanwhile, since the join it gets has to
  // be sealed under the password.
  let password = target.password
  let held: { h: Hello; id: string } | null = null
  let asking = false
  const pwInput = el('input', { name: 'password', class: 'full', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }) as HTMLInputElement
  const pwLabel = el('span')
  const pwError = el('p', { class: 'term-error small', role: 'alert' })
  const pwForm = el('form', { class: 'term-form stack hidden' }, [
    el('label', { class: 'stack' }, [pwLabel, pwInput]),
    pwError,
    el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'primary', text: t('Connect') })]),
  ])
  screen.before(pwForm)
  const askPassword = (name: string, error: string) => {
    if (!asking) pwInput.value = ''
    asking = true
    pwLabel.textContent = t('Password for {name}', { name })
    pwError.textContent = error
    pwForm.classList.remove('hidden')
    screen.classList.add('hidden')
    say(t('{name} requires a password', { name }))
    pwInput.focus()
  }
  const hidePassword = () => {
    if (!asking) return
    asking = false
    pwForm.classList.add('hidden')
    screen.classList.remove('hidden')
    fit.fit()
    say(looking())
  }

  // Every computer in the room says hello; only the target is answered with a join, and the
  // others stay connected, unanswered, as they would to a list. The first target connection
  // whose STATE opens is kept.
  // `pw` is the password this connection's join was sealed under, '' for none.
  const peers = new Map<string, { channel: TermChannel; id: string; name: string; opened: boolean; pw: string }>()
  // Connections whose join is being made: a fresh hello on one meanwhile is not answered too.
  const answering = new Set<string>()
  // Agent ids answering to the name before one completes, when no pin chose one.
  const candidates = new Set<string>()
  let agentPeer = ''
  let agentId = ''
  let otherKey = false
  let ended = false
  // The agent sent WAIT: someone at the computer is being asked, until the shell's output.
  let approval = false
  let connectedAs: [string, string, string] = ['', '', '']
  let left: Promise<void> = Promise.resolve()
  let sendQ: Promise<unknown> = Promise.resolve()
  holdUpdateWhile(() => !!agentPeer && !ended)

  const send = (type: number, payload?: Uint8Array) => {
    const target = agentPeer
    const ch = peers.get(target)?.channel
    if (!ch || ended) return
    sendQ = sendQ.then(async () => room.sendTf(await ch.seal(type, payload), target)).catch(() => {})
  }
  const close = (id: string) => {
    peers.delete(id)
    room.peers()[id]?.close()
  }
  const end = (text: string, hint = '') => {
    if (ended) return
    ended = true
    say(text, hint)
    term.options.disableStdin = true
    setLabel(leaveButton, place.backLabel())
    left = room.release().catch(() => {})
  }
  const refused = () => {
    otherKey = true
    if (!agentPeer && !ended)
      say(
        t('{name} here is not the computer this device opened under that name before.', { name: target.name }),
        t("If urletc was installed again there, open it from this room's list, which asks before trusting it."),
      )
  }
  const sendSize = () => {
    fit.fit()
    if (agentPeer) send(core.F.RESIZE, core.encodeSize(term.cols, term.rows))
  }

  function openLink(uri: string): void {
    let u: URL
    try {
      u = new URL(uri)
    } catch {
      return
    }
    // From a terminal, a link to this app could pair a device or join a room (any `cat` of
    // a file can print one), so it is never followed from here.
    if (u.origin === location.origin) {
      note.textContent = t('A link to urletc printed in the terminal was not opened.')
      return
    }
    if ((u.protocol === 'https:' || u.protocol === 'http:') && confirm(t('Open this link from the terminal?\n\n{host}\n{href}', { host: u.host, href: u.href })))
      window.open(u.href, '_blank', 'noopener,noreferrer')
  }

  // A hello whose key exchange WebCrypto refuses (deriveBits throws on a small-order X25519
  // point) cannot come from a working agent: that peer is closed and the others still heard.
  room.onHello = (data, id) => {
    void answerHello(data, id).catch(() => {
      if (id !== agentPeer) close(id)
    })
  }
  const answerHello = async (data: unknown, id: string) => {
    if (ended || agentPeer || peers.has(id) || answering.has(id)) return
    const h = await readHello(data, room.peers()[id], derived.roomId)
    if (!h || ended || agentPeer || peers.has(id) || answering.has(id)) return
    if (target.id ? h.id !== target.id : h.name !== target.name) return
    const want = agentId || required
    if (want && h.id !== want) return refused()
    if (!want) {
      candidates.add(h.id)
      if (candidates.size > 1)
        return end(t('Two computers answer to {name} in this room: use the link with its id.', { name: target.name }), t("This room's list has a link for each, under Copy link."))
    }
    if (h.pw && !password) {
      held = { h, id }
      // Asking already, after a wrong one: its message stays.
      if (!asking) askPassword(h.name, '')
      return
    }
    if (held?.id === id) held = null
    if (!h.pw) hidePassword()
    await answer(h, id, h.pw ? password : '')
  }

  // 200k PBKDF2 iterations per password, so a reconnect reuses the key of the last try.
  const psks = new Map<string, Promise<Uint8Array>>()
  const pskFor = (h: Hello, pw: string): Promise<Uint8Array> => {
    if (!pw) return Promise.resolve(derived.psk)
    const k = `${h.id}|${pw}`
    let psk = psks.get(k)
    if (!psk) psks.set(k, (psk = core.passwordPsk(derived, h.id, pw)))
    return psk
  }
  const answer = async (h: Hello, id: string, pw: string) => {
    answering.add(id)
    try {
      const mine = await core.newEphemeral()
      const mineRaw = await core.rawPublic(mine)
      const join = core.joinTranscript(core.TERM_KIND, derived.roomId, mineRaw, h.eph, h.fps[0], h.fps[1])
      const joinSig = await core.signWith(dev.privateKey, join)
      const channel = await core.openTermChannel({ ephPair: mine, theirEph: h.eph, psk: await pskFor(h, pw), hello: h.transcript, join, agent: false })
      if (ended || agentPeer || peers.has(id) || !room.peers()[id]) return
      peers.set(id, { channel, id: h.id, name: h.name, opened: false, pw })
      await room.sendTh({ t: 'join', v: core.TERM_VERSION, eph: core.toB64u(mineRaw), dev: core.toB64u(dev.pub), sig: core.toB64u(joinSig) }, id).catch(() => {})
    } finally {
      answering.delete(id)
    }
  }

  pwForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const pw = core.normPassword(pwInput.value)
    if (!pw) {
      pwError.textContent = t('The password is 12 letters and digits.')
      pwInput.focus()
      return
    }
    password = pw
    place.remember({ ...target, password })
    hidePassword()
    const waiting = held
    held = null
    if (waiting && room.peers()[waiting.id])
      void answer(waiting.h, waiting.id, pw).catch(() => {
        if (waiting.id !== agentPeer) close(waiting.id)
      })
  })

  // The agent sealed its first frame under its password, so one that does not open says the
  // password typed is wrong. That connection is closed, and the hello of the next one waits
  // for the password typed again.
  const wrongPassword = (id: string, name: string) => {
    close(id)
    if (ended || agentPeer) return
    password = ''
    place.remember({ ...target, password: '' })
    askPassword(name, t('Wrong password.'))
  }

  room.onFrame = (data, id) => void receive(data, id)
  const receive = async (data: unknown, id: string) => {
    const p = peers.get(id)
    if (ended || !p || (p.opened && id !== agentPeer)) return
    // Only bytes: new Uint8Array() of an array-like object walks it element by element.
    if (!((data as unknown) instanceof Uint8Array || (data as unknown) instanceof ArrayBuffer)) return close(id)
    let f: { type: number; payload: Uint8Array<ArrayBuffer> }
    try {
      f = await p.channel.open(data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer))
    } catch {
      if (id === agentPeer) return end(t('Ended'), t('The connection failed a security check and was closed.'))
      if (!p.opened && p.pw) return wrongPassword(id, p.name)
      return close(id)
    }
    if (!p.opened) {
      p.opened = true
      if (f.type !== core.F.STATE) return close(id)
      if (agentPeer) return close(id)
      agentPeer = id
      agentId = p.id
      label = p.name
      void touch(dev.id).catch(() => {})
      // The name opens this computer alone from now on, unless another was pinned under it
      // first; and a reload of this tab reaches this agent only.
      void pin(target.code, p.name, p.id).catch(() => {})
      place.remember({ code: target.code, id: p.id, name: p.name, password: p.pw })
      // The agent names this device by the same code, so the two can be compared. It matters
      // while someone there is asked to allow it, which says it in full; once in, the name is
      // enough on the bar and the code is on hover.
      connectedAs = [p.name, '', t('This device shows there as {mark}.', { mark })]
      say(...connectedAs)
      // The first frame asks for a shell; the agent replays its output on a reattach.
      sendSize()
      term.focus()
      return
    }
    // Output, or a fresh STATE, means the device was let in.
    if (approval && (f.type === core.F.OUT || f.type === core.F.STATE)) {
      approval = false
      say(...connectedAs)
    }
    if (f.type === core.F.OUT) term.write(f.payload)
    else if (f.type === core.F.WAIT) {
      // The tray's question names this device in capitals.
      approval = true
      say(t('Waiting for someone at {label} to allow this device. It shows there as {mark}.', { label, mark: mark.toUpperCase() }))
    } else if (f.type === core.F.BYE) {
      let reason = ''
      try {
        reason = String((core.decodeJson(f.payload) as { reason?: unknown })?.reason ?? '').slice(0, 300)
      } catch {
        // shown without one
      }
      if (reason === 'busy') end(tp(MAX_SHELLS, '{name} already has {n} device connected.', '{name} already has {n} devices connected.', { name: label }))
      else end(t('Ended'), reason || t('The other side ended the session.'))
    }
  }

  room.onLeave = (id) => {
    peers.delete(id)
    if (held?.id === id) held = null
    if (id !== agentPeer || ended) return
    agentPeer = ''
    approval = false
    say(looking(), t('The connection dropped. The shell there waits 2 minutes for this tab to come back.'))
  }

  const input = (b: Uint8Array) => {
    for (let i = 0; i < b.length; i += core.MAX_IN) send(core.F.IN, b.subarray(i, i + core.MAX_IN))
  }
  // A phone keyboard has no Esc, Tab, Ctrl or arrows, which a shell cannot do without, so a
  // touch screen gets a row of them. Ctrl applies to the next key typed.
  let ctrl = false
  // i18n-ignore
  const ctrlKey = button('Ctrl', () => setCtrl(!ctrl), 'ghost small term-key')
  const setCtrl = (on: boolean) => {
    ctrl = on
    ctrlKey.classList.toggle('on', on)
    ctrlKey.setAttribute('aria-pressed', String(on))
  }
  term.onData((d) => {
    if (ctrl && d.length === 1) {
      const c = d.toUpperCase().charCodeAt(0)
      setCtrl(false)
      if (c >= 0x40 && c <= 0x5f) return input(Uint8Array.of(c & 0x1f))
    }
    input(new TextEncoder().encode(d))
  })
  term.onBinary((d) => input(Uint8Array.from(d, (c) => c.charCodeAt(0) & 255)))
  if (matchMedia('(pointer: coarse)').matches) {
    const arrow = (k: string) => () => input(new TextEncoder().encode(`\x1b${term.modes.applicationCursorKeysMode ? 'O' : '['}${k}`))
    const keys: Array<[Label, () => void, string]> = [
      // i18n-ignore: key names
      ['Esc', () => input(Uint8Array.of(0x1b)), 'Escape'],
      // i18n-ignore: key names
      ['Tab', () => input(Uint8Array.of(0x09)), 'Tab'],
      [icon(ArrowLeft), arrow('D'), t('Left')],
      [icon(ArrowDown), arrow('B'), t('Down')],
      [icon(ArrowUp), arrow('A'), t('Up')],
      [icon(ArrowRight), arrow('C'), t('Right')],
    ]
    const row = el('div', { class: 'term-keys' }, [ctrlKey, ...keys.map(([label, fn, title]) => button(label, fn, 'ghost small term-key', title))])
    // Keep focus in the terminal, so the on-screen keyboard stays up between keys.
    row.addEventListener('pointerdown', (e) => e.preventDefault())
    row.addEventListener('click', () => term.focus())
    screen.after(row)
  }
  // The screen, not the window: in the console the card's width sets it.
  let timer = 0
  const resized = new ResizeObserver(() => {
    clearTimeout(timer)
    timer = window.setTimeout(sendSize, 150)
  })
  resized.observe(screen)
  // Ctrl+Shift+C copies the selection; plain Ctrl+C stays the terminal's interrupt.
  const copySelection = () => {
    const sel = term.getSelection()
    if (sel) void navigator.clipboard.writeText(sel).catch(() => {})
  }
  // xterm takes Tab and Shift+Tab as input, so the keyboard alone could not leave the screen:
  // Ctrl+] moves focus to Leave, the key urletc connect leaves a shell with.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
      copySelection()
      return false
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key === ']') {
      if (e.type === 'keydown') {
        e.preventDefault()
        leaveButton.focus()
      }
      return false
    }
    return true
  })
  term.textarea?.setAttribute('aria-keyshortcuts', 'Control+BracketRight')
  leaveButton.title = t('Ctrl+] moves here from the terminal')

  // Leaving ends the shell there and returns to the room's list; closing or reloading the tab
  // does not, so a reload reattaches. The room is left a moment after the BYE is handed over,
  // which leaving at once would drop with the connection.
  onLeave = () => {
    // Ended already (shell exited, busy, access turned off): nothing is left to tell the agent.
    if (ended) return void left.then(() => place.back())
    send(core.F.BYE, core.encodeJson({ reason: 'left' }))
    void sendQ.then(() =>
      setTimeout(() => {
        end(t('Ended'), agentPeer ? t('You left. The shell there has ended.') : t('You left.'))
        void left.then(() => place.back())
      }, 200),
    )
  }
  leaveButton.before(button(t('Copy selection'), copySelection, 'ghost small'))
  place.dispose = () => {
    if (!ended) {
      // No goodbye: the shell there waits for this device, as for a closed tab. This page may
      // stay in the room for its list, so the agent's connection is closed for it to see the
      // device go, and a later open gets a fresh hello.
      ended = true
      if (agentPeer) room.peers()[agentPeer]?.close()
    }
    clearTimeout(hint)
    clearTimeout(timer)
    resized.disconnect()
    void room.release()
    term.dispose()
  }
  const hint = setTimeout(() => {
    if (!agentPeer && !ended && !otherKey && !asking)
      say(t('Still looking for {name}.', { name: label }), t('urletc has to be running on that computer, in this room, with terminal access on.'))
  }, HINT_MS)
}
