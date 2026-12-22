import { t } from '../core/i18n'
import { el } from '../shell/ui'
import type { ToolModule } from '../shell/registry'

// The AI chat is a panel of the console (src/shell/ai/panel.ts): launching this id opens it
// there instead of a card (console.ts, launchTool). This card is what a page without the
// console would show.
const tool: ToolModule = {
  activate(container: HTMLElement) {
    container.append(el('p', { class: 'muted', text: t('The AI chat opens in its own panel, beside the feed.') }))
  },
  context: () => null,
}

export default tool
