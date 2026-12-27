// The window of a room's memory (ARCHITECTURE 4.6, Memory): what the AI chat keeps for the chats
// after this one, to read, add to and take out of.

import { Trash2, X } from 'lucide'
import { locale, t } from '../../core/i18n'
import { icon } from '../icons'
import { button, el, openModal, toast } from '../ui'
import { change, editNotes, MAX_NOTE, readNotes, type Note } from './memory-core'

export interface MemoryHost {
  /** The open room, '' for none. */
  place(): string
  on(): boolean
  setOn(on: boolean): void
  /** The person changed the notes: there are `n` now. */
  changed(n: number): void
  /** Whether a text holds a password, a key or a room code. */
  secret(text: string): boolean
  closed?(): void
}

export async function openMemory(h: MemoryHost): Promise<void> {
  const place = h.place()
  const name = place ? t('Memory of this room') : t('Memory')
  const m = openModal(name, { cls: 'modal stack ai-memory', onClose: h.closed })
  const list = el('div', { class: 'stack ai-notes' })
  const field = el('input', {
    class: 'full',
    maxlength: String(MAX_NOTE),
    placeholder: t('Backups go to drive D at 3 am'),
    'aria-label': t('Something the next chats should know'),
  }) as HTMLInputElement
  const on = el('input', { type: 'checkbox', class: 'ai-memory-on' }) as HTMLInputElement
  on.checked = h.on()
  on.addEventListener('change', () => h.setOn(on.checked))
  const all = button(
    t('Forget all'),
    async () => {
      if (!confirm(t('Forget everything here?'))) return
      await editNotes(place, (x) => void x.notes.splice(0))
      await changed()
      field.focus()
    },
    'ghost small ai-forget-all',
  )

  const row = (x: Note): HTMLElement =>
    el('div', { class: 'row tight ai-note' }, [
      el('span', { text: x.text, title: new Date(x.ts).toLocaleString(locale()) }),
      el('span', { class: 'spacer' }),
      button(
        icon(Trash2),
        async () => {
          await editNotes(place, (y) => void y.notes.splice(0, y.notes.length, ...y.notes.filter((z) => z.n !== x.n)))
          await changed()
          field.focus()
        },
        'icon sm',
        t('Forget'),
      ),
    ])
  const render = async (): Promise<number> => {
    const notes = await readNotes(place)
    list.replaceChildren(...(notes.length ? notes.map(row) : [el('p', { class: 'muted small', text: t('Nothing yet.') })]))
    all.classList.toggle('hidden', notes.length < 2)
    return notes.length
  }
  const changed = async () => h.changed(await render())
  const add = async (e: Event) => {
    e.preventDefault()
    const text = field.value.trim()
    if (!text) return field.focus()
    if (h.secret(text)) return toast(t('Every AI asked here would read it: passwords and codes are not kept.'))
    const { kept } = await editNotes(place, (x) => change(x, [{ text }], '', Date.now()))
    if (!kept.length) toast(t('That is there already.'))
    field.value = ''
    await changed()
    field.focus()
  }
  const form = el('form', { class: 'row tight' }, [field, el('button', { type: 'submit', class: 'primary', text: t('Add') })])
  form.addEventListener('submit', (e) => void add(e))

  m.box.append(
    el('div', { class: 'row modal-head' }, [el('h3', { text: name }), el('span', { class: 'spacer' }), button(icon(X), m.close, 'icon sm', t('Close'))]),
    el('p', {
      class: 'muted small',
      text: t('A new chat starts with these, whichever AI answers. The AI adds what the next chats need and corrects what changed. They stay in this browser.'),
    }),
    list,
    form,
    el('div', { class: 'row tight' }, [el('label', { class: 'row tight' }, [on, el('span', { text: t('Let the AI use and add to it') })]), el('span', { class: 'spacer' }), all]),
  )
  await render()
  field.focus()
}
