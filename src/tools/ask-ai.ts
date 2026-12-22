import { askPanel } from '../shell/ask-ai'
import type { ToolModule } from '../shell/registry'

// The Ask AI card: a question, or a text to ask about, handed to the chat assistant picked
// (src/shell/ask-ai.ts). Feed cards and persistent rooms open the same panel with their text.
const tool: ToolModule = {
  activate(container: HTMLElement) {
    container.append(askPanel(''))
  },
}

export default tool
