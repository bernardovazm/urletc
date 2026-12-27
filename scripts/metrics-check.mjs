// Page view counting (src/core/metrics.ts, ARCHITECTURE section 10): the counted path never
// carries a fragment, a query or a token, and the script is loaded the way metrics.ts says.
import { readFileSync } from 'node:fs'
import { countedPath } from '../src/core/metrics-core.mjs'
import { API, BREAKDOWNS, main as reportMain, reportUrls } from './metrics-report.mjs'

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${String(detail).slice(0, 300)}`}`)
}

const O = 'https://urletc.vercel.app'
const S = 'Zk3pQ9vT2xLmN8bR4cWy7A'
const R = 'q'.repeat(64)
const cases = [
  [`${O}/`, '/'],
  [`${O}/#/r/${S}`, '/room'],
  [`${O}/#/v/${R}`, '/read'],
  [`${O}/#/join/ab12-cd34`, '/live'],
  [`${O}/#/stage/ab12-cd34`, '/live'],
  [`${O}/#/pair?s=abc%2Bdef`, '/pair'],
  [`${O}/#/t/markets`, '/'],
  [`${O}/t/markets#/r/${S}`, '/t/markets'],
  [`${O}/t/markets?x=1#/v/${R}`, '/t/markets'],
  [`${O}/t/Not_A_Tool#/r/${S}`, '/room'],
  [`${O}/s/${'A'.repeat(64)}`, '/'],
  [`${O}/?q=${S}#/r/${S}`, '/room'],
  [`${O}/index.html#anything-${S}`, '/'],
  ['not a url', '/'],
]
for (const [href, want] of cases) check(`counted path: ${href.replace(O, '') || '/'} -> ${want}`, countedPath(href) === want, countedPath(href))
check(
  'counted path: the result is one of the fixed classes and never holds a key',
  cases.every(([h]) => /^\/(?:|room|read|live|pair|t\/[a-z0-9-]{1,40})$/.test(countedPath(h)) && !countedPath(h).includes(S)),
)

const src = readFileSync(new URL('../src/core/metrics.ts', import.meta.url), 'utf8')
check(
  'loader: automatic tracking off, beforeSend rebuilds every URL, same-origin script, production host only',
  src.includes("s.dataset.disableAutoTrack = '1'") &&
    /va\('beforeSend', \(event[^)]*\) => \(reportsWanted\(\) \? \{ \.\.\.event, url: location\.origin \+ countedPath\(event\.url\) \} : null\)\)/.test(src) &&
    src.includes("s.src = '/_vercel/insights/script.js'") &&
    src.includes("const HOST = 'urletc.vercel.app'") &&
    src.indexOf("va('beforeSend'") < src.indexOf("va('pageview'"),
)
const vj = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'))
const spa = vj.rewrites.find((w) => w.destination === '/index.html')
const spaRe = new RegExp(`^${spa.source}$`)
check(
  'routing: the SPA rewrite leaves /assets/ and /_vercel/ alone, so a missing file is a 404',
  !spaRe.test('/assets/x-1.js') && !spaRe.test('/_vercel/insights/script.js') && spaRe.test('/') && spaRe.test('/anything'),
)

// The report script against a stubbed API: what it asks for, and where the token goes.
const TOKEN = 'tok_' + 'x'.repeat(24)
const NOW = Date.parse('2026-12-07T12:00:00Z')
const calls = []
const fakeFetch = async (url, init) => {
  calls.push({ url, auth: init?.headers?.authorization })
  const u = new URL(url)
  const by = u.searchParams.get('by')
  const rows = {
    requestPath: [
      { requestPath: '/t/markets', pageviews: 4, visitors: 2 },
      { requestPath: '/room', pageviews: 9, visitors: 3 },
    ],
    day: [{ timestamp: '2026-12-06T00:00:00.000Z', pageviews: 13, visitors: 4 }],
  }
  const data = u.pathname.endsWith('/visits/count') ? { pageviews: 13, visitors: 4 } : (rows[by] ?? [])
  return { ok: true, status: 200, json: async () => ({ version: 1, query: {}, data }) }
}
const out = []
const code = await reportMain(['--days', '7'], { fetch: fakeFetch, env: { VERCEL_TOKEN: TOKEN }, now: NOW, print: (s) => out.push(s), printErr: (s) => out.push(s) })
const text = out.join('\n')
check('report: exits 0 and asks for totals plus one breakdown per table', code === 0 && calls.length === 1 + BREAKDOWNS.length, `${code} ${calls.length}`)
check(
  'report: every request goes to the query API for the project over the requested days',
  calls.every(({ url }) => {
    const u = new URL(url)
    return (
      url.startsWith(`${API}/visits/`) &&
      u.searchParams.get('projectId') === 'urletc' &&
      u.searchParams.get('since') === '2026-12-01' &&
      u.searchParams.get('until') === '2026-12-07'
    )
  }),
  calls.map((c) => c.url).join(' '),
)
check(
  'report: the token travels only in the Authorization header, never in a URL or the output',
  calls.every((c) => c.auth === `Bearer ${TOKEN}` && !c.url.includes(TOKEN)) && !text.includes(TOKEN),
)
check(
  'report: pages are listed busiest first with views and visitors',
  /\/room\s+9 views\s+3 visitors[\s\S]*\/t\/markets\s+4 views/.test(text) && text.includes('total  13 views  4 visitors'),
  text.slice(0, 300),
)
check(
  'report: a team id goes as teamId and a team name as slug',
  new URL(reportUrls({ project: 'urletc', team: 'team_abc', days: 1, now: NOW }).total).searchParams.get('teamId') === 'team_abc' &&
    new URL(reportUrls({ project: 'urletc', team: 'mine', days: 1, now: NOW }).total).searchParams.get('slug') === 'mine',
)
const before = calls.length
const noTok = []
check(
  'report: no token prints usage and sends nothing',
  (await reportMain([], { fetch: fakeFetch, env: {}, printErr: (s) => noTok.push(s) })) === 2 && calls.length === before && noTok.join('').includes('VERCEL_TOKEN'),
)
const refused = await reportMain([], {
  fetch: async () => ({ ok: false, status: 403, json: async () => ({ error: { message: 'Not authorized' } }) }),
  env: { VERCEL_TOKEN: TOKEN },
  print: () => {},
}).then(
  () => '',
  (e) => String(e.message),
)
check(
  'report: a refused request names the status and keeps the token out of the error',
  refused.includes('403') && refused.includes('Not authorized') && !refused.includes(TOKEN),
  refused,
)

console.log(`\n=== metrics: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)
