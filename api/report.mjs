// Takes usage reports (ARCHITECTURE 10), a Vercel Function. A page seals one to a key that is on no
// server (src/core/report-core.mjs) and posts it here, on its own site; this passes it on to the
// relays that keep it for 30 days, where scripts/reports.mjs finds it. So the relays see this function
// and not who reported, and this function a sealed text: it reads nothing, keeps nothing and logs
// the outcome alone.

import { KEEP_S, REPORT_KIND, REPORT_RELAYS, REPORT_TAG, isSealed } from '../src/core/report-core.mjs'
import { addressOf, makeLimiter } from '../src/p2p/limit-core.mjs'
import { Relay, signEvent } from '../src/p2p/log-core.mjs'

const DEADLINE_MS = 4000
const allow = makeLimiter(30, 300)

/** The handler, with the relay socket and the limit injectable for the checks. */
export function makeHandler(io = {}) {
  return async (request) => {
    const t0 = Date.now()
    const answer = (status, relays = 0) => {
      if (!io.quiet) console.log(JSON.stringify({ status, relays, ms: Date.now() - t0 }))
      return new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...(status === 429 ? { 'Retry-After': '60' } : {}) } })
    }
    // Browsers name the site that asks, in either header; what is no browser may leave both out, and
    // gets no further than a report nobody can tell from an invented one.
    const site = request.headers.get('sec-fetch-site')
    const origin = request.headers.get('origin')
    if (site ? site !== 'same-origin' : origin && ![new URL(request.url).host, request.headers.get('host')].includes(origin.replace(/^https?:\/\//, ''))) return answer(403)
    if (Number(request.headers.get('content-length') ?? 0) > 4096) return answer(400)
    if (!(io.allow ?? allow)(addressOf(request))) return answer(429)
    const text = await request.text().catch(() => '')
    if (!isSealed(text)) return answer(400)
    const now = Math.floor(Date.now() / 1000)
    // A key of its own each time, so no two reports are seen to come from one browser.
    const key = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const tags = [
      ['t', REPORT_TAG],
      ['expiration', String(now + KEEP_S)],
    ]
    const event = await signEvent(key, { kind: REPORT_KIND, created_at: now, tags, content: text })
    const relays = REPORT_RELAYS.map((url) => new Relay(url, { WebSocket: io.WebSocket ?? globalThis.WebSocket }))
    // Closed, a relay that has not answered counts as one that did not take it.
    const timer = setTimeout(() => relays.forEach((r) => r.close()), io.deadlineMs ?? DEADLINE_MS)
    const took = await Promise.all(relays.map((r) => r.publish(event).then((x) => x.ok === true)))
    clearTimeout(timer)
    for (const r of relays) r.close()
    const n = took.filter(Boolean).length
    return answer(n ? 204 : 503, n)
  }
}

const handler = makeHandler()
export const POST = (request) => handler(request)
