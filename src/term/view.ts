// Terminal share, browser end (ARCHITECTURE section 5.8). A #/watch/<K‖A> or #/control/<K‖A>
// link joins the one Trystero room derived from it and waits for the host agent
// (scripts/urletc-term.mjs) to speak first. Only a peer whose handshake key hashes to A is
// answered, with this tab's device key; the agent's sealed output is drawn by xterm. With a
// control link, keystrokes and the window size go back once the agent admits this device.
//
// The capability leaves the address bar as soon as it is read and lives on only in this
// tab's sessionStorage, with the tab's device key, so a reload reconnects the same device and
// closing the tab forgets both. Browser history still holds the address as first opened; what
// that copy can do is bounded by the session's time limit, the watch link's viewer cap and the
// control link's pinning to the first device let in.

import '@xterm/xterm/css/xterm.css'
import './xterm-style'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { createStore, del, entries, get, set } from 'idb-keyval'
import type { Room } from 'trystero/nostr'
import { getItem, setItem } from '../core/store'
import { holdUpdateWhile } from '../core/update-hold'
import * as core from '../p2p/term-core.mjs'
import type { TermChannel, TermKind } from '../p2p/term-core.mjs'
import { button, el } from '../shell/ui'
import { createScreenView, type ScreenView } from './screen-view'

const LINK_KEY = 'urletc-term-link'
const DEV_KEY = 'urletc-term-device'
const HINT_MS = 30_000

interface AgentState {
  role: 'viewer' | 'controller' | 'pending' | 'refused'
  mode?: 'term' | 'screen'
  label: string
  cols?: number
  rows?: number
  width?: number
  height?: number
  locked?: boolean
  ttlEnd: number
  viewers: number
  controlled: boolean
  frozen: boolean
}

interface Hello {
  t: string
  v: number
  kind: string
  ak: string
  eph: string
  sig: string
}

/** The link this tab opened: from the address bar the first time, from sessionStorage after
 *  a reload. The address bar is rewritten to the bare route either way. */
function takeLink(): { kind: TermKind; K: Uint8Array<ArrayBuffer>; A: Uint8Array<ArrayBuffer> } | null {
  const fresh = core.parseTermLink(location.hash)
  if (fresh) {
    sessionStorage.setItem(LINK_KEY, JSON.stringify({ kind: fresh.kind, K: core.toB64u(fresh.K), A: core.toB64u(fresh.A) }))
    history.replaceState(null, '', `${location.pathname}#/${fresh.kind}`)
    return fresh
  }
  try {
    const s = JSON.parse(sessionStorage.getItem(LINK_KEY) ?? 'null') as { kind: TermKind; K: string; A: string } | null
    if (!s || !location.hash.startsWith(`#/${s.kind}`)) return null
    return { kind: s.kind, K: core.fromB64u(s.K), A: core.fromB64u(s.A) }
  } catch {
    return null
  }
}

/** This tab's device key: the credential the agent pins, so a reload is the same device and
 *  another tab, or a copy of the link, is not. Non-extractable, in IndexedDB under a random id
 *  that only this tab's sessionStorage holds; keys older than the longest session (24 h) are
 *  deleted as the next terminal tab opens. */
const keyStore = createStore('wt-term', 'keys')
const KEY_LIFE = 24 * 3_600_000
async function deviceKey(): Promise<{ privateKey: CryptoKey; pub: Uint8Array<ArrayBuffer> }> {
  type Held = { pair: CryptoKeyPair; pub: Uint8Array<ArrayBuffer>; ts: number }
  for (const [k, v] of await entries<string, Held>(keyStore)) if (!(Date.now() - v.ts < KEY_LIFE)) await del(k, keyStore)
  let id = sessionStorage.getItem(DEV_KEY)
  const held = id ? await get<Held>(id, keyStore) : undefined
  if (held) return { privateKey: held.pair.privateKey, pub: held.pub }
  const pair = (await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])) as CryptoKeyPair
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  id = core.toB64u(core.newTermSecret())
  await set(id, { pair, pub, ts: Date.now() } satisfies Held, keyStore)
  sessionStorage.setItem(DEV_KEY, id)
  return { privateKey: pair.privateKey, pub }
}

const bytes = (s: unknown, n: number): Uint8Array<ArrayBuffer> | null => {
  try {
    const b = core.fromB64u(String(s ?? ''))
    return b.length === n ? b : null
  } catch {
    return null
  }
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

export async function mountTerm(app: HTMLElement): Promise<void> {
  document.title = 'Terminal · urletc'
  app.replaceChildren()
  const status = el('span', { class: 'term-status', text: 'Opening…' })
  const meta = el('span', { class: 'term-meta muted' })
  const heading = el('strong', { text: 'Terminal' })
  const bar = el('div', { class: 'term-bar' }, [heading, status, meta])
  const screen = el('div', { class: 'term-screen' })
  const note = el('div', { class: 'term-note muted' })
  app.append(el('div', { class: 'term-view' }, [bar, note, screen]))

  const link = takeLink()
  if (!link) {
    status.textContent = 'No terminal link'
    note.textContent = 'This tab has no link to open. Open the link you were sent again.'
    return
  }
  const code = core.sessionCode(link.A)
  const watching = link.kind === 'watch'
  meta.textContent = `session ${code}`

  if ((await getItem<boolean>('p2p-off')) ?? false) {
    status.textContent = 'Rooms are off'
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
  const derived = await core.deriveTermRoom(link.kind, link.K, link.A)
  const dev = await deviceKey()
  const deviceCode = core.toHex(dev.pub).slice(0, 8)
  let room: Room
  try {
    room = engine.joinTermRoom(derived.roomId, derived.password, relayOnly)
  } catch (e) {
    status.textContent = 'Not connected'
    note.textContent = (e as Error).message
    return
  }

  const term = new Terminal({
    disableStdin: watching,
    cursorBlink: !watching,
    scrollback: 5000,
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'monospace',
    fontSize: 14,
    theme: { background: '#060707', foreground: '#e8e8e8', cursor: watching ? '#060707' : '#ffffff' },
    linkHandler: {
      allowNonHttpProtocols: false,
      activate: (_e, uri) => openLink(uri),
    },
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.open(screen)
  if (!watching) fit.fit()

  let agentPeer = ''
  let channel: TermChannel | null = null
  let state: AgentState | null = null
  let ended = false
  let sendQ: Promise<unknown> = Promise.resolve()
  // A screen session replaces the terminal with the screen view once the agent says so.
  let screenView: ScreenView | null = null
  let keysRow: HTMLElement | null = null
  let copyButton: HTMLElement | null = null
  const tf = room.makeAction<Uint8Array<ArrayBuffer>>('tf')
  const th = room.makeAction<{ [k: string]: string | number }>('th')
  holdUpdateWhile(() => !!channel && !ended)

  const send = (type: number, payload?: Uint8Array) => {
    const ch = channel
    const peer = agentPeer
    if (!ch || !peer || ended) return
    sendQ = sendQ.then(async () => tf.send(await ch.seal(type, payload), { target: peer })).catch(() => {})
  }
  const setStatus = (text: string, hint = '') => {
    status.textContent = text
    note.textContent = hint
  }
  const end = (why: string) => {
    if (ended) return
    ended = true
    setStatus('Ended', why)
    term.options.disableStdin = true
    screenView?.destroy()
    void room.leave()
  }
  const enterScreen = (): ScreenView => {
    if (screenView) return screenView
    const v = createScreenView({ send })
    screenView = v
    heading.textContent = 'Screen'
    document.title = 'Screen · urletc'
    screen.hidden = true
    keysRow?.remove()
    copyButton?.remove()
    screen.after(v.element)
    return v
  }
  const sendSize = () => {
    if (watching || screenView || state?.role !== 'controller') return
    fit.fit()
    send(core.F.RESIZE, core.encodeSize(term.cols, term.rows))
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

  function showState(s: AgentState): void {
    state = s
    const left = Math.max(0, Math.round((s.ttlEnd - Date.now()) / 60_000))
    meta.textContent = `${s.label} · session ${code} · ends in ${left} min`
    // The host's prompt names this device by the same code, so the two can be compared aloud.
    if (s.role === 'pending') return setStatus('Waiting for the host', `Asking to ${screenView ? 'take control' : 'type'}. This device shows on the host as ${deviceCode}.`)
    if (s.role === 'refused') return
    const others = s.viewers ? `${s.viewers} other device${s.viewers > 1 ? 's' : ''} watching.` : ''
    const locked = s.locked ? 'The host screen is locked or showing a secure prompt; the picture comes back with it.' : ''
    if (s.role === 'controller') {
      setStatus(s.frozen ? (screenView ? 'Control paused by the host' : 'Typing paused by the host') : 'Controlling', locked || others)
      term.options.disableStdin = s.frozen
      return
    }
    setStatus('Watching', locked || (s.controlled ? `Someone else is ${screenView ? 'in control' : 'typing'}.` : 'Read-only: you see what the host does.'))
    if (!screenView && s.cols && s.rows && (term.cols !== s.cols || term.rows !== s.rows)) term.resize(s.cols, s.rows)
  }

  th.onMessage = async (data, ctx) => {
    if (ended || channel) return
    const h = data as unknown as Hello
    const ak = bytes(h?.ak, 32)
    const eph = bytes(h?.eph, 32)
    const sig = bytes(h?.sig, 64)
    if (h?.t !== 'hello' || h.v !== core.TERM_VERSION || h.kind !== link.kind || !ak || !eph || !sig) return
    // Anyone holding the link can join the room; only the agent holds the key A names.
    if (!same(await core.agentId(ak), link.A)) return
    const fps = core.dtlsFingerprints(room.getPeers()[ctx.peerId])
    if (!fps) return
    const hello = core.helloTranscript(link.kind, derived.roomId, eph, fps[1], fps[0])
    if (!(await core.verifyWith(ak, sig, hello))) return
    const mine = await core.newEphemeral()
    const mineRaw = await core.rawPublic(mine)
    const join = core.joinTranscript(link.kind, derived.roomId, mineRaw, eph, fps[0], fps[1])
    const joinSig = await core.signWith(dev.privateKey, join)
    if (channel) return
    channel = await core.openTermChannel({ ephPair: mine, theirEph: eph, psk: derived.psk, hello, join, agent: false })
    agentPeer = ctx.peerId
    setStatus('Connecting', '')
    await th.send({ t: 'join', v: core.TERM_VERSION, eph: core.toB64u(mineRaw), dev: core.toB64u(dev.pub), sig: core.toB64u(joinSig) }, { target: ctx.peerId })
  }

  tf.onMessage = async (data, ctx) => {
    const ch = channel
    if (!ch || ctx.peerId !== agentPeer || ended) return
    let f: { type: number; payload: Uint8Array<ArrayBuffer> }
    try {
      f = await ch.open(data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer))
    } catch {
      return end('The connection to the host failed a security check and was closed.')
    }
    if (f.type === core.F.OUT) term.write(f.payload)
    else if (f.type === core.F.SCREEN) enterScreen().handle(f.payload)
    else if (f.type === core.F.STATE) {
      const s = core.decodeJson(f.payload) as AgentState
      const wasController = state?.role === 'controller'
      if (s.mode === 'screen') enterScreen()
      showState(s)
      // A watch link never controls, whatever the agent says.
      screenView?.setControl(!watching && s.role === 'controller' && !s.frozen)
      if (s.role === 'controller' && !wasController && !screenView) {
        sendSize()
        term.focus()
      }
    } else if (f.type === core.F.BYE) {
      const why = String((core.decodeJson(f.payload) as { reason?: unknown })?.reason ?? 'The host ended the session.').slice(0, 300)
      end(why)
    }
  }

  room.onPeerLeave = (peerId) => {
    if (peerId !== agentPeer || ended) return
    channel = null
    agentPeer = ''
    state = null
    screenView?.setControl(false)
    setStatus('Reconnecting', 'The connection to the host dropped. This tab rejoins if the host is still sharing.')
  }

  if (!watching) {
    const input = (b: Uint8Array) => {
      if (state?.role !== 'controller' || state.frozen) return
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
      const keys: Array<[string, () => void, string]> = [
        ['Esc', () => input(Uint8Array.of(0x1b)), 'Escape'],
        ['Tab', () => input(Uint8Array.of(0x09)), 'Tab'],
        ['←', arrow('D'), 'Left'],
        ['↓', arrow('B'), 'Down'],
        ['↑', arrow('A'), 'Up'],
        ['→', arrow('C'), 'Right'],
      ]
      const row = (keysRow = el('div', { class: 'term-keys' }, [ctrlKey, ...keys.map(([label, fn, title]) => button(label, fn, 'ghost small term-key', title))]))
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
  }
  // Ctrl+Shift+C copies the selection; plain Ctrl+C stays the terminal's interrupt.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
      const sel = term.getSelection()
      if (sel) void navigator.clipboard.writeText(sel).catch(() => {})
      return false
    }
    return true
  })

  copyButton = button(
    'Copy selection',
    () => {
      const sel = term.getSelection()
      if (sel) void navigator.clipboard.writeText(sel).catch(() => {})
    },
    'ghost small',
  )
  bar.append(
    copyButton,
    button(
      'Leave',
      () => {
        send(core.F.BYE, core.encodeJson({ reason: 'left' }))
        setTimeout(() => end('You left the session.'), 200)
      },
      'ghost small',
    ),
  )
  setStatus('Looking for the host', 'Waiting for the computer that shared this link.')
  setTimeout(() => {
    if (!channel && !ended)
      setStatus(
        'Looking for the host',
        'Still looking. urletc-term has to stay open on that computer. On the same network it may need --lan; on a strict network, a relay set in Settings here.',
      )
  }, HINT_MS)
  window.addEventListener('pagehide', () => {
    if (channel && !ended) send(core.F.BYE, core.encodeJson({ reason: 'left' }))
    screenView?.destroy()
  })
}
