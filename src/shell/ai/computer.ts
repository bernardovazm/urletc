// The AI chat answered by urletc on a computer in the room (ARCHITECTURE 4.6, scripts/
// term-answers.mjs): one connection in the code's answers room, kept while the chat is on, that
// carries the questions there and the chat site's reply back as it is written. It works from any
// device in the room, with nothing added to its browser.

import * as core from '../../p2p/term-core.mjs'
import type { TermChannel } from '../../p2p/term-core.mjs'
import { deviceKey } from '../../term/device'
import { passwordKey, passwords } from '../../term/passwords'
import { readHello, useShellRoom, type Hello } from '../../term/shells'
import { SiteError } from './bridge'

export interface AnswerLink {
  id: string
  /** Connects and has the computer start its browser and open `site`: a question is on its way. */
  warm(site: string): void
  /** Brings the site's window to the front there, for a sign-in or a check. */
  show(site: string): void
  /** Whether it can start its browser over, as an earlier version cannot. */
  startsOver(): boolean
  /** Asks and yields the reply so far, whole each time. `fresh` starts a new chat there, and `over`
   *  a new browser, with nothing left of the one before. `onWait` hears that somebody at the
   *  computer is being asked about this device, shown there as `mark`, and `onAllowed` the yes. */
  ask(o: {
    site: string
    prompt: string
    images: string[]
    fresh: boolean
    over?: boolean
    signal: AbortSignal
    onWait: (mark: string) => void
    onAllowed: () => void
    onSent: () => void
  }): AsyncGenerator<string>
  close(): void
}

type Event = { id?: unknown; ev?: unknown; at?: unknown; add?: unknown; code?: unknown; why?: unknown }

const CONNECT_MS = 30_000
const PARTS_A_SECOND = 48
// The browser there takes most of a minute to start on a small computer, and as long to open a
// site, and says so if it cannot; silence longer than this is a computer that is gone.
const SILENT_MS = 4 * 60_000

/** A link to agent `agentId` in `code`'s answers room. `password` asks for the computer's
 *  password until `over`; null gives up. */
export function answerLink(code: string, agentId: string, relayOnly: boolean, password: (name: string, wrong: boolean, over: AbortSignal) => Promise<string | null>): AnswerLink {
  const room = useShellRoom(code, relayOnly, core.ANSWERS_KIND)
  const asks = new Map<string, (e: Event) => void>()
  const pwKey = passwordKey(code, agentId)
  let peer = ''
  let channel: TermChannel | null = null
  let up = false
  let canStartOver = false
  let joining = false
  let typing: AbortController | null = null
  let closed = false
  let sealedPw = ''
  let wrong = false
  let waiters: Array<(why: string) => void> = []
  let frames: Promise<unknown> = Promise.resolve()
  let sending: Promise<void> = Promise.resolve()

  const settle = (why: string) => {
    const now = waiters
    waiters = []
    for (const w of now) w(why)
  }
  const lost = () => {
    if (peer) room.unclaim(peer)
    peer = ''
    channel = null
    up = false
    sending = Promise.resolve()
    for (const hear of [...asks.values()]) hear({ ev: 'error', code: 'closed' })
  }
  /** Ends the connection a join was sent on: the computer takes one join per connection. */
  const leave = () => {
    const pc = peer ? room.peers()[peer] : undefined
    if (peer) room.spend(peer)
    lost()
    pc?.close()
  }
  /** One frame after another: a short one would pass a long one still going out in pieces, and the
   *  computer takes them in order only. */
  const say = (body: unknown): Promise<void> => {
    const [ch, to] = [channel, peer]
    return (sending = sending
      .then(async () => {
        if (ch && ch === channel) await room.sendTf(await ch.seal(core.F.ASK, core.encodeJson(body)), to)
      })
      .catch(() => {}))
  }

  const join = async (h: Hello, id: string, derived: core.DerivedRoom) => {
    if (!room.claim(id)) return
    joining = true
    try {
      let pw = ''
      if (h.pw) {
        pw = passwords.get(pwKey) ?? ''
        if (!pw) {
          typing = new AbortController()
          const typed = await password(h.name, wrong, typing.signal)
          pw = (typed && core.normPassword(typed)) || ''
          if (closed || !pw) return settle(typed === null ? 'password' : 'wrong')
          passwords.set(pwKey, pw)
        }
      }
      const psk = pw ? await core.passwordPsk(derived, h.id, pw) : derived.psk
      const { channel: ch, message } = await core.makeJoin({ kind: core.ANSWERS_KIND, roomId: derived.roomId, psk, h, dev: await deviceKey() })
      if (closed || peer || !room.peers()[id]) return
      peer = id
      channel = ch
      sealedPw = pw
      await room.sendTh(message, id)
    } finally {
      joining = false
      if (peer !== id) room.unclaim(id)
    }
  }

  const receive = async (data: unknown) => {
    if (!channel) return
    let f: { type: number; payload: Uint8Array<ArrayBuffer> }
    try {
      if (!(data instanceof Uint8Array || data instanceof ArrayBuffer)) throw new Error('bad frame')
      f = await channel.open(data instanceof Uint8Array ? data : new Uint8Array(data))
    } catch {
      // Sealed under its password: a first frame that does not open means a wrong one, and the
      // next connection's hello asks again.
      if (!up && sealedPw) {
        passwords.delete(pwKey)
        wrong = true
      }
      leave()
      return
    }
    if (f.type === core.F.STATE && !up) {
      up = true
      canStartOver = (core.decodeJson(f.payload) as { over?: unknown } | null)?.over === true
      wrong = false
      settle('')
      // The computer drops a device that sends nothing.
      await say({ op: 'warm' })
    } else if (f.type === core.F.ASK) {
      const e = core.decodeJson(f.payload) as Event
      asks.get(String(e?.id))?.(e)
    } else if (f.type === core.F.BYE) lost()
  }

  room.onFrame = (data, id) => {
    if (id === peer) frames = frames.then(() => receive(data)).catch(() => {})
  }
  room.onLeave = (id) => id === peer && lost()

  /** Answers the computer's hello; the hub hands over the latest one of each connection. */
  const connect = () => {
    if (closed || peer || joining) return
    void room.ready.then(
      (derived) => {
        room.onHello = (data, id) => {
          if (closed || peer || joining || !waiters.length) return
          void readHello(data, room.peers()[id], derived.roomId, core.ANSWERS_KIND)
            .then((h) => (h && h.id === agentId && !closed && !peer && !joining ? join(h, id, derived) : undefined))
            .catch(() => {})
        }
      },
      () => settle('away'),
    )
  }
  /** '' once connected, else why not. */
  const ready = (signal?: AbortSignal): Promise<string> =>
    up
      ? Promise.resolve('')
      : new Promise((resolve) => {
          const done = (why: string) => {
            clearTimeout(timer)
            waiters = waiters.filter((w) => w !== done)
            signal?.removeEventListener('abort', stop)
            resolve(why)
          }
          const stop = () => {
            done('stopped')
            typing?.abort()
          }
          // Asking for a password waits for the person.
          const check = () => {
            if (joining) return void (timer = window.setTimeout(check, CONNECT_MS))
            if (!up) leave() // joined, with no answer: the next try starts on a new connection
            done(wrong ? 'wrong' : 'away')
          }
          let timer = window.setTimeout(check, CONNECT_MS)
          signal?.addEventListener('abort', stop)
          waiters.push(done)
          connect()
        })

  return {
    id: agentId,
    warm: (site) => void ready().then((why) => (why ? undefined : say({ op: 'warm', site }))),
    show: (site) => void ready().then((why) => (why ? undefined : say({ op: 'show', site }))),
    startsOver: () => canStartOver,
    async *ask(o) {
      if (o.signal.aborted) return
      // In capitals, as the window there shows it.
      const mark = (await core.deviceCode((await deviceKey()).pub)).toUpperCase()
      const why = await ready(o.signal)
      if (o.signal.aborted) return
      if (why) throw new SiteError(why)
      const id = crypto.randomUUID()
      const queue: Event[] = []
      let wake = () => {}
      let over = false
      let text = ''
      asks.set(id, (e) => {
        queue.push(e)
        wake()
      })
      // Over here at once, whatever the computer is still doing with it.
      const stop = () => {
        void say({ op: 'stop', id })
        queue.push({ ev: 'done' })
        wake()
      }
      o.signal.addEventListener('abort', stop)
      try {
        const parts = [...core.askParts(JSON.stringify({ prompt: o.prompt, images: o.images }))]
        for (const [i, part] of parts.entries()) {
          // The computer drops a connection that sends it more than a megabyte in a second.
          if (i && i % PARTS_A_SECOND === 0) await new Promise((r) => setTimeout(r, 1100))
          if (o.signal.aborted) break
          await say({ op: 'ask', id, site: o.site, fresh: o.fresh, over: o.over, part, more: i < parts.length - 1 })
        }
        for (;;) {
          if (!queue.length) {
            const quiet = window.setTimeout(() => {
              queue.push({ ev: 'error', code: 'away' })
              wake()
            }, SILENT_MS)
            await new Promise<void>((r) => (wake = r))
            clearTimeout(quiet)
          }
          const e = queue.shift()
          if (!e) continue
          if (e.ev === 'sent') o.onSent()
          else if (e.ev === 'wait') o.onWait(mark)
          else if (e.ev === 'allowed') o.onAllowed()
          else if (e.ev === 'text') {
            text = text.slice(0, Number(e.at)) + String(e.add ?? '')
            if (!queue.length || queue[0].ev !== 'text') yield text
          } else if (e.ev === 'done') {
            over = true
            return
          } else if (e.ev === 'error') {
            over = true
            // An earlier version says no without a reason, having asked nobody.
            throw new SiteError(e.code === 'ask' && e.why ? `ask-${String(e.why)}` : String(e.code ?? ''))
          }
        }
      } finally {
        if (!over) void say({ op: 'stop', id })
        asks.delete(id)
        o.signal.removeEventListener('abort', stop)
      }
    },
    close() {
      closed = true
      settle('away')
      typing?.abort()
      leave()
      void room.release()
    },
  }
}
