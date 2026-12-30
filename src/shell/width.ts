// The width of the column of messages, one of three, chosen in Settings. All that lines up with the column
// takes it from --maxw (tokens.css). In steps rather than dragged, so that it moves only when it is asked to
// and is the same again when it is set back.

import { getItem, removeItem, setItem } from '../core/store'

const KEY = 'feed-width'
export type Width = 'normal' | 'wide' | 'full'
const PX: Record<Width, number | null> = { normal: null, wide: 1100, full: 2400 }
let width: Width = 'normal'

/** A number is a width that was dragged, before there were steps. */
const widthOf = (stored: unknown): Width =>
  typeof stored === 'number' ? (stored > 1500 ? 'full' : stored > 930 ? 'wide' : 'normal') : stored === 'wide' || stored === 'full' ? stored : 'normal'

function show(): void {
  const { style } = document.documentElement
  if (PX[width] === null) style.removeProperty('--maxw')
  else style.setProperty('--maxw', `${PX[width]}px`)
}
export async function followWidth(): Promise<void> {
  width = widthOf(await getItem<unknown>(KEY).catch(() => undefined))
  show()
}
export const currentWidth = (): Width => width
export function chooseWidth(to: string): void {
  width = widthOf(to)
  show()
  void (width === 'normal' ? removeItem(KEY) : setItem(KEY, width)).catch(() => {})
}
