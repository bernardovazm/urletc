import { t } from '../core/i18n'
import type { ToolContext, ToolModule } from '../shell/registry'
import { getItem } from '../core/store'
import { mountShellList, type ShellAgent } from '../term/shells'
import { el } from '../shell/ui'

// The computers in the room this device is in (ARCHITECTURE 5.8): urletc on each sits in the
// shell room of the room's code and is listed from its signed hello (src/term/shells.ts).
// Open gives that computer's terminal inside this card, one per computer, beside the chat and
// the people panel; the icon next to it opens it in a tab of its own (#/shell, src/term/view.ts)
// instead. List and terminals share the page's join of the shell room. The card follows the
// console's room ('room' permission): a change of room or the card going away ends its
// terminals as closing their tabs would, and leaves the shell room.

const noRoom = () => t('Join a room first. Computers running urletc in it show here.')
const roomsOff = () => t('Rooms are off on this device. Turn them on in Connect and join a room to see its computers.')

const cards = new WeakMap<HTMLElement, () => void>()

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const body = el('div', { class: 'stack' })
    const terms = el('div', { class: 'stack shell-terms' })
    container.append(body, terms)
    let stop: (() => Promise<void>) | null = null
    let seq = 0
    // Open terminals by code and agent id: a second Open of one computer goes to its terminal,
    // since the agent keeps one shell per device and this page is one device.
    const open = new Map<string, { panel: HTMLElement; close: () => void }>()
    const closeAll = () => {
      for (const x of open.values()) {
        x.close()
        x.panel.remove()
      }
      open.clear()
    }
    const openHere = async (code: string, a: ShellAgent) => {
      const key = `${code}/${a.id}`
      const have = open.get(key)
      if (have) {
        have.panel.scrollIntoView({ block: 'nearest' })
        have.panel.querySelector('textarea')?.focus()
        return
      }
      // A terminal's screen reaches the AI chat only through its Terminal screens switch.
      const panel = el('div', { class: 'term-embed', 'data-ai': 'omit' })
      const entry = { panel, close: () => {} }
      open.set(key, entry)
      terms.append(panel)
      const { openTerminal } = await import('../term/view')
      if (open.get(key) !== entry) return
      entry.close = openTerminal(panel, { code, id: a.id, name: a.name }, () => {
        if (open.get(key) === entry) open.delete(key)
        panel.remove()
      })
      panel.scrollIntoView({ block: 'nearest' })
    }
    const show = async (code: string | null) => {
      const mine = ++seq
      closeAll()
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
        open: (a) => void openHere(code, a),
        openTab: (a) => window.open(`/#/shell/${code}/${a.id}`, '_blank', 'noopener'),
        write: ctx.clipboard.write,
        inConsole: true,
      })
    }
    void show(ctx.room.code())
    const unsubscribe = ctx.room.subscribe((code) => void show(code))
    cards.set(container, () => {
      seq++
      closeAll()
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
