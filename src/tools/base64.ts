import { t } from '../core/i18n'
import type { ToolContext, ToolModule } from '../shell/registry'
import { textOf } from '../shell/codes'
import { button, copyButton, el } from '../shell/ui'

// UTF-8 safe Base64 via TextEncoder/TextDecoder (btoa/atob are latin1-only).
function encodeUtf8(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

function decodeUtf8(b64: string): string {
  const bin = atob(b64.trim())
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    const input = el('textarea', { placeholder: t('Text or Base64') }) as HTMLTextAreaElement
    const out = el('pre', { text: '' })

    const enc = () => {
      try {
        out.textContent = encodeUtf8(input.value)
      } catch (e) {
        out.textContent = t('Error: {message}', { message: (e as Error).message })
      }
    }
    const dec = () => {
      try {
        out.textContent = decodeUtf8(input.value)
      } catch {
        out.textContent = t('Invalid Base64')
      }
    }

    container.append(input, el('div', { class: 'row' }, [button(t('Encode'), enc, 'primary'), button(t('Decode'), dec), copyButton(() => textOf(out), ctx.clipboard.write)]), out)
  },
}

export default tool
