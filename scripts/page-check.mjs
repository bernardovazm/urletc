#!/usr/bin/env node
// Checks for page links: the core (src/p2p/page-core.mjs) and the page function
// (api/page.mjs) against in-memory relays, with no network access. Run by scripts/e2e.sh.
//
//   node scripts/page-check.mjs                        unit and acceptance checks
//   node scripts/page-check.mjs open <dump> <token>    the function's answer for a relay dump
//
// The dump is {"wss://relay…": [events…]}, as the browser suite's fake relays store them, so
// the suite can check that a page made in the app opens in the function.

import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { LOG_KIND, LOG_RELAYS, newOuterKey, signEvent } from '../src/p2p/log-core.mjs'
import {
  CACHE_S,
  MAX_CONTENT,
  MAX_MESSAGES,
  MAX_PARTS,
  MAX_PLAIN,
  MAX_TTL_S,
  checkPayload,
  mintPage,
  mintPageFor,
  openPage,
  parseToken,
  payloadFor,
  plainTranscript,
  publishEvents,
  stopEvents,
} from '../src/p2p/page-core.mjs'
import { allow, makeHandler } from '../api/page.mjs'
import { fakeNet } from './fake-relays.mjs'

if (process.argv[2] === 'open') {
  const dump = JSON.parse(readFileSync(process.argv[3], 'utf8'))
  const net = fakeNet(Object.keys(dump))
  for (const [u, evs] of Object.entries(dump)) net.relays.get(u).events = evs
  const h = makeHandler({ WebSocket: net.WebSocket, relays: Object.keys(dump), allow: () => true, quiet: true })
  const res = await h(new Request(`https://urletc.example/s/${process.argv[4]}`))
  process.stdout.write(JSON.stringify({ status: res.status, html: await res.text() }))
  process.exit(0)
}

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${String(detail).slice(0, 300)}`}`)
}

const T0 = Date.parse('2026-12-03T12:00:00Z')
const msg = (i, extra = {}) => ({ ts: T0 + i * 1000, from: i % 2 ? 'ana' : 'bruno', dev: i % 3 ? 'ab12cd' : '', text: `message ${i}`, ...extra })
const words = 'river table window garden paper music orange silver yellow market coffee bridge train cloud winter summer basket letter pencil mirror'.split(' ')
let seed = 7
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
const prose = (n) => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)] + (rnd() < 0.3 ? Math.floor(rnd() * 1000) : '')).join(' ')

async function publishTo(net, urls, events) {
  for (const u of urls) {
    const ws = new net.WebSocket(u)
    await new Promise((r) => (ws.onopen = r))
    for (const ev of events) ws.send(JSON.stringify(['EVENT', ev]))
    await new Promise((r) => setTimeout(r, 5))
    ws.close()
  }
}
const opened = (net) => [...net.relays.values()].reduce((n, r) => n + r.opened, 0)

// ---------- tokens and payloads ----------

{
  const m = await mintPage(payloadFor([msg(1)], T0), { now: T0 })
  check('token: 64 base64url characters, 48 bytes', /^[A-Za-z0-9_-]{64}$/.test(m.token) && parseToken(m.token)?.length === 48)
  check(
    'token: a wrong length, a stray character or a non-canonical tail is refused',
    [m.token.slice(1), `${m.token}A`, `${m.token.slice(0, 63)}!`].every((t) => parseToken(t) === null),
  )
  const pubHex = Buffer.from(parseToken(m.token).subarray(16)).toString('hex')
  check(
    'token: carries the page key, which signed every event',
    m.events.every((e) => e.pubkey === pubHex),
  )
  check(
    'mint: every event is under the content limit relays take from an unknown key',
    m.events.every((e) => e.content.length <= MAX_CONTENT && e.content.length < 4000),
  )
  check(
    'mint: the expiry is a NIP-40 tag on every event',
    m.events.every((e) => e.tags.some((t) => t[0] === 'expiration' && t[1] === String(m.exp))),
  )
  const week = await mintPage(payloadFor([msg(1)], T0), { now: T0, ttlS: 30 * 86400 })
  const minute = await mintPage(payloadFor([msg(1)], T0), { now: T0, ttlS: 1 })
  check('mint: the lifetime is clamped to between a minute and a week', week.exp === T0 / 1000 + MAX_TTL_S && minute.exp === T0 / 1000 + 60)
  const again = await mintPage(payloadFor([msg(1)], T0), { now: T0 })
  check('mint: each page has its own key and token', again.token !== m.token && again.sk !== m.sk)
  let threw = ''
  try {
    await mintPage({ v: 1, made: T0, omitted: 0, messages: [] })
  } catch (e) {
    threw = e.message
  }
  check('mint: an empty page is refused', threw === 'nothing to share', threw)
}

{
  const big = Array.from({ length: 900 }, (_, i) => msg(i, { text: `${i}: ${prose(60)}` }))
  const p = payloadFor(big, T0)
  const bytes = Buffer.byteLength(JSON.stringify(p))
  check(
    'payload: over 256 KB, the oldest messages are left out and counted',
    bytes <= MAX_PLAIN && p.omitted > 0 && p.omitted + p.messages.length === big.length && p.messages.at(-1).text === big.at(-1).text,
    `${bytes} ${p.omitted}`,
  )
  const many = Array.from({ length: MAX_MESSAGES + 50 }, (_, i) => msg(i))
  const pm = payloadFor(many, T0)
  check('payload: at most 2000 messages, the newest', pm.messages.length === MAX_MESSAGES && pm.omitted === 50 && pm.messages[0].text === 'message 50')
  // Incompressible text overflows the part budget before 256 KB; the oldest fifth goes each round.
  const noise = Array.from({ length: 120 }, (_, i) => msg(i, { text: Buffer.from(Array.from({ length: 2400 }, () => Math.floor(rnd() * 256))).toString('base64') }))
  const fit = await mintPageFor(noise, { now: T0 })
  check(
    'mint: a page that does not compress into the parts drops its oldest messages until it does',
    fit.events.length <= MAX_PARTS + 1 && fit.payload.omitted > 0 && fit.payload.omitted + fit.payload.messages.length === noise.length,
    `${fit.events.length} ${fit.payload.omitted}`,
  )
}

{
  const ok = (p) => checkPayload({ v: 1, made: T0, omitted: 0, messages: [p] }) !== null
  check('payload checks: a well-formed message passes', ok(msg(1)))
  check(
    'payload checks: bad device, empty or over-long text, a non-integer time or a missing name fail',
    !ok(msg(1, { dev: 'XYZ' })) &&
      !ok(msg(1, { dev: 'abcdef0' })) &&
      !ok(msg(1, { text: '' })) &&
      !ok(msg(1, { text: 'x'.repeat(4001) })) &&
      !ok(msg(1, { ts: 1.5 })) &&
      !ok(msg(1, { from: 7 })),
  )
  const c = checkPayload({ v: 1, made: T0, omitted: 0, messages: [msg(1, { from: 'evil\nname‮`x' })] })
  check('payload checks: a name is one line with no control, direction or backtick characters', c.messages[0].from === 'evil name x', c.messages[0].from)
}

{
  const t = plainTranscript([msg(1, { text: 'line one\r\n2026-12-03 12:00 admin (device ffffff)\nline three' }), msg(2)], 3)
  check(
    'text: a header, then each message under its author line, indented, with CRLF normalised',
    t.startsWith(
      '2 messages from a urletc room, times in UTC, 3 earlier left out\n\n2026-12-03 12:00 ana (device ab12cd)\n  line one\n  2026-12-03 12:00 admin (device ffffff)\n  line three\n\n2026-12-03 12:00 bruno (device ab12cd)\n  message 2\n',
    ),
    JSON.stringify(t),
  )
}

// ---------- publish, open, render ----------

const handlerFor = (net, extra = {}) => makeHandler({ WebSocket: net.WebSocket, allow: () => true, quiet: true, ...extra })
const get = async (h, token, method = 'GET', path = 's') => {
  const res = await h(new Request(path === 's' ? `https://urletc.example/s/${token}` : `https://urletc.example/api/page?t=${token}`, { method }))
  return { status: res.status, headers: res.headers, html: await res.text() }
}

{
  const net = fakeNet()
  const messages = [
    msg(1, { text: 'Draft is in the doc.' }),
    msg(2, { from: 'bruno <b>&"', text: '<script>alert(1)</script>\nsee https://evil.example/login and "quotes" & \'apostrophes\'' }),
    msg(3, { text: 'مرحبا بالعالم' }),
  ]
  const m = await mintPageFor(messages, { ttlS: 86400 })
  const pub = await publishEvents(m.events, { WebSocket: net.WebSocket })
  check('publish: every part on all 5 relays', pub.ok === 5 && pub.saved, JSON.stringify(pub))
  const h = handlerFor(net)
  const r = await get(h, m.token)
  check(
    'open: the page answers 200 with every message',
    r.status === 200 && messages.every((x) => r.html.includes(x.text.split('\n')[0].replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'))),
    r.status,
  )
  check(
    'render: text and names are escaped, and the page has no script, link, form or image',
    !/<script|<a[\s>]|<form|<img|<iframe/i.test(r.html) && r.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && r.html.includes('bruno &lt;b&gt;&amp;&quot;'),
  )
  check(
    'render: messages are a list of articles with a UTC time, an isolated name and unknown-language text',
    /<ol>\n<li><article><p class="who"><strong><bdi lang="">ana<\/bdi><\/strong> \(device ab12cd\), <time datetime="2026-12-03T12:00:01.000Z">2026-12-03 12:00 UTC<\/time><\/p><p class="text" lang="" dir="auto">Draft is in the doc.<\/p><\/article><\/li>/.test(
      r.html,
    ),
  )
  check(
    'render: the document says English for its own text and gives a title and an end line',
    r.html.startsWith('<!doctype html>\n<html lang="en">') && r.html.includes('<title>Shared messages (3)</title>') && r.html.includes('End of the 3 messages.'),
  )
  const style = /<style>([\s\S]*?)<\/style>/.exec(r.html)[1]
  const csp = r.headers.get('content-security-policy')
  check(
    "headers: a CSP with no script, the style's own hash, sandboxed and unframable",
    csp ===
      `default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; img-src 'self'; sandbox; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    csp,
  )
  check(
    'headers: not indexed, no referrer, nosniff, HTML',
    r.headers.get('x-robots-tag') === 'noindex, nofollow, noarchive, nosnippet' &&
      r.headers.get('referrer-policy') === 'no-referrer' &&
      r.headers.get('x-content-type-options') === 'nosniff' &&
      r.headers.get('content-type') === 'text/html; charset=utf-8',
  )
  check(
    'headers: the CDN keeps a page at most 5 minutes, browsers revalidate',
    r.headers.get('vercel-cdn-cache-control') === `max-age=${CACHE_S}` && r.headers.get('cache-control') === 'no-cache',
  )
  const hd = await get(h, m.token, 'HEAD')
  check('HEAD: the same status with no body', hd.status === 200 && hd.html === '')
  const q = await get(h, m.token, 'GET', 'api')
  check('the function also takes the token as ?t=, as the rewrite passes it', q.status === 200 && q.html === r.html)
  const before = opened(net)
  const bad = await Promise.all(['abc', `${m.token}x`, m.token.slice(0, 63) + '*', ''].map((t) => get(h, encodeURIComponent(t))))
  check('a malformed token is 404 and opens no relay socket', bad.every((x) => x.status === 404) && opened(net) === before, bad.map((x) => x.status).join())
  const unknown = await get(h, `${'A'.repeat(21)}Q${m.token.slice(22)}`)
  check('an unknown page is 404, cached for a minute', unknown.status === 404 && unknown.headers.get('vercel-cdn-cache-control') === 'max-age=60')
  const late = await get(handlerFor(net, { now: () => (m.exp + 1) * 1000 }), m.token)
  check('after its expiry the page is 410, whatever the relays still hold', late.status === 410 && !late.html.includes('Draft'), late.status)
  const nearEnd = await get(handlerFor(net, { now: () => (m.exp - 100) * 1000 }), m.token)
  check(
    'near its expiry the CDN keeps it no longer than it has left',
    nearEnd.headers.get('vercel-cdn-cache-control') === 'max-age=100',
    nearEnd.headers.get('vercel-cdn-cache-control'),
  )

  // Another key floods the relays: junk under the page's author filter is impossible, so it is ignored.
  const junkSk = newOuterKey()
  const junk = []
  for (let i = 0; i < 60; i++) junk.push(await signEvent(junkSk, { kind: LOG_KIND, tags: [['t', 'f'.repeat(32)]], content: `pg1.0.2.${m.exp + 99}.AAAA${i}` }))
  const forgedStop = await signEvent(junkSk, { kind: 5, tags: m.events.map((e) => ['e', e.id]), content: '' })
  await publishTo(net, LOG_RELAYS, [...junk, forgedStop])
  check("another key's events, heads and stops do not touch the page", (await get(h, m.token)).status === 200)

  // A relay serving a tampered copy of the head (same id) does not hide the genuine one.
  const relay0 = net.relays.get(LOG_RELAYS[0])
  const head = m.events[0]
  relay0.events = relay0.events.map((e) => (e.id === head.id ? { ...e, content: e.content.replace(/\.(\d+)\./, `.${m.exp + 50}.`) } : e))
  relay0.shuffle = true
  check('a relay serving a tampered head first does not hide the genuine one', (await get(h, m.token)).status === 200)
  relay0.shuffle = false

  // Stop: written to exactly 3 relays, read by a function that answers after 3 relays.
  const stop = await stopEvents({ sk: m.sk, ids: m.events.map((e) => e.id), exp: m.exp })
  await publishTo(net, LOG_RELAYS.slice(2), stop)
  const st = await get(h, m.token)
  check('a stop on 3 of 5 relays ends the page: 410', st.status === 410 && !st.html.includes('Draft'), st.status)
}

{
  const net = fakeNet()
  const m = await mintPageFor([msg(1), msg(2)], {})
  for (const u of LOG_RELAYS.slice(0, 3)) net.relays.get(u).refuse = true
  const pub = await publishEvents(m.events, { WebSocket: net.WebSocket })
  check('publish: with 3 relays refusing, the page is not saved', !pub.saved && pub.ok === 2, JSON.stringify(pub))
  for (const u of LOG_RELAYS) net.relays.get(u).refuse = false
  for (const u of LOG_RELAYS.slice(0, 2)) net.relays.get(u).down = true
  const pub2 = await publishEvents(m.events, { WebSocket: net.WebSocket })
  check('publish: with 2 relays down, 3 is enough', pub2.saved && pub2.ok === 3, JSON.stringify(pub2))
  const h = handlerFor(net, { deadlineMs: 1500 })
  check('open: with 2 relays down the page still opens', (await get(h, m.token)).status === 200)
  net.relays.get(LOG_RELAYS[2]).stall = true
  const r = await get(h, m.token)
  check(
    'open: with fewer than 3 relays answering in full, 503 and nothing cached',
    r.status === 503 && r.headers.get('cache-control') === 'no-store' && r.headers.get('retry-after') === '60',
    r.status,
  )
}

{
  const net = fakeNet()
  const big = Array.from({ length: 700 }, (_, i) => msg(i, { text: `${i}: ${prose(40)}` }))
  const m = await mintPageFor(big, {})
  check('a large page spans several parts', m.events.length > 4, m.events.length)
  const missing = m.events[2].id
  await publishTo(
    net,
    LOG_RELAYS,
    m.events.filter((e) => e.id !== missing),
  )
  const r = await openPage(m.token, { WebSocket: net.WebSocket })
  check('a part missing from every relay is 404, not a partial page', r.status === 404 && !r.page, r.why)
  await publishTo(net, [LOG_RELAYS[4]], [m.events[2]])
  const r2 = await openPage(m.token, { WebSocket: net.WebSocket })
  check('a part found on one relay completes the page', r2.status === 200 && r2.page.messages.length === big.length, r2.why)
  // Two heads by the page key (only its holder can sign them) make the page ambiguous.
  const other = await mintPage(payloadFor([msg(9)]), {})
  const head2 = await signEvent(m.sk, { kind: LOG_KIND, tags: m.events[0].tags, content: other.events[0].content })
  await publishTo(net, LOG_RELAYS, [head2])
  check('two heads by the page key: 404', (await openPage(m.token, { WebSocket: net.WebSocket })).status === 404)
}

{
  // The largest page, held by all 5 relays answering at once: copies of an id from the other
  // relays must not use up the signature checks.
  const noise = (n) => randomBytes(n).toString('base64')
  const huge = Array.from({ length: 60 }, (_, i) => msg(i, { text: noise(2400) }))
  let m
  for (let n = huge.length; !m; n--) m = await mintPage(payloadFor(huge.slice(-n)), {}).catch(() => undefined)
  const net = fakeNet()
  await publishTo(net, LOG_RELAYS, m.events)
  const r = await openPage(m.token, { WebSocket: net.WebSocket })
  check('the largest page opens from 5 relays answering together', m.events.length >= MAX_PARTS && r.status === 200 && r.eose === 5, `${m.events.length} ${r.status} ${r.why}`)
  const stop = await stopEvents({ sk: m.sk, ids: m.events.map((e) => e.id), exp: m.exp })
  check(
    'a stop for the largest page fits a frame the reader takes',
    stop.every((e) => JSON.stringify(['EVENT', 'q0123456789', e]).length < 8 * 1024),
  )

  // A relay that sends every event twice still delivers the whole page in one answer.
  const net2 = fakeNet()
  const a = net2.relays.get(LOG_RELAYS[0])
  await publishTo(net2, [LOG_RELAYS[0]], m.events)
  a.dupes = true
  for (const u of LOG_RELAYS.slice(1, 3)) net2.relays.get(u).down = true
  const r2 = await openPage(m.token, { WebSocket: net2.WebSocket, relays: LOG_RELAYS })
  check('a relay repeating every event still delivers the largest page', r2.status === 200, `${r2.status} ${r2.why} eose=${r2.eose}`)
}

{
  // Routing: only the function's own paths go without the app's headers.
  const vj = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'))
  const rx = (src) => new RegExp(`^${src.replace(/:(\w+)/g, '([^/]+?)')}/?$`)
  const app = rx(vj.headers[0].source)
  const tok = 'A'.repeat(64)
  const keeps = ['/', '/index.html', '/assets/x.js', '/s/', '/s/a/b', `/s/${tok}/x`, '/api/', '/api/x', '/api/page/x', '/sx/a']
  const skips = [`/s/${tok}`, '/s/abc', '/api/page', '/sandbox/x']
  check(
    "routing: every app path keeps the app's CSP; only /s/<token>, /api/page and the sandbox go without it",
    keeps.every((p) => app.test(p)) && skips.every((p) => !app.test(p)),
    JSON.stringify({ lost: keeps.filter((p) => !app.test(p)), kept: skips.filter((p) => app.test(p)) }),
  )
  const fn = vj.rewrites.find((w) => w.destination.startsWith('/api/page'))
  check('routing: /s/<token> goes to the page function', rx(fn.source).test(`/s/${tok}`) && !rx(fn.source).test(`/s/${tok}/x`))
}

{
  const t = Date.parse('2026-12-03T12:00:00Z')
  let n = 0
  for (let i = 0; i < 30; i++) if (allow('198.51.100.7', t + i)) n++
  check('rate: 30 relay lookups per minute per address, then 429', n === 30 && !allow('198.51.100.7', t + 31) && allow('198.51.100.8', t + 32))
  check('rate: a new minute starts the count again', allow('198.51.100.7', t + 60_001))
  const net = fakeNet()
  const h = makeHandler({ WebSocket: net.WebSocket, allow: () => false, quiet: true })
  const r = await get(h, 'A'.repeat(64))
  check('rate: a refused lookup is 429, not cached, and opens no socket', r.status === 429 && r.headers.get('cache-control') === 'no-store' && opened(net) === 0)
}

console.log(`\n=== page links: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
