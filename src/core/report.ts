// Usage and quality reports (ARCHITECTURE 10): what a page tells the people who maintain urletc
// about how it runs, so a poor picture or a fault can be found without asking whoever had it.
//
// Counts, kinds and measurements alone, from the fixed list in report-core.mjs, sealed in the page
// to a key whose other half is on no server. Messages, names, files, links and codes have no field
// to go in.
//
// That a page was opened is counted apart from that, also where the browser asks sites not to track:
// the kind of page and whether it is this browser's first that day, with no id to tie two of them
// together. Settings chooses between both, the count alone and nothing.

import { currentLang } from './i18n'
import { countedPath } from './metrics-core.mjs'
import { clean, seal, type Report, type View } from './report-core.mjs'
import { Pictures, type InReading, type OutReading } from './report-sums'
import { commit } from 'virtual:term-agent'

/** Only the production site reports: previews, forks and local builds send nothing. */
const HOST = 'urletc.vercel.app'
const SWITCH = 'wt-reports'
const LAST = 'wt-report-last'
const DAY = 'wt-report-day'
const WAITING = 'wt-report-waiting'
/** The day this browser was last counted, by its own clock. */
const OPENED = 'wt-report-opened'
/** One tab's report in the making, sent by the next page to load if this one goes. */
const OPEN = 'wt-report:'

const TICK_MS = 10_000
const SAVE_MS = 60_000
const FIRST_MS = 60_000 // into a picture, or a visit
const PICTURE_MS = 5 * 60_000
const USE_MS = 15 * 60_000
const ERROR_MS = 10_000 // others like it come together
const ENDED_MS = 15_000 // without a reading, a picture is over
const HOURLY = 20 // for a tab
const DAILY = 100 // for a browser
const MAX_WAITING = 5
const VIEW_APART_MS = 60_000

type Tier = keyof NonNullable<Report['conn']>
type Conn = 'ok' | 'relay' | 'never' | 'lost'

let on = false
let running = false
let held = true // until the page knows whether rooms are off
const tab = hex(8)

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}
function hex(bytes: number): string {
  return hexOf(crypto.getRandomValues(new Uint8Array(bytes)))
}
/** localStorage may be off or full, and a report is worth no fault of its own. */
function stored(key: string, value?: string | null): string | null {
  try {
    if (value === undefined) return localStorage.getItem(key)
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // nothing kept
  }
  return null
}
function parsed<T>(key: string, otherwise: T): T {
  try {
    return (JSON.parse(stored(key) ?? 'null') as T | null) ?? otherwise
  } catch {
    return otherwise
  }
}

// ---------- the switch ----------
export function askedNotTo(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean }
  return !!nav.globalPrivacyControl || nav.doNotTrack === '1'
}
/** Reports and the count of opened pages, the count alone, or nothing. */
export type Sends = 'on' | 'views' | 'off'
/** Unset it is all, or the count alone where the browser asks sites not to track. */
export function sends(): Sends {
  const s = stored(SWITCH)
  return s === 'on' || s === 'views' || s === 'off' ? s : askedNotTo() ? 'views' : 'on'
}
export const reportsWanted = (): boolean => sends() === 'on'
export function setSends(what: Sends): void {
  stored(SWITCH, what)
  if (what !== 'on') forget()
  on = what === 'on' && running
}
/** Nothing of it stays once it is off. */
function forget(): void {
  fresh()
  for (const key of [LAST, DAY, WAITING, ...(sends() === 'off' ? [OPENED] : []), ...openKeys()]) stored(key, null)
}
/** The last report this browser sent, as it was before sealing. */
export const lastReport = (): Report | null => parsed<Report | null>(LAST, null)
/** With rooms off the page keeps to itself, and so do reports: they wait. */
export function holdReports(hold: boolean): void {
  held = hold
  if (!hold) void sendViews()
}
export const reportsHeld = (): boolean => held

// ---------- what goes in ----------
let since = Date.now()
let use: Record<string, number> = {}
let conn: NonNullable<Report['conn']> = {}
let errors = new Map<string, { name: string; what: string; at: string[]; n: number }>()
let viewers = new Map<string, number>()
let pictures = new Pictures(viewers)
const known = new Set<string>() // errors already reported by this tab

function fresh(): void {
  since = Date.now()
  use = {}
  conn = {}
  errors = new Map()
  pictures = new Pictures(viewers)
}

/** A built-in tool opened, or a feature used, by its id. */
export function noteUse(name: string): void {
  if (on) use[name] = (use[name] ?? 0) + 1
}
export function noteConn(tier: string, what: Conn): void {
  if (!on || !['personal', 'nearby', 'code'].includes(tier)) return
  const c = (conn[tier as Tier] ??= {})
  c[what] = (c[what] ?? 0) + 1
}
export const reporting = (): boolean => on
const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
/** Both ends of a share know its stream by the same random id. What a report calls it is from that and
 *  the date, so a share that runs past midnight does not join the numbers of two days. */
const refs = new Map<string, string>()
function nameStream(stream: string): void {
  for (const at of [Date.now(), Date.now() + 600_000]) {
    const key = `${dateOf(at)}|${stream}`
    if (refs.has(key)) continue
    refs.set(key, '')
    void crypto.subtle.digest('SHA-256', new TextEncoder().encode(`urletc/share|${key}`)).then((d) => refs.set(key, hexOf(new Uint8Array(d, 0, 4))))
  }
}
const refOf = (stream: string): string => refs.get(`${dateOf(Date.now())}|${stream}`) ?? ''
// Loops over connections, whose entries begin at the reading before the last report.
let lastOut = new Map<string, OutReading>()
let lastIn = new Map<string, InReading>()
let readAt = 0
export function noteSent(peer: string, stream: string, r: OutReading): void {
  if (!on) return
  nameStream(stream)
  pictures.out(peer, stream, r)
  lastOut.set(`${peer}|${stream}`, r)
  readAt = r.at
}
export function noteSeen(peer: string, stream: string, r: InReading): void {
  if (!on) return
  nameStream(stream)
  pictures.in(peer, stream, r)
  lastIn.set(`${peer}|${stream}`, r)
  readAt = r.at
}

// ---------- faults ----------
// The message is never sent: a parser's quotes its input. What it says is one of these, or 'other'.
const SAYS: [RegExp, string][] = [
  [/dynamically imported module|importing a module script failed/i, 'chunk-load'],
  [/failed to fetch|networkerror|load failed/i, 'network'],
  [/is not a function/i, 'not-a-function'],
  [/of (undefined|null)|is (undefined|null)|undefined is not an object|null is not an object/i, 'of-nothing'],
  [/is not defined|can't find variable/i, 'not-defined'],
  [/maximum call stack|too much recursion/i, 'recursion'],
  [/quota/i, 'quota'],
  [/trusted ?(type|script|html)/i, 'trusted-types'],
  [/json/i, 'json'],
  [/database|idb|transaction/i, 'database'],
  [/setremotedescription|setlocaldescription|sdp|ice /i, 'connection'],
  [/permission|not allowed/i, 'permission'],
  [/invalid state|invalidstate|already (closed|closing)/i, 'state'],
]
const NAMES =
  /^(Error|TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError|AbortError|NotAllowedError|NotFoundError|NotReadableError|NotSupportedError|NetworkError|InvalidStateError|InvalidAccessError|QuotaExceededError|DataError|OperationError|SecurityError|TimeoutError|OverconstrainedError|UnknownError|TransactionInactiveError|VersionError|ConstraintError)$/
const FRAME = /^(?:\s+at (?:.* \()?|[^\s@]*@)(\S+?):(\d+):(\d+)\)?$/

/** One of this build's scripts, by the hash in its name. */
const SCRIPT = /^\/assets\/([\w.-]+-[\w-]{8}\.js)$/

/** Where it happened: file, line and column of this page's own scripts. The message is cut from the
 *  stack first, since it may have lines that look like these. */
function places(e: Error): string[] {
  return String(e.stack ?? '')
    .replace(String(e.message), '')
    .split('\n')
    .flatMap((line) => {
      const [, url, row, col] = FRAME.exec(line) ?? []
      const script = url?.startsWith(`${location.origin}/`) && SCRIPT.exec(url.slice(location.origin.length))?.[1]
      return script ? [`${script}:${row}:${col}`] : []
    })
    .slice(0, 6)
}
function noteFault(thrown: unknown): void {
  if (!on || !thrown) return
  const e = thrown instanceof Error || thrown instanceof DOMException ? (thrown as Error) : null
  const text = String(e?.message ?? '')
  if (/ResizeObserver loop/.test(text)) return
  const entry = { name: e && NAMES.test(e.name) ? e.name : 'Other', what: SAYS.find(([re]) => re.test(text))?.[1] ?? 'other', at: e ? places(e) : [] }
  const key = [entry.name, entry.what, ...entry.at].join()
  const was = errors.get(key)
  if (was) was.n++
  else if (errors.size < 10) errors.set(key, { ...entry, n: 1 })
  if (known.has(key)) return
  known.add(key)
  faultTimer ??= window.setTimeout(() => {
    faultTimer = undefined
    void send('error')
  }, ERROR_MS)
}
let faultTimer: number | undefined

// ---------- the report ----------
/** Family and main version, from what the browser says of itself. */
function browser(): [string, number] {
  const brands = (navigator as { userAgentData?: { brands?: { brand: string; version: string }[] } }).userAgentData?.brands
  const ua = navigator.userAgent
  const version = (re: RegExp) => Number(re.exec(ua)?.[1] ?? 0)
  if (brands?.some((b) => b.brand === 'Microsoft Edge') || /Edg/.test(ua)) return ['edge', version(/Edg\w*\/(\d+)/)]
  if (/OPR\//.test(ua)) return ['opera', version(/OPR\/(\d+)/)]
  if (/Firefox|FxiOS/.test(ua)) return ['firefox', version(/(?:Firefox|FxiOS)\/(\d+)/)]
  if (/Chrome|CriOS/.test(ua)) return ['chrome', version(/(?:Chrome|CriOS)\/(\d+)/)]
  if (/Safari/.test(ua)) return ['safari', version(/Version\/(\d+)/)]
  return ['other', 0]
}
function system(): [string, number] {
  const ua = navigator.userAgent
  const version = (re: RegExp) => Number(re.exec(ua)?.[1] ?? 0)
  if (/Windows/.test(ua)) return ['windows', version(/Windows NT (\d+)/)]
  if (/Android/.test(ua)) return ['android', version(/Android (\d+)/)]
  if (/iPhone|iPad/.test(ua)) return ['ios', version(/OS (\d+)_/)]
  if (/CrOS/.test(ua)) return ['chromeos', 0]
  if (/Mac OS X/.test(ua)) return ['mac', version(/Mac OS X (\d+)/)]
  return [/Linux/.test(ua) ? 'linux' : 'other', 0]
}
/** The number this browser goes by today; tomorrow's has nothing in common with it. */
function today(): { date: string; id: string; sent: number } {
  const date = dateOf(Date.now())
  const was = parsed(DAY, { date: '', id: '', sent: 0 })
  return was.date === date ? was : { date, id: hex(8), sent: 0 }
}

const hasNews = (): boolean => !!(Object.keys(use).length || Object.keys(conn).length || errors.size || pictures.at)
function build(why: Report['why']): Report | null {
  const day = today()
  stored(DAY, JSON.stringify(day))
  return clean({
    v: 1,
    n: hex(8),
    day: day.id,
    at: Math.floor(Date.now() / 60_000) * 60,
    secs: Math.round((Date.now() - since) / 1000),
    why,
    app: commit.slice(0, 12) || 'dev',
    br: browser(),
    sys: system(),
    lang: currentLang(),
    cores: navigator.hardwareConcurrency,
    ui: matchMedia('(display-mode: standalone), (display-mode: window-controls-overlay)').matches ? 'installed' : 'tab',
    use,
    conn,
    err: [...errors.values()],
    ...pictures.entries(refOf),
  })
}

let sentAt: number[] = []
async function send(why: Report['why']): Promise<void> {
  if (!on || held || !hasNews()) return
  const report = build(why)
  fresh()
  // The next stretch goes on from the readings this one ended with.
  const [outs, ins] = [lastOut, lastIn]
  lastOut = new Map()
  lastIn = new Map()
  for (const [key, r] of outs) if (Date.now() - r.at < ENDED_MS) carry(() => noteSent(...parts(key), r))
  for (const [key, r] of ins) if (Date.now() - r.at < ENDED_MS) carry(() => noteSeen(...parts(key), r))
  save()
  if (report) await deliver(report)
}
/** A reading taken over is no news of its own. */
function carry(note: () => void): void {
  note()
  pictures.at = 0
}
const parts = (key: string): [string, string] => [key.slice(0, key.indexOf('|')), key.slice(key.indexOf('|') + 1)]

async function deliver(report: Report): Promise<void> {
  const now = Date.now()
  sentAt = sentAt.filter((t) => now - t < 3_600_000)
  const day = today()
  if (sentAt.length >= HOURLY || day.sent >= DAILY) return
  sentAt.push(now)
  stored(DAY, JSON.stringify({ ...day, sent: day.sent + 1 }))
  // One too long goes with less of each list. A browser without X25519 seals none, and sends none.
  const less = { ...report, err: report.err?.slice(0, 3), out: report.out?.slice(0, 3), in: report.in?.slice(0, 3) }
  let going = report
  const text = await seal(report)
    .then((whole) => whole ?? seal((going = less)))
    .catch(() => null)
  if (!text || !on) return
  const waiting = [text, ...parsed<string[]>(WAITING, [])]
  stored(WAITING, null)
  // Turned off meanwhile, the rest is dropped; with rooms off, or without an answer, it is kept.
  while (waiting.length && on && !held) {
    const answer = await post(waiting[0])
    if (!answer) break
    if (answer === 'taken' && waiting[0] === text && on) stored(LAST, JSON.stringify(going))
    waiting.shift()
  }
  if (on && waiting.length) stored(WAITING, JSON.stringify(waiting.slice(0, MAX_WAITING)))
}
/** 'refused' for what no other try would change; '' where one may. */
async function post(body: string): Promise<'taken' | 'refused' | ''> {
  try {
    const r = await fetch('/api/report', { method: 'POST', body, headers: { 'Content-Type': 'text/plain' }, keepalive: true, credentials: 'omit' })
    return r.ok ? 'taken' : r.status >= 400 && r.status < 429 ? 'refused' : ''
  } catch {
    return ''
  }
}

// ---------- opened pages ----------
const views: string[] = []
let viewing = false
let viewedAt = 0
/** Counts a view of the kind of page this is. */
export function noteView(): void {
  if (!running || sends() === 'off' || views.length >= 5 || Date.now() - viewedAt < VIEW_APART_MS) return
  viewedAt = Date.now()
  views.push(countedPath(location.href))
  void sendViews()
}
/** One at a time, so that a day has one first. What does not arrive is not tried again. */
async function sendViews(): Promise<void> {
  if (viewing) return
  viewing = true
  while (views.length && running && !held && sends() !== 'off') {
    const date = new Date().toLocaleDateString('sv-SE')
    const view: View = { v: 1, n: hex(8), at: Math.floor(Date.now() / 3_600_000) * 3600, view: views.shift()!, ...(stored(OPENED) === date ? {} : { first: 1 }) }
    const text = await seal(view).catch(() => null)
    if (text && (await post(text)) === 'taken' && sends() !== 'off') stored(OPENED, date)
  }
  viewing = false
}

// ---------- when ----------
let savedAt = 0
let pictureSent = 0 // when a report last went out with the picture that is on
let pictureFrom = 0
let useSent = 0
const started = Date.now()
let swept = false

function save(why: 'left' | 'died' = 'died'): void {
  savedAt = Date.now()
  const report = on && hasNews() ? build(why) : null
  stored(OPEN + tab, report ? JSON.stringify(report) : null)
}
function tick(): void {
  if (!on || held) return
  const now = Date.now()
  if (!swept) {
    swept = true
    void sendLeftOver().catch(() => {})
  }
  if (pictures.at && !pictureFrom) pictureFrom = now
  if (pictureFrom) {
    const over = now - readAt > ENDED_MS
    if (over || now - (pictureSent || pictureFrom) >= (pictureSent ? PICTURE_MS : FIRST_MS)) {
      pictureSent = over ? 0 : now
      useSent = now
      void send('picture')
      if (!over) return
      pictureFrom = 0
      refs.clear()
      viewers = new Map()
      pictures = new Pictures(viewers)
      return
    }
  } else if (document.visibilityState === 'visible' && now - (useSent || started) >= (useSent ? USE_MS : FIRST_MS)) {
    useSent = now
    noteUse('visit')
    return void send('use')
  }
  if (now - savedAt >= SAVE_MS) save()
}

function openKeys(): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(OPEN))
  } catch {
    return []
  }
}
/** Send what tabs that are gone had not. A tab holds a lock named after its entry while it lives. */
async function sendLeftOver(): Promise<void> {
  for (const key of openKeys()) {
    if (key === OPEN + tab) continue
    await navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
      if (!lock || !on || held) return
      const report = clean(parsed<unknown>(key, null))
      stored(key, null)
      if (report) await deliver(report)
    })
  }
}

export function startReports(): void {
  if (!import.meta.env.PROD || location.hostname !== HOST || navigator.webdriver || !navigator.locks) return
  running = true
  on = reportsWanted()
  // A tab in the background loads itself again after a deploy, with nobody there.
  if (document.visibilityState === 'visible') noteView()
  else document.addEventListener('visibilitychange', noteView, { once: true })
  // Everything here is being deleted, and the page reloads: nothing of it is kept on the way out.
  window.addEventListener('wt:wiped', () => {
    on = running = false
    forget()
  })
  // The terminal and dictation have no rooms of their own to turn off.
  if (typeof BroadcastChannel === 'function')
    new BroadcastChannel('wt-rooms').addEventListener('message', (e: MessageEvent<{ off?: unknown } | null>) => {
      if (typeof e.data?.off === 'boolean') holdReports(e.data.off)
    })
  void navigator.locks.request(OPEN + tab, () => new Promise(() => {})).catch(() => {})
  window.addEventListener('error', (e) => noteFault(e.error))
  window.addEventListener('unhandledrejection', (e) => noteFault(e.reason))
  window.addEventListener('pagehide', () => save('left'))
  // Another tab turned it off, or on.
  window.addEventListener('storage', (e) => {
    if (e.key !== SWITCH) return
    on = reportsWanted()
    if (!on) forget()
  })
  setInterval(tick, TICK_MS)
}
