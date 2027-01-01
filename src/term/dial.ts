// This page's way to one computer of a room's Shells (ARCHITECTURE 5.8), for a command (run.ts), for
// the control of a shared screen (control.ts) and for this computer's sound (sound.ts): it finds the computer in the shell room, answers
// its hello under this tab's device key and the computer's password, and hands over the frames once
// the computer let it in. No xterm here.

import { t } from '../core/i18n'
import * as core from '../p2p/term-core.mjs'
import type { TermChannel } from '../p2p/term-core.mjs'
import { deviceKey, touch } from './device'
import { passwordKey, passwords } from './passwords'
import { screenOf } from './screens'
import { readHello, useShellRoom, type Hello } from './shells'

export type DialEnd = 'offline' | 'in-use' | 'stopped' | 'dropped'

export interface DialOptions {
  code: string
  /** The computer, by its agent id. */
  agentId: string
  relayOnly: boolean
  /** It takes a moment, so it goes before what of this page has the connection and can wait. */
  brief?: boolean
  /** Something brief needs the connection. */
  onWanted?: () => void
  /** The computer's password; null gives up. `wrong` after one that did not open. */
  password?: (name: string, wrong: boolean) => Promise<string | null>
  /** What it waits for now: the computer, something else of this page that has the connection, or the
   *  password. */
  onWait: (what: 'computer' | 'queue' | 'password') => void
  /** The computer let this device in as far as its request, which is due within 15 s. */
  onOpen: () => void | Promise<void>
  onFrame: (type: number, payload: Uint8Array<ArrayBuffer>) => void
  /** Why it ended, in words where there are any: once, and not after hangUp or release. */
  onEnd: (why: DialEnd, reason: string) => void
}

export interface Dial {
  /** This device as the computer names it. */
  mark: string
  /** The computer's name, once it answered. */
  name: string
  /** Whether the last password given did not open. */
  wrong: boolean
  /** Whether the computer still answers here. */
  open(): boolean
  /** Sends one frame; resolves once it is handed over. */
  send(type: number, payload: Uint8Array): Promise<void>
  /** Leaves the room to this page's other users, with the connection as it is. */
  release(): void
  /** Closes the connection, which ends at the computer what it was used for. */
  hangUp(): void
}

export function dial(o: DialOptions): Dial {
  const { code, agentId } = o
  const inUse = () => t("That computer's terminal is open in this page, which holds its connection. Close the terminal, or type the command into it.")
  const room = useShellRoom(code, o.relayOnly)
  const pwKey = passwordKey(code, agentId)
  let done = false
  let derived: core.DerivedRoom
  let dev: Awaited<ReturnType<typeof deviceKey>>
  let peer = ''
  let channel: TermChannel | null = null
  let opened = false
  let joining = false
  let queued = ''
  let sealedPw = ''
  let frames: Promise<unknown> = Promise.resolve()

  const release = () => {
    if (done) return
    done = true
    room.release()
  }
  const hangUp = () => {
    if (done) return
    if (peer) room.peers()[peer]?.close()
    release()
  }
  const end = (why: DialEnd, reason = '', close = false) => {
    if (done) return
    if (close) hangUp()
    else release()
    o.onEnd(why, reason)
  }

  const answer = async (h: Hello, id: string) => {
    // What has it ends by itself: the hello that follows, or its leaving, goes on from there.
    if (!room.claim(id)) {
      if (screenOf(code, agentId)) return end('in-use', inUse())
      queued = id
      o.onWait('queue')
      if (o.brief) room.want(id)
      return
    }
    // Answered already: a fresh hello is on its way.
    if (room.spent(id)) return room.unclaim(id)
    if (queued) o.onWait('computer')
    queued = ''
    joining = true
    const conn = room.peers()[id]
    try {
      let pw = ''
      if (h.pw) {
        pw = passwords.get(pwKey) ?? ''
        if (!pw) {
          // The computer answered: the wait is for the person now.
          o.onWait('password')
          const typed = o.password ? await o.password(h.name, line.wrong) : null
          if (done) return
          o.onWait('computer')
          pw = (typed && core.normPassword(typed)) || ''
          if (!pw) return end('stopped', typed === null ? t('No password given.') : t('The password is 12 letters and digits.'))
          passwords.set(pwKey, pw)
          // The connection came back meanwhile: its hello, passed over then, is the one to answer.
          if (room.peers()[id] !== conn) return listen()
        }
      }
      const psk = pw ? await core.passwordPsk(derived, h.id, pw) : derived.psk
      const { channel: ch, message } = await core.makeJoin({ kind: core.TERM_KIND, roomId: derived.roomId, psk, h, dev })
      if (done || peer || !room.peers()[id]) return
      peer = id
      channel = ch
      sealedPw = pw
      line.name = h.name
      room.spend(id)
      await room.sendTh(message, id).catch(() => {})
    } finally {
      joining = false
      if (peer !== id) room.unclaim(id)
    }
  }

  // The hub hands over the latest hello of each connected peer first.
  const listen = () => {
    room.onHello = (data, id) => {
      if (done || peer || joining) return
      void readHello(data, room.peers()[id], derived.roomId)
        .then((h) => {
          if (!h || h.id !== agentId || done || peer || joining) return
          return answer(h, id)
        })
        .catch(() => {})
    }
  }

  const receive = async (data: unknown) => {
    if (done || !channel) return
    const refused = () => end('dropped', t('The connection failed a security check and was closed.'), true)
    if (!((data as unknown) instanceof Uint8Array || (data as unknown) instanceof ArrayBuffer)) return refused()
    let f: { type: number; payload: Uint8Array<ArrayBuffer> }
    try {
      f = await channel.open(data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer))
    } catch {
      // Sealed under its password: a first frame that does not open means a wrong one. The
      // next connection's hello asks again.
      if (!opened && sealedPw) {
        passwords.delete(pwKey)
        line.wrong = true
        const id = peer
        peer = ''
        channel = null
        room.unclaim(id)
        room.peers()[id]?.close()
        return
      }
      return refused()
    }
    if (done) return
    if (opened) return o.onFrame(f.type, f.payload)
    if (f.type !== core.F.STATE) return end('dropped', t('The computer did not answer as expected.'), true)
    opened = true
    line.wrong = false
    void touch(dev.id).catch(() => {})
    await o.onOpen()
  }

  const line: Dial = {
    mark: '',
    name: '',
    wrong: false,
    open: () => !done && opened,
    async send(type, payload) {
      if (!done && channel && peer) await room.sendTf(await channel.seal(type, payload), peer)
    },
    release,
    hangUp,
  }
  void (async () => {
    // Nothing is told before the caller has `line`.
    await Promise.resolve()
    if (screenOf(code, agentId)) return end('in-use', inUse())
    try {
      dev = await deviceKey()
      line.mark = (await core.deviceCode(dev.pub)).toUpperCase()
      derived = await room.ready
    } catch (e) {
      return end('offline', (e as Error).message || t('This room could not be joined.'))
    }
    if (done) return
    // One frame at a time, so output keeps its order.
    room.onFrame = (data, id) => {
      // What it waited for is a terminal, which keeps the connection for as long as it is open.
      if (id === queued && !done && screenOf(code, agentId)) end('in-use', inUse())
      if (id !== peer) return
      frames = frames.then(() => receive(data)).catch(() => {})
    }
    room.onWanted = () => o.onWanted?.()
    room.onLeave = (id) => {
      if (done) return
      if (id === queued) {
        queued = ''
        o.onWait('computer')
      }
      if (id !== peer) return
      // Before STATE: a connection that went (a stale one, say), so the next hello is answered,
      // which may be there already.
      if (!opened) {
        peer = ''
        channel = null
        return listen()
      }
      end('dropped')
    }
    listen()
  })()
  return line
}

// What the program says as it lets a device go, in English (BYE in scripts/urletc.mjs), for the
// languages of this page.
const reasons = (t: (text: string) => string) => [
  t('Someone at that computer said no.'),
  t('Nobody at that computer answered.'),
  t('Someone at that computer is being asked about the AI chat first. Try again in a moment.'),
  t('Terminal access was turned off on that computer.'),
  t('Screen control was turned off on that computer.'),
  t('Terminal access is off on that computer.'),
  t('Screen control is off on that computer.'),
  t('The administrator terminal was turned off on that computer.'),
  t("That computer's terminal became an administrator one while this device waited: open it again to be asked about that."),
  t('That computer moved to another room.'),
  t("That computer's password changed."),
  t('Too many wrong passwords. Try again in a minute.'),
  t('Another device controls that computer.'),
  t('Only a page on that computer can send its sound.'),
  t('Another page on this computer sends its sound already.'),
  t('Someone at that computer stopped the control. It can be asked for again in a minute.'),
  t('urletc stopped on that computer.'),
  t('This connection could not keep up.'),
  t('The control could not start on that computer.'),
  t('The control stopped working on that computer.'),
  t('The sound of that computer could not be captured.'),
]

/** The reason in a BYE, or ''. */
export function byeReason(payload: Uint8Array): string {
  try {
    const reason = String((core.decodeJson(payload) as { reason?: unknown })?.reason ?? '').slice(0, 300)
    return reasons(t)[reasons((text) => text).indexOf(reason)] ?? reason
  } catch {
    return ''
  }
}
