// What dictated words become in the text: spoken punctuation ("vírgula", "new line") as the
// mark itself, and each piece spaced and capitalised against the text before the caret, as
// speechnotes does. Pure functions, no DOM.

type Rule = [string, string]

// Longest phrase first within each language, so "ponto e vírgula" wins over "ponto".
const RULES: Record<string, Rule[]> = {
  pt: [
    ['ponto de interrogação', '?'],
    ['ponto de exclamação', '!'],
    ['ponto e vírgula', ';'],
    ['novo parágrafo', '\n\n'],
    ['abre parênteses', '('],
    ['fecha parênteses', ')'],
    ['abre parêntese', '('],
    ['fecha parêntese', ')'],
    ['ponto final', '.'],
    ['dois pontos', ':'],
    ['interrogação', '?'],
    ['exclamação', '!'],
    ['nova linha', '\n'],
    ['parágrafo', '\n\n'],
    ['abre aspas', '“'],
    ['fecha aspas', '”'],
    ['reticências', '…'],
    ['travessão', '—'],
    ['vírgula', ','],
    ['hífen', '-'],
    ['ponto', '.'],
  ],
  en: [
    ['exclamation point', '!'],
    ['exclamation mark', '!'],
    ['open parenthesis', '('],
    ['close parenthesis', ')'],
    ['question mark', '?'],
    ['new paragraph', '\n\n'],
    ['open quote', '“'],
    ['close quote', '”'],
    ['semicolon', ';'],
    ['full stop', '.'],
    ['new line', '\n'],
    ['ellipsis', '…'],
    ['period', '.'],
    ['comma', ','],
    ['colon', ':'],
    ['hyphen', '-'],
    ['dash', '—'],
  ],
  es: [
    ['signo de interrogación', '?'],
    ['signo de exclamación', '!'],
    ['abrir paréntesis', '('],
    ['cerrar paréntesis', ')'],
    ['punto y seguido', '.'],
    ['punto y aparte', '\n\n'],
    ['nuevo párrafo', '\n\n'],
    ['abrir comillas', '“'],
    ['cerrar comillas', '”'],
    ['punto y coma', ';'],
    ['puntos suspensivos', '…'],
    ['nueva línea', '\n'],
    ['dos puntos', ':'],
    ['punto final', '.'],
    ['guion', '-'],
    ['coma', ','],
    ['punto', '.'],
  ],
}

/** The spoken commands of language `lang` (a BCP-47 tag or its first part), for a list. */
export const commandsFor = (lang: string): Rule[] => RULES[lang.slice(0, 2).toLowerCase()] ?? []

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `text` with its spoken punctuation replaced, then tidied: no space before a closing mark,
 *  one after it, none around a line break, and a capital after a sentence ends. */
export function applyCommands(text: string, lang: string): string {
  let out = text
  // Each mark is fenced by a private-use character while the spacing around it is fixed.
  for (const [said, mark] of commandsFor(lang)) out = out.replace(new RegExp(`(?<!\\p{L})${escape(said)}(?!\\p{L})`, 'giu'), `\uE000${mark}\uE000`)
  if (out === text) return text
  out = out
    .replace(/\s*\uE000([.,;:!?…)”])\uE000\s*/g, '$1 ')
    .replace(/\s*\uE000([(“])\uE000\s*/g, ' $1')
    .replace(/\s*\uE000(\n+)\uE000\s*/g, '$1')
    .replace(/\s*\uE000(-)\uE000\s*/g, '$1')
    .replace(/\s*\uE000(—)\uE000\s*/g, ' $1 ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +$/gm, '')
    .replace(/^ +/gm, '')
  return out.replace(/([.!?…]\s+|\n)(\p{Ll})/gu, (_m, lead: string, c: string) => lead + c.toLocaleUpperCase(lang))
}

/** `piece` as it goes in after `before`: a space when the two would run together, and a
 *  capital at the start of a sentence or a line. */
export function fit(before: string, piece: string, lang: string): string {
  let p = piece.replace(/^[ \t]+/, '')
  if (!p.trim() && !p.includes('\n')) return ''
  const start = !before.trim() || /[.!?…]["')\]]?\s*$/.test(before) || /\n\s*$/.test(before)
  if (start) p = p.replace(/^(["'([¿¡]*)(\p{Ll})/u, (_m, lead: string, c: string) => lead + c.toLocaleUpperCase(lang))
  const glue = before && !/[\s([“"'¿¡/-]$/.test(before) && !/^[.,;:!?…)\]"'”\n-]/.test(p)
  return glue ? ` ${p}` : p
}
