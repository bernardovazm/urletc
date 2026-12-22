// Opening an on-screen keyboard leaves the layout viewport alone and shrinks the visual one
// (Android Chrome since 108, iOS Safari), so a fixed-height page cannot scroll its field into
// view: whatever sits at the bottom ends up underneath the keyboard. The occluded height is
// published as --kb-inset on the root for the sheet to inset by. visualViewport is the signal;
// window.innerHeight moves on some browsers and not others. Where visualViewport is absent
// this is a no-op and the layout is unchanged.

/** Keeps --kb-inset current until the page is hidden; returns the teardown. */
export function trackKeyboardInset(): () => void {
  const vviewport = window.visualViewport
  if (!vviewport) return () => {}
  const root = document.documentElement
  let written = -1
  const apply = () => {
    // Pinch zoom shrinks the visual viewport as well, and insetting for that would shrink the
    // page underneath the zoom, so only an unzoomed viewport is occlusion.
    const occluded = vviewport.scale > 1.01 ? 0 : Math.max(0, Math.round(window.innerHeight - vviewport.height - vviewport.offsetTop))
    if (occluded === written) return // resize and scroll both fire per frame while a keyboard animates
    written = occluded
    // Per-property CSSOM, never a style attribute: `style-src 'self'` blocks the attribute and
    // permits this.
    root.style.setProperty('--kb-inset', `${occluded}px`)
  }
  vviewport.addEventListener('resize', apply)
  vviewport.addEventListener('scroll', apply)
  apply()
  const stop = () => {
    vviewport.removeEventListener('resize', apply)
    vviewport.removeEventListener('scroll', apply)
    root.style.removeProperty('--kb-inset')
  }
  // A page mounts once for its life, so unload is the teardown: a bfcache restore re-runs the
  // mount and would otherwise stack a second pair of listeners.
  window.addEventListener('pagehide', stop, { once: true })
  return stop
}
