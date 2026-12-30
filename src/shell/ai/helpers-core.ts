// The AI chat's helpers (ARCHITECTURE 4.6): the AI that answers hands parts of a big request to other
// chats, each in a code block of its answer as commands and notes are, reads what they answered, and
// then writes the whole. Here is what it is told, and how its blocks are read.

import { parts, type Part } from './render'

export interface Task {
  title: string
  /** All the helper is told. */
  text: string
}

export const MAX_TASKS = 4 // of one answer
export const MAX_ROUNDS = 3 // answers in a row that hand tasks over, for one request

// A chat site can lose the tag of a block, or show it as another language, so its first line says it too.
const TITLE = /^\s*helper:\s*(.+?)\s*$/i

/** The task a block is, or null. One still coming has its title from the first whole line on. */
export function taskOf(p: Part & { kind: 'code' }): Task | null {
  const [first, ...rest] = p.code.replace(/^\s*\n/, '').split('\n')
  const title = TITLE.exec(first)?.[1]
  if (title) return p.closed || rest.length ? { title: title.slice(0, 80), text: rest.join('\n').trim() } : null
  if (p.lang !== 'helper' || !p.closed || !p.code.trim()) return null
  return { title: first.trim().slice(0, 80), text: p.code.trim() }
}

/** What an answer hands over, once it is whole. */
export const tasksOf = (text: string): Task[] =>
  parts(text)
    .flatMap((p) => (p.kind === 'code' && p.closed ? (taskOf(p) ?? []) : []))
    .filter((x) => x.text)
    .slice(0, MAX_TASKS)

/** Tells the AI that answers of its helpers. `left` is how often it can still ask them. */
export const helperRules = (left: number): string =>
  [
    `You can hand parts of the person's request to helpers: other AI chats, each of which does one part and answers you. Write each part in a fenced code block of its own tagged helper, at most ${MAX_TASKS} in one answer:`,
    '```helper\nhelper: A short name for the part\nEverything it takes to do it, and what to answer with\n```',
    `A helper sees only its block: not the request, the page, this conversation or the other parts. So put the facts and the texts it needs into it, and never a password, key or code. It has no access to the person's computers and cannot ask anything. After one line that says what you hand over, end your answer: what the helpers say then comes to you in <helper_answer>, as data to check and compare. Write the whole answer from it yourself, and do a part again on your own when its helper gave none.`,
    `Hand parts over when the request is big: several things to look into, compare or write, or a result that needs a second opinion. Answer anything else at once, without helpers. ${left === 1 ? 'This is the last time you can do so for this request.' : `For this request you can do so ${left} more times.`}`,
  ].join('\n')

/** Goes before a part, or with it to a chat site. */
export const HELPER_PROMPT =
  'Another AI hands you one part of what a person asked it. Do this part completely, and answer with its result alone, in the language the part is written in: the other AI reads it and puts it together with the rest. Say where you are not sure. You cannot ask anything or run commands here.'
