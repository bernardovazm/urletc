import { t } from '../core/i18n'
import { el } from '../shell/ui'
import type { ToolModule } from '../shell/registry'

// The AI chat answers in the feed (src/shell/ai/chat.ts): launching this id turns it on over the
// message box instead of opening a card (console.ts, launchTool). This card is what a page
// without the console would show.
const tool: ToolModule = {
  activate(container: HTMLElement) {
    container.append(el('p', { class: 'muted', text: t('The AI chat is asked from the message box.') }))
  },
  context: () => null,
}

export default tool
