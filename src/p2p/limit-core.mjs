// How often one address may ask a function of this site, and all of them together, counted for each
// minute in the function's own memory: an instance serves many requests, so a flood is cut there.
// Nothing is kept after the minute.

const WINDOW_MS = 60_000
const MAX_ADDRESSES = 10_000

export function makeLimiter(perAddress, perInstance) {
  const seen = new Map()
  let windowStart = 0
  let count = 0
  return (address, now = Date.now()) => {
    if (now - windowStart >= WINDOW_MS) {
      windowStart = now
      count = 0
      seen.clear()
    }
    const n = (seen.get(address) ?? 0) + 1
    if (seen.size < MAX_ADDRESSES || seen.has(address)) seen.set(address, n)
    return n <= perAddress && ++count <= perInstance
  }
}

/** The address a request came from, as Vercel's proxy names it. */
export const addressOf = (request) => request.headers.get('x-real-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? ''
