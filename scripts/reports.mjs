#!/usr/bin/env node
// Reads what pages send (src/core/report.ts, ARCHITECTURE section 10) from the relays that keep it for 30
// days: how often urletc was opened, how it was used and what limited each shared picture. Node 22+,
// after `npm ci`.
//
//   node scripts/reports.mjs key                       makes the reading key, prints its public half
//   node scripts/reports.mjs [--days N] [--live] [--share REF] [--errors] [--json]
//
// The key is in ~/.config/urletc/reports.key, or in URLETC_REPORTS_KEY's file; without it a report is
// noise. Its public half is REPORTS_TO in src/core/report-core.mjs. Anybody can send a report, true or
// not, so what is here is what browsers said, rebuilt from known fields.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { open, REPORT_KIND, REPORT_RELAYS, REPORT_TAG, REPORTS_TO } from '../src/core/report-core.mjs'
import { Relay, verifyEvent } from '../src/p2p/log-core.mjs'

const USAGE = 'usage: node scripts/reports.mjs key | [--days N] [--live] [--share REF] [--errors] [--json]'
const LIVE_S = 20 * 60
const keyFile = () => process.env.URLETC_REPORTS_KEY ?? path.join(os.homedir(), '.config', 'urletc', 'reports.key')

function parseArgs(argv) {
  const out = { days: 1, live: false, share: '', errors: false, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--live' || a === '--errors' || a === '--json') out[a.slice(2)] = true
    else if (a === '--days') out.days = Number(argv[++i])
    else if (a === '--share') out.share = String(argv[++i] ?? '')
    else return null
  }
  return out.days > 0 && out.days <= 30 ? out : null
}

async function makeKey(file, print) {
  if (existsSync(file)) print('The key is there already; its public half:')
  else {
    const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, `${JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey))}\n`, { mode: 0o600, flag: 'wx' })
    chmodSync(file, 0o600)
    print('The key was made. Its public half:')
  }
  print(JSON.parse(readFileSync(file, 'utf8')).x)
  return 0
}

/** Every report since `since` (seconds) that one of the relays has, oldest first. */
export async function fetchReports({ key, to = REPORTS_TO, since, until = Math.floor(Date.now() / 1000), WebSocket = globalThis.WebSocket }) {
  const events = new Map()
  const down = []
  await Promise.all(
    REPORT_RELAYS.map(async (url) => {
      const relay = new Relay(url, { WebSocket })
      try {
        // A relay answers with the newest, as many as it likes; the next question ends where they did.
        for (let end = until, more = true; more && end >= since; ) {
          const { events: got, ended } = await relay.query({ kinds: [REPORT_KIND], '#t': [REPORT_TAG], since, until: end, limit: 500 })
          const fresh = got.filter((e) => typeof e?.id === 'string' && !events.has(`${url} ${e.id}`))
          for (const e of fresh) events.set(`${url} ${e.id}`, e)
          end = Math.min(end, ...fresh.map((e) => Number(e.created_at) || 0))
          more = fresh.length > 0
          if (ended !== 'eose') {
            down.push(url)
            break
          }
        }
      } catch {
        down.push(url)
      } finally {
        relay.close()
      }
    }),
  )
  const byId = new Map([...events.values()].map((e) => [e.id, e]))
  const reports = new Map()
  let refused = 0
  for (const e of byId.values()) {
    const r = e.kind === REPORT_KIND && (await verifyEvent(e)) ? await open(e.content, key, to) : null
    if (r) reports.set(r.n, r)
    else refused++
  }
  return { reports: [...reports.values()].sort((a, b) => a.at - b.at), refused, down }
}

// ---------- in words ----------
const clock = (s) => new Date(s * 1000).toLocaleString('sv-SE').slice(5, 16)
const mbps = (kbps) => `${((kbps ?? 0) / 1000).toFixed(1)} Mb/s`
const size = ([w, h, fps]) => `${w}x${h}@${fps}`
const who = (r) => [`${r.br?.[0] ?? '?'} ${r.br?.[1] ?? ''}`.trim(), `${r.sys?.[0] ?? '?'}${r.sys?.[1] ? ` ${r.sys[1]}` : ''}`, `${r.cores ?? '?'} cores`, r.app].join(', ')
const share = (part, whole) => Math.round((100 * (part ?? 0)) / Math.max(1, whole))
const line = (...parts) => parts.filter(Boolean).join(', ')

/** Several stretches of one picture as one: seconds and times added, the rest by how long each was. */
function whole(list) {
  const secs = list.reduce((n, e) => n + (e.secs ?? 0), 0)
  const sum = (of) => list.reduce((n, e) => n + (of(e) ?? 0), 0)
  const mean = (of) => {
    const said = list.filter((e) => of(e) !== undefined)
    return said.reduce((n, e) => n + of(e) * e.secs, 0) / Math.max(1, said.reduce((n, e) => n + e.secs, 0))
  }
  return {
    secs,
    hw: list.filter((e) => e.hw).reduce((n, e) => n + e.secs, 0) > secs / 2,
    held: { cpu: sum((e) => e.held?.cpu), link: sum((e) => e.held?.link) },
    coding: mean((e) => (e.ms ?? 0) * (e.got?.[2] ?? 0)), // ms of each second
    loss: mean((e) => e.loss),
    frozen: sum((e) => e.froze?.[1]),
    gaps: mean((e) => e.sound?.[1]),
    low: Math.min(...list.map((e) => e.low ?? 0)),
  }
}

/** What held a picture back on its way to one viewer, from all the sharer said of it. */
export function verdict(sent) {
  const o = whole(sent)
  if (share(o.held.cpu, o.secs) >= 30 || (!o.hw && o.coding > 800)) return "the sharer's computer"
  if (share(o.held.link, o.secs) >= 30) return 'the connection to this viewer'
  return o.loss >= 3 ? 'the connection to this viewer, which loses packets' : 'nothing'
}

/** And what one viewer had of it. A browser counts a freeze wherever frames come further apart than
 *  before, so a page that stops scrolling has some too: they are a fault where packets were lost, or
 *  where the sharer went on sending meanwhile. `sent`: what it said of the same minutes. */
export function seenAs(seen, sent) {
  const i = whole(seen)
  const parts = []
  if (i.frozen > 0.02 * i.secs) {
    if (i.loss >= 1) parts.push('freezes from the connection, which loses packets')
    else if (sent.length && whole(sent).low >= 10) parts.push("freezes from the viewer's computer or browser")
    else parts.push(sent.length ? 'pauses, as a picture that stands still has too' : 'pauses, which only the sharer could explain')
  }
  if (i.gaps >= 20) parts.push('gaps in the sound')
  return parts.join('; ') || 'nothing wrong'
}

const NEAR_S = 300 // reports of the same minutes: each covers up to five

/** Every shared picture of these reports as lines, one block each with both ends of it. */
export function shareLines(reports, ref = '') {
  const shares = new Map()
  for (const r of reports) {
    for (const [side, list] of [['out', r.out], ['in', r.in]])
      for (const e of list ?? []) {
        if (!e.ref || (ref && e.ref !== ref)) continue
        const s = shares.get(e.ref) ?? { from: r.at, out: [], in: [] }
        shares.set(e.ref, s)
        s[side].push({ ...e, r })
      }
  }
  const lines = []
  for (const [id, s] of shares) {
    lines.push(`${clock(s.from)}  ${id}  ${s.out[0]?.kind ?? s.in[0]?.kind ?? 'picture'}${s.out[0]?.surf ? ` (${s.out[0].surf})` : ''}`)
    if (s.out[0]) lines.push(`  from ${who(s.out[0].r)}`)
    for (const [to, sent] of Map.groupBy(s.out, (o) => o.to)) {
      for (const o of sent)
        lines.push(
          `  ${clock(o.r.at)} sent to ${to}: ${line(o.src && `${size(o.src)} as ${size(o.got)}`, `lowest ${o.low ?? '?'} fps`, `${mbps(o.kbps)} of ${mbps(o.asked)} allowed`, o.carries && `link ${mbps(o.carries)}`, o.relay && 'relayed')}`,
          `      ${line(`${o.mode} mode`, `${o.codec ?? '?'} by the ${o.hw ? 'graphics card' : 'processor'}${o.enc ? ` (${o.enc})` : ''}`, `${o.ms ?? '?'} ms a frame`, `held ${share(o.held?.cpu, o.secs)} % by the processor and ${share(o.held?.link, o.secs)} % by the link`, `rtt ${o.rtt ?? '?'} ms`, `loss ${o.loss ?? 0} %`, o.steps && `${o.steps} steps`)}`,
        )
      lines.push(`  to ${to}, held back by: ${verdict(sent)}`)
    }
    for (const seen of Map.groupBy(s.in, (i) => i.r.day).values()) {
      for (const i of seen)
        lines.push(
          `  ${clock(i.r.at)} seen by ${who(i.r)}`,
          `      ${line(i.got && size(i.got), `lowest ${i.low ?? '?'} fps`, `${i.froze?.[0] ?? 0} pauses (${i.froze?.[1] ?? 0} s of ${i.secs})`, `loss ${i.loss ?? 0} %`, `rtt ${i.rtt ?? '?'} ms`, `buffer ${i.buffer ?? '?'} ms`, i.relay && 'relayed', i.sound && `sound ${i.sound[0]} kb/s with ${(i.sound[1] / 10).toFixed(1)} % made up`)}`,
        )
      lines.push(`  this viewer had: ${seenAs(seen, s.out.filter((o) => seen.some((i) => Math.abs(i.r.at - o.r.at) <= NEAR_S)))}`)
    }
    lines.push('')
  }
  return lines
}

const tally = (pairs) => {
  const n = new Map()
  for (const [k, by] of pairs) n.set(k, (n.get(k) ?? 0) + by)
  return [...n].sort((a, b) => b[1] - a[1])
}

export function errorLines(reports) {
  const all = new Map()
  for (const r of reports)
    for (const e of r.err ?? []) {
      const key = `${e.name} ${e.what} ${(e.at ?? []).join(' < ') || '(no place)'}`
      const was = all.get(key) ?? { n: 0, on: new Set(), app: new Set() }
      was.n += e.n ?? 1
      was.on.add(`${r.br?.[0]} ${r.br?.[1]}`)
      was.app.add(r.app)
      all.set(key, was)
    }
  return [...all].sort((a, b) => b[1].n - a[1].n).map(([key, e]) => `${e.n} x ${key}  [${[...e.on].join(', ')}; ${[...e.app].join(', ')}]`)
}

/** Opened pages by day of this computer, busiest kind first. Whoever keeps Vercel's count away, by an ad
 *  blocker or by asking not to be tracked, is in here. */
export function viewLines(views) {
  if (!views.length) return []
  const days = Map.groupBy(views, (v) => clock(v.at).slice(0, 5))
  return [
    'opened, with how many browsers that day',
    ...[...days].map(([day, of]) => `  ${day}  ${String(of.length).padStart(4)}  ${String(of.filter((v) => v.first).length).padStart(3)} browsers  ${tally(of.map((v) => [v.view, 1])).map(([k, n]) => `${k} ${n}`).join(', ')}`),
    '',
  ]
}

export function summaryLines(reports, now = Date.now() / 1000) {
  const live = new Set(reports.filter((r) => now - r.at < LIVE_S).map((r) => r.day))
  const lines = [`${reports.length} reports from ${new Set(reports.map((r) => r.day)).size} browsers (a browser counts anew each day), ${live.size} of them in the last 20 minutes`]
  const latest = new Map(reports.map((r) => [r.day, r]))
  for (const [k, n] of tally([...latest.values()].map((r) => [`${who(r)}, ${r.lang ?? '?'}, ${r.ui ?? '?'}`, 1]))) lines.push(`  ${n} x ${k}`)
  const uses = tally(reports.flatMap((r) => Object.entries(r.use ?? {})))
  if (uses.length) lines.push('', 'used', ...uses.map(([k, n]) => `  ${String(n).padStart(4)}  ${k}`))
  const tiers = ['personal', 'nearby', 'code'].map((t) => [t, reports.map((r) => r.conn?.[t] ?? {})])
  const sum = (list, k) => list.reduce((n, c) => n + (c[k] ?? 0), 0)
  const conns = tiers.filter(([, l]) => l.some((c) => Object.keys(c).length))
  if (conns.length) lines.push('', 'connections', ...conns.map(([t, l]) => `  ${t}: ${sum(l, 'ok')} made (${sum(l, 'relay')} through a relay), ${sum(l, 'never')} never, ${sum(l, 'lost')} lost`))
  const gone = reports.filter((r) => r.why === 'died').length
  if (gone) lines.push('', `${gone} pages ended without saying so: a crash, a closed browser or a tab put to sleep`)
  return lines
}

export async function main(argv, io = {}) {
  const print = io.print ?? ((s) => process.stdout.write(`${s}\n`))
  const file = io.keyFile ?? keyFile()
  if (argv[0] === 'key' && argv.length === 1) return makeKey(file, print)
  const opts = parseArgs(argv)
  if (!opts) return (print(USAGE), 2)
  if (!existsSync(file)) return (print(`No key at ${file}. node scripts/reports.mjs key makes one.`), 1)
  const jwk = JSON.parse(readFileSync(file, 'utf8'))
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'X25519' }, false, ['deriveBits'])
  if (!io.to && jwk.x !== REPORTS_TO) print('Note: this key is not the one the page seals to (REPORTS_TO).')
  const now = Math.floor(Date.now() / 1000)
  const got = await fetchReports({ key, to: io.to ?? jwk.x, since: now - (opts.live ? LIVE_S : opts.days * 86_400), WebSocket: io.WebSocket })
  const { refused, down } = got
  const [views, reports] = [got.reports.filter((r) => r.view), got.reports.filter((r) => !r.view)]
  for (const url of down) print(`${url} did not answer in full`)
  if (refused) print(`${refused} events are no reports for this key`)
  if (opts.json) return (print(JSON.stringify(got.reports, null, 1)), 0)
  if (opts.share) return (shareLines(reports, opts.share).forEach(print), 0)
  if (opts.errors) return (errorLines(reports).forEach(print), 0)
  viewLines(views).forEach(print)
  summaryLines(reports).forEach(print)
  print('')
  shareLines(reports).forEach(print)
  const errors = errorLines(reports)
  if (errors.length) ['errors', ...errors.map((e) => `  ${e}`)].forEach(print)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(await main(process.argv.slice(2)))
