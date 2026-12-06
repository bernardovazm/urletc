// The page classes a page view is counted under (ARCHITECTURE section 10). A URL fragment
// holds room keys, read keys, pairing secrets and live codes, so a counted URL is rebuilt
// from this fixed set and never passed through: the fragment, the query, a /s/ token and any
// other path are dropped. Plain JavaScript, so scripts/metrics-check.mjs runs it under node.

const TOOL_PATH = /^\/t\/([a-z0-9-]{1,40})$/

/**
 * The path a page view is counted under: `/t/<tool>` for a built-in tool opened (sent as that
 * path by countView), else the kind of link the page was opened at, else `/`.
 */
export function countedPath(href) {
  let u
  try {
    u = new URL(href)
  } catch {
    return '/'
  }
  const tool = TOOL_PATH.exec(u.pathname)
  if (tool) return `/t/${tool[1]}`
  const h = u.hash
  if (h.startsWith('#/r/')) return '/room'
  if (h.startsWith('#/v/')) return '/read'
  if (h.startsWith('#/join/') || h.startsWith('#/stage/')) return '/live'
  if (h.startsWith('#/pair')) return '/pair'
  return '/'
}
