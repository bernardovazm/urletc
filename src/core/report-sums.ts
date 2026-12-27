// Readings of the pictures sent and watched, added up into the entries of a usage report
// (ARCHITECTURE 10). The session reads the browser's counters every few seconds; a report covers
// minutes. Free of the page, so scripts/reports-check.mjs runs it under node.

import type { InEntry, OutEntry, Picture } from './report-core.mjs'

interface Reading {
  at: number // ms
  codec: string
  width: number
  height: number
  // Counters since the connection was made.
  bytes: number
  frames: number
  ms: number // spent on them
  nack: number
  pli: number
  // As they are now.
  rtt?: number // ms
  loss?: number // a share of 1
  jitter?: number // ms
  relay: boolean
  hardware?: boolean
}
export interface OutReading extends Reading {
  kind: 'screen' | 'cam'
  mode: string
  surface?: string
  source: Picture
  limit: 'none' | 'cpu' | 'bandwidth' | 'other'
  encoder: string
  qp: number
  asked: number // bits a second
  carries?: number // bits a second
  step: number
}
export interface InReading extends Reading {
  kind?: string
  decoder: string
  dropped: number
  freezes: number
  frozen: number // seconds
  buffer: [seconds: number, frames: number]
  /** Of the sound that came with it. */
  sound?: { bytes: number; samples: number; concealed: number; buffer: [seconds: number, samples: number] }
}

/** Two readings further apart than this are not one stretch: the page slept in between. */
const GAP_MS = 60_000

/** Seconds spent at each value; `top` is the one held longest. */
class Held<T> {
  private secs = new Map<string, { value: T; secs: number }>()
  add(value: T, secs: number): void {
    const key = JSON.stringify(value)
    const was = this.secs.get(key)
    if (was) was.secs += secs
    else this.secs.set(key, { value, secs })
  }
  top(): T | undefined {
    return [...this.secs.values()].sort((a, b) => b.secs - a.secs)[0]?.value
  }
}

const mean = (sum: number, n: number): number | undefined => (n > 0 ? sum / n : undefined)

/** What both directions have in common. `diff` is what a counter grew by since the last reading. */
class Sum<R extends Reading> {
  secs = 0
  low: number | undefined
  protected last: R | null = null
  protected latest: R | null = null
  private sums: Record<string, number> = {}
  private counted: Record<string, number> = {}
  private size = new Held<[number, number]>()

  protected add(name: string, by: number | undefined, weight = 1): void {
    if (by === undefined || !Number.isFinite(by)) return
    this.sums[name] = (this.sums[name] ?? 0) + by * weight
    this.counted[name] = (this.counted[name] ?? 0) + weight
  }
  protected total = (name: string): number => this.sums[name] ?? 0
  protected average = (name: string): number | undefined => mean(this.sums[name] ?? 0, this.counted[name] ?? 0)

  /** Seconds since the last reading and its counters, or null for the first of a connection. */
  protected step(r: R): { secs: number; last: R } | null {
    const last = this.last
    this.last = this.latest = r
    if (!last || r.at <= last.at || r.at - last.at > GAP_MS || r.frames < last.frames || r.bytes < last.bytes) return null
    const secs = (r.at - last.at) / 1000
    this.secs += secs
    this.size.add([r.width, r.height], secs)
    const frames = r.frames - last.frames
    this.add('frames', frames)
    this.add('bytes', r.bytes - last.bytes)
    this.add('ms', r.ms - last.ms)
    this.add('nack', Math.max(0, r.nack - last.nack))
    this.add('pli', Math.max(0, r.pli - last.pli))
    this.add('rtt', r.rtt)
    this.add('loss', r.loss === undefined ? undefined : r.loss * 100)
    this.add('jitter', r.jitter)
    if (secs >= 1.5) this.low = Math.min(this.low ?? Infinity, Math.round(frames / secs))
    return { secs, last }
  }
  protected common(): Omit<InEntry, 'ref' | 'kind'> {
    const r = this.latest!
    const frames = this.total('frames')
    const [w, h] = this.size.top() ?? [r.width, r.height]
    return {
      secs: Math.round(this.secs),
      got: [w, h, Math.round(frames / this.secs)],
      low: this.low,
      codec: r.codec,
      ...(r.hardware ? { hw: 1 as const } : {}),
      ms: mean(this.total('ms'), frames),
      kbps: Math.round((this.total('bytes') * 8) / this.secs / 1000),
      rtt: this.average('rtt'),
      loss: this.average('loss'),
      jitter: this.average('jitter'),
      nack: this.total('nack'),
      pli: this.total('pli'),
      ...(r.relay ? { relay: 1 as const } : {}),
    }
  }
}

class OutSum extends Sum<OutReading> {
  private held = { cpu: 0, link: 0, other: 0 }
  private source = new Held<Picture>()
  private steps = 0
  note(r: OutReading): void {
    const by = this.step(r)
    if (!by) return
    if (r.limit !== 'none') this.held[r.limit === 'bandwidth' ? 'link' : r.limit] += by.secs
    if (r.frames > by.last.frames) this.add('qp', (r.qp - by.last.qp) / (r.frames - by.last.frames), r.frames - by.last.frames)
    this.add('asked', r.asked / 1000)
    this.add('carries', r.carries === undefined ? undefined : r.carries / 1000)
    this.source.add(r.source, by.secs)
    if (r.step !== by.last.step) this.steps++
  }
  entry(ref: string, to: number): OutEntry {
    const r = this.latest!
    const { cpu, link, other } = this.held
    return {
      ref,
      to,
      kind: r.kind,
      mode: r.mode,
      surf: r.surface,
      src: this.source.top() ?? r.source,
      asked: this.average('asked'),
      carries: this.average('carries'),
      enc: r.encoder,
      held: { cpu: Math.round(cpu), link: Math.round(link), other: Math.round(other) },
      qp: this.average('qp'),
      steps: this.steps,
      ...this.common(),
    }
  }
}

class InSum extends Sum<InReading> {
  note(r: InReading): void {
    const by = this.step(r)
    if (!by) return
    const { last } = by
    this.add('dropped', r.dropped - last.dropped)
    this.add('freezes', r.freezes - last.freezes)
    this.add('frozen', r.frozen - last.frozen)
    this.add('waited', r.buffer[0] - last.buffer[0])
    this.add('emitted', r.buffer[1] - last.buffer[1])
    if (!r.sound || !last.sound || r.sound.samples < last.sound.samples) return
    this.add('soundBytes', r.sound.bytes - last.sound.bytes)
    this.add('soundSecs', by.secs)
    this.add('samples', r.sound.samples - last.sound.samples)
    this.add('concealed', r.sound.concealed - last.sound.concealed)
    this.add('soundWaited', r.sound.buffer[0] - last.sound.buffer[0])
    this.add('soundEmitted', r.sound.buffer[1] - last.sound.buffer[1])
  }
  entry(ref: string): InEntry {
    const per = (sum: string, n: string, times: number) => Math.round((this.total(sum) / Math.max(1, this.total(n))) * times)
    return {
      ref,
      kind: this.latest!.kind,
      dec: this.latest!.decoder,
      dropped: this.total('dropped'),
      froze: [this.total('freezes'), this.total('frozen')],
      buffer: per('waited', 'emitted', 1000),
      ...(this.total('soundSecs')
        ? { sound: [per('soundBytes', 'soundSecs', 8 / 1000), per('concealed', 'samples', 1000), per('soundWaited', 'soundEmitted', 1000)] as const }
        : {}),
      ...this.common(),
    } as InEntry
  }
}

/** The pictures of one page, by who is at the other end and the stream's id. */
export class Pictures {
  private outs = new Map<string, { stream: string; to: number; sum: OutSum }>()
  private ins = new Map<string, { stream: string; sum: InSum }>()
  at = 0 // of the last reading

  /** `viewers` numbers them, the same from one report to the next. */
  constructor(private viewers = new Map<string, number>()) {}

  out(peer: string, stream: string, r: OutReading): void {
    const key = `${peer}|${stream}`
    let e = this.outs.get(key)
    if (!this.viewers.has(peer)) this.viewers.set(peer, this.viewers.size + 1)
    if (!e) this.outs.set(key, (e = { stream, to: this.viewers.get(peer)!, sum: new OutSum() }))
    e.sum.note(r)
    this.at = r.at
  }
  in(peer: string, stream: string, r: InReading): void {
    const key = `${peer}|${stream}`
    let e = this.ins.get(key)
    if (!e) this.ins.set(key, (e = { stream, sum: new InSum() }))
    e.sum.note(r)
    this.at = r.at
  }
  /** `refOf` names a stream in a report, alike at both ends. */
  entries(refOf: (stream: string) => string): { out?: OutEntry[]; in?: InEntry[] } {
    const out = [...this.outs.values()].filter((e) => e.sum.secs >= 1).map((e) => e.sum.entry(refOf(e.stream), e.to))
    const seen = [...this.ins.values()].filter((e) => e.sum.secs >= 1).map((e) => e.sum.entry(refOf(e.stream)))
    return { ...(out.length ? { out } : {}), ...(seen.length ? { in: seen } : {}) }
  }
}
