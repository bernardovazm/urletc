// A private call is the browser's, not the tab's: another tab of it can have the room's microphone
// open, or send the sound of this computer, and has to be quiet too (ARCHITECTURE 5.10). So is a
// screen others watch: what shows on it is every tab's. A lock is held for as long as either lasts and
// falls with the tab, so no tab waits for a word that never comes.

import type { Calm } from './call'

const NAME = 'urletc-call'
const SCREEN = 'urletc-screen'
const locks = 'locks' in navigator ? navigator.locks : null
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(NAME) : null
let mine = false

const isHeld = async (name: string): Promise<boolean> => !!(await locks?.query())?.held?.some((l) => l.name === name)
export const callElsewhere = async (): Promise<boolean> => !mine && (await isHeld(NAME))

/** The one call of this browser, or null while another tab has it. */
export async function claimCall(): Promise<(() => void) | null> {
  if (!locks) return () => {}
  return new Promise((given) => {
    void locks.request(NAME, { ifAvailable: true }, (lock) => {
      if (!lock) return given(null)
      mine = true
      return new Promise<void>((over) =>
        given(() => {
          mine = false
          over()
        }),
      )
    })
  })
}
/** The other tabs hear that the call is on. That it ended they know from the lock. */
export const tellTabs = (): void => channel?.postMessage(NAME)

/** `then` hears that a lock of that name is held in another tab, and that it is not any more. */
function follow(name: string, mode: LockMode, then: (on: boolean) => void): void {
  let waiting = false
  const on = () => {
    if (waiting || !locks) return
    waiting = true
    then(true)
    void locks.request(name, { mode }, () => {
      waiting = false
      then(false)
    })
  }
  channel?.addEventListener('message', (e) => e.data === name && on())
  void isHeld(name).then((yes) => yes && on())
}
/** `then` hears whether another tab of this browser is in a private call. */
export const onCallElsewhere = (then: (on: boolean) => void): void => follow(NAME, 'shared', then)
/** `then` hears whether another tab of this browser shares a screen. */
export const onScreenElsewhere = (then: (on: boolean) => void): void => follow(SCREEN, 'exclusive', then)

let unshare: (() => void) | null = null
/** Says to the other tabs whether this one shares a screen. */
export function holdScreen(on: boolean): void {
  if (!locks || on === !!unshare) return
  if (!on) {
    unshare?.()
    unshare = null
    return
  }
  const over = new Promise<void>((r) => (unshare = r))
  void locks.request(SCREEN, { mode: 'shared' }, () => {
    channel?.postMessage(SCREEN)
    return over
  })
}

/** What one tab has had enough of, the others have too. */
export const hush = (c: Calm): void => channel?.postMessage(c)
export const onHush = (then: (c: Calm) => void): void =>
  channel?.addEventListener('message', (e) => {
    const c = e.data as Partial<Calm> | string | null
    if (c && typeof c === 'object' && typeof c.key === 'string') then(c as Calm)
  })
