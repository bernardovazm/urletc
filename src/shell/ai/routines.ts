// The window of the routines (ARCHITECTURE 4.6): what is asked by itself and when, and a form to
// add one.

import { Pencil, Play, Trash2, X } from 'lucide'
import { locale, t } from '../../core/i18n'
import { icon } from '../icons'
import { button, el, openModal, toast } from '../ui'
import { editRoutines, MAX_ROUTINES, nextTime, readRoutines, type Every, type Routine } from './routines-core'
import { firstWords } from './render'

export interface RoutinesHost {
  /** The open room, '' for none. */
  place(): string
  /** The computer picked for commands. */
  computer(): Routine['computer']
  /** What stands in the message box: a routine often begins as a question typed there. It is taken
   *  out of it with `take`. */
  draft(take?: boolean): string
  run(r: Routine): void
  /** What becomes of the commands in an answer. */
  commands(): string
}

const EVERY: Array<[Every, () => string]> = [
  ['hour', () => t('Every hour')],
  ['day', () => t('Every day')],
  ['weekdays', () => t('Monday to Friday')],
  ['week', () => t('Every week')],
  ['press', () => t('When I press Run')],
]
// 2023-01-01 was a Sunday.
const dayName = (day: number) => new Intl.DateTimeFormat(locale(), { weekday: 'long' }).format(new Date(2023, 0, 1 + day))

/** When it is asked, in a few words. */
export function whenText(r: Routine): string {
  if (!r.on && r.every !== 'press') return t('Off')
  const next = nextTime(r)
  const name = EVERY.find(([id]) => id === r.every)?.[1]() ?? ''
  if (next === null) return name
  const time = new Intl.DateTimeFormat(locale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(next)
  return t('{when}, next {time}', { when: name, time })
}

export async function openRoutines(h: RoutinesHost): Promise<void> {
  const m = openModal(t('Routines'), { cls: 'modal stack ai-routines' })
  const list = el('div', { class: 'stack ai-routine-list' })
  const text = el('textarea', {
    class: 'full',
    rows: '3',
    maxlength: '4000',
    placeholder: t('How full are the disks of this computer? Say so only if one is over 90%.'),
  }) as HTMLTextAreaElement
  const every = el(
    'select',
    {},
    EVERY.map(([value, name]) => el('option', { value, text: name() })),
  ) as HTMLSelectElement
  const day = el(
    'select',
    { 'aria-label': t('Day') },
    [1, 2, 3, 4, 5, 6, 0].map((d) => el('option', { value: String(d), text: dayName(d) })),
  ) as HTMLSelectElement
  const at = el('input', { type: 'time', required: '', 'aria-label': t('Time') }) as HTMLInputElement
  const share = el('input', { type: 'checkbox', class: 'ai-routine-share' }) as HTMLInputElement
  const save = button('', () => void keep(), 'primary')
  const cancel = button(t('Cancel'), () => fill(null), 'ghost')
  /** The one being changed, or null for a new one. */
  let open: Routine | null = null

  const syncForm = () => {
    day.classList.toggle('hidden', every.value !== 'week')
    at.classList.toggle('hidden', every.value === 'hour' || every.value === 'press')
  }
  every.addEventListener('change', syncForm)
  const fill = (r: Routine | null) => {
    open = r
    text.value = r?.text ?? ''
    every.value = r?.every ?? 'day'
    day.value = String(r?.day ?? 1)
    at.value = r?.at ?? '09:00'
    share.checked = r?.share ?? false
    save.textContent = r ? t('Save') : t('Add routine')
    cancel.classList.toggle('hidden', !r)
    syncForm()
  }
  const keep = async () => {
    const asks = text.value.trim()
    if (!asks) return text.focus()
    if (!at.value) {
      if (!at.classList.contains('hidden')) return at.focus()
      at.value = '09:00'
    }
    const was = open
    const r: Routine = {
      id: was?.id ?? crypto.randomUUID(),
      text: asks,
      every: every.value as Every,
      at: at.value,
      day: Number(day.value),
      on: true,
      share: share.checked,
      place: h.place(),
      computer: h.computer(),
      since: Date.now(),
    }
    const kept = await editRoutines((all) => {
      const i = all.findIndex((x) => x.id === r.id)
      // Changed from anywhere, it stays in its room, with its computer, and off if it was.
      if (i >= 0) all[i] = { ...r, on: all[i].on, place: all[i].place, computer: all[i].computer }
      else if (all.length >= MAX_ROUTINES) return false
      else all.push(r)
      return true
    })
    if (!kept) return toast(t('There is room for {n} routines. Remove one first.', { n: MAX_ROUTINES }))
    if (h.draft().trim() === asks) h.draft(true)
    fill(null)
    await render()
  }

  const row = (r: Routine): HTMLElement => {
    const here = r.place === h.place()
    const name = firstWords(r.text)
    const on = el('input', { type: 'checkbox', 'aria-label': t('On: {name}', { name }), title: t('Asked by itself at its times') }) as HTMLInputElement
    on.checked = r.on
    on.addEventListener('change', async () => {
      const v = on.checked
      await editRoutines((all) => {
        const x = all.find((y) => y.id === r.id)
        if (x) Object.assign(x, { on: v, since: Date.now() })
      })
      await render()
      list.querySelector<HTMLElement>(`[data-id="${r.id}"] input`)?.focus()
    })
    const run = button(
      icon(Play),
      () => {
        m.close()
        h.run(r)
      },
      'icon sm ai-routine-run',
      t('Run now'),
    ) as HTMLButtonElement
    run.disabled = !here
    const drop = button(
      icon(Trash2),
      async () => {
        if (!confirm(t('Remove this routine?'))) return
        await editRoutines((all) => void all.splice(0, all.length, ...all.filter((x) => x.id !== r.id)))
        if (open?.id === r.id) fill(null)
        await render()
        text.focus()
      },
      'icon sm',
      t('Remove'),
    )
    const change = button(
      icon(Pencil),
      () => {
        fill(r)
        text.focus()
      },
      'icon sm',
      t('Change'),
    )
    return el('div', { class: 'row tight ai-routine', 'data-id': r.id }, [
      ...(r.every === 'press' ? [] : [on]),
      el('div', { class: 'stack tight' }, [
        el('span', { class: 'ai-first', text: name, title: r.text }),
        el('span', { class: 'muted small', text: here ? whenText(r) : `${whenText(r)} · ${t('in another room')}` }),
      ]),
      el('span', { class: 'spacer' }),
      run,
      change,
      drop,
    ])
  }
  const render = async () => {
    const all = await readRoutines()
    list.replaceChildren(...all.map(row))
    list.classList.toggle('hidden', !all.length)
  }

  m.box.append(
    el('div', { class: 'row modal-head' }, [el('h3', { text: t('Routines') }), el('span', { class: 'spacer' }), button(icon(X), m.close, 'icon sm', t('Close'))]),
    list,
    el('label', { class: 'stack tight' }, [el('span', { text: t('What to ask') }), text]),
    el('div', { class: 'row tight ai-routine-when' }, [el('label', { class: 'row tight' }, [el('span', { text: t('When') }), every]), day, at]),
    el('label', { class: 'row tight' }, [share, el('span', { text: t('Send it and its answers to everyone connected') })]),
    el('div', { class: 'row tight' }, [save, cancel]),
    el('p', {
      class: 'muted small',
      text: t('A routine is asked while urletc is open in this browser, in the room it was made in. One missed meanwhile is asked once when the room is open again.'),
    }),
    el('p', { class: 'muted small', text: h.commands() }),
  )
  fill(null)
  text.value = h.draft().trim()
  await render()
  text.focus()
}
