// The clock Trystero stamps and filters rendezvous events with (scripts/trystero-clock.mjs
// patches @trystero-p2p/nostr to read nostrNow and SINCE_SLACK_S from here). Plain
// JavaScript so the Node program (scripts/urletc.mjs) and the page share it.
//
// A subscription asks each relay only for events created since the subscriber's own "now",
// and the other side stamps its events with its own clock. A device whose clock runs ahead
// therefore hears nothing from the room until the others' clocks reach its "now": a Windows
// PC whose clock was 5.8 s ahead (time sync had stopped two days earlier) took 8.4 to 8.8 s
// to see a peer in a room it switched to, against 1 s for a peer with a synced clock, because
// the first answer that got through was the one to its announce after that, 5.3 s later. A
// clock that runs behind is the mirror case: its events predate the "since" of anyone who
// joined less than that long ago, and strfry relays drop ephemeral events over 60 s old.
//
// The offset comes from the Date header of a HEAD request to the site, so it needs no time
// server: one round trip, read to the second. Offsets under SKEW_MIN_MS are left at zero, so
// a synced clock is never moved by the header's one-second resolution, and SINCE_SLACK_S
// covers what is left. A wider window is not free: purplerelay.com and bucket.coracle.social
// keep ephemeral events for a while (up to 91 s and 13 s when measured on 2026-12-19) and
// hand them to a new subscription, so every second of slack replays announces from peers
// that may already have left.

export const SKEW_MIN_MS = 2000
export const SINCE_SLACK_S = 2

let offsetMs = 0

/** Milliseconds to add to Date.now() for the site's time; 0 when the clock agrees with it. */
export function clockOffsetMs() {
  return offsetMs
}

/** Seconds since the epoch on the site's clock, the unit Nostr's created_at and since use. */
export function nostrNow() {
  return Math.floor((Date.now() + offsetMs) / 1000)
}

/**
 * Sets the offset from one HEAD request to `url`, and resolves to it. The Date header is
 * the server's second, so the server's time is taken as the middle of that second at the
 * middle of the round trip. A failed request, a missing header or a round trip longer than
 * `timeoutMs` leaves the offset as it was.
 */
export async function syncClock(fetchImpl, url, timeoutMs = 1500) {
  const t0 = Date.now()
  let date = NaN
  try {
    const res = await fetchImpl(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) })
    date = Date.parse(res.headers.get('date') ?? '')
  } catch {
    return offsetMs
  }
  const t1 = Date.now()
  if (!Number.isFinite(date) || t1 - t0 > timeoutMs) return offsetMs
  const estimate = date + 500 - (t0 + t1) / 2
  offsetMs = Math.abs(estimate) >= SKEW_MIN_MS ? Math.round(estimate) : 0
  return offsetMs
}
