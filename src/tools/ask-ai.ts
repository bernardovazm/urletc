import { t } from '../core/i18n'
import { el } from '../shell/ui'
import type { ToolModule } from '../shell/registry'

// The AI chat has a card of its own (src/shell/ai/chat.ts), asked from the message box: launching
// this id turns it on instead of mounting this module (console.ts, launchTool). This is what a
// page without the console would show.
const tool: ToolModule = {
  activate(container: HTMLElement) {
    container.append(el('p', { class: 'muted', text: t('The AI chat is asked from the message box.') }))
  },
  context: () => null,
}

export default tool
