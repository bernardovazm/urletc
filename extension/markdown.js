// A chat reply's DOM as Markdown: fenced code with its language, inline code, bold, headings,
// lists, links and tables as rows. Read by site.js, which shares this file's scope.
const SKIP = 'button, svg, mat-icon, style, script, [aria-hidden="true"], [hidden], sup, sources-list, source-footnote'

// What a <div> around a code block never holds, and a reply with code in it does.
const PROSE = /^(?:P|UL|OL|H[1-6]|BLOCKQUOTE|TABLE|HR)$/

/** Whether a <div> is one code block: a <pre> with at most a header beside it, which names the
 *  language. A reply whose code sits directly in its body has text beside it. */
function headed(node) {
  const kids = [...node.children]
  if (kids.filter((c) => c.tagName === 'PRE').length !== 1 || kids.some((c) => PROSE.test(c.tagName))) return false
  return kids.every((c) => c.tagName === 'PRE' || c.textContent.trim().length <= 60)
}

function fence(block) {
  const editor = block.querySelector('.cm-content')
  const code = editor ?? block.querySelector('pre code') ?? block.querySelector('code') ?? block
  let lang = code.dataset.codeLanguage ?? /language-([\w+#-]+)/.exec(`${code.className} ${block.className}`)?.[1] ?? ''
  if (!lang) {
    // The header over the code holds the language's name, as "Bash" or "PowerShell".
    const own = block.cloneNode(true)
    own.querySelectorAll(`code, .cm-content, ${SKIP}`).forEach((n) => n.remove())
    if (code !== block) lang = own.textContent.trim().split(/\s+/)[0] ?? ''
  }
  // An editor view holds one element a line, which only innerText turns into line ends.
  const text = (editor ? editor.innerText : code.textContent).replace(/\n+$/, '')
  const ticks = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)))
  return `\n\n${ticks}${lang.toLowerCase()}\n${text}\n${ticks}\n\n`
}

/** Applies `tidy` to what is not in a fenced block, whose blank lines and spaces are code. */
const outsideCode = (text, tidy) =>
  text
    .split(/(^(`{3,})[^\n]*\n[\s\S]*?\n\2$)/m)
    .map((s, k) => [tidy(s), s, ''][k % 3])
    .join('')

function inline(node) {
  let out = ''
  for (const n of node.childNodes) out += toMarkdown(n)
  return out
}

function list(node, ordered, depth) {
  let i = Number(node.getAttribute('start') ?? 1)
  let out = ''
  for (const li of node.children) {
    if (li.tagName !== 'LI') continue
    let body = ''
    for (const n of li.childNodes) body += n.tagName === 'UL' || n.tagName === 'OL' ? `\n${list(n, n.tagName === 'OL', depth + 1)}` : toMarkdown(n)
    const text = outsideCode(body.trim(), (s) => s.replace(/\n{2,}/g, '\n'))
    out += `${'  '.repeat(depth)}${ordered ? `${i++}.` : '-'} ${text}\n`
  }
  return out
}

function toMarkdown(n) {
  if (n.nodeType === Node.TEXT_NODE) return n.textContent.replace(/\s+/g, ' ')
  if (n.nodeType !== Node.ELEMENT_NODE) return ''
  const tag = n.tagName
  if (tag === 'CODE-BLOCK' || tag === 'PRE' || (tag === 'DIV' && headed(n))) return fence(n)
  if (n.matches(SKIP)) return ''
  if (tag === 'BR') return '\n'
  if (tag === 'CODE') return `\`${n.textContent}\``
  if (tag === 'STRONG' || tag === 'B') return `**${inline(n).trim()}**`
  if (tag === 'A') return n.href && n.textContent.trim() ? `[${n.textContent.trim()}](${n.href})` : ''
  if (/^H[1-6]$/.test(tag)) return `\n\n${'#'.repeat(Number(tag[1]))} ${inline(n).trim()}\n\n`
  if (tag === 'UL' || tag === 'OL') return `\n\n${list(n, tag === 'OL', 0)}\n`
  if (tag === 'TR') return `${[...n.children].map((c) => inline(c).trim()).join(' | ')}\n`
  if (tag === 'P' || tag === 'BLOCKQUOTE') return `\n\n${inline(n).trim()}\n\n`
  return inline(n)
}

// The body itself is never one block, whatever it holds.
const replyText = (node) => outsideCode(inline(node), (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')).trim()
