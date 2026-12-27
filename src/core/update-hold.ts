// Work a reload would destroy that nothing on the page shows: a dictation being recorded,
// a file still moving in a hidden tab. A deployed update reloads the tab once it is idle
// (main.ts), and holds off while any probe registered here reports work in progress.

const probes = new Set<() => boolean>()

/** Hold an update's reload for as long as `busy` says so. Returns the unregister. */
export function holdUpdateWhile(busy: () => boolean): () => void {
  probes.add(busy)
  return () => void probes.delete(busy)
}

/** A media element on a live track: local or remote media in a call or a share. */
export function liveMedia(): boolean {
  return [...document.querySelectorAll<HTMLMediaElement>('video, audio')].some(
    (m) => m.srcObject instanceof MediaStream && m.srcObject.getTracks().some((t) => t.readyState === 'live'),
  )
}

/** Nothing was done in the page yet, and it was opened moments ago. */
const OPENING_MS = 30_000
const justOpened = (): boolean => performance.now() < OPENING_MS && navigator.userActivation?.hasBeenActive === false

/**
 * Whether a reload now would lose nothing. Read off the DOM, since the state lives inside the
 * console: live media, an armed close guard, or (in a visible tab) a peer that messages reach
 * holds it, as does any probe registered here. A hidden tab reloads even with peers, since
 * they rejoin on their own, and so does one just opened: whoever opens an old build in a room with
 * people in it would stay on it until everybody left.
 */
export function idleForReload(): boolean {
  if (updateHeld() || liveMedia() || document.documentElement.dataset.closeGuard === 'on') return false
  return document.visibilityState === 'hidden' || justOpened() || !document.querySelector('.peer .dot.ok')
}

export function updateHeld(): boolean {
  for (const busy of probes) {
    try {
      if (busy()) return true
    } catch {
      // a probe that throws holds nothing
    }
  }
  return false
}
