// The page's clock correction (clock-core.mjs), which rooms and the room log share: read from
// the site's Date header as the first of them loads and again every hour, since a page stays
// open for days. A HEAD passes the service worker untouched. It is waited for before anything
// is asked of a relay, since a subscription keeps the "since" it was sent with; capped, so a
// slow answer costs at most CLOCK_WAIT_MS and the device's own clock is used.

import { syncClock } from './clock-core.mjs'

const CLOCK_WAIT_MS = 1500
const read = () => syncClock(fetch, '/llms.txt', CLOCK_WAIT_MS)
const first = read()
setInterval(() => void read(), 3_600_000)

/** Resolves once the clock is read, or CLOCK_WAIT_MS after the call. */
export function clockSynced(): Promise<unknown> {
  return Promise.race([first, new Promise((r) => setTimeout(r, CLOCK_WAIT_MS))])
}
