#!/usr/bin/env node
// Page views counted on the production site (src/core/metrics.ts, ARCHITECTURE section 10),
// read through Vercel's Web Analytics query API. Plain Node 22+, no dependencies.
//
//   VERCEL_TOKEN=… node scripts/metrics-report.mjs [--days N] [--project NAME] [--team ID|SLUG] [--json]
//
// The token is a Vercel access token (account settings, Tokens). It is sent only to
// api.vercel.com and never printed. Paths are the fixed classes countedPath produces: `/`,
// `/room`, `/read`, `/live`, `/pair` and `/t/<tool>`. Hobby keeps one month of data, so
// --days past about 30 returns what the reporting window still holds.

import { pathToFileURL } from 'node:url'

export const API = 'https://api.vercel.com/v1/query/web-analytics'
const USAGE = 'usage: VERCEL_TOKEN=… node scripts/metrics-report.mjs [--days N] [--project NAME] [--team ID|SLUG] [--json]'
// One breakdown per request: the API takes up to two `by` dimensions, and one at a time keeps
// each table's "Others" row about that dimension alone.
export const BREAKDOWNS = [
  { by: 'requestPath', title: 'by page', limit: 50 },
  { by: 'day', title: 'by day', limit: 100 },
  { by: 'referrerHostname', title: 'by referrer', limit: 10 },
  { by: 'country', title: 'by country', limit: 10 },
  { by: 'deviceType', title: 'by device', limit: 10 },
]

function parseArgs(argv) {
  const out = { days: 30, project: 'urletc', team: '', json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--days') out.days = Number(argv[++i])
    else if (a === '--project') out.project = String(argv[++i] ?? '')
    else if (a === '--team') out.team = String(argv[++i] ?? '')
    else return null
  }
  return Number.isInteger(out.days) && out.days >= 1 && out.days <= 400 && out.project ? out : null
}

/** The request URLs for one report, totals first. `now` is the end of the range. */
export function reportUrls({ project, team = '', days, now }) {
  const day = (ms) => new Date(ms).toISOString().slice(0, 10)
  const base = { projectId: project, since: day(now - (days - 1) * 86_400_000), until: day(now) }
  if (team) base[team.startsWith('team_') ? 'teamId' : 'slug'] = team
  const url = (path, extra) => `${API}/${path}?${new URLSearchParams({ ...base, ...extra })}`
  return {
    range: [base.since, base.until],
    total: url('visits/count'),
    breakdowns: BREAKDOWNS.map((b) => ({ ...b, url: url('visits/aggregate', { by: b.by, limit: String(b.limit) }) })),
  }
}

const labelOf = (row, by) => (by === 'day' ? String(row.timestamp ?? '').slice(0, 10) : String(row[by] ?? '') || '(none)')

/** Run one report. `io` lets a test inject fetch, the environment, a clock and the output. */
export async function main(argv, io = {}) {
  const print = io.print ?? ((s) => process.stdout.write(`${s}\n`))
  const printErr = io.printErr ?? ((s) => process.stderr.write(`${s}\n`))
  const opts = parseArgs(argv)
  const token = (io.env ?? process.env).VERCEL_TOKEN ?? ''
  if (!opts || !token) {
    printErr(USAGE)
    return 2
  }
  const doFetch = io.fetch ?? fetch
  const get = async (url) => {
    const res = await doFetch(url, { headers: { authorization: `Bearer ${token}` } })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`${res.status} from ${new URL(url).pathname}: ${body?.error?.message ?? body?.error?.code ?? 'no detail'}`)
    return body
  }
  const q = reportUrls({ ...opts, now: io.now ?? Date.now() })
  const total = (await get(q.total)).data ?? {}
  const tables = []
  for (const b of q.breakdowns) {
    const rows = ((await get(b.url)).data ?? []).map((r) => ({ label: labelOf(r, b.by), pageviews: r.pageviews ?? 0, visitors: r.visitors ?? 0 }))
    tables.push({ by: b.by, title: b.title, rows: b.by === 'day' ? rows : rows.sort((x, y) => y.pageviews - x.pageviews) })
  }
  if (opts.json) {
    print(JSON.stringify({ project: opts.project, range: q.range, total, tables }, null, 1))
    return 0
  }
  print(`${opts.project} page views, ${q.range[0]} to ${q.range[1]} (production)`)
  print(`total  ${total.pageviews ?? 0} views  ${total.visitors ?? 0} visitors`)
  for (const t of tables) {
    print(`\n${t.title}${t.rows.length ? '' : '  (nothing yet)'}`)
    const w = Math.max(8, ...t.rows.map((r) => r.label.length))
    for (const r of t.rows) print(`  ${r.label.padEnd(w)}  ${String(r.pageviews).padStart(6)} views  ${String(r.visitors).padStart(5)} visitors`)
  }
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`metrics-report: ${e?.message ?? e}\n`)
      process.exit(1)
    },
  )
}
