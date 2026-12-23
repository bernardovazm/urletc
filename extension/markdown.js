// A chat reply's DOM as Markdown: fenced code with its language, inline code, bold, headings,
// lists, links and tables as rows. Read by site.js, which shares this file's scope.
const SKIP = 'button, svg, mat-icon, style, script, [aria-hidden="true"], [hidden], sup, sources-list, source-footnote'

function fence(block) {
  const editor = block.querySelector('.cm-content')
  const code = editor ?? block.querySelector('code') ?? block
  let lang = code.dataset.codeLanguage ?? /language-([\w+#-]+)/.exec(`${code.className} ${block.className}`)?.[1] ?? ''
  if (!lang) {
    // The header over the code holds the language's name, as "Bash" or "PowerShell".
    const own = block.cloneNode(true)
    own.querySelectorAll(`code, .cm-content, ${SKIP}`).forEach((n) => n.remove())
    if (code !== block) lang = own.textContent.trim().split(/\s+/)[0] ?? ''
  }
  // An editor view holds one element a line, which only innerText turns into line ends.
  const text = (editor ? editor.innerText : code.textContent).replace(/\n+$/, '')
  const ticks = text.includes('```') ? '````' : '```'
  return `\n\n${ticks}${lang.toLowerCase()}\n${text}\n${ticks}\n\n`
}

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
    out += `${'  '.repeat(depth)}${ordered ? `${i++}.` : '-'} ${body.trim().replace(/\n{2,}/g, '\n')}\n`
  }
  return out
}

function toMarkdown(n) {
  if (n.nodeType === Node.TEXT_NODE) return n.textContent.replace(/\s+/g, ' ')
  if (n.nodeType !== Node.ELEMENT_NODE) return ''
  const tag = n.tagName
  // A block whose header, with the language's name, sits beside the <pre>.
  const headed = tag === 'DIV' && [...n.children].some((c) => c.tagName === 'PRE')
  if (tag === 'CODE-BLOCK' || tag === 'PRE' || headed) return fence(n)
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

const replyText = (node) =>
  toMarkdown(node)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
