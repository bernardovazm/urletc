// Usage and quality reports (ARCHITECTURE section 10) without a browser or the network: what a report
// may hold, that only the key's holder opens one, the sums of a picture's readings, the function that
// passes a report on, and what the reader says of them.
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { rolldown } from 'rolldown'
import { makeHandler } from '../api/report.mjs'
import { KEEP_S, REPORT_KIND, REPORT_RELAYS, REPORT_TAG, REPORTS_TO, clean, isSealed, open, seal } from '../src/core/report-core.mjs'
import { makeLimiter } from '../src/p2p/limit-core.mjs'
import { fakeNet } from './fake-relays.mjs'
import { errorLines, fetchReports, main, seenAs, shareLines, summaryLines, verdict, viewLines } from './reports.mjs'

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${String(detail).slice(0, 400)}`}`)
}
const json = JSON.stringify

const now = Math.floor(Date.now() / 1000)
const base = { v: 1, n: '0123456789abcdef', day: 'fedcba9876543210', at: now - (now % 60), secs: 300, why: 'picture', app: 'ff360a9c1b2d', br: ['chrome', 159], sys: ['windows', 10], lang: 'pt', cores: 8, ui: 'tab' }
const out = { ref: 'a1b2c3d4', to: 1, kind: 'screen', mode: 'auto', surf: 'monitor', secs: 300, src: [1920, 1080, 60], got: [1280, 720, 24], low: 12, asked: 13400, carries: 3400, codec: 'H264', enc: 'OpenH264', ms: 8.2, held: { cpu: 0, link: 288, other: 0 }, qp: 34, steps: 2, kbps: 3000, rtt: 41, loss: 0.4, jitter: 6, nack: 12, pli: 1 }
const seen = { ref: 'a1b2c3d4', kind: 'screen', secs: 298, got: [1280, 720, 24], low: 0, codec: 'H264', dec: 'ExternalDecoder', ms: 2.1, dropped: 14, froze: [14, 8.3], buffer: 62, sound: [158, 3, 70], kbps: 2990, rtt: 40, loss: 1.4, jitter: 7, nack: 11, pli: 1 }
const full = { ...base, use: { screen: 1, 'pc-sound/on': 1, 'json-format': 2 }, conn: { code: { ok: 2, relay: 1 } }, err: [{ name: 'TypeError', what: 'of-nothing', at: ['index-Ab12.js:1:2345'], n: 3 }], out: [out], in: [seen] }

// ---------- what a report may hold ----------
check('clean: a whole report comes out as it went in', json(clean(full)) === json(clean(clean(full))) && json(clean(full).out[0]) === json(clean({ ...base, out: [out] }).out[0]) && Object.keys(clean(full).out[0]).length === Object.keys(out).length, json(clean(full)))
// A key in every place a text can be, one at a time, and in fields nothing has.
const SECRET = 'Zk3pQ9vT2xLmN8bR4cWy7A'
const spots = []
const walk = (v, at) => {
  if (typeof v === 'string') spots.push(at)
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], [...at, k])
}
walk(full, [])
const plant = (at, v) => {
  const r = structuredClone(full)
  const last = at.at(-1)
  at.slice(0, -1).reduce((o, k) => o[k], r)[last] = v
  return r
}
const forms = [SECRET, `${SECRET}:1:1`, `a\n${SECRET}`, `https://urletc.vercel.app/#/r/${SECRET}`, `libvpx ${SECRET}`, '192.168.0.10:3478', 'fe80::1']
const passed = spots.flatMap((at) => forms.filter((f) => json(clean(plant(at, f)))?.includes(f)).map((f) => `${at.join('.')}: ${f}`))
check('clean: a room key or an address in the place of any text does not get through', spots.length >= 14 && !passed.length, json(passed))
const extra = { ...full, note: SECRET, use: { [SECRET]: 1, 'https://example.com': 1, 'my file.txt': 1 }, conn: { code: { ok: 1, room: SECRET }, [SECRET]: { ok: 1 } }, err: [{ ...full.err[0], message: SECRET }], out: [{ ...out, peer: SECRET }], in: [SECRET, null, { ...seen, name: SECRET }] }
check('clean: nor one under a name of its own', clean(extra) && !json(clean(extra)).includes(SECRET) && !('use' in clean(extra)), json(clean(extra)))
const coders = ['OpenH264', 'libvpx', 'libaom', 'ExternalDecoder (MediaFoundationVideoDecoder)', 'SimulcastEncoderAdapter (libvpx, libvpx)', 'MediaFoundationVideoEncodeAccelerator', 'NVIDIA H.264 Encoder MFT', 'VideoToolbox', 'unknown']
check('clean: the names browsers give their encoders are kept', coders.every((c) => clean(plant(['out', '0', 'enc'], c)).out[0].enc === c), json(coders.filter((c) => clean(plant(['out', '0', 'enc'], c)).out[0].enc !== c)))
check('clean: numbers stay within bounds and what is no number is left out', json(clean({ ...base, cores: 1e9, secs: -4 })).includes('"cores":256') && clean({ ...base, secs: -4 }).secs === 0 && !('cores' in clean({ ...base, cores: '8' })) && !('cores' in clean({ ...base, cores: NaN })))
check('clean: lists are cut to what a report may have', clean({ ...base, out: Array(20).fill(out), err: Array(30).fill(full.err[0]) }).out.length === 8 && clean({ ...base, err: Array(30).fill(full.err[0]) }).err.length === 10)
check('clean: what is no report is none', [null, 1, 'x', [], {}, { ...base, v: 2 }, { ...base, n: 'x' }].every((r) => clean(r) === null))

// ---------- sealed ----------
const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
const other = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
const pub = async (p) => Buffer.from(await crypto.subtle.exportKey('raw', p.publicKey)).toString('base64url')
const TO = await pub(pair)
const text = await seal(clean(full), TO)
check('sealed: the key opens it, and it is the same report', json(await open(text, pair.privateKey, TO)) === json(clean(full)))
check('sealed: another key does not, nor a changed text', (await open(text, other.privateKey, TO)) === null && (await open(text, other.privateKey, await pub(other))) === null && (await open(`${text.slice(0, -4)}AAAA`, pair.privateKey, TO)) === null && (await open('x', pair.privateKey, TO)) === null)
check('sealed: twice the same is not the same text, and of the same length', (await seal(clean(full), TO)) !== text && (await seal(clean({ ...full, secs: 299 }), TO)).length === text.length)
const most = clean({ ...full, use: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`feature-number-${i}`, i])), out: Array.from({ length: 8 }, (_, i) => ({ ...out, to: i, kbps: 3000 + i * 37 })), in: Array.from({ length: 8 }, (_, i) => ({ ...seen, rtt: 40 + i })), err: Array.from({ length: 10 }, (_, i) => ({ ...full.err[0], at: Array(6).fill(`chunk-${i}Xy12.js:1:${i * 7919}`) })) })
const long = await seal(most, TO)
check('sealed: a full one fits what the function takes', long !== null && isSealed(long), String(long?.length))
check('the key in the source is an X25519 public half', /^[A-Za-z0-9_-]{43}$/.test(REPORTS_TO))

// ---------- the sums of a picture ----------
const bundle = await rolldown({ input: new URL('../src/core/report-sums.ts', import.meta.url).pathname, platform: 'node' })
const { output } = await bundle.generate({ format: 'esm', codeSplitting: false })
const { Pictures } = await import(`data:text/javascript,${encodeURIComponent(output[0].code)}`)
const T = 1_800_000_000_000
const sent = (i, o = {}) => ({ at: T + i * 5000, kind: 'screen', mode: 'auto', surface: 'monitor', source: [1920, 1080, 60], limit: 'none', encoder: 'OpenH264', codec: 'H264', width: 1280, height: 720, bytes: i * 625_000, frames: i * 150, ms: i * 1200, qp: i * 4500, nack: i, pli: 0, asked: 6e6, carries: 9e6, step: 0, relay: false, hardware: false, rtt: 40, loss: 0.01, jitter: 5, ...o })
const ref = () => 'a1b2c3d4'
const p1 = new Pictures()
for (let i = 0; i <= 12; i++) p1.out('a', 's', sent(i, i > 6 ? { limit: 'bandwidth', step: 1 } : {}))
const o1 = clean({ ...base, ...p1.entries(ref) }).out[0]
check('sums: a minute of readings is its seconds, size, rate and cost', o1.secs === 60 && json(o1.got) === json([1280, 720, 30]) && o1.kbps === 1000 && o1.ms === 8 && o1.qp === 30 && o1.nack === 12 && o1.loss === 1 && o1.asked === 6000 && o1.carries === 9000, json(o1))
check('sums: the seconds held by the link, and the change of size', json(o1.held) === json({ cpu: 0, link: 30, other: 0 }) && o1.steps === 1, json(o1))
const p2 = new Pictures()
for (let i = 0; i <= 4; i++) p2.out('a', 's', sent(i))
for (let i = 0; i <= 4; i++) p2.out('a', 's', sent(i, { at: T + 25_000 + i * 5000 }))
p2.out('a', 's', sent(5, { at: T + 3_600_000 }))
check('sums: counters that began anew and an hour asleep count for nothing', json(p2.entries(ref).out[0].got) === json([1280, 720, 30]) && p2.entries(ref).out[0].secs === 40, json(p2.entries(ref)))
const got = (i, o = {}) => ({ at: T + i * 5000, kind: 'screen', codec: 'VP8', decoder: 'libvpx', width: 1920, height: 1080, bytes: i * 625_000, frames: i * 100, ms: i * 300, dropped: i, freezes: 0, frozen: 0, buffer: [i * 6, i * 100], nack: 0, pli: 0, relay: true, sound: { bytes: i * 100_000, samples: i * 240_000, concealed: i * 2400, buffer: [i * 16_800, i * 240_000] }, ...o })
const p3 = new Pictures()
for (let i = 0; i <= 12; i++) p3.in('a', 's', got(i, i > 3 ? { freezes: 2, frozen: 3.2 } : {}))
const i1 = clean({ ...base, ...p3.entries(ref) }).in[0]
check('sums: what a viewer had, its freezes, its wait and its sound', json(i1.got) === json([1920, 1080, 20]) && json(i1.froze) === json([2, 3.2]) && i1.buffer === 60 && json(i1.sound) === json([160, 10, 70]) && i1.relay === 1 && i1.dropped === 12, json(i1))
const p4 = new Pictures()
p4.out('a', 's', sent(0))
const p5 = new Pictures()
for (let i = 0; i <= 6; i++) p5.out('a', 's', sent(i, { at: T + i * 1980, frames: i === 4 ? 452 : i * 150 }))
check('sums: the fewest frames a second are of any reading, also one a little early', p5.entries(ref).out[0].low === 1, json(p5.entries(ref)))
const numbers = new Map()
const [p6, p7] = [new Pictures(numbers), new Pictures(numbers)]
for (const p of ['a', 'b']) for (let i = 0; i < 3; i++) p6.out(p, 's', sent(i))
for (const p of ['b', 'a']) for (let i = 0; i < 3; i++) p7.out(p, 's', sent(i))
check('sums: a viewer keeps the number it has in the next report', json([p6, p7].map((p) => p.entries(ref).out.map((o) => o.to))) === json([[1, 2], [2, 1]]))
check('sums: one reading says nothing yet', json(p4.entries(ref)) === '{}' && p4.at === T)

// ---------- the function ----------
const net = () => fakeNet(REPORT_RELAYS)
const post = (h, body = text, headers = { origin: 'https://urletc.vercel.app' }) => h(new Request('https://urletc.vercel.app/api/report', { method: 'POST', body, headers }))
const n1 = net()
const h1 = makeHandler({ WebSocket: n1.WebSocket, allow: () => true, quiet: true })
const r1 = await post(h1)
const kept = REPORT_RELAYS.map((u) => n1.relays.get(u).events)
const ev = kept[0][0]
check('function: a report is passed on to the three relays, and nothing is answered but that', r1.status === 204 && (await r1.text()) === '' && kept.every((e) => e.length === 1 && e[0].id === ev.id), String(r1.status))
check('function: under the tag it is found by, to be forgotten in 30 days', ev.kind === REPORT_KIND && json(ev.tags) === json([['t', REPORT_TAG], ['expiration', String(ev.created_at + KEEP_S)]]) && ev.content === text)
await post(h1)
check('function: each under a key of its own', n1.relays.get(REPORT_RELAYS[0]).events[1].pubkey !== ev.pubkey)
check('function: from another site it is refused, by either name browsers give it', (await post(h1, text, { origin: 'https://example.com' })).status === 403 && (await post(h1, text, { 'sec-fetch-site': 'cross-site' })).status === 403)
const n0 = net()
check('function: and from its own it is not where the origin is hidden', (await post(makeHandler({ WebSocket: n0.WebSocket, allow: () => true, quiet: true }), text, { origin: 'null', 'sec-fetch-site': 'same-origin' })).status === 204)
check('function: what is no sealed report is refused', (await post(h1, 'hello')).status === 400 && (await post(h1, `${text}!`)).status === 400 && (await post(h1, 'A'.repeat(1000))).status === 400 && (await post(h1, 'A'.repeat(5000))).status === 400 && n1.relays.get(REPORT_RELAYS[0]).events.length === 2)
const n2 = net()
for (const u of REPORT_RELAYS.slice(0, 2)) n2.relays.get(u).down = true
check('function: one relay is enough', (await post(makeHandler({ WebSocket: n2.WebSocket, allow: () => true, quiet: true }))).status === 204)
n2.relays.get(REPORT_RELAYS[2]).silent = true
const t0 = Date.now()
check('function: none is a 503, within its time', (await post(makeHandler({ WebSocket: n2.WebSocket, allow: () => true, quiet: true, deadlineMs: 300 }))).status === 503 && Date.now() - t0 < 1500, String(Date.now() - t0))
const n3 = net()
const r429 = await post(makeHandler({ WebSocket: n3.WebSocket, allow: () => false, quiet: true }))
check('function: too many is a 429 that reaches no relay', r429.status === 429 && r429.headers.get('retry-after') === '60' && REPORT_RELAYS.every((u) => n3.relays.get(u).opened === 0))
const allow = makeLimiter(3, 5)
check('limit: by address, and by all of them, each minute', [1, 2, 3].every(() => allow('a', 1e6)) && !allow('a', 1e6) && allow('b', 1e6) && allow('b', 1e6) && !allow('c', 1e6) && allow('a', 1e6 + 60_000))

// ---------- the reader ----------
const n4 = net()
const h4 = makeHandler({ WebSocket: n4.WebSocket, allow: () => true, quiet: true })
const viewer = { ...base, n: '1123456789abcdef', day: '0edcba9876543210', br: ['firefox', 151], in: [seen] }
for (const r of [{ ...full, in: undefined }, { ...full, in: undefined }, viewer]) await post(h4, await seal(clean(r), TO))
await post(h4, await seal(clean(full), await pub(other)))
const read = await fetchReports({ key: pair.privateKey, to: TO, since: now - 600, WebSocket: n4.WebSocket })
check('reader: each report once, and what others sealed is counted apart', read.reports.length === 2 && read.refused === 1 && !read.down.length, json([read.reports.length, read.refused, read.down]))
const lines = shareLines(read.reports).join('\n')
check('reader: a share has both ends of it, and what held it back', /a1b2c3d4 {2}screen \(monitor\)/.test(lines) && lines.includes('1920x1080@60 as 1280x720@24') && lines.includes('seen by firefox 151') && lines.includes('to 1, held back by: the connection to this viewer') && lines.includes('this viewer had: freezes from the connection'), lines)
check('reader: one share alone', shareLines(read.reports, 'ffffffff').length === 0 && shareLines(read.reports, 'a1b2c3d4').length > 3)
const seenPages = [
  { v: 1, n: 'a'.repeat(16), at: now, view: '/room', first: 1 },
  { v: 1, n: 'b'.repeat(16), at: now, view: '/room' },
  { v: 1, n: 'c'.repeat(16), at: now, view: '/', first: 1 },
]
check('clean: an opened page has its kind and its hour, and nothing of who opened it', json(clean({ ...seenPages[0], day: 'x', br: ['chrome', 150], lang: 'pt', ref: SECRET })) === json(seenPages[0]))
check('clean: and only the kinds there are', clean({ ...seenPages[0], view: '/join/secret' }) === null && clean({ ...seenPages[0], view: undefined }) === null)
check('reader: opened pages by day, with the browsers they came from', /^ {2}\d\d[/.-]\d\d +3 +2 browsers {2}\/room 2, \/ 1$/.test(viewLines(seenPages)[1]) && viewLines([]).length === 0, viewLines(seenPages).join('\n'))
check('reader: errors by how often', errorLines(read.reports)[0].startsWith('3 x TypeError of-nothing index-Ab12.js:1:2345'), errorLines(read.reports).join('\n'))
check('reader: who reported and what they used', summaryLines(read.reports)[0].startsWith('2 reports from 2 browsers') && summaryLines(read.reports).some((l) => /^ +2 {2}json-format$/.test(l)), summaryLines(read.reports).join('\n'))
const o = (x = {}) => ({ ...out, held: {}, low: 20, ...x })
const cases = [[o({ held: { cpu: 100 } })], [o({ ms: 40 })], [o({ ms: 40, hw: 1 })], [o({ held: { link: 100 } })], [o({ loss: 4 })], [o()]]
check(
  'verdict: the processor, the link, a loss, or nothing',
  json(cases.map((c) => verdict(c))) === json(["the sharer's computer", "the sharer's computer", 'nothing', 'the connection to this viewer', 'the connection to this viewer, which loses packets', 'nothing']),
  json(cases.map((c) => verdict(c))),
)
check('verdict: the whole of a share counts, and not its last seconds', verdict([o({ held: { link: 290 } }), o({ secs: 4, held: {} })]) === 'the connection to this viewer')
const i = (x = {}) => [{ ...seen, froze: [0, 0], loss: 0, sound: undefined, ...x }]
const f = { froze: [3, 20] }
const had = [seenAs(i(f), [o()]), seenAs(i({ ...f, loss: 2 }), []), seenAs(i(f), [o({ low: 1 })]), seenAs(i(f), []), seenAs(i({ sound: [100, 30, 60] }), []), seenAs(i(), [])]
check('verdict: a pause is a fault where the sharer went on sending, and not where the picture stood still', json(had.map((x) => x.split(' ')[0] + x.split(' ').at(-1))) === json(['freezesbrowser', 'freezespackets', 'pauses,too', 'pauses,explain', 'gapssound', 'nothingwrong']), json(had))
const two = shareLines([{ ...base, out: [o({ to: 1, held: { link: 290 } }), o({ to: 2 })] }]).join('\n')
check('reader: each viewer has a verdict', two.includes('to 1, held back by: the connection to this viewer') && two.includes('to 2, held back by: nothing'), two)
const dir = mkdtempSync(path.join(os.tmpdir(), 'urletc-reports-'))
try {
  const keyFile = path.join(dir, 'k', 'reports.key')
  const said = []
  const io = { keyFile, print: (s) => said.push(s), WebSocket: n4.WebSocket }
  check('reader: without a key it says how to make one', (await main([], io)) === 1 && said[0].includes('reports.mjs key'))
  await main(['key'], io)
  const made = readFileSync(keyFile, 'utf8')
  await main(['key'], io)
  check('reader: the key is made once, for its owner alone, and only the public half is said', readFileSync(keyFile, 'utf8') === made && (statSync(keyFile).mode & 0o777) === 0o600 && said.at(-1) === JSON.parse(made).x && !said.join().includes(JSON.parse(made).d))
  check('reader: and it takes no other word', (await main(['--what'], io)) === 2 && (await main(['--days', '400'], io)) === 2)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n=== reports: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
