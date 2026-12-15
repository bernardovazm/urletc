// Interface icons. Each one is a Lucide icon node (the `lucide` package, ISC): a list of
// [tag, attributes] pairs on a 24-unit grid, drawn here into an inline <svg> with
// createElementNS, so no markup is parsed and the "no innerHTML" rule of ui.ts holds.
//
// No style attribute is written, because style-src 'self' refuses one: size and alignment
// come from the .ico rules in tokens.css, and colour from currentColor, so an icon takes
// its control's colour in every state. Icons are imported by name from 'lucide', whose
// package is free of side effects, so only the icons named anywhere in src are bundled.

import type { IconNode } from 'lucide'

export type { IconNode }

const SVG_NS = 'http://www.w3.org/2000/svg'

// One stroke for the whole set, on the 24-unit grid: 1px at 16px and 1.25px at 20px, the
// weight of the regular (400) text the icons sit beside.
const ROOT: Record<string, string> = {
  viewBox: '0 0 24 24',
  // Fallback size for a page whose stylesheet failed; .ico sets the real one.
  width: '16',
  height: '16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.5',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
}

/**
 * An <svg> drawing `node`. Always decorative (aria-hidden): the text beside it, or the
 * aria-label of an icon-only control, carries the name. `cls` adds classes after `ico`:
 * a size step (`md`, `lg`, `xl`) or a state (`filled`).
 */
export function icon(node: IconNode, cls = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  for (const [k, v] of Object.entries(ROOT)) svg.setAttribute(k, v)
  svg.setAttribute('class', cls ? `ico ${cls}` : 'ico')
  for (const [tag, attrs] of node) {
    const part = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined) part.setAttribute(k, String(v))
    svg.append(part)
  }
  return svg
}

/** An icon that stands for a word in running text, such as the button a sentence tells you
 *  to press: announced as `label` (role img) instead of being skipped. */
export function namedIcon(node: IconNode, label: string, cls = ''): SVGSVGElement {
  const svg = icon(node, cls)
  svg.removeAttribute('aria-hidden')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', label)
  return svg
}
