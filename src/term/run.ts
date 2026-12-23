// One command on a computer in a room's Shells, run from this page (ARCHITECTURE 5.8, Commands
// from the page): the EXEC request `urletc run` makes, over the page's join of the shell room
// (shells.ts) and under this tab's device key (device.ts), so the computer's password and its
// asking before each device apply as they do to its terminal. The agent closes the connection
// after EXIT, so each command takes a connection of its own. No xterm here.
//
// Stopping closes the connection instead of sending BYE: the agent ends a device's shell on a
// BYE from any of its connections, and this page's terminal there is the same device. A closed
// connection ends the command alone (the agent's onPeerLeave), as for a CLI killed mid-run.

import { t, tp } from '../core/i18n'
import { holdUpdateWhile } from '../core/update-hold'
import * as core from '../p2p/term-core.mjs'
import type { TermChannel } from '../p2p/term-core.mjs'
import { deviceKey, touch } from './device'
import { screenOf } from './screens'
import { readHello, useShellRoom, type Hello } from './shells'

export type RunEnd = 'exit' | 'timeout' | 'stopped' | 'refused' | 'busy' | 'dropped' | 'not-found' | 'in-use' | 'too-long' | 'offline'

export interface RunResult {
  /** Standard output and error as they arrived, with the middle cut past the cap. */
  output: string
  exitCode: number | null
  end: RunEnd
  /** Why it ended, in words, when it did not exit. */
  reason: string
  /** Characters cut from the middle of the output. */
  cut: number
  ms: number
}

export interface RunOptions {
  relayOnly: boolean
  /** The command's own time limit once it runs, in ms. */
  timeout?: number
  /** How long to look for the computer, in ms. */
  findTimeout?: number
  signal?: AbortSignal
  /** Output characters kept: the head and the tail, the middle cut. */
  maxChars?: number
  /** The computer's password; null gives up. `wrong` after one that did not open. */
  password?: (name: string, wrong: boolean) => Promise<string | null>
  /** Someone at the computer is asked to allow this device, shown there as `mark`. */
  onWait?: (mark: string) => void
  onOutput?: (text: string) => void
  onRunning?: () => void
}

const MAX_SHELLS = 3 // the agent's limit, named in its busy message
// The agent waits ASK_MS (120 s) for an answer at the computer.
const ASK_WAIT = 125_000
const PASSWORD_WAIT = 300_000
const HEAD_SHARE = 0.25

// Passwords typed this page, by room and computer, so a second command does not ask again.
const passwords = new Map<string, string>()

/** Runs `command` on agent `agentId` in `code`'s shell room. Never rejects. */
export async function runCommand(code: string, agentId: string, command: string, o: RunOptions): Promise<RunResult> {
  const started = performance.now()
  const max = o.maxChars ?? 256_000
  let head = ''
  let tail = ''
  let cut = 0
  const keep = (s: string) => {
    const room = Math.floor(max * HEAD_SHARE) - head.length
    if (room > 0) {
      head += s.slice(0, room)
      s = s.slice(room)
    }
    tail += s
    if (tail.length > max - head.length) {
      const over = tail.length - (max - head.length)
      cut += over
      tail = tail.slice(over)
    }
  }
  const output = () => (cut ? `${head}\n[… ${cut} characters cut …]\n${tail}` : head + tail)
  const result = (end: RunEnd, reason = '', exitCode: number | null = null): RunResult => ({
    output: output(),
    exitCode,
    end,
    reason,
    cut,
    ms: Math.round(performance.now() - started),
  })

  if (core.encodeJson({ cmd: command }).length > core.MAX_PAYLOAD) return result('too-long', t('The command is too long to send: at most about 16,000 characters.'))
  if (screenOf(code, agentId))
    return result('in-use', t("That computer's terminal is open in this page, which holds its connection. Close the terminal, or type the command into it."))

  let dev: Awaited<ReturnType<typeof deviceKey>>
  try {
    dev = await deviceKey()
  } catch (e) {
    return result('offline', (e as Error).message)
  }
  const mark = await core.deviceCode(dev.pub)
  const room = useShellRoom(code, o.relayOnly)
  let derived: Awaited<typeof room.ready>
  try {
    derived = await room.ready
  } catch (e) {
    void room.release()
    return result('offline', (e as Error).message || t('This room could not be joined.'))
  }

  return new Promise<RunResult>((resolve) => {
    let done = false
    let peer = ''
    let channel: TermChannel | null = null
    let opened = false
    let joining = false
    let sealedPw = ''
    let wrong = false
    let timer = 0
    let frames: Promise<unknown> = Promise.resolve()
    const out = new TextDecoder()
    const err = new TextDecoder()
    const pwKey = `${code}/${agentId}`
    const unhold = holdUpdateWhile(() => !done)

    const arm = (ms: number, end: RunEnd, reason: () => string) => {
      clearTimeout(timer)
      timer = window.setTimeout(() => stop(end, reason()), ms)
    }
    const finish = (end: RunEnd, reason = '', exitCode: number | null = null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      const rest = out.decode() + err.decode()
      if (rest) keep(rest)
      if (peer) {
        room.unclaim(peer)
        // The agent closes a connection whose command ended; lists keep the computer until its
        // next connection says hello.
        room.spend(peer)
      }
      unhold()
      void room.release()
      resolve(result(end, reason, exitCode))
    }
    // No BYE (see the top of this file): the connection is closed instead.
    const stop = (end: RunEnd, reason = '') => {
      if (done) return
      if (peer) room.peers()[peer]?.close()
      finish(end, reason)
    }
    const onAbort = () => stop('stopped', t('Stopped.'))
    if (o.signal?.aborted) return onAbort()
    o.signal?.addEventListener('abort', onAbort)
    const look = () =>
      arm(o.findTimeout ?? 60_000, 'not-found', () =>
        wrong ? t('Wrong password.') : t('The computer did not answer. urletc has to be running there, in this room, with terminal access on.'),
      )
    look()

    const answer = async (h: Hello, id: string) => {
      if (!room.claim(id)) return
      joining = true
      try {
        let pw = ''
        if (h.pw) {
          pw = passwords.get(pwKey) ?? ''
          if (!pw) {
            // The computer answered: the wait is for the person now.
            arm(PASSWORD_WAIT, 'stopped', () => t('No password given.'))
            const typed = o.password ? await o.password(h.name, wrong) : null
            if (done) return
            look()
            pw = (typed && core.normPassword(typed)) || ''
            if (!pw) return stop('stopped', typed === null ? t('No password given.') : t('The password is 12 letters and digits.'))
            passwords.set(pwKey, pw)
          }
        }
        const psk = pw ? await core.passwordPsk(derived, h.id, pw) : derived.psk
        const mine = await core.newEphemeral()
        const mineRaw = await core.rawPublic(mine)
        const join = core.joinTranscript(core.TERM_KIND, derived.roomId, mineRaw, h.eph, h.fps[0], h.fps[1])
        const sig = await core.signWith(dev.privateKey, join)
        const ch = await core.openTermChannel({ ephPair: mine, theirEph: h.eph, psk, hello: h.transcript, join, agent: false })
        if (done || peer || !room.peers()[id]) return
        peer = id
        channel = ch
        sealedPw = pw
        await room.sendTh({ t: 'join', v: core.TERM_VERSION, eph: core.toB64u(mineRaw), dev: core.toB64u(dev.pub), sig: core.toB64u(sig) }, id).catch(() => {})
      } finally {
        joining = false
        if (peer !== id) room.unclaim(id)
      }
    }

    // The hub hands over the latest hello of each connected peer first. A connection a command
    // ended is skipped: the agent takes one join per connection and closes it.
    room.onHello = (data, id) => {
      if (done || peer || joining || room.spent(id)) return
      void readHello(data, room.peers()[id], derived.roomId)
        .then((h) => {
          if (!h || h.id !== agentId || done || peer || joining) return
          return answer(h, id)
        })
        .catch(() => {})
    }

    const send = async (type: number, payload: Uint8Array) => {
      if (channel && peer) await room.sendTf(await channel.seal(type, payload), peer)
    }
    const receive = async (data: unknown) => {
      if (done || !channel) return
      if (!((data as unknown) instanceof Uint8Array || (data as unknown) instanceof ArrayBuffer))
        return stop('dropped', t('The connection failed a security check and was closed.'))
      let f: { type: number; payload: Uint8Array<ArrayBuffer> }
      try {
        f = await channel.open(data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer))
      } catch {
        // Sealed under its password: a first frame that does not open means a wrong one. The
        // next connection's hello asks again.
        if (!opened && sealedPw) {
          passwords.delete(pwKey)
          wrong = true
          const id = peer
          peer = ''
          channel = null
          room.unclaim(id)
          room.peers()[id]?.close()
          return
        }
        return stop('dropped', t('The connection failed a security check and was closed.'))
      }
      if (done) return
      if (!opened) {
        if (f.type !== core.F.STATE) return stop('dropped', t('The computer did not answer as expected.'))
        opened = true
        wrong = false
        void touch(dev.id).catch(() => {})
        // The agent drops a device that names no request within 15 s.
        await send(core.F.EXEC, core.encodeJson({ cmd: command }))
        o.onRunning?.()
        arm(o.timeout ?? 120_000, 'timeout', () => t('Stopped after {s} s.', { s: Math.round((o.timeout ?? 120_000) / 1000) }))
        return
      }
      if (f.type === core.F.OUT || f.type === core.F.ERR) {
        const text = (f.type === core.F.OUT ? out : err).decode(f.payload, { stream: true })
        if (text) {
          keep(text)
          o.onOutput?.(text)
        }
      } else if (f.type === core.F.WAIT) {
        // Asked at the computer: its answer, not the command's limit, decides the wait.
        o.onWait?.(mark.toUpperCase())
        arm(ASK_WAIT, 'refused', () => t('Nobody at the computer allowed this device.'))
      } else if (f.type === core.F.EXIT) {
        let exitCode: number | null = null
        try {
          const c = (core.decodeJson(f.payload) as { code?: unknown })?.code
          exitCode = typeof c === 'number' ? c : null
        } catch {
          // no code
        }
        finish('exit', '', exitCode)
      } else if (f.type === core.F.BYE) {
        let reason = ''
        try {
          reason = String((core.decodeJson(f.payload) as { reason?: unknown })?.reason ?? '').slice(0, 300)
        } catch {
          // none given
        }
        if (reason === 'busy') finish('busy', tp(MAX_SHELLS, 'It already has {n} device connected.', 'It already has {n} devices connected.'))
        else finish('refused', reason || t('The other side ended the session.'))
      }
    }
    // One frame at a time, so output keeps its order.
    room.onFrame = (data, id) => {
      if (id !== peer) return
      frames = frames.then(() => receive(data)).catch(() => {})
    }
    room.onLeave = (id) => {
      if (id !== peer || done) return
      // Before STATE: a connection that went (a stale one, say), so the next hello is answered.
      if (!opened) {
        peer = ''
        channel = null
        return
      }
      finish('dropped', t('The connection dropped before the command ended.'))
    }
  })
}
