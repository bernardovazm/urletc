// Emotes in the messages of a room and of private ones, and the list that a colon opens in the message
// box. Settings turn both off, with the ones added to Twitch's chat.

import { getItem } from '../core/store'
import { t } from '../core/i18n'
import { picture, sourceOf } from '../tools/emote-pictures'
import { linked } from './links'
import { el } from './ui'

type Names = typeof import('./emote-names')
let on: boolean | null = null
let names: Names | null = null
const loaded = Promise.all([getItem<boolean>('chat-emotes').catch(() => null), import('./emote-names')]).then(
  ([said, mod]) => {
    on ??= said ?? true
    names = mod
  },
  () => {}, // text it stays
)

/** Turns the emotes named in `bubble`, which has the text of a message, to pictures. `change` is what
 *  a change of its height goes through. */
export async function drawEmotes(bubble: HTMLElement, change: (draw: () => void) => void): Promise<void> {
  if (!names) await loaded
  if (!on || !names) return
  const parts = names.withEmotes(bubble.textContent ?? '')
  if (parts) change(() => bubble.replaceChildren(...parts))
}
window.addEventListener('wt:chat-emotes', (e) => {
  on = !!(e as CustomEvent).detail
  for (const b of document.querySelectorAll<HTMLElement>('.bubble:not(.ai-body)')) {
    if (on) void drawEmotes(b, (draw) => draw())
    else if (b.querySelector('.emote')) b.replaceChildren(...linked(b.textContent ?? ''))
  }
})

const SHOWN = 8
/** The list over message box `ta`, as wide as `box`, while a colon and the start of a name are before the
 *  cursor. `key` says whether it took a key. */
export function emoteList(ta: HTMLTextAreaElement, box: () => DOMRect, isOff: () => boolean): { typed(): void; key(e: KeyboardEvent): boolean; close(): void } {
  let list: HTMLElement | null = null
  let at = 0
  const start = () => /(?:^|\s):([\p{L}\d]{2,})$/u.exec(ta.selectionStart === ta.selectionEnd ? ta.value.slice(0, ta.selectionStart) : '')?.[1]
  const close = () => {
    list?.remove()
    list = null
    for (const x of ['aria-controls', 'aria-activedescendant']) ta.removeAttribute(x)
  }
  const mark = (to: number) => {
    const all = [...(list?.children ?? [])]
    at = (to + all.length) % all.length
    all.forEach((x, i) => x.setAttribute('aria-selected', String(i === at)))
    ta.setAttribute('aria-activedescendant', all[at].id)
  }
  const take = (name: string) => {
    const typed = start()
    close()
    if (!typed || !names) return
    ta.setRangeText(`${names.written(name)} `, ta.selectionStart - typed.length - 1, ta.selectionStart, 'end')
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    ta.focus()
  }
  const typed = () => {
    const begun = isOff() || !on ? undefined : start()
    const found = (begun && names?.named(begun, SHOWN)) || []
    close()
    if (!found.length) return
    list = el(
      'div',
      { class: 'menu emote-list', id: 'emote-list', role: 'listbox', 'aria-label': t('Emotes') },
      found.map((x, i) => {
        const row = el('div', { role: 'option', id: `emote-${i}`, 'data-name': x.name }, [picture(x.name, sourceOf(x), { alt: '' }), x.name])
        // Pressed, not clicked: the box keeps the cursor.
        row.addEventListener('pointerdown', (e) => (e.preventDefault(), take(x.name)))
        return row
      }),
    )
    const r = box()
    Object.assign(list.style, { left: `${r.left}px`, width: `${Math.min(r.width, 320)}px`, bottom: `${innerHeight - r.top + 6}px`, maxHeight: `${r.top - 14}px` })
    document.body.append(list)
    ta.setAttribute('aria-controls', list.id)
    mark(0)
  }
  ta.addEventListener('blur', close)
  window.addEventListener('resize', close)
  return {
    typed,
    close,
    key(e) {
      if (!list || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return false
      const row = list.children[at] as HTMLElement
      if (e.key === 'ArrowDown') mark(at + 1)
      else if (e.key === 'ArrowUp') mark(at - 1)
      else if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) take(row.dataset.name!)
      else if (e.key === 'Escape') close()
      else return false
      e.preventDefault()
      e.stopPropagation()
      return true
    },
  }
}
