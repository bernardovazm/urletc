// Who may use this computer, asked of the person at it: one question per device key, about the
// terminal or about the AI chat only. The tray, a desktop notification and `urletc allow` answer
// it; nothing that comes from a room does. The agent (urletc.mjs) shows the questions and does
// what a yes let through.
//
// A yes to the terminal covers the AI chat, which can do less. A yes to the AI chat covers nothing
// else: a terminal asked for later is a question of its own.

export const ASK_MS = 120_000 // a question nobody answers in this time is a no
export const MAX_QUESTIONS = 3
// A device refused is not asked about again for REFUSED_MS, and after ASK_TRIES questions
// refused or left unanswered in ASK_WINDOW_MS no device is: each question is a window over
// whatever the person is doing, and whoever holds the room code can ask with key after key.
export const REFUSED_MS = 5 * 60_000
const ASK_TRIES = 3
const ASK_WINDOW_MS = 10 * 60_000
/** No question about the terminal while one about the AI chat is open, or this soon after: it would
 *  open where the person was about to press Allow. */
const SWAP_MS = 3_000
const AUDIT_MS = 60_000 // a device turned away again and again is written down once in this time

/**
 * @param {object} o
 * @param {(q: {code: string, ai: boolean}) => void} o.show puts a question before the person
 * @param {(q: {code: string, ai: boolean}) => void} o.hide takes it away again
 * @param {() => void} o.locked every new device is refused from now on, for REFUSED_MS
 * @param {() => void} o.changed the questions open are other ones
 * @param {(event: string, data: object) => void} o.audit
 * @param {number} o.perDevice requests of one device that wait on one question
 * @param {() => number} [o.now]
 * @param {(fn: () => void, ms: number) => any} [o.later]
 */
export function doorkeeper({ show, hide, locked, changed, audit, perDevice, now = Date.now, later = setTimeout }) {
  const allowed = new Set() // device keys let into the terminal
  const allowedAi = new Set() // and those let into the AI chat alone
  /** @type {Map<string, {dev: string, code: string, ai: boolean, waiters: Set<(why: string) => void>, timer: any}>} */
  const questions = new Map()
  const refused = new Map() // device keys refused lately, and until when
  let lately = [] // questions not answered with a yes
  let lockedUntil = 0
  let aiEnded = -Infinity
  const noted = new Map() // when a device turned away was last written down

  function close(q) {
    questions.delete(q.dev)
    clearTimeout(q.timer)
    if (q.ai) aiEnded = now()
    hide(q)
  }
  function turnedAway(what, dev, code) {
    const t = now()
    for (const [k, at] of noted) if (t - at >= AUDIT_MS) noted.delete(k)
    if (noted.has(dev)) return
    noted.set(dev, t)
    audit(what, { device: code })
  }
  function noteRefusal(dev, why) {
    const t = now()
    for (const [k, until] of refused) if (until < t) refused.delete(k)
    lately = [...lately.filter((a) => t - a.t < ASK_WINDOW_MS), { t, dev }]
    if ((why !== 'no answer' && why !== 'left') || lately.filter((a) => a.dev === dev).length >= ASK_TRIES) refused.set(dev, t + REFUSED_MS)
    // Devices, not questions: one that keeps asking is refused alone.
    if (new Set(lately.map((a) => a.dev)).size < ASK_TRIES) return
    lately = []
    lockedUntil = t + REFUSED_MS
    locked()
  }
  /** Answers a question. Yes lets its requests through and, unless `why` says a setting did it,
   *  allows the key; no ends them with the reason. */
  function decide(q, yes, why = '') {
    if (questions.get(q.dev) !== q) return
    close(q)
    audit(yes ? 'allow' : 'deny', { device: q.code, ...(q.ai ? { ai: true } : {}), ...(why ? { why } : {}) })
    if (yes) {
      lately = []
      if (!why) (q.ai ? allowedAi : allowed).add(q.dev)
    } else if (why !== 'ended') noteRefusal(q.dev, why)
    for (const settle of [...q.waiters]) settle(yes ? '' : why || 'denied')
    q.waiters.clear()
    changed()
  }

  const forgetRefusals = () => {
    refused.clear()
    lately = []
    lockedUntil = 0
  }

  return {
    /** Whether somebody here let that device into the terminal or, with `ai`, into the AI chat. */
    allows: (dev, ai = false) => allowed.has(dev) || (ai && allowedAi.has(dev)),
    /**
     * Asks about a device, whose `code` is what the person sees. `settle` hears once: '' for yes,
     * else 'denied', 'no answer', 'busy', 'ended' or, for a terminal, 'chat first' while the AI chat
     * is what is asked about. Returns how to take the request back, with the reason, or nothing
     * when it was refused with no question.
     */
    ask(dev, code, ai, settle) {
      let q = questions.get(dev)
      if (!ai && (now() - aiEnded < SWAP_MS || [...questions.values()].some((x) => x.ai))) return void settle('chat first')
      if (q && q.waiters.size >= perDevice) return void settle('busy')
      if (!q) {
        const t = now()
        if (Math.max(lockedUntil, refused.get(dev) ?? 0) > t) {
          turnedAway('refused', dev, code)
          return void settle('denied')
        }
        // The person answers by the code, so no two questions show the same one.
        if (questions.size >= MAX_QUESTIONS || [...questions.values()].some((x) => x.code === code)) {
          turnedAway('busy', dev, code)
          return void settle('busy')
        }
        const made = { dev, code, ai, waiters: new Set(), timer: null }
        made.timer = later(() => decide(made, false, 'no answer'), ASK_MS)
        questions.set(dev, made)
        q = made
        show(q)
      }
      q.waiters.add(settle)
      changed()
      return (why = 'left') => {
        if (!q.waiters.delete(settle) || q.waiters.size || questions.get(dev) !== q) return
        close(q)
        // One its device took back counts as one not allowed: leaving and coming back would
        // otherwise put a new one on this screen each time. Not one this end closed.
        if (why !== 'ended' && why !== 'room left') noteRefusal(dev, 'left')
        changed()
      }
    },
    /** The person's answer about the device shown as `code`; why it could not be taken, or ''.
     *  `ai` is what they were asked: a yes to the AI chat is none to the terminal. */
    answer(code, yes, ai = false) {
      const shown = String(code ?? '').toLowerCase()
      const q = [...questions.values()].find((x) => x.code === shown)
      if (!q) return `No device ${shown.slice(0, 16)} is waiting to be allowed.`
      // Said for the AI chat, or read off a line about it, it is no yes to a terminal.
      if (ai && yes && !q.ai) return `Device ${shown} is asking for the terminal now, not for the AI chat.`
      decide(q, yes)
      return ''
    },
    /** Asking was turned off: who waits goes through, as a new device would now. */
    letAll(why) {
      for (const q of [...questions.values()]) decide(q, true, why)
    },
    /** What they were allowed into is gone: nobody is allowed, asked about or refused any more.
     *  Without `ai` that is the terminal, and what concerns the AI chat stays, refusals too. */
    forget(ai = true) {
      allowed.clear()
      if (ai) allowedAi.clear()
      for (const q of [...questions.values()]) if (ai || !q.ai) decide(q, false, 'ended')
      if (ai) forgetRefusals()
    },
    forgetAi: () => allowedAi.clear(),
    /** More is on now than they were allowed into: those not using it now are asked about again. */
    forgetAllowed: () => allowed.clear(),
    forgetRefusals,
    /** The questions open: {code, ai}. */
    open: () => [...questions.values()].map(({ code, ai }) => ({ code, ai })),
    end() {
      for (const q of questions.values()) clearTimeout(q.timer)
    },
  }
}
