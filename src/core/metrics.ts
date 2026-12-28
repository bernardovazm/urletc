// Page views for the deployment's Vercel Web Analytics dashboard, read by the people who run
// urletc (ARCHITECTURE section 10). Off unless the analytics routes are enabled for the
// project in Vercel; until then the script request fails and nothing is counted.
//
// What is sent is decided here, not by Vercel's script: automatic tracking is off, and every
// view passes beforeSend, which rebuilds the URL from countedPath, so no fragment (room keys),
// query or token can reach it. The script and its endpoints are same-origin
// (/_vercel/insights/), so the CSP and the Trusted Types policy stay as they are. Vercel
// tells visitors apart by a hash of the request that it drops after 24 hours; no cookie or
// storage is used. It counts where the reports are on (report.ts), so not a browser that sends
// Global Privacy Control or Do Not Track, and lists for ad blockers name its script: report.ts counts
// every opened page itself. After the load, nothing is counted while rooms are off.

import { countedPath } from './metrics-core.mjs'
import { noteUse, noteView, reportsHeld, reportsWanted } from './report'

/** Only the production site counts: previews, forks and local builds never load the script. */
const HOST = 'urletc.vercel.app'
const AWAY_MS = 30 * 60_000 // hidden this long, a tab looked at again is a visit of its own

type Va = (command: string, arg?: unknown) => void
const w = window as unknown as { va?: Va; vaq?: unknown[][] }
let on = false

export function startMetrics(): void {
  if (!import.meta.env.PROD || location.hostname !== HOST) return
  // A tab stays open for days, and its one view with the day it was loaded.
  let seen = Date.now()
  document.addEventListener('visibilitychange', () => {
    const away = Date.now() - seen
    seen = Date.now()
    if (document.visibilityState !== 'visible' || away < AWAY_MS || reportsHeld()) return
    noteView()
    if (on) w.va?.('pageview', { path: '/' })
  })
  if (!reportsWanted()) return
  // The queue the script drains on load, as in Vercel's plain HTML snippet.
  w.va = w.va ?? ((...args: unknown[]) => void (w.vaq = w.vaq ?? []).push(args))
  w.va('beforeSend', (event: { url: string }) => (reportsWanted() ? { ...event, url: location.origin + countedPath(event.url) } : null))
  w.va('pageview', { path: '/' })
  const s = document.createElement('script')
  s.defer = true
  s.dataset.disableAutoTrack = '1'
  s.src = '/_vercel/insights/script.js'
  document.head.append(s)
  on = true
}

/** One view of a built-in tool, counted as `/t/<id>`, here and in the reports. */
export function countView(toolId: string): void {
  noteUse(toolId)
  if (on && !reportsHeld()) w.va?.('pageview', { path: `/t/${toolId}` })
}
