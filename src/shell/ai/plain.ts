// What the AI chat sends with no instructions (`ai-plain`, ARCHITECTURE 4.6): the question first,
// as it was typed, and under it what is switched on, each part after a line that says what it is,
// in the page's language, the way a person would paste it.

import { t } from '../../core/i18n'
import type { Section } from './context'

/** `text` as a code block, whatever backticks it holds itself. */
const fence = (text: string): string => {
  const ticks = '`'.repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1)
  return `${ticks}\n${text}\n${ticks}`
}

const LEAD: Record<string, (a: Record<string, string>) => string> = {
  room: () => t('In the room with me:'),
  computers: () => t('Computers in the room:'),
  memory: () => t('To keep in mind, from earlier chats:'),
  clipboard: () => t('On my clipboard:'),
  clipboard_history: () => t('What I copied lately:'),
  terminal: (a) => t('On the terminal of {name}:', { name: a.computer }),
  message: (a) => (a.where === 'me' || !a.from ? t('I wrote:') : t('{name} wrote:', { name: a.from })),
  card: (a) => (a.title ? t('On my page, {title}:', { title: a.title }) : t('On my page:')),
}

/** A part of the page, or '' for one a person would not mention (the browser) and an empty one. */
export const plainPart = (s: Section): string => {
  const lead = LEAD[s.tag]?.(s.attrs ?? {})
  return lead && s.body.trim() ? `${lead}\n${s.body.trim()}` : ''
}

/** A file sent with a question; `text` is what was read in it, and `attached` its picture going along. */
export const plainFile = (f: { name: string; kind: 'image' | 'file' }, text: string, attached: boolean): string => {
  const { name } = f
  if (f.kind === 'file') return text ? `${t('The file {name}:', { name })}\n${fence(text)}` : t('There is also the file {name}, which could not be read.', { name })
  if (text) return `${t('The text in the picture {name}:', { name })}\n${text}`
  return attached ? t('The picture {name} is attached.', { name }) : t('There is also the picture {name}, with no text in it.', { name })
}

/** A command that was run. `why` is how it ended, when that was not on its own. */
export const plainResult = (r: { computer: string; command: string; output: string; exit?: number | null; why?: string }): string =>
  [
    `${t('I ran this on {name}:', { name: r.computer })}\n${fence(r.command)}`,
    r.output.trim() ? `${t('It printed:')}\n${fence(r.output)}` : t('It printed nothing.'),
    ...(r.why ? [r.why] : r.exit ? [t('It ended with exit code {n}.', { n: r.exit })] : []),
  ].join('\n\n')
