// The course of a private call (ARCHITECTURE 5.10): who rang, who answered, and when it is over. It
// holds no page and no connection, only what it is given, so scripts/units-check.mjs runs both ends.

import type { CallOp } from '../../core/call-ops'

/** One tab of one person, over one room. */
export interface Line {
  key: string // the person: their identity key
  peerId: string
  via: string // the room it goes over
}
/** How it ended, for the conversation to keep. */
export type Outcome = 'talked' | 'missed' | 'unanswered' | 'declined' | 'refused' | 'busy' | 'gone'

/** Enough of the rings of `key` for now, or of those of strangers after one of `key`. */
export interface Calm {
  key: string
  who: 'one' | 'strangers'
  at: number
}

export interface CallIO<Mic> {
  send(to: Line, id: string, op: CallOp): Promise<boolean>
  /** Their tabs that can take a call now, each once. */
  lines(key: string): Line[]
  /** Written to from here, verified or a device of one's own: no stranger. */
  known(key: string): boolean
  openMic(): Promise<Mic>
  closeMic(mic: Mic): void
  /** Starts and ends what goes to them, and only to them. */
  begin(to: Line, id: string, mic: Mic): void
  finish(to: Line, mic: Mic): void
  /** The connection to them broke, and is back. */
  broke(): void
  again(to: Line, id: string, mic: Mic): void
  /** One call at a time in all tabs of this browser. Null while another tab has it. */
  claim(): Promise<(() => void) | null>
  /** Another tab of this browser has a call, or is making one. */
  elsewhere(): Promise<boolean>
  /** The other tabs of this browser stay as quiet as this one: they hand it to `calm`. */
  hush(c: Calm): void
  /** All tabs that rang say the same `id`, which the conversation keeps once. */
  ended(key: string, id: string, how: Outcome, mine: boolean, secs: number): void
  changed(): void
  now(): number
  newId(): string
  after(ms: number, then: () => void): () => void
}

export type Call<Mic> =
  | { at: 'opening'; mine: true; key: string; id: string }
  /** `rung` are the tabs that may still answer, `busy` those that said they cannot, `all` those that
   *  hear how it ended. */
  | { at: 'calling'; mine: true; key: string; id: string; mic: Mic; rung: Line[]; busy: Line[]; all: Line[] }
  | { at: 'ringing'; mine: false; key: string; id: string; from: Line; answering: boolean }
  /** Answered, and not heard back yet: nothing is sent. */
  | { at: 'joining'; mine: false; key: string; id: string; mic: Mic; to: Line }
  /** `lost` is when the connection broke, 0 while it stands. */
  | { at: 'live'; mine: boolean; key: string; id: string; mic: Mic; to: Line; since: number; lost: number }

export const RING_MS = 45_000
/** The side that is rung waits longer, so the end is the caller's word. */
const RUNG_MS = RING_MS + 5_000
/** How long a call waits for a connection that broke, or for the word after an answer. The two pages
 *  usually find each other again within 6 s, and in 23 where a relay refused what one of them sent. */
const HOLD_MS = 30_000
/** A ring, and an answer, are said again until they are answered: what was on its way when a connection
 *  broke is gone with it. */
const AGAIN_MS = 1_500
/** After a decline, or this many rings in a minute, the next ones are declined without a sound. */
export const REST_MS = 30_000
const RINGS = 4
/** Their yes may have taken so long that they gave up: the end of it comes right behind. */
const GAVE_UP_MS = 1_500

const same = (a: Line, b: Line) => a.peerId === b.peerId && a.via === b.via

export class Calls<Mic> {
  now: Call<Mic> | null = null
  private cancel: (() => void) | null = null
  private asking: (() => void) | null = null
  private holding: (() => void) | null = null
  private release: (() => void) | null = null
  private rest = new Map<string, number>() // no ring from them is heard before
  private rings = new Map<string, number[]>()
  private strange = { key: '', at: -Infinity } // somebody unknown who last rang here
  /** Rings that made no sound here, by the person, until they end. */
  private silent = new Map<string, string>()
  /** The last ring of a person that was over before this side got to it. */
  private past = new Map<string, { id: string; op: CallOp }>()
  /** The last ring of a person that this side ended, and the word for it: it is said again to a ring
   *  that still goes on. */
  private said = new Map<string, { id: string; op: CallOp }>()
  /** Theirs, that came while the microphone opened for a call to them. */
  private held: { from: Line; id: string } | null = null

  constructor(private io: CallIO<Mic>) {}

  private is(c: Call<Mic>): boolean {
    return this.now === c
  }
  private set(c: Call<Mic> | null, ms = 0, then = () => {}): void {
    this.cancel?.()
    this.asking?.()
    this.asking = null
    this.found()
    // The pause between strangers counts from the end of a ring, however long it was.
    if (this.now?.at === 'ringing' && this.strange.key === this.now.key) this.calm({ key: this.now.key, who: 'strangers', at: this.io.now() }, true)
    this.now = c
    this.cancel = ms ? this.io.after(ms, then) : null
    this.io.changed()
  }
  private tell(lines: Line[], id: string, op: CallOp): Promise<unknown> {
    return Promise.all(lines.map((l) => this.io.send(l, id, op)))
  }
  /** Says it now and again, until the call is at something else or `found` stops it. */
  private ask(say: () => void): void {
    this.asking?.()
    say()
    this.asking = this.io.after(AGAIN_MS, () => this.ask(say))
  }
  /** Nobody is at the other end: `then`, unless they are back before. */
  private hold(then: () => void): void {
    this.holding ??= this.io.after(HOLD_MS, then)
  }
  private found(): void {
    this.holding?.()
    this.holding = null
  }

  calm(c: Calm, tell = false): void {
    if (c.who === 'one') this.rest.set(c.key, c.at + REST_MS)
    else this.strange = { key: c.key, at: c.at }
    if (tell) this.io.hush(c)
    else if (c.who === 'one' && this.now?.at === 'ringing' && this.now.key === c.key) this.over(null)
  }
  /** A ring of theirs that waited for the microphone, once there is none to answer it with. */
  private unhold(): void {
    const h = this.held
    this.held = null
    if (h) void this.rung(h.from, h.id)
  }

  /** Ends what there is. The microphone closes before anything else happens. */
  private over(how: Outcome | null): void {
    const c = this.now
    if (!c) return
    if ('mic' in c) this.io.closeMic(c.mic)
    if (c.at === 'live') this.io.finish(c.to, c.mic)
    this.release?.()
    this.release = null
    this.set(null)
    if (how) this.io.ended(c.key, c.id, how, c.mine, c.at === 'live' ? Math.round(((c.lost || this.io.now()) - c.since) / 1000) : 0)
  }

  /** Rings them. Says why it does not. */
  async start(key: string): Promise<'' | 'away' | 'elsewhere' | 'mic'> {
    if (this.now) return ''
    if (!this.io.lines(key).length) return 'away'
    const c: Call<Mic> = { at: 'opening', mine: true, key, id: this.io.newId() }
    this.set(c)
    const release = await this.io.claim()
    if (!this.is(c)) return (release?.(), this.unhold(), '')
    if (!release) return (this.set(null), this.unhold(), 'elsewhere')
    this.release = release
    // Before the ring: a refused microphone must not ring somebody for a call that cannot be.
    const mic = await this.io.openMic().catch(() => null)
    if (!this.is(c)) return (mic && this.io.closeMic(mic), this.unhold(), '')
    if (!mic) return (this.over(null), this.unhold(), 'mic')
    // Both pressed Call, and theirs was out first: this side answers it.
    const h = this.held
    this.held = null
    if (h && this.past.get(key)?.id !== h.id) return (this.join(h.from, h.id, mic), '')
    const out: Call<Mic> = { at: 'calling', mine: true, key, id: c.id, mic, rung: [], busy: [], all: [] }
    this.set(out, RING_MS, () => void this.hangUp())
    this.ask(() => this.ring(out))
    return ''
  }
  /** Rings every tab of theirs that is here, also one that came, or came back, since it began. */
  private ring(c: Call<Mic> & { at: 'calling' }): void {
    c.rung = this.io.lines(c.key).filter((l) => !c.busy.some((b) => same(b, l)))
    c.all.push(...c.rung.filter((l) => !c.all.some((a) => same(a, l))))
    void this.tell(c.rung, c.id, 'ring')
    if (c.rung.length) this.found()
    else this.nobody(c)
  }
  private nobody(c: Call<Mic> & { at: 'calling' }): void {
    this.hold(() => {
      void this.tell(c.all, c.id, 'end')
      this.over('gone')
    })
  }

  /** Answers the ring. False when the microphone did not open: it goes on ringing. */
  async answer(): Promise<boolean> {
    const c = this.now
    if (c?.at !== 'ringing' || c.answering) return true
    c.answering = true
    this.io.changed()
    const release = await this.io.claim()
    const mic = release && (await this.io.openMic().catch(() => null))
    if (!this.is(c) || !release || !mic) {
      if (mic) this.io.closeMic(mic)
      release?.()
      if (!this.is(c)) return true
      c.answering = false
      this.io.changed()
      return false
    }
    this.release = release
    this.join(c.from, c.id, mic)
    return true
  }

  /** Says yes, and waits to hear that the call still stands before anything is sent. */
  private join(to: Line, id: string, mic: Mic): void {
    this.set({ at: 'joining', mine: false, key: to.key, id, mic, to }, HOLD_MS, () => void this.hangUp())
    this.ask(() => void this.tell([to], id, 'pick'))
  }
  private live(to: Line, id: string, mic: Mic, mine: boolean): void {
    this.set({ at: 'live', mine, key: to.key, id, mic, to, since: this.io.now(), lost: 0 })
    this.io.begin(to, id, mic)
  }
  /** The other end of a call that lost its connection is there again, and in the call. */
  private back(): void {
    const c = this.now
    if (c?.at !== 'live' || !c.lost) return
    // The time without it was none of the call.
    c.since += this.io.now() - c.lost
    c.lost = 0
    this.asking?.()
    this.asking = null
    this.found()
    this.io.changed()
    this.io.again(c.to, c.id, c.mic)
  }

  /** Ends it from here: takes a ring back, declines one, or hangs up. Settles once they were told. */
  hangUp(): Promise<unknown> {
    const c = this.now
    if (!c || c.at === 'opening') return Promise.resolve(this.over(null))
    const told = this.tell(c.at === 'calling' ? c.all : [c.at === 'ringing' ? c.from : c.to], c.id, c.at === 'ringing' ? 'no' : 'end')
    if (!c.mine) this.said.set(c.key, { id: c.id, op: c.at === 'ringing' ? 'no' : 'end' })
    if (c.at === 'ringing') this.calm({ key: c.key, who: 'one', at: this.io.now() }, true)
    this.over(c.at === 'calling' ? 'unanswered' : c.at === 'ringing' ? 'refused' : c.at === 'joining' ? 'gone' : 'talked')
    return told
  }

  /** What one of their tabs says. */
  heard(from: Line, id: string, op: CallOp): void {
    const c = this.now
    if (op === 'ring') return void this.rung(from, id)
    if (this.silent.get(from.key) === id && (op === 'end' || op === 'took')) {
      this.silent.delete(from.key)
      if (op === 'end') this.io.ended(from.key, id, 'missed', false, 0)
    } else if (op === 'end' || op === 'took') this.past.set(from.key, { id, op })
    if (!c || c.at === 'opening' || c.id !== id || c.key !== from.key) {
      // An answer to a ring taken back meanwhile, or a yes to an answer given up: they are told, or
      // they would talk to nobody.
      if (op === 'pick' || op === 'on') void this.tell([from], id, 'end')
      return
    }
    if (c.at === 'live') {
      if (!same(from, c.to)) return op === 'pick' ? void this.tell([from], id, 'took') : undefined
      if (op === 'end') this.over(c.mine && this.io.now() - c.since < GAVE_UP_MS ? 'gone' : 'talked')
      // Asked again: the yes to it was lost, or the connection was.
      if (op === 'pick') void this.tell([from], id, 'on')
      if (op === 'pick' || op === 'on') this.back()
      return
    }
    if (c.at === 'joining') {
      if (!same(from, c.to)) return
      if (op === 'on') this.live(c.to, id, c.mic, false)
      if (op === 'end') this.over('missed')
      if (op === 'took') this.over(null)
      return
    }
    if (c.at === 'ringing') {
      if (!same(from, c.from)) return
      if (op === 'end') this.over('missed')
      if (op === 'took') this.over(null)
      return
    }
    // Only a tab that was rung knows the id. One that lost its connection meanwhile still counts.
    const others = c.all.filter((l) => !same(l, from))
    if (op === 'pick') {
      void this.tell(others, id, 'took')
      void this.tell([from], id, 'on')
      this.live(from, id, c.mic, true)
    } else if (op === 'no') {
      void this.tell(others, id, 'took')
      this.over('declined')
    } else if (op === 'end') {
      // They answered, and gave up before this side heard of it.
      void this.tell(others, id, 'took')
      this.over('gone')
    } else if (op === 'busy') {
      c.busy.push(from)
      c.rung = c.rung.filter((l) => !same(l, from))
      if (c.rung.length) return
      void this.tell(c.all, id, 'end')
      this.over('busy')
    }
  }

  private async rung(from: Line, id: string): Promise<void> {
    const { key } = from
    let c = this.now
    if (c?.id === id) {
      if (c.at !== 'ringing' || !this.holding) return
      c.from = from
      return this.found()
    }
    if (this.silent.get(key) === id) return void this.tell([from], id, 'busy')
    const said = this.said.get(key)
    if (said?.id === id) return void this.tell([from], id, said.op)
    let broke = false
    // They ring anew while the last call with them still stands here: it broke on their side.
    if (c?.at === 'live' && c.key === key) {
      this.over('talked')
      c = null
      broke = true // the lock of that call is still being let go
    }
    if (c?.at === 'opening' && c.key === key) {
      this.held = { from, id }
      return
    }
    if (c?.at === 'calling' && c.key === key) {
      // Both pressed Call: the lower id stands, and the side that made the other one picks it up.
      if (id > c.id) return
      const { mic, all } = c
      void this.tell(all, c.id, 'took')
      return this.join(from, id, mic)
    }
    const busy = !!c || (!broke && (await this.io.elsewhere()))
    // Taken back, or answered in another tab, before this one got to it.
    const past = this.past.get(key)
    if (past?.id === id) return past.op === 'end' ? this.io.ended(key, id, 'missed', false, 0) : undefined
    if (busy) {
      if (this.now?.at === 'ringing' && this.now.id === id) return
      this.silent.set(key, id)
      return void this.tell([from], id, 'busy')
    }
    if (this.now) return this.rung(from, id)
    const now = this.io.now()
    const rings = [...(this.rings.get(key) ?? []).filter((x) => now - x < 60_000), now].slice(-RINGS - 1)
    this.rings.set(key, rings)
    if (rings.length > RINGS) this.calm({ key, who: 'one', at: now }, true)
    // Identity keys cost nothing, so strangers share one pause between them.
    const strange = !this.io.known(key)
    if ((this.rest.get(key) ?? 0) > now || (strange && this.strange.key !== key && now - this.strange.at < REST_MS)) {
      this.said.set(key, { id, op: 'no' })
      void this.tell([from], id, 'no')
      return this.io.ended(key, id, 'missed', false, 0)
    }
    if (strange) this.strange = { key, at: now }
    this.set({ at: 'ringing', mine: false, key, id, from, answering: false }, RUNG_MS, () => this.over('missed'))
  }

  /** A tab of theirs went, or the connection to it broke, which looks the same from here: the call waits
   *  for it. One that is closed or leaves the room says so itself. */
  gone(line: { peerId: string; via: string }): void {
    const c = this.now
    const at = (l: Line) => l.peerId === line.peerId && l.via === line.via
    if (c?.at === 'calling') {
      c.rung = c.rung.filter((l) => !at(l))
      if (!c.rung.length) this.nobody(c)
    } else if (c?.at === 'ringing' && at(c.from)) this.hold(() => this.over('missed'))
    else if (c?.at === 'live' && at(c.to) && !c.lost) {
      c.lost = this.io.now()
      this.hold(() => void this.hangUp())
      this.io.broke()
      this.ask(() => void this.tell([c.to], c.id, 'pick'))
      this.io.changed()
    }
  }
  /** This device leaves a room: a call over it ends first, while it can still be said. */
  leave(via: string): Promise<unknown> {
    const c = this.now
    if (!c || c.at === 'opening') return Promise.resolve()
    const over = c.at === 'calling' ? c.all.some((l) => l.via === via) : (c.at === 'ringing' ? c.from : c.to).via === via
    return over ? this.hangUp() : Promise.resolve()
  }
}
