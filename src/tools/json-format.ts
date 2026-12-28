import { t } from '../core/i18n'
import type { ToolContext, ToolModule } from '../shell/registry'
import { textOf } from '../shell/codes'
import { button, copyButton, el, toast } from '../shell/ui'
import { JsonPrecisionError, parseJson } from './json-lossless'

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const input = el('textarea', { placeholder: t('Paste JSON') }) as HTMLTextAreaElement
    const out = el('pre', { class: 'muted', text: t('output') })

    const run = (indent: number) => {
      try {
        const parsed = parseJson(input.value)
        out.classList.remove('muted')
        out.textContent = JSON.stringify(parsed, null, indent)
      } catch (e) {
        out.classList.remove('muted')
        // JsonPrecisionError has the one cause (json-lossless.ts), so its sentence is worded here
        // whole; a parse error's message comes from the engine and is shown as it is.
        out.textContent =
          e instanceof JsonPrecisionError
            ? t('Not reformatted: it holds an integer above 2^53, which this browser cannot keep exact')
            : t('Invalid JSON: {message}', { message: (e as Error).message })
      }
    }

    const paste = async () => {
      try {
        input.value = await ctx.clipboard.readText()
      } catch {
        toast(t('Clipboard read blocked'))
      }
    }

    container.append(
      input,
      el('div', { class: 'row' }, [
        button(t('Format'), () => run(2), 'primary'),
        button(t('Minify'), () => run(0)),
        button(t('Paste from clipboard'), paste),
        copyButton(() => textOf(out), ctx.clipboard.write),
      ]),
      out,
    )
  },
}

export default tool
