// The urletc on this very computer, for a page here that shares a whole screen (ARCHITECTURE 5.8):
// which computer of the room's Shells it is, so viewers can ask it for the mouse and keyboard, who
// has them, and whether it can send the sound of the share. The program tells it from the address the connection came from, and says so in its
// hello.

import { useShellRoom, watchShells, type ShellAgent } from './shells'

export interface Controlled {
  /** This computer's agent id, or '' when no urletc here takes control requests. */
  pc: string
  /** The same id while screen control is turned off there, or ''. */
  off: string
  /** The device that has the mouse and keyboard, as the program names it, or ''. */
  by: string
  /** What that device calls itself. */
  name: string
  /** The same id where it sends its sound without some programs (sound.ts), or ''. */
  sound: string
}
export const NOBODY: Controlled = { pc: '', off: '', by: '', name: '', sound: '' }

/** Reports it to `onChange` until `close`. */
export function watchControlled(code: string, relayOnly: boolean, onChange: (now: Controlled) => void): { stopControl(): void; close(): void } {
  const room = useShellRoom(code, relayOnly)
  const told = new WeakSet<ShellAgent>() // one entry per hello, which starts the program's side anew
  let mine: ShellAgent | null = null
  let now = NOBODY
  const set = (next: Controlled) => {
    if (next.pc === now.pc && next.off === now.off && next.by === now.by && next.name === now.name && next.sound === now.sound) return
    now = next
    onChange(now)
  }
  room.onNote = (data, peerId) => {
    const n = data as { t?: unknown; by?: unknown; name?: unknown } | null
    if (n?.t === 'control' && peerId === mine?.peerId) set({ ...now, by: String(n.by ?? '').slice(0, 16), name: String(n.name ?? '').slice(0, 40) })
  }
  const unwatch = watchShells(code, relayOnly, (list) => {
    // Two that say they are here: neither is named, since only one can be.
    const here = list.filter((a) => a.here && (a.control || a.controlOff || a.sound))
    mine = here.length === 1 ? here[0] : null
    const pc = mine?.control ? mine.id : ''
    set({ ...(pc && pc === now.pc ? now : NOBODY), pc, off: mine?.controlOff ? mine.id : '', sound: mine?.sound ? mine.id : '' })
    // Every computer hears that this page opens nothing there, so none gets a shell ready for it.
    for (const a of list) {
      if (a.control === undefined || told.has(a)) continue
      told.add(a)
      void room.sendTh({ t: 'watch' }, a.peerId).catch(() => {})
    }
  })
  return {
    stopControl() {
      if (mine) void room.sendTh({ t: 'stop-control' }, mine.peerId).catch(() => {})
    },
    close() {
      unwatch()
      room.release()
      now = NOBODY
    },
  }
}
