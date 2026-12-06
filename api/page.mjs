// The page link reader (ARCHITECTURE section 5.7), a Vercel Function. vercel.json rewrites
// /s/<token> here. It reads the sealed copy from the room log relays with the key in the
// token, and answers a plain HTML page: no script, no links, no forms, so it reads the same
// in any browser, screen reader, translator or tool that fetches web pages.
//
// It keeps nothing. The token is never logged, and the page is cached on Vercel's CDN for at
// most CACHE_S, which bounds how long a stopped page stays readable.

import { createHash } from 'node:crypto'
import { CACHE_S, authorLine, openPage, utcMinute } from '../src/p2p/page-core.mjs'

const STYLE = `:root{color-scheme:light dark;--fg:#1a1a1a;--mute:#5c5c5c;--line:#d4d4d4;--bg:#fff}
@media (prefers-color-scheme:dark){:root{--fg:#ececec;--mute:#a8a8a8;--line:#3a3a3a;--bg:#111}}
body{margin:0;background:var(--bg);color:var(--fg);font:1rem/1.55 system-ui,sans-serif}
main{max-width:46rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.35rem;margin:0 0 .5rem}
.about{color:var(--mute);margin:.2rem 0}
ol{list-style:none;margin:1.5rem 0;padding:0}
li{border-top:1px solid var(--line);padding:.8rem 0}
.who{font-size:.9rem;color:var(--mute);margin:0 0 .25rem}
.who strong{color:var(--fg);font-weight:600}
.text{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.end{color:var(--mute);border-top:1px solid var(--line);padding-top:.8rem}`
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64')

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; img-src 'self'; sandbox; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const MESSAGES = {
  404: 'There is no page at this address. The link may be incomplete, or the page expired or was stopped.',
  410: 'This page expired or was stopped by the person who shared it.',
  429: 'Too many pages were opened from your network in the last minute. Try again in a minute.',
  503: 'The relays that store this page did not answer in full. Try again in a minute.',
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const iso = (ms) => new Date(ms).toISOString()

function shell(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`
}

/** The page for an opened copy. Message text keeps its line breaks and is never linked. */
export function renderPage({ page, exp }) {
  const n = page.messages.length
  const count = `${n} message${n === 1 ? '' : 's'}`
  const items = page.messages
    .map(
      (m) =>
        `<li><article><p class="who"><strong><bdi lang="">${esc(m.from)}</bdi></strong>${m.dev ? ` (device ${esc(m.dev)})` : ''}, <time datetime="${iso(m.ts)}">${utcMinute(m.ts)} UTC</time></p>` +
        `<p class="text" lang="" dir="auto">${esc(m.text)}</p></article></li>`,
    )
    .join('\n')
  return shell(
    `Shared messages (${n})`,
    `<h1>Shared messages</h1>
<p class="about">${count} from a urletc room, shared ${utcMinute(page.made)} UTC. This page works until ${utcMinute(exp * 1000)} UTC.</p>
<p class="about">Names, device ids and times are as the person who shared this page sent them; this page cannot check them. Times are in UTC.${page.omitted ? ` ${page.omitted} earlier message${page.omitted === 1 ? ' was' : 's were'} left out.` : ''}</p>
<ol>
${items}
</ol>
<p class="end">End of the ${count}.</p>`,
  )
}

// Per-instance limits on relay lookups, which are the costly part (five TLS sockets each).
// Fluid compute reuses an instance across requests, so a flood from one address is cut here;
// cached pages are served by the CDN and never reach this.
const WINDOW_MS = 60_000
const PER_ADDRESS = 30
const PER_INSTANCE = 600
const seen = new Map()
let windowStart = 0
let instanceCount = 0
export function allow(address, now = Date.now()) {
  if (now - windowStart >= WINDOW_MS) {
    windowStart = now
    instanceCount = 0
    seen.clear()
  }
  const n = (seen.get(address) ?? 0) + 1
  if (seen.size < 10_000 || seen.has(address)) seen.set(address, n)
  return n <= PER_ADDRESS && ++instanceCount <= PER_INSTANCE
}

/** The handler, with the relay socket and clock injectable for the checks. */
export function makeHandler(io = {}) {
  return async (request) => {
    const t0 = Date.now()
    const head = request.method === 'HEAD'
    const url = new URL(request.url)
    const token = url.searchParams.get('t') ?? /^\/s\/([^/]*)$/.exec(url.pathname)?.[1] ?? ''
    const address = request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? ''
    const WebSocket = io.WebSocket ?? globalThis.WebSocket
    let r
    if (!/^[A-Za-z0-9_-]{64}$/.test(token)) r = { status: 404, why: 'malformed', eose: 0 }
    else if (typeof WebSocket !== 'function') r = { status: 503, why: 'no WebSocket in this runtime', eose: 0 }
    else if (!(io.allow ?? allow)(address)) r = { status: 429, why: 'rate', eose: 0 }
    else r = await openPage(token, { WebSocket, relays: io.relays, deadlineMs: io.deadlineMs, now: io.now?.() })
    const now = io.now?.() ?? Date.now()
    const headers = { ...HEADERS }
    if (r.status === 200) {
      headers['Cache-Control'] = 'no-cache'
      headers['Vercel-CDN-Cache-Control'] = `max-age=${Math.max(0, Math.min(CACHE_S, r.exp - Math.floor(now / 1000)))}`
    } else if (r.status === 404 || r.status === 410) {
      headers['Cache-Control'] = 'no-cache'
      headers['Vercel-CDN-Cache-Control'] = 'max-age=60'
    } else {
      headers['Cache-Control'] = 'no-store'
      headers['Retry-After'] = '60'
    }
    const body = r.status === 200 ? renderPage(r) : shell('Page not available', `<h1>Page not available</h1>\n<p>${MESSAGES[r.status]}</p>`)
    // Status and timing only: never the token, the address or any content.
    if (!io.quiet) console.log(JSON.stringify({ status: r.status, why: r.status === 200 ? 'ok' : r.why, eose: r.eose, ms: Date.now() - t0 }))
    return new Response(head ? null : body, { status: r.status, headers })
  }
}

const handler = makeHandler()
export const GET = (request) => handler(request)
export const HEAD = (request) => handler(request)
