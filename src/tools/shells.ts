import { t } from '../core/i18n'
import type { ToolContext, ToolModule } from '../shell/registry'
import { getItem } from '../core/store'
import { mountShellList } from '../term/shells'
import { el } from '../shell/ui'

// The computers in the room this device is in (ARCHITECTURE 5.8): urletc on each sits in the
// shell room of the room's code and is listed from its signed hello (src/term/shells.ts).
// Open gives that computer's terminal in a tab of its own (#/shell, src/term/view.ts), so the
// console keeps running here. The card follows the console's room ('room' permission) and
// leaves the shell room when it closes or the device changes room.

const noRoom = () => t('Join a room first. Computers running urletc in it show here.')
const roomsOff = () => t('Rooms are off on this device. Turn them on in Connect and join a room to see its computers.')

const cards = new WeakMap<HTMLElement, () => void>()

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const body = el('div', { class: 'stack' })
    container.append(body)
    let stop: (() => Promise<void>) | null = null
    let seq = 0
    const show = async (code: string | null) => {
      const mine = ++seq
      void stop?.()
      stop = null
      // Rooms off and relay only are the device's settings, read as the console reads them.
      const off = (await getItem<boolean>('p2p-off')) ?? false
      const relayOnly = (await getItem<boolean>('relay-only')) ?? false
      if (mine !== seq) return
      if (!code || off) {
        body.replaceChildren(el('p', { class: 'muted', text: off ? roomsOff() : noRoom() }))
        return
      }
      const list = el('div', { class: 'stack' })
      body.replaceChildren(el('p', { class: 'shell-room', text: t('Computers in {code}', { code: code.toUpperCase() }) }), list)
      stop = mountShellList(list, code, relayOnly, {
        open: (a) => window.open(`/#/shell/${code}/${a.id}`, '_blank', 'noopener'),
        write: ctx.clipboard.write,
      })
    }
    void show(ctx.room.code())
    const unsubscribe = ctx.room.subscribe((code) => void show(code))
    cards.set(container, () => {
      seq++
      unsubscribe()
      void stop?.()
      stop = null
    })
  },
  deactivate(container: HTMLElement) {
    cards.get(container)?.()
    cards.delete(container)
  },
}

export default tool
