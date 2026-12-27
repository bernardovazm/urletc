// One command on a computer in a room's Shells, run from this page (ARCHITECTURE 5.8, Commands
// from the page): the EXEC request `urletc run` makes, over a connection of the page's (dial.ts), so
// the computer's password and its asking before each device apply as they do to its terminal. Each command makes a join of its
// own: `again` in the request has the agent say hello anew on the same connection after EXIT. An
// older agent closes it instead, and Trystero takes seconds to connect the two again. No xterm
// here.
//
// Stopping closes the connection instead of sending BYE: the agent ends a device's shell on a
// BYE from any of its connections, and this page's terminal there is the same device. A closed
// connection ends the command alone (the agent's onPeerLeave), as for a CLI killed mid-run.

import { t, tp } from '../core/i18n'
import { holdUpdateWhile } from '../core/update-hold'
import * as core from '../p2p/term-core.mjs'
import { byeReason, dial, type DialEnd } from './dial'

export type RunEnd = DialEnd | 'exit' | 'timeout' | 'refused' | 'busy' | 'not-found' | 'too-long'

export interface RunResult {
  /** Standard output and error as they arrived, with the middle cut past the cap. */
  output: string
  exitCode: number | null
  end: RunEnd
  /** Whether it was given to the computer. */
  ran: boolean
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
  /** Another command or a terminal of this page has the connection: this one comes after it. */
  onQueue?: () => void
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

/** Runs `command` on agent `agentId` in `code`'s shell room. Never rejects. */
export async function runCommand(code: string, agentId: string, command: string, o: RunOptions): Promise<RunResult> {
  const started = performance.now()
  const max = o.maxChars ?? 256_000
  let head = ''
  let tail = ''
  let cut = 0
  let ran = false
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
    ran,
    reason,
    cut,
    ms: Math.round(performance.now() - started),
  })

  const request = core.encodeJson({ cmd: command, again: 1 })
  if (request.length > core.MAX_PAYLOAD) return result('too-long', t('The command is too long to send: at most about 16,000 characters.'))

  return new Promise<RunResult>((resolve) => {
    let done = false
    let queued = false
    let asked = false
    let timer = 0
    const out = new TextDecoder()
    const err = new TextDecoder()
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
      unhold()
      line.release()
      resolve(result(end, reason, exitCode))
    }
    // No BYE (see the top of this file): the connection is closed instead.
    const stop = (end: RunEnd, reason = '') => {
      if (!done) line.hangUp()
      finish(end, reason)
    }
    const onAbort = () => stop('stopped', t('Stopped.'))
    const running = () => {
      asked = false
      o.onRunning?.()
      arm(o.timeout ?? 120_000, 'timeout', () => t('Stopped after {s} s.', { s: Math.round((o.timeout ?? 120_000) / 1000) }))
    }
    const look = () =>
      arm(o.findTimeout ?? 60_000, 'not-found', () =>
        line.wrong ? t('Wrong password.') : t('The computer did not answer. urletc has to be running there, in this room, with terminal access on.'),
      )

    const line = dial({
      code,
      agentId,
      relayOnly: o.relayOnly,
      brief: true,
      password: o.password,
      onWait(what) {
        if (what === 'computer') {
          queued = false
          look()
        } else if (what === 'password') arm(PASSWORD_WAIT, 'stopped', () => t('No password given.'))
        else {
          if (!queued) o.onQueue?.()
          queued = true
          clearTimeout(timer)
        }
      },
      async onOpen() {
        ran = true
        await line.send(core.F.EXEC, request)
        running()
      },
      onFrame(type, payload) {
        // STATE again: someone there let this device in, and the command starts only now.
        if (asked && (type === core.F.STATE || type === core.F.OUT || type === core.F.ERR)) running()
        if (type === core.F.OUT || type === core.F.ERR) {
          const text = (type === core.F.OUT ? out : err).decode(payload, { stream: true })
          if (text) {
            keep(text)
            o.onOutput?.(text)
          }
        } else if (type === core.F.WAIT) {
          // Asked at the computer: its answer, not the command's limit, decides the wait.
          asked = true
          o.onWait?.(line.mark)
          arm(ASK_WAIT, 'refused', () => t('Nobody at the computer allowed this device.'))
        } else if (type === core.F.EXIT) {
          let exitCode: number | null = null
          try {
            const c = (core.decodeJson(payload) as { code?: unknown })?.code
            exitCode = typeof c === 'number' ? c : null
          } catch {
            // no code
          }
          finish('exit', '', exitCode)
        } else if (type === core.F.BYE) {
          const reason = byeReason(payload)
          if (reason === 'busy') finish('busy', tp(MAX_SHELLS, 'It already has {n} device connected.', 'It already has {n} devices connected.'))
          else finish('refused', reason || t('The other side ended the session.'))
        }
      },
      onEnd: (end, reason) => finish(end, reason || t('The connection dropped before the command ended.')),
    })
    if (o.signal?.aborted) return onAbort()
    o.signal?.addEventListener('abort', onAbort)
    look()
  })
}
