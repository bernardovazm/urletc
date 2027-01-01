// Who may use this computer, asked of the person at it: one question per device key at a time, about
// one kind of use: the terminal (a shell or a command), the mouse and keyboard, the computer's sound,
// or the AI chat. The tray, a desktop notification and `urletc allow` answer it; nothing that comes
// from a room does. The agent (urletc.mjs) shows the questions and does what a yes let through.
//
// A yes covers the kind it was given to. The terminal also covers the AI chat, which can do less;
// nothing else covers another kind, so the question names what would happen. A yes lasts while its
// device is here: AWAY_MS after it left, or left every room of this computer, it is asked about anew.

export const ASK_MS = 120_000 // a question nobody answers in this time is a no
/** A yes counts only this long after the question was put: it opens over whatever is being clicked
 *  or typed, and the windows count these seconds down on Allow. */
export const ALLOW_AFTER_MS = 3_000
/** A device gone this long is asked about again: a reloaded page comes back within it, and a shell
 *  waits as long for its device (LINGER_MS in urletc.mjs). */
export const AWAY_MS = 2 * 60_000
export const KINDS = ['terminal', 'control', 'sound', 'ai']
/** `true` was the AI chat and `false` the terminal before there were other kinds. */
const kindOf = (k) => (k === true ? 'ai' : KINDS.includes(k) ? k : 'terminal')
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
const WHAT = { terminal: 'the terminal', control: 'the mouse and keyboard', sound: "the computer's sound", ai: 'the AI chat' }

/**
 * @param {object} o
 * @param {(q: {code: string, kind: string, ai: boolean}) => void} o.show puts a question before the person
 * @param {(q: {code: string, kind: string, ai: boolean}) => void} o.hide takes it away again
 * @param {() => void} o.locked every new device is refused from now on, for REFUSED_MS
 * @param {() => void} o.changed the questions open are other ones
 * @param {(event: string, data: object) => void} o.audit
 * @param {number} o.perDevice requests of one device that wait on one question
 * @param {() => number} [o.now]
 * @param {(fn: () => void, ms: number) => any} [o.later]
 * @param {(t: any) => void} [o.cancel]
 */
export function doorkeeper({ show, hide, locked, changed, audit, perDevice, now = Date.now, later = setTimeout, cancel = clearTimeout }) {
  /** @type {Map<string, Set<string>>} the kinds each device key was let into */
  const allowed = new Map()
  const present = new Map() // connections of each device key, in any room of this computer
  const leaving = new Map() // device keys gone from all of them, and the timer that forgets their yes
  /** @type {Map<string, {dev: string, code: string, kind: string, ai: boolean, at: number, waiters: Set<(why: string) => void>, timer: any}>} */
  const questions = new Map()
  const refused = new Map() // device keys refused lately, and until when
  let lately = [] // questions not answered with a yes
  let lockedUntil = 0
  let aiEnded = -Infinity
  const noted = new Map() // when a device turned away was last written down

  function startLeaving(dev) {
    if (!allowed.has(dev) || leaving.has(dev)) return
    leaving.set(
      dev,
      later(() => {
        leaving.delete(dev)
        allowed.delete(dev)
        changed()
      }, AWAY_MS),
    )
  }
  const grant = (dev, kind) => allowed.set(dev, new Set([...(allowed.get(dev) ?? []), kind]))
  const revoke = (kinds) => {
    for (const [dev, set] of allowed) {
      for (const k of kinds) set.delete(k)
      if (!set.size) allowed.delete(dev)
    }
  }
  function close(q) {
    questions.delete(q.dev)
    cancel(q.timer)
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
      if (!why) {
        grant(q.dev, q.kind)
        // Its device went before the answer came: the yes goes as if it had left after it.
        if (!present.has(q.dev)) startLeaving(q.dev)
      }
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
    /** Whether somebody here let that device into `kind`; the terminal covers the AI chat. */
    allows(dev, kind) {
      const set = allowed.get(dev)
      const k = kindOf(kind)
      return !!set && (set.has(k) || (k === 'ai' && set.has('terminal')))
    },
    /**
     * Asks about a device, whose `code` is what the person sees, for `kind`. `settle` hears once: ''
     * for yes, else 'denied', 'no answer', 'busy', 'ended' or, for a terminal, 'chat first' while the
     * AI chat is what is asked about. Returns how to take the request back, with the reason, or
     * nothing when it was refused with no question.
     */
    ask(dev, code, kind, settle) {
      const k = kindOf(kind)
      const ai = k === 'ai'
      let q = questions.get(dev)
      if (!ai && (now() - aiEnded < SWAP_MS || [...questions.values()].some((x) => x.ai))) return void settle('chat first')
      // A request of another kind waits on no question: a yes would let in what was not named.
      if (q && (q.waiters.size >= perDevice || (q.kind !== k && !(ai && q.kind === 'terminal')))) return void settle('busy')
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
        const made = { dev, code, kind: k, ai, at: t, waiters: new Set(), timer: null }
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
     *  `kind` is what they were asked, when the answer says: a yes to the AI chat is none to the
     *  terminal. A yes sooner than ALLOW_AFTER_MS after the question is taken for none. */
    answer(code, yes, kind = '') {
      const shown = String(code ?? '').toLowerCase()
      const q = [...questions.values()].find((x) => x.code === shown)
      if (!q) return `No device ${shown.slice(0, 16)} is waiting to be allowed.`
      const k = kind === true ? 'ai' : kind === false ? '' : String(kind ?? '')
      // Said for another kind, or read off a line about one, it is no yes to this one.
      if (k && yes && k !== q.kind) return `Device ${shown} is asking for ${WHAT[q.kind]} now, not for ${WHAT[kindOf(k)]}.`
      if (yes && now() - q.at < ALLOW_AFTER_MS) return `Too soon: allow device ${shown} once the question has been there ${ALLOW_AFTER_MS / 1000} seconds.`
      decide(q, yes)
      return ''
    },
    /** A connection of that device, in any room of this computer, came. */
    here(dev) {
      present.set(dev, (present.get(dev) ?? 0) + 1)
      cancel(leaving.get(dev))
      leaving.delete(dev)
    },
    /** One went; with none left its yes goes after AWAY_MS. */
    away(dev) {
      const n = (present.get(dev) ?? 1) - 1
      if (n > 0) return void present.set(dev, n)
      present.delete(dev)
      startLeaving(dev)
    },
    /** Asking was turned off: who waits goes through, as a new device would now. */
    letAll(why) {
      for (const q of [...questions.values()]) decide(q, true, why)
    },
    /** What they were allowed into is gone: nobody is allowed, asked about or refused any more.
     *  Without `ai` that is the terminal, and what concerns the AI chat stays, refusals too. */
    forget(ai = true) {
      revoke(ai ? KINDS : KINDS.filter((k) => k !== 'ai'))
      for (const q of [...questions.values()]) if (ai || !q.ai) decide(q, false, 'ended')
      if (ai) forgetRefusals()
    },
    forgetAi: () => revoke(['ai']),
    /** Turned off: whoever was let into it is asked about again once it is back on. */
    forgetKind: (kind) => revoke([kindOf(kind)]),
    /** The terminal can do more now (as administrator): those let into it are asked about again. */
    forgetAllowed: () => revoke(['terminal']),
    forgetRefusals,
    /** The questions open: {code, kind, ai}. */
    open: () => [...questions.values()].map(({ code, kind, ai }) => ({ code, kind, ai })),
    end() {
      for (const q of questions.values()) cancel(q.timer)
      for (const t of leaving.values()) cancel(t)
    },
  }
}
