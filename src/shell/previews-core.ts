// What a link in a message shows of itself (ARCHITECTURE 6, Links): a picture, or the title that its
// site gives any page that asks. Only sites named here are asked, so whoever sends a link learns
// nothing from it being read; the site learns this device's address, as it does when the link is opened.

import { pageOf, videoOf, whatOf } from '../tools/watch-core'

export interface Said {
  title: string
  /** Who made it. */
  by?: string
  /** What a post says. */
  text?: string
  picture?: string
}
export interface Preview {
  site: string
  /** A link that is a picture. */
  picture?: string
  /** Known without asking. */
  said?: Said
  /** Where the site tells of it, and how that is read. */
  ask?: string
  read?(answer: Record<string, unknown>): Said | null
}

/** Pictures of one message, and of one link they come from. */
export const MAX_PREVIEWS = 3
const MAX_TITLE = 200
const MAX_TEXT = 600

/** One line, or for a post its lines, with nothing in it that shows nothing or turns the text around. */
const plain = (x: unknown, max: number): string =>
  (typeof x === 'string' ? x : '')
    .replace(/[^\P{C}\n]/gu, '')
    .replace(max === MAX_TEXT ? /[^\S\n]+/g : /\s+/g, ' ')
    .trim()
    .slice(0, max)
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…' }
const charOf = (whole: string, code: string): string => {
  const n = code[0] !== '#' ? NaN : /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1))
  return NAMED[code] ?? (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole)
}
/** The words of the first paragraph of `html`, which is never put into the page as such. */
export function wordsOf(html: unknown): string {
  const p = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(typeof html === 'string' ? html.slice(0, 20_000) : '')?.[1] ?? ''
  const text = p
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x?[\da-f]{1,6}|[a-z]{2,8});/gi, charOf)
  return plain(text, MAX_TEXT)
}

const PICTURE = /\.(?:gif|png|jpe?g|webp)$/i
const oembed = (at: string, url: string): string => `${at}?${new URLSearchParams({ format: 'json', url })}`

/** What a link would show, or null for the ones no site named here tells of. */
export function previewOf(href: string): Preview | null {
  let u: URL
  try {
    u = new URL(href)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.port) return null
  const host = u.hostname.replace(/^www\./, '')
  const path = u.pathname
  const picture = (site: string, at: string): Preview => ({ site, picture: at })

  const video = videoOf(href)
  if (video?.site === 'youtube')
    return {
      site: 'YouTube',
      ask: oembed('https://www.youtube.com/oembed', pageOf(video)),
      read: (x) => ({ title: plain(x.title, MAX_TITLE), by: plain(x.author_name, MAX_TITLE), picture: `https://i.ytimg.com/vi/${video.ref}/mqdefault.jpg` }),
    }
  if (video?.site === 'twitch' && video.live)
    return { site: 'Twitch', said: { title: whatOf(video), picture: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${video.ref}-320x180.jpg` } }

  if (/^(?:mobile\.)?(?:x|twitter)\.com$/.test(host)) {
    const m = /^\/(\w{1,15}|i\/web)\/status\/(\d{1,20})(?:\/|$)/.exec(path)
    if (!m) return null
    return {
      site: 'X',
      ask: `${oembed('https://publish.x.com/oembed', `https://x.com/${m[1]}/status/${m[2]}`)}&omit_script=1&dnt=1`,
      read: (x) => ({ title: plain(x.author_name, MAX_TITLE), text: wordsOf(x.html) }),
    }
  }
  if (host === 'open.spotify.com') {
    const m = /^\/(?:intl-[a-z-]{2,8}\/)?(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]{22})\/?$/.exec(path)
    if (!m) return null
    return {
      site: 'Spotify',
      ask: oembed('https://open.spotify.com/oembed', `https://open.spotify.com/${m[1]}/${m[2]}`),
      read: (x) => {
        const cover = String(x.thumbnail_url ?? '')
        return { title: plain(x.title, MAX_TITLE), ...(/^https:\/\/(?:[a-z\d-]+\.spotifycdn\.com|i\.scdn\.co)\/image\/\w+$/.test(cover) ? { picture: cover } : {}) }
      },
    }
  }

  if (/^(?:i|media\d?)\.giphy\.com$/.test(host) && PICTURE.test(path)) return picture('GIPHY', u.href)
  if (host === 'giphy.com') {
    const id = /^\/(?:gifs|stickers)\/(?:[^/]*-)?([A-Za-z0-9]{8,40})\/?$/.exec(path)?.[1]
    return id ? picture('GIPHY', `https://i.giphy.com/media/${id}/giphy.gif`) : null
  }
  if (/^(?:media\d?|c)\.tenor\.com$/.test(host) && PICTURE.test(path)) return picture('Tenor', u.href)
  if (host === 'tenor.com') {
    const at = /^(?:\/[a-zA-Z-]{2,7})?(\/view\/[^/]+-gif-\d+)(?:\.gif)?\/?$/.exec(path)?.[1]
    return at ? picture('Tenor', `https://tenor.com${at}.gif`) : null
  }
  if (host === 'i.imgur.com' && /^\/\w+\.(?:gifv|gif|png|jpe?g|webp)$/i.test(path)) return picture('Imgur', `https://i.imgur.com${path.replace(/\.gifv$/i, '.gif')}`)
  if (/^(?:cdn\.discordapp\.com|media\.discordapp\.net)$/.test(host) && path.startsWith('/attachments/') && PICTURE.test(path)) return picture('Discord', u.href)
  return null
}
