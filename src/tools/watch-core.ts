// What Watch together (ARCHITECTURE 4.7) and the shell share: which links it plays, what is said about
// one over the room, and who offers what. It is in the first bundle, since an offer arrives before
// anybody opened the tool.
//
// The page that started a video says every few seconds what plays and where it is; the others follow it.
// Nothing here loads anything: a site is contacted once somebody presses for it, as it learns their
// address then.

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

/** What the frame loads. Every part of it was checked against the shapes above. */
export function frameOf(v: Video, page: { origin: string; hostname: string }, pos = 0): string {
  const from = Math.max(0, Math.floor(pos))
  switch (v.site) {
    case 'youtube':
      return `${SITES.youtube.origin}/embed/${v.ref}?${new URLSearchParams({ enablejsapi: '1', playsinline: '1', rel: '0', origin: page.origin, ...(from ? { start: String(from) } : {}) })}`
    case 'twitch':
      return `${SITES.twitch.origin}/?${new URLSearchParams({ ...(v.live ? { channel: v.ref } : { video: `v${v.ref}`, time: `${from}s` }), parent: page.hostname, autoplay: 'true' })}`
    case 'kick':
      return `${SITES.kick.origin}/${v.ref}?autoplay=true`
  }
}
/** The page of it on its own site. */
export const pageOf = (v: Video): string =>
  v.site === 'youtube' ? `https://www.youtube.com/watch?v=${v.ref}` : v.site === 'twitch' ? `https://www.twitch.tv/${v.live ? '' : 'videos/'}${v.ref}` : `https://kick.com/${v.ref}`

// ---------- over the room ----------
export const EVERY_MS = 4_000
const GONE_MS = 15_000 // nothing heard for this long: whoever started it left
const MAX_OFFERS = 16

export type Said =
  | ({ t: 'watch'; id: string; all: boolean } & Pick<Video, 'site' | 'ref' | 'live'> & Place)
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
  return known(m.site as Site, m.ref, live) ? { t: 'watch', ...place, site: m.site as Site, ref: m.ref, live, all: m.all === true } : null
}

const offers = new Map<string, Offer>() // by who made it: one each
const hearing = new Set<(o: Offer, what: 'new' | 'same' | 'over') => void>()
export const offersNow = (): Offer[] => [...offers.values()]
export function onOffer(then: (o: Offer, what: 'new' | 'same' | 'over') => void): () => void {
  hearing.add(then)
  return () => void hearing.delete(then)
}
const tell = (o: Offer, what: 'new' | 'same' | 'over') => [...hearing].forEach((then) => then(o, what))
export function dropOffer(from: string): void {
  const o = offers.get(from)
  if (!o) return
  offers.delete(from)
  tell(o, 'over')
}
/** Takes a message of the room. */
export function hearOffer(payload: unknown, from: string, now = Date.now()): void {
  const m = saidOf(payload)
  if (!m) return
  const had = offers.get(from)
  if (m.t === 'watch-end') return had?.id === m.id ? dropOffer(from) : undefined
  if (m.t !== 'watch') return
  // The line of an offer names its site, so another video is another offer whatever its id says.
  const same = !!had && isSame(had, m)
  if (had && !same) dropOffer(from)
  if (!offers.has(from) && offers.size >= MAX_OFFERS) return
  const { t: _, ...rest } = m
  const o: Offer = { ...rest, from, heard: now }
  offers.set(from, o)
  tell(o, same ? 'same' : 'new')
}
export const isSame = (a: Pick<Offer, 'id' | 'site' | 'ref' | 'live'>, b: Pick<Offer, 'id' | 'site' | 'ref' | 'live'>): boolean =>
  a.id === b.id && a.site === b.site && a.ref === b.ref && a.live === b.live
/** Ends what was not heard of any more. */
export function sweepOffers(now = Date.now()): void {
  for (const o of offersNow()) if (now - o.heard > GONE_MS) dropOffer(o.from)
}

/** What a press on its line in the feed asks for: an open card takes it, or the next one opens with it. */
let wanted: Offer | undefined
const takers = new Set<(o: Offer) => boolean>()
export function onWant(take: (o: Offer) => boolean): () => void {
  takers.add(take)
  return () => void takers.delete(take)
}
/** Whether an open card took it. */
export function want(o: Offer): boolean {
  if ([...takers].some((take) => take(offers.get(o.from) ?? o))) return true
  wanted = o
  return false
}
export const takeWanted = (): Offer | undefined => {
  const o = wanted
  wanted = undefined
  const now = o && offers.get(o.from)
  return now && isSame(now, o) ? now : undefined
}

// ---------- in step ----------
/** Where it is by now, from what was said of it. */
export const placeNow = (o: Place & { heard: number; live?: boolean }, now = Date.now()): number => o.pos + (o.on && !o.live ? (Math.max(0, now - o.heard) / 1000) * o.rate : 0)
/** Apart by less is not worth a skip, which costs a moment of nothing. */
export const APART_S = 1.5
