// Terminals open in this page (view.ts registers each once its shell is connected), for the
// AI chat: the screen's text when the person includes terminal screens, a way to type a
// command into it, and the computers a command from the page cannot reach meanwhile, since
// Trystero gives a page one connection per computer and the terminal holds it. No xterm here.

export interface OpenScreen {
  code: string
  /** The agent id. */
  id: string
  name: string
  /** The last lines of the screen and its scrollback, up to the cursor. */
  read(): string
  /** Types `text` into the shell, as keys would: false while it is not connected. */
  type(text: string): boolean
}

export const openScreens = new Set<OpenScreen>()

export const screenOf = (code: string, id: string): OpenScreen | undefined => [...openScreens].find((s) => s.code === code && s.id === id)
