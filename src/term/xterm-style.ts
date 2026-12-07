// xterm 6 styles its rows through three <style> elements, whose text the production CSP
// refuses (style-src 'self', no 'unsafe-inline'): rows rendered invisible in a fallback font.
// The build renames those elements to this one (xtermCsp in vite.config.ts), which puts the
// same text in a constructed stylesheet adopted by the document. Constructed sheets are not
// inline styles, so the policy stays as strict as it is.

class XtermStyle extends HTMLElement {
  readonly sheet = new CSSStyleSheet()
  css = ''

  connectedCallback(): void {
    if (!document.adoptedStyleSheets.includes(this.sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, this.sheet]
  }

  disconnectedCallback(): void {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== this.sheet)
  }
}

// xterm assigns textContent. Node declares it as a property, which TypeScript will not let a
// subclass override with an accessor, so the accessor goes on the prototype here.
Object.defineProperty(XtermStyle.prototype, 'textContent', {
  configurable: true,
  get(this: XtermStyle) {
    return this.css
  },
  set(this: XtermStyle, v: string | null) {
    this.css = v ?? ''
    this.sheet.replaceSync(this.css)
  },
})

export const XTERM_STYLE_TAG = 'urletc-xterm-style'
if (!customElements.get(XTERM_STYLE_TAG)) customElements.define(XTERM_STYLE_TAG, XtermStyle)
