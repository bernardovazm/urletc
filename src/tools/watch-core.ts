// What Watch together (ARCHITECTURE 4.7) and the shell share: which links it plays, what is said about
// one over the room, and who offers what. It is in the first bundle, since an offer arrives before
// anybody opened the tool.
//
// The page that started a video says every few seconds what plays and where it is; the others follow it.
// Nothing here loads anything. The shell opens the card for what people of the room play, which contacts
// the site (console.ts).

export type Site = 'youtube' | 'twitch' | 'kick'
export interface Video {
  site: Site
  /** The id of a video, or the name of a channel that is live. */
  ref: string
  live: boolean
  /** Where the link starts, in seconds. */
  at?: number
}
export interface Place {
  on: boolean
  /** Seconds from the start. */
  pos: number
  /** How fast it plays, 1 as it was made. */
  rate: number
}
export interface Offer extends Video, Place {
  id: string
  from: string
  /** Everybody may pause and skip, not only who started it. */
  all: boolean
  /** When it was heard, by this device's clock. */
  heard: number
}

export const SITES: Record<Site, { name: string; origin: string }> = {
  youtube: { name: 'YouTube', origin: 'https://www.youtube-nocookie.com' },
  twitch: { name: 'Twitch', origin: 'https://player.twitch.tv' },
  kick: { name: 'Kick', origin: 'https://player.kick.com' },
}
const REFS: Record<Site, { video?: RegExp; live?: RegExp }> = {
  youtube: { video: /^[A-Za-z0-9_-]{11}$/ },
  twitch: { video: /^\d{5,12}$/, live: /^[a-z0-9_]{2,25}$/ },
  kick: { live: /^[a-z0-9_-]{2,30}$/ },
}
const NOT_CHANNELS = new Set([
  'videos',
  'directory',
  'settings',
  'login',
  'signup',
  'search',
  'downloads',
  'jobs',
  'turbo',
  'subscriptions',
  'categories',
  'category',
  'browse',
  'clips',
  'video',
  'about',
])
const MAX_POS = 1e9 // a stream that never ends counts from its start

const known = (site: Site, ref: string, live: boolean): boolean => !!REFS[site][live ? 'live' : 'video']?.test(ref)

/** "90", "90s" or "1h2m3s", in seconds. */
export function startOf(text: string | null): number {
  const m = /^(?:(\d{1,2})h)?(?:(\d{1,3})m)?(?:(\d{1,6})s?)?$/.exec(text ?? '')
  return m ? Math.min(MAX_POS, Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) : 0
}

/** The video of a link as people copy it from the three sites, or null. */
export function videoOf(text: string): Video | null {
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '')
  const path = url.pathname.split('/').filter(Boolean)
  const is = (site: Site, ref: string | null | undefined, live = false): Video | null => {
    if (!ref || !known(site, ref, live)) return null
    const at = live ? 0 : startOf(url.searchParams.get('t') ?? url.searchParams.get('start'))
    return { site, ref, live, ...(at ? { at } : {}) }
  }
  if (host === 'youtu.be') return is('youtube', path[0])
  if (host === 'youtube.com' || host === 'youtube-nocookie.com')
    return is('youtube', path[0] === 'watch' ? url.searchParams.get('v') : ['shorts', 'live', 'embed'].includes(path[0]) ? path[1] : null)
  if (host === 'twitch.tv') {
    const at = path.findIndex((x) => x === 'videos' || x === 'video')
    if (at >= 0) return is('twitch', path[at + 1])
    return path.length === 1 && !NOT_CHANNELS.has(path[0].toLowerCase()) ? is('twitch', path[0].toLowerCase(), true) : null
  }
  if (host === 'kick.com') return path.length === 1 && !NOT_CHANNELS.has(path[0].toLowerCase()) ? is('kick', path[0].toLowerCase(), true) : null
  return null
}

/** The videos of a text with one link or several, each once, and the links that are none of them. A field
 *  of one line glues together what was copied from several. */
export function videosOf(text: string): { videos: Video[]; rest: string[] } {
  const all = text.split(/[\s,]+|(?=https?:\/\/)/i)
  const videos = all.map(videoOf).filter((v) => v !== null)
  return { videos: videos.filter((v, i) => videos.findIndex((x) => sameVideo(x, v)) === i), rest: all.filter((x) => x.includes('://') && !videoOf(x)) }
}
/** What a line about it calls it, where nothing of the site was loaded. */
export const whatOf = (v: Video): string => (v.live ? `${v.ref} (${SITES[v.site].name})` : SITES[v.site].name)
export const sameVideo = (a: Video, b: Video): boolean => a.site === b.site && a.ref === b.ref && a.live === b.live

/** Chromium keeps a frame out of a page isolated as this one is, unless it is marked so; Firefox has no
 *  such mark, and shows a warning in its place. */
export const framesPlay = (): boolean => !crossOriginIsolated || 'credentialless' in HTMLIFrameElement.prototype
/** What the frame loads. Every part of it was checked against the shapes above. */
export function frameOf(v: Video, page: { origin: string; hostname: string }, pos = 0, muted = false): string {
  const from = Math.max(0, Math.floor(pos))
  switch (v.site) {
    case 'youtube':
      return `${SITES.youtube.origin}/embed/${v.ref}?${new URLSearchParams({ enablejsapi: '1', playsinline: '1', rel: '0', origin: page.origin, ...(from ? { start: String(from) } : {}), ...(muted ? { mute: '1' } : {}) })}`
    case 'twitch':
      return `${SITES.twitch.origin}/?${new URLSearchParams({ ...(v.live ? { channel: v.ref } : { video: `v${v.ref}`, time: `${from}s` }), parent: page.hostname, autoplay: 'true', ...(muted ? { muted: 'true' } : {}) })}`
    case 'kick':
      return `${SITES.kick.origin}/${v.ref}?autoplay=true${muted ? '&muted=true' : ''}`
  }
}
/** The page of it on its own site. */
export const pageOf = (v: Video): string =>
  v.site === 'youtube' ? `https://www.youtube.com/watch?v=${v.ref}` : v.site === 'twitch' ? `https://www.twitch.tv/${v.live ? '' : 'videos/'}${v.ref}` : `https://kick.com/${v.ref}`
/** The chat of a live channel where only its own site can show it: a page that can be framed too. */
export const chatPageOf = (v: Video): string | null => (v.live && v.site === 'kick' ? `https://kick.com/popout/${v.ref}/chat` : null)

/** How `n` pictures stand in `width` by `height`, so that all of them are in sight and as large as can be:
 *  how many side by side, and how tall one may be. `under` is what each has below it. */
export function wallOf(n: number, width: number, height: number, under: number, gap = 12): { cols: number; tall: number } {
  const most = Math.max(1, Math.min(n, Math.floor((width + gap) / (LEAST_W + gap))))
  let best = { cols: 1, tall: 0 }
  for (let cols = 1; cols <= most; cols++) {
    const rows = Math.ceil(n / cols)
    const wide = (width - gap * (cols - 1)) / cols
    const tall = Math.min((wide * 9) / 16, (height - gap * (rows - 1)) / rows - under)
    if (tall > best.tall + 1) best = { cols, tall }
  }
  // With no room for all of them they go below what is seen, no smaller than can be watched.
  if (best.tall < LEAST_H) best = { cols: most, tall: Math.min((((width - gap * (most - 1)) / most) * 9) / 16, Math.max(LEAST_H, height - under)) }
  return { cols: best.cols, tall: Math.floor(best.tall) }
}
const LEAST_W = 240
const LEAST_H = 135
/** The least a page of each site is given, whatever the size of its picture here: it is shown smaller then.
 *  Kick's has no sound control in a frame of 640 pixels or less, and a muted one starts to talk there
 *  (measured 2027-01-01; at 800 it has). Twitch's plays by itself only in 400 by 300 or more
 *  (dev.twitch.tv/docs/embed/video-and-clips). */
const LEAST: Record<Site, [width: number, height: number]> = { youtube: [400, 225], twitch: [534, 300], kick: [800, 450] }
/** By how much the page of a player is made smaller in a picture of this size. */
export const zoomOf = (site: Site, width: number, height: number): number => (width > 0 && height > 0 ? Math.min(1, width / LEAST[site][0], height / LEAST[site][1]) : 1)

// ---------- over the room ----------
export const EVERY_MS = 4_000
const GONE_MS = 15_000 // nothing heard for this long: whoever started it left
const MAX_OFFERS = 16
/** Players in a card, and what one page may offer. */
export const MAX_PLAYERS = 6

export type One = { id: string; all: boolean } & Pick<Video, 'site' | 'ref' | 'live'> & Place
export type Said =
  /** All a page plays, the rest of it in `more`: a page of an older version reads the first one alone. */
  | ({ t: 'watch'; more?: One[] } & One)
  /** Pressed by somebody else, where all may. */
  | ({ t: 'watch-do'; id: string } & Place)
  | { t: 'watch-end'; id: string }

/** A message about a video, or null for anything else. */
export function saidOf(payload: unknown): Said | null {
  const m = payload as Record<string, unknown> | null
  if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !/^[a-z0-9-]{8,40}$/.test(m.id)) return null
  if (m.t === 'watch-end') return { t: 'watch-end', id: m.id }
  if (typeof m.on !== 'boolean' || typeof m.pos !== 'number' || !(m.pos >= 0 && m.pos <= MAX_POS)) return null
  const rate = m.rate ?? 1
  if (typeof rate !== 'number' || !(rate >= 0.25 && rate <= 4)) return null
  const place = { id: m.id, on: m.on, pos: m.pos, rate }
  if (m.t === 'watch-do') return { t: 'watch-do', ...place }
  if (m.t !== 'watch' || typeof m.ref !== 'string' || typeof m.site !== 'string' || !Object.hasOwn(SITES, m.site)) return null
  const live = m.live === true
  if (!known(m.site as Site, m.ref, live)) return null
  const more = Array.isArray(m.more) ? m.more.slice(0, MAX_PLAYERS - 1).flatMap(oneOf) : []
  return { t: 'watch', ...place, site: m.site as Site, ref: m.ref, live, all: m.all === true, ...(more.length ? { more } : {}) }
}
const oneOf = (x: unknown): One[] => {
  const m = x && typeof x === 'object' ? saidOf({ ...x, t: 'watch', more: undefined }) : null
  if (m?.t !== 'watch') return []
  const { t: _, more: __, ...one } = m
  return [one]
}

/** `over`: whoever started it stopped it. `gone`: their page is not heard any more. */
export type What = 'new' | 'same' | 'over' | 'gone'
const offers = new Map<string, Offer>()
/** By who made it too, or a copied id would speak for somebody else's. */
export const keyOf = (o: Pick<Offer, 'from' | 'id'>): string => `${o.from} ${o.id}`
const hearing = new Set<(o: Offer, what: What) => void>()
export const offersNow = (): Offer[] => [...offers.values()]
export function onOffer(then: (o: Offer, what: What) => void): () => void {
  hearing.add(then)
  return () => void hearing.delete(then)
}
const tell = (o: Offer, what: What) => [...hearing].forEach((then) => then(o, what))
const drop = (o: Offer, what: 'over' | 'gone') => offers.delete(keyOf(o)) && tell(o, what)
/** Somebody left the room. */
export const dropOffers = (from: string): void => offersNow().forEach((o) => o.from === from && drop(o, 'gone'))
/** Takes a message of the room. */
export function hearOffer(payload: unknown, from: string, now = Date.now()): void {
  const m = saidOf(payload)
  if (!m || m.t === 'watch-do') return
  if (m.t === 'watch-end') {
    const o = offers.get(keyOf({ from, id: m.id }))
    return void (o && drop(o, 'over'))
  }
  const { t: _, more = [], ...first } = m
  const all = [first, ...more].filter((x, i, list) => list.findIndex((y) => y.id === x.id) === i)
  // The line of an offer names what it is, so another video is another offer whatever its id says.
  for (const had of offersNow()) if (had.from === from && !all.some((x) => isSame(had, x))) drop(had, 'over')
  for (const x of all) {
    const o: Offer = { ...x, from, heard: now }
    const same = offers.has(keyOf(o))
    if (!same && offers.size >= MAX_OFFERS) continue
    offers.set(keyOf(o), o)
    tell(o, same ? 'same' : 'new')
  }
}
export const isSame = (a: Pick<Offer, 'id' | 'site' | 'ref' | 'live'>, b: Pick<Offer, 'id' | 'site' | 'ref' | 'live'>): boolean => a.id === b.id && sameVideo(a, b)
/** Ends what was not heard of any more. */
export function sweepOffers(now = Date.now()): void {
  for (const o of offersNow()) if (now - o.heard > GONE_MS) drop(o, 'gone')
}

/** What the card of this page plays: those of others by their key, its own by their id, a file as null. */
export const playing = new Map<string, Video | null>()
const minding = new Set<() => void>()
/** Told when a video starts or ends in the card, and when the card goes. */
export const onPlaying = (then: () => void): void => void minding.add(then)
export const tellPlaying = (): void => minding.forEach((then) => then())
export const cardOpen = (): boolean => !!taker
/** Ends what was started here, and says whether there was anything. */
let ends: (() => boolean) | undefined
export const onEndMine = (then: typeof ends): void => void (ends = then)
export const endMine = (): boolean => !!ends?.()
/** Whether the card has the player of somebody whose page went and is back with the same one. */
let again: ((o: Offer) => boolean) | undefined
export const onAgain = (then: typeof again): void => void (again = then)
export const isAgain = (o: Offer): boolean => !!again?.(o)
/** What is to play here: an open card takes it, or the next one opens with it. */
let wanted: Offer[] = []
export const wantedNow = (): readonly Offer[] => wanted
type Take = (o: Offer, byItself: boolean) => void
let taker: Take | undefined
export function onWant(take: Take): () => void {
  taker = take
  return () => void (taker === take && (taker = undefined))
}
/** Whether an open card took it. */
export function want(o: Offer, byItself = false): boolean {
  if (taker) {
    taker(offers.get(keyOf(o)) ?? o, byItself)
    return true
  }
  wanted = [...wanted.filter((x) => keyOf(x) !== keyOf(o)), o]
  return false
}
/** `asked`: the card was opened for some, which may be over by now. */
export const takeWanted = (): { asked: boolean; offers: Offer[] } => {
  const all = wanted
  wanted = []
  return { asked: !!all.length, offers: all.flatMap((o) => offers.get(keyOf(o)) ?? []) }
}

// ---------- for a return to the page ----------
/** What a page started, with the room it was in: nobody else is shown it. */
export interface Kept {
  room: string
  at: number
  all: One[]
}
export const KEPT = 'watch-mine'
export const KEEP_MS = 12_000
const KEPT_MS = 12 * 3_600_000 // a day later it would be a surprise
/** What of it opens again in `room`. */
export function keptOf(x: unknown, room: string, now = Date.now()): One[] {
  const k = x as Partial<Kept> | null | undefined
  if (!k || typeof k !== 'object' || k.room !== room || typeof k.at !== 'number' || !(now - k.at < KEPT_MS) || !Array.isArray(k.all)) return []
  return k.all.slice(0, MAX_PLAYERS).flatMap(oneOf)
}
/** The room this page is in, as it is told apart here. The shell says it. */
let roomNow = () => ''
export const onRoom = (now: typeof roomNow): void => void (roomNow = now)
export const roomOf = (): string => roomNow()
let back: One[] = []
let backTo: ((all: One[]) => void) | undefined
/** Hands them to the card, and says whether one is open: the next one takes them. */
export function bringBack(all: One[]): boolean {
  if (backTo) backTo(all)
  else back = all
  return !!backTo
}
export function onBack(take: (all: One[]) => void): () => void {
  backTo = take
  take(back.splice(0))
  return () => void (backTo === take && (backTo = undefined))
}

/** Those somebody closed in this tab, which do not open by themselves again, nor after a reload. */
const CLOSED = 'urletc-watch-closed'
const MAX_CLOSED = 50
let closed: string[] = []
try {
  const had: unknown = JSON.parse(sessionStorage.getItem(CLOSED) ?? '[]')
  if (Array.isArray(had)) closed = had.filter((x) => typeof x === 'string')
} catch {
  // no storage: until the page goes
}
export const wasClosed = (id: string): boolean => closed.includes(id)
export function noteClosed(id: string, is = true): void {
  closed = [...closed.filter((x) => x !== id), ...(is ? [id] : [])].slice(-MAX_CLOSED)
  try {
    sessionStorage.setItem(CLOSED, JSON.stringify(closed))
  } catch {
    // as above
  }
}
/** Whoever closes one is not shown another of the same person at once, or closing them would be a chase. */
const refused = new Map<string, number>()
const REFUSED_MS = 60_000
export const noteRefused = (from: string): void => void refused.set(from, Date.now())
export const refusedLately = (from: string): boolean => Date.now() - (refused.get(from) ?? -Infinity) < REFUSED_MS

// ---------- in step ----------
/** Where it is by now, from what was said of it. */
export const placeNow = (o: Place & { heard: number; live?: boolean }, now = Date.now()): number => o.pos + (o.on && !o.live ? (Math.max(0, now - o.heard) / 1000) * o.rate : 0)
/** Apart by less is not worth a skip, which costs a moment of nothing. */
export const APART_S = 1.5
