import { locale, t, tp } from '../core/i18n'
import type { ToolContext, ToolModule } from '../shell/registry'
import { textOf } from '../shell/codes'
import { button, copyButton, el, toast } from '../shell/ui'

export interface TextStats {
  chars: number
  charsNoSpaces: number
  words: number
  lines: number
  sentences: number
}

export function textStats(s: string): TextStats {
  return {
    chars: s.length,
    charsNoSpaces: s.replace(/\s/g, '').length,
    words: (s.match(/\S+/g) ?? []).length,
    lines: s ? s.split(/\r\n|\r|\n/).length : 0,
    sentences: (s.match(/[.!?]+(\s|$)/g) ?? []).length,
  }
}

// A word starts at its first letter or digit in any script. \w is ASCII-only and would
// capitalise "ótimo" from its first ASCII letter, giving "óTimo".
const titleCase = (s: string) => s.replace(/([\p{L}\p{N}_])(\S*)/gu, (_, first: string, rest: string) => first.toUpperCase() + rest.toLowerCase())

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const input = el('textarea', { placeholder: t('Paste or type text') }) as HTMLTextAreaElement
    const stats = el('div', { class: 'muted' })
    const out = el('pre', { text: '' })

    const showStats = () => {
      const s = textStats(input.value)
      stats.textContent = new Intl.ListFormat(locale(), { type: 'unit' }).format([
        tp(s.words, '{n} word', '{n} words'),
        t('{chars} ({n} without spaces)', { chars: tp(s.chars, '{n} char', '{n} chars'), n: s.charsNoSpaces }),
        tp(s.lines, '{n} line', '{n} lines'),
        tp(s.sentences, '{n} sentence', '{n} sentences'),
      ])
    }
    input.addEventListener('input', showStats)

    // A transform copies its own result, so a case change takes one click.
    const transform = (fn: (s: string) => string) => {
      const result = fn(input.value)
      out.textContent = result
      void ctx.clipboard
        .write(result)
        .then(() => toast(t('Transformed & copied')))
        .catch(() => toast(t('Transformed, but the copy was blocked')))
    }

    // NLP via compromise, lazy-loaded only when used (keeps the base bundle small).
    const nlp = async () => {
      out.textContent = t('Analyzing...')
      try {
        const { default: nlp } = await import('compromise')
        const doc = nlp(input.value)
        out.textContent = JSON.stringify(
          {
            people: doc.people().out('array'),
            places: doc.places().out('array'),
            organizations: doc.organizations().out('array'),
          },
          null,
          2,
        )
      } catch (e) {
        out.textContent = t('NLP failed: {message}', { message: (e as Error).message })
      }
    }

    container.append(
      input,
      stats,
      el('div', { class: 'row' }, [
        button(t('UPPER'), () => transform((s) => s.toUpperCase()), 'ghost', t('Uppercase + copy')),
        button(t('lower'), () => transform((s) => s.toLowerCase()), 'ghost', t('Lowercase + copy')),
        button(t('Title'), () => transform(titleCase), 'ghost', t('Title Case + copy')),
        button(
          t('Trim lines'),
          () =>
            transform((s) =>
              s
                .split('\n')
                .map((l) => l.trim())
                .join('\n'),
            ),
          'ghost',
          t('Trim each line + copy'),
        ),
        button(t('Entities'), () => void nlp(), 'ghost', t('Extract people, places and organizations')),
        copyButton(() => textOf(out), ctx.clipboard.write, t('Copy'), 'ghost'),
      ]),
      out,
    )
    showStats()
  },
}

export default tool
