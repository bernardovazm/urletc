// Terminal access, browser end (ARCHITECTURE section 5.8). #/shell/<room>/<name>/<password>
// [/<agent id>] joins the Trystero room those values derive and waits for urletc
// (scripts/urletc.mjs) on that computer to speak first. Its output is drawn by xterm;
// keystrokes and the window size go back. Bare #/shell asks for the three values.
//
// The values leave the address bar at once and live on only in this tab's sessionStorage,
// with the tab's device key, so a reload reattaches to the same shell and closing the tab
// forgets both. Browser history still holds a link as first opened, until a new password.

import '@xterm/xterm/css/xterm.css'
import './xterm-style'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { createStore, del, entries, get, set } from 'idb-keyval'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from 'lucide'
import type { Room } from 'trystero/nostr'
import { getItem, setItem } from '../core/store'
import { holdUpdateWhile } from '../core/update-hold'
import * as core from '../p2p/term-core.mjs'
import type { ShellValues, TermChannel } from '../p2p/term-core.mjs'
import { icon } from '../shell/icons'
import { button, el, type Label } from '../shell/ui'

// These keys keep their first names, so values, device keys and pins already stored still count.
const VALUES_KEY = 'urletc-term-shell'
const DEV_KEY = 'urletc-term-device'
// Agent keys met on values typed without an agent id, by pinKey: a holder of the three values
// can pose as the agent, so later connections accept only the key met first.
const PINS_KEY = 'urletc-term-pins'
const HINT_MS = 30_000
const MAX_SHELLS = 3 // the agent's limit, named in its busy message

/** Moves a #/shell/… link's values into this tab's sessionStorage and leaves #/shell in the
 *  address bar. */
export function takeShellLink(): void {
  const fresh = core.parseShellLink(location.hash)
  if (fresh) sessionStorage.setItem(VALUES_KEY, JSON.stringify(fresh))
  if (location.hash !== '#/shell') history.replaceState(null, '', `${location.pathname}#/shell`)
}

function storedValues(): ShellValues | null {
  try {
    return JSON.parse(sessionStorage.getItem(VALUES_KEY) ?? 'null') as ShellValues | null
  } catch {
    return null
  }
}

function readPins(): Record<string, string> {
  try {
    return (JSON.parse(localStorage.getItem(PINS_KEY) ?? '{}') as Record<string, string> | null) ?? {}
  } catch {
    return {}
  }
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

const bytes = (s: unknown, n: number): Uint8Array<ArrayBuffer> | null => {
  try {
    const b = core.fromB64u(String(s ?? ''))
    return b.length === n ? b : null
  } catch {
    return null
  }
}

/** The page's frame: a bar with a status line, a note under it, and the body. */
function frame(app: HTMLElement, body: HTMLElement) {
  const status = el('span', { class: 'term-status' })
  const note = el('div', { class: 'term-note muted' })
  const bar = el('div', { class: 'term-bar' }, [el('strong', { text: 'Terminal' }), status])
  app.replaceChildren(el('div', { class: 'term-view' }, [bar, note, body]))
  const say = (text: string, hint = '') => {
    status.textContent = text
    note.textContent = hint
  }
  return { bar, note, say }
}

export async function mountTerm(app: HTMLElement): Promise<void> {
  takeShellLink()
  document.title = 'Terminal · urletc'
  const values = storedValues()
  if (values) await connect(app, values)
  else showForm(app)
}

function showForm(app: HTMLElement): void {
  const field = (label: string, name: string): [HTMLInputElement, HTMLElement] => {
    const input = el('input', { name, class: 'full', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }) as HTMLInputElement
    return [input, el('label', { class: 'stack' }, [el('span', { text: label }), input])]
  }
  const [room, roomField] = field('Room', 'room')
  const [name, nameField] = field('Name', 'name')
  const [password, passwordField] = field('Password', 'password')
  const error = el('p', { class: 'term-error small', role: 'alert' })
  const form = el('form', { class: 'term-form stack' }, [
    el('p', { class: 'muted', text: 'The room, name and password urletc shows on that computer.' }),
    roomField,
    nameField,
    passwordField,
    error,
    el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'primary', text: 'Connect' })]),
  ])
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const v = { room: core.normRoom(room.value), name: core.normName(name.value), password: core.normPassword(password.value), agent: '' }
    const bad = !v.room ? room : !v.name ? name : !v.password ? password : null
    if (bad) {
      error.textContent = bad === password ? 'The password is 12 letters and digits.' : `Check the ${bad.name}: letters, digits and dashes.`
      bad.focus()
      return
    }
    sessionStorage.setItem(VALUES_KEY, JSON.stringify(v))
    void mountTerm(app)
  })
  frame(app, form).say('Connect to a computer')
  room.focus()
}

async function connect(app: HTMLElement, v: ShellValues): Promise<void> {
  const screen = el('div', { class: 'term-screen' })
  const { bar, note, say } = frame(app, screen)
  const looking = `Looking for ${v.name}…`
  say(looking)

  if ((await getItem<boolean>('p2p-off')) ?? false) {
    say('Rooms are off')
    note.replaceChildren(
      el('span', { text: 'Rooms are off on this device, so it contacts no one. Turn them on to open this terminal. ' }),
      button(
        'Turn rooms on',
        () => {
          void setItem('p2p-off', false).then(() => location.reload())
        },
        'small',
      ),
    )
    return
  }

  const relayOnly = (await getItem<boolean>('relay-only')) ?? false
  const engine = await import('../p2p/session')
  engine.setTurnServers((await getItem<RTCIceServer[]>('turn-servers')) ?? null)
  const derived = await core.deriveShellRoom(v.room, v.name, v.password)
  const dev = await deviceKey()
  const code = await core.deviceCode(dev.pub)
  const pin = await core.pinKey(derived)
  const pinned = v.agent ? '' : (readPins()[pin] ?? '')
  let room: Room
  try {
    room = engine.joinTermRoom(derived.roomId, derived.password, relayOnly)
  } catch (e) {
    say('Not connected', (e as Error).message)
    return
  }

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
  term.open(screen)
  fit.fit()

  // Every agent that answers is heard until a STATE from one opens; that one is kept and the
  // other peers are closed.
  const peers = new Map<string, { channel: TermChannel; ak: string; opened: boolean }>()
  let agentPeer = ''
  let agentKey = ''
  let otherKey = false
  let ended = false
  let sendQ: Promise<unknown> = Promise.resolve()
  const tf = room.makeAction<Uint8Array<ArrayBuffer>>('tf')
  const th = room.makeAction<{ [k: string]: string | number }>('th')
  holdUpdateWhile(() => !!agentPeer && !ended)

  const send = (type: number, payload?: Uint8Array) => {
    const target = agentPeer
    const ch = peers.get(target)?.channel
    if (!ch || ended) return
    sendQ = sendQ.then(async () => tf.send(await ch.seal(type, payload), { target })).catch(() => {})
  }
  const close = (id: string) => {
    peers.delete(id)
    room.getPeers()[id]?.close()
  }
  const end = (text: string, hint = '') => {
    if (ended) return
    ended = true
    say(text, hint)
    term.options.disableStdin = true
    void room.leave()
  }
  const refused = () =>
    v.agent
      ? say('A computer answered, but not the one this link names.')
      : say('This is not the computer these values reached before: its key changed.', 'If it was set up again, open the link it shows there: a link names the computer it reaches.')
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
      note.textContent = 'A link to urletc printed in the terminal was not opened.'
      return
    }
    if ((u.protocol === 'https:' || u.protocol === 'http:') && confirm(`Open this link from the terminal?\n\n${u.host}\n${u.href}`))
      window.open(u.href, '_blank', 'noopener,noreferrer')
  }

  // A hello whose key exchange WebCrypto refuses (deriveBits throws on a small-order X25519
  // point) cannot come from a working agent: that peer is closed and the others still heard.
  th.onMessage = (data, ctx) => {
    void answerHello(data, ctx.peerId).catch(() => {
      if (ctx.peerId !== agentPeer) close(ctx.peerId)
    })
  }
  const answerHello = async (data: unknown, id: string) => {
    if (ended || agentPeer || peers.has(id)) return
    const h = data as { [k: string]: unknown }
    const ak = bytes(h?.ak, 32)
    const eph = bytes(h?.eph, 32)
    const sig = bytes(h?.sig, 64)
    if (h?.t !== 'hello' || h.v !== core.TERM_VERSION || h.kind !== core.TERM_KIND || !ak || !eph || !sig) return
    const akText = core.toB64u(ak)
    const want = agentKey || pinned
    if ((v.agent && (await core.agentId(ak)) !== v.agent) || (want && akText !== want)) {
      otherKey = true
      if (!agentPeer && !ended) refused()
      return
    }
    const fps = core.dtlsFingerprints(room.getPeers()[id])
    if (!fps) return
    const hello = core.helloTranscript(core.TERM_KIND, derived.roomId, eph, fps[1], fps[0])
    if (!(await core.verifyWith(ak, sig, hello))) return
    const mine = await core.newEphemeral()
    const mineRaw = await core.rawPublic(mine)
    const join = core.joinTranscript(core.TERM_KIND, derived.roomId, mineRaw, eph, fps[0], fps[1])
    const joinSig = await core.signWith(dev.privateKey, join)
    const channel = await core.openTermChannel({ ephPair: mine, theirEph: eph, psk: derived.psk, hello, join, agent: false })
    if (ended || agentPeer || peers.has(id)) return
    peers.set(id, { channel, ak: akText, opened: false })
    await th.send({ t: 'join', v: core.TERM_VERSION, eph: core.toB64u(mineRaw), dev: core.toB64u(dev.pub), sig: core.toB64u(joinSig) }, { target: id }).catch(() => {})
  }

  tf.onMessage = async (data, ctx) => {
    const id = ctx.peerId
    const p = peers.get(id)
    if (ended || !p || (p.opened && id !== agentPeer)) return
    // Only bytes: new Uint8Array() of an array-like object walks it element by element.
    if (!((data as unknown) instanceof Uint8Array || (data as unknown) instanceof ArrayBuffer)) return close(id)
    let f: { type: number; payload: Uint8Array<ArrayBuffer> }
    try {
      f = await p.channel.open(data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer))
    } catch {
      if (id === agentPeer) return end('Ended', 'The connection failed a security check and was closed.')
      return close(id)
    }
    if (!p.opened) {
      p.opened = true
      if (f.type !== core.F.STATE) return close(id)
      if (agentKey && p.ak !== agentKey) return end('Two computers answer to these values, so neither is trusted.', 'Ask for a new password on the right one.')
      if (agentPeer) return close(id)
      agentPeer = id
      agentKey = p.ak
      void touch(dev.id).catch(() => {})
      if (!v.agent && !pinned) localStorage.setItem(PINS_KEY, JSON.stringify({ ...readPins(), [pin]: p.ak }))
      for (const other of Object.keys(room.getPeers())) if (other !== id) close(other)
      // The agent names this device by the same code, so the two can be compared.
      say(`${v.name} · this device shows there as ${code}`)
      // The first frame asks for a shell; the agent replays its output on a reattach.
      sendSize()
      term.focus()
      return
    }
    if (f.type === core.F.OUT) term.write(f.payload)
    else if (f.type === core.F.BYE) {
      let reason = ''
      try {
        reason = String((core.decodeJson(f.payload) as { reason?: unknown })?.reason ?? '').slice(0, 300)
      } catch {
        // shown without one
      }
      if (reason === 'busy') end(`${v.name} already has ${MAX_SHELLS} devices connected.`)
      else end('Ended', reason || 'The other side ended the session.')
    }
  }

  room.onPeerLeave = (id) => {
    peers.delete(id)
    if (id !== agentPeer || ended) return
    agentPeer = ''
    say(looking, 'The connection dropped. The shell there waits 2 minutes for this tab to come back.')
  }

  const input = (b: Uint8Array) => {
    for (let i = 0; i < b.length; i += core.MAX_IN) send(core.F.IN, b.subarray(i, i + core.MAX_IN))
  }
  // A phone keyboard has no Esc, Tab, Ctrl or arrows, which a shell cannot do without, so a
  // touch screen gets a row of them. Ctrl applies to the next key typed.
  let ctrl = false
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
      ['Esc', () => input(Uint8Array.of(0x1b)), 'Escape'],
      ['Tab', () => input(Uint8Array.of(0x09)), 'Tab'],
      [icon(ArrowLeft), arrow('D'), 'Left'],
      [icon(ArrowDown), arrow('B'), 'Down'],
      [icon(ArrowUp), arrow('A'), 'Up'],
      [icon(ArrowRight), arrow('C'), 'Right'],
    ]
    const row = el('div', { class: 'term-keys' }, [ctrlKey, ...keys.map(([label, fn, title]) => button(label, fn, 'ghost small term-key', title))])
    // Keep focus in the terminal, so the on-screen keyboard stays up between keys.
    row.addEventListener('pointerdown', (e) => e.preventDefault())
    row.addEventListener('click', () => term.focus())
    screen.after(row)
  }
  let t = 0
  window.addEventListener('resize', () => {
    clearTimeout(t)
    t = window.setTimeout(sendSize, 150)
  })
  // Ctrl+Shift+C copies the selection; plain Ctrl+C stays the terminal's interrupt.
  const copySelection = () => {
    const sel = term.getSelection()
    if (sel) void navigator.clipboard.writeText(sel).catch(() => {})
  }
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
      copySelection()
      return false
    }
    return true
  })

  // Leaving ends the shell there; closing or reloading the tab does not, so a reload
  // reattaches. The room is left a moment after the BYE is handed over, which leaving at once
  // would drop with the connection.
  const leave = () => {
    sessionStorage.removeItem(VALUES_KEY)
    // Ended already (shell exited, busy, password changed): nothing is left to tell the agent,
    // and the reload shows the empty form.
    if (ended) return location.reload()
    const hint = agentPeer ? 'You left. The shell there has ended.' : 'You left.'
    send(core.F.BYE, core.encodeJson({ reason: 'left' }))
    void sendQ.then(() => setTimeout(() => end('Ended', hint), 200))
  }
  bar.append(el('span', { class: 'spacer' }), button('Copy selection', copySelection, 'ghost small'), button('Leave', leave, 'ghost small'))
  setTimeout(() => {
    if (!agentPeer && !ended && !otherKey) say('Still looking. urletc has to be running on that computer, and the room, name and password have to match.')
  }, HINT_MS)
}
