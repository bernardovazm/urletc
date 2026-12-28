// Types for report-core.mjs, plain JavaScript so the function and the reader can import it.

export const REPORTS_TO: string
export const REPORT_KIND: number
export const REPORT_TAG: string
export const REPORT_RELAYS: string[]
export const KEEP_S: number
export function isSealed(text: unknown): boolean

export type Picture = [width: number, height: number, fps: number]
interface Link {
  kbps?: number
  rtt?: number
  loss?: number
  jitter?: number
  nack?: number
  pli?: number
  relay?: 1
}
export interface OutEntry extends Link {
  ref: string
  to: number
  kind: 'screen' | 'cam'
  mode?: string
  surf?: string
  secs: number
  src?: Picture
  got?: Picture
  low?: number
  asked?: number
  carries?: number
  codec?: string
  enc?: string
  hw?: 1
  ms?: number
  held: { cpu: number; link: number; other: number }
  qp?: number
  steps: number
}
export interface InEntry extends Link {
  ref: string
  kind?: string
  secs: number
  got?: Picture
  low?: number
  codec?: string
  dec?: string
  hw?: 1
  ms?: number
  dropped?: number
  froze?: [times: number, seconds: number]
  buffer?: number
  sound?: [kbps: number, concealed: number, buffer: number]
}
export interface Report {
  v: 1
  n: string
  day: string
  at: number
  secs: number
  why: 'picture' | 'use' | 'error' | 'left' | 'died'
  app: string
  br?: [string, number]
  sys?: [string, number]
  lang?: string
  cores?: number
  ui?: 'tab' | 'installed'
  use?: Record<string, number>
  conn?: Partial<Record<'personal' | 'nearby' | 'code', { ok?: number; relay?: number; never?: number; lost?: number }>>
  err?: { name: string; what: string; at: string[]; n: number }[]
  out?: OutEntry[]
  in?: InEntry[]
}
export interface View {
  v: 1
  n: string
  at: number
  view: string
  first?: 1
}
export const VIEWS: string[]
/** What is made of a View is one too, and anything else a Report. */
export function clean(r: unknown): Report | null
export function seal(report: Report | View, to?: string): Promise<string | null>
export function open(text: string, privateKey: CryptoKey, to?: string): Promise<Report | View | null>
