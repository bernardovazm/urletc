// Interface text in English, Brazilian Portuguese and Spanish (ARCHITECTURE 2.1).
//
// English is the source language and its text is the key: t('Share screen') returns the
// catalog's translation of exactly that text, or the text itself, so a string not yet in a
// catalog still reads correctly and an English page loads no catalog at all. Variables are
// named in braces, t('Joined {code}.', { code }), so a translation can move them. Counted text
// goes through tp(), which picks the plural form by Intl.PluralRules (Portuguese treats 0 as
// singular, Spanish does not). tc() disambiguates one English text that two contexts translate
// differently.
//
// The language is chosen before the first screen renders (initI18n in main.ts) and does not
// change while the page runs: switching it in Settings reloads. So t() is called when text is
// rendered, never at module top level, where it would run before the catalog has loaded
// (scripts/i18n-check.mjs refuses that, and every non-literal key).
//
// The choice lives in localStorage rather than the encrypted store: the unlock prompt needs
// it before the store can be read.

export type Lang = 'en' | 'pt' | 'es'
export type Vars = Record<string, string | number>
export type Plural = { one: string; other: string; many?: string }
export type Catalog = Record<string, string | Plural>

/** The languages offered, each named in itself. */
export const LANGS: readonly { id: Lang; name: string }[] = [
  { id: 'en', name: 'English' },
  { id: 'pt', name: 'Português (Brasil)' },
  { id: 'es', name: 'Español' },
]

const CHOICE_KEY = 'urletc-lang'
const BCP47: Record<Lang, string> = { en: 'en', pt: 'pt-BR', es: 'es' }

let lang: Lang = 'en'
let catalog: Catalog = {}
let rules = new Intl.PluralRules('en')

const isLang = (v: unknown): v is Lang => v === 'en' || v === 'pt' || v === 'es'

/** 'auto' follows the browser's languages. */
export function chosenLang(): Lang | 'auto' {
  try {
    const v = localStorage.getItem(CHOICE_KEY)
    return isLang(v) ? v : 'auto'
  } catch {
    return 'auto'
  }
}

export function setChosenLang(v: Lang | 'auto'): void {
  try {
    if (v === 'auto') localStorage.removeItem(CHOICE_KEY)
    else localStorage.setItem(CHOICE_KEY, v)
  } catch {
    /* storage refused: the choice lasts until the reload it triggers, which is none */
  }
}

/** The first of the browser's languages this app has, by primary subtag; else English. */
export function detectLang(langs: readonly string[] = navigator.languages?.length ? navigator.languages : [navigator.language]): Lang {
  for (const l of langs) {
    const primary = String(l).toLowerCase().split('-')[0]
    if (isLang(primary)) return primary
  }
  return 'en'
}

/** Picks the language and loads its catalog. Run once, before anything renders. */
export async function initI18n(): Promise<void> {
  const choice = chosenLang()
  lang = choice === 'auto' ? detectLang() : choice
  // Before the catalog arrives: a browser that reads the page's language at load would otherwise
  // see index.html's English and offer to translate a page about to be in the reader's language.
  document.documentElement.lang = BCP47[lang]
  try {
    if (lang === 'pt') catalog = (await import('../locales/pt')).default
    else if (lang === 'es') catalog = (await import('../locales/es')).default
  } catch {
    // A catalog chunk that fails to load (offline after a deploy) leaves the page in English
    // rather than not booting.
    lang = 'en'
    catalog = {}
    document.documentElement.lang = BCP47.en
  }
  rules = new Intl.PluralRules(BCP47[lang])
}

export const currentLang = (): Lang => lang

/** The BCP 47 tag for Intl formatters (dates, numbers, lists). */
export const locale = (): string => BCP47[lang]

function fill(s: string, vars?: Vars): string {
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s
}

/** `text` in the page's language, with {name} variables filled. */
export function t(text: string, vars?: Vars): string {
  const tr = catalog[text]
  return fill(typeof tr === 'string' ? tr : text, vars)
}

/** `text` as `context` uses it, for an English text two places translate differently. */
export function tc(context: string, text: string, vars?: Vars): string {
  const tr = catalog[`${context}\u0004${text}`]
  return fill(typeof tr === 'string' ? tr : text, vars)
}

/** Counted text: `one` or `other` in English, the catalog's form for `count` otherwise. The
 *  count is also the variable {n}. The catalog keys the entry by `other`. */
export function tp(count: number, one: string, other: string, vars?: Vars): string {
  const v = { n: count, ...vars }
  const tr = catalog[other]
  if (tr && typeof tr === 'object') {
    const form = rules.select(count) as keyof Plural
    return fill(tr[form] ?? tr.other, v)
  }
  return fill(count === 1 ? one : other, v)
}
