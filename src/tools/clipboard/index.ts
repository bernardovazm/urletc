import { Copy, Trash } from 'lucide'
import { detectItems, detectText, kindIcon, kindLabel, type Detected } from '../../core/clipboard'
import { toHex } from '../../core/crypto'
import { locale, t, tp } from '../../core/i18n'
import { OCR_MODE_EVENT, getOcrMode, setOcrMode, type OcrMode } from '../../core/prefs'
import { icon } from '../../shell/icons'
import type { ToolContext, ToolModule } from '../../shell/registry'
import { button, copyButton, el } from '../../shell/ui'
import {
  addToHistory,
  asPng,
  clearHistory,
  dataUrlBlob,
  historyImageUrl,
  historyOn,
  loadHistory,
  removeFromHistory,
  setHistoryOn,
  type HistoryEntry,
  type HistoryKind,
} from './history'

// The clipboard router (ARCHITECTURE section 4.1). On activation it tries a
// permission-gated read, which succeeds on Chromium once granted; it always registers a
// paste listener as the zero-prompt fallback, and offers a Scan clipboard button. Detected
// content is routed to type-appropriate actions. Focus re-scan defaults on and the choice
// persists in the tool's own storage namespace. URLs are never auto-fetched.

// Per-card listener cleanup, keyed by container. launchTool shares one cached module
// across open cards, so a module-level array would let one card's deactivate remove
// another card's document and window listeners, leaving it non-functional.
const cleanups = new WeakMap<HTMLElement, Array<() => void>>()

const WATCH_KEY = 'watch-on-focus'

/**
 * Detected clipboard content, only where clipboard-read is already granted.
 *
 * Every other outcome returns an empty array: no Permissions API or no 'clipboard-read'
 * descriptor (Safari), state 'prompt' or 'denied', a rejected read, an empty clipboard. It
 * never throws and never logs, so a caller may run it on load without firing a permission
 * prompt from nothing more than the page loading, and without an error card or a console
 * line. State 'prompt' counts as "no", because a prompt the user did not ask for is worse
 * than the missing feature.
 *
 * `read` is injected so a tool passes its permission-gated facade (ctx.clipboard.read)
 * and the console, which has no ToolContext, gets the navigator default.
 */
export async function readClipboardIfGranted(read: () => Promise<ClipboardItem[]> = () => navigator.clipboard.read()): Promise<Detected[]> {
  try {
    if (!navigator.clipboard?.read || !navigator.permissions?.query) return []
    // 'clipboard-read' is not in lib.dom's PermissionName union, hence the descriptor cast.
    const status = await navigator.permissions.query({ name: 'clipboard-read' } as unknown as PermissionDescriptor)
    if (status.state !== 'granted') return []
    return await detectItems(await read())
  } catch {
    return []
  }
}

const tool: ToolModule = {
  // The clipboard and its history reach the AI chat only through its own Clipboard switches,
  // which are off until turned on.
  context: () => null,
  async activate(container: HTMLElement, ctx: ToolContext) {
    const local: Array<() => void> = []
    cleanups.set(container, local)
    const status = el('div', { class: 'muted' })
    const results = el('div', { class: 'stack' })
    // Focus re-scan is a persisted preference, on by default, since routing whatever is
    // on the clipboard is what this card is for. It used to default off because the
    // unchecked box looked enabled: the document declared no `color-scheme`, so an OS set
    // to light painted the unchecked box as a solid white square on this near-black page.
    // tokens.css now pins the control scheme to the app theme, so the box reads true.
    // `typeof` rather than `??` keeps "never set" and "set to false" distinguishable, so
    // someone who turned this off is not opted back in by the changed default. A storage
    // read failure cannot prove there is no stored false, so it falls back to off, because
    // an unattended clipboard read needs a positive signal rather than a guess.
    const watch = el('input', { type: 'checkbox' }) as HTMLInputElement
    try {
      const stored = await ctx.storage.get<boolean>(WATCH_KEY)
      watch.checked = typeof stored === 'boolean' ? stored : true
    } catch {
      watch.checked = false
    }
    watch.addEventListener('change', () => {
      void ctx.storage.set(WATCH_KEY, watch.checked).catch(() => ctx.toast(t('Could not save that preference')))
    })

    // Auto-OCR is the same three-way choice Settings holds (read and copy / read / off),
    // repeated here because this card is what refocusing the tab opens, and 'copy' replaces
    // whatever was held with the text found in an image. All three are offered: a checkbox
    // that only switched the copy left no way to stop images being read from here.
    const ocrSel = el('select', { class: 'ocr-select', 'aria-label': t('Text in images (OCR)') }) as HTMLSelectElement
    ocrSel.append(
      el('option', { value: 'copy', text: t('Read it and copy it') }),
      el('option', { value: 'show', text: t('Read it, never copy') }),
      el('option', { value: 'off', text: t('Off: a Run OCR button instead') }),
    )
    ocrSel.value = await getOcrMode()
    ocrSel.addEventListener('change', () => {
      void setOcrMode(ocrSel.value as OcrMode).catch(() => ctx.toast(t('Could not save that preference')))
    })
    const onOcrMode = (e: Event) => {
      ocrSel.value = (e as CustomEvent<OcrMode>).detail
    }
    window.addEventListener(OCR_MODE_EVENT, onOcrMode)
    local.push(() => window.removeEventListener(OCR_MODE_EVENT, onOcrMode))

    // What is on screen, so a refocus with the same clipboard does not run OCR and the
    // whole render again for nothing. Images are told apart by content: two screenshots of
    // one size can share a byte count. A failed read clears it, so refocus retries.
    let shown = ''
    const signature = async (items: Detected[]) =>
      (
        await Promise.all(
          items.map(async (d) => (d.blob ? `${d.kind}:${toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', await d.blob.arrayBuffer())))}` : `${d.kind}:${d.text}`)),
        )
      ).join('\n')
    // ---------- history ----------
    const keep = el('input', { type: 'checkbox' }) as HTMLInputElement
    keep.checked = await historyOn().catch(() => false)
    keep.addEventListener('change', () => {
      void setHistoryOn(keep.checked).catch(() => ctx.toast(t('Could not save that preference')))
      paintHistory()
    })
    let entries = await loadHistory().catch(() => [] as HistoryEntry[])
    const histList = el('div', { class: 'stack clip-history' })
    const histCount = el('span', { class: 'muted small' })
    // Two presses, as a feed card's delete: one stray click would take the whole list.
    let clearArmed = false
    let clearTimer = 0
    const clearBtn = button(
      t('Clear all'),
      () => {
        if (!clearArmed) {
          clearArmed = true
          clearBtn.textContent = t('Press again to clear all')
          clearBtn.classList.add('armed')
          window.clearTimeout(clearTimer)
          clearTimer = window.setTimeout(disarmClear, 3000)
          return
        }
        disarmClear()
        void clearHistory().then(() => {
          entries = []
          paintHistory()
        })
      },
      'ghost small',
    )
    const disarmClear = () => {
      clearArmed = false
      window.clearTimeout(clearTimer)
      clearBtn.textContent = t('Clear all')
      clearBtn.classList.remove('armed')
    }
    local.push(() => window.clearTimeout(clearTimer))
    const when = (ts: number) => {
      const d = new Date(ts)
      const today = d.toDateString() === new Date().toDateString()
      return new Intl.DateTimeFormat(locale(), today ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' }).format(d)
    }
    const copyEntry = async (e: HistoryEntry) => {
      try {
        if (e.kind === 'image') {
          const url = await historyImageUrl(e.id)
          if (!url) throw new Error(t('the image is gone'))
          await ctx.clipboard.writeImage(await asPng(dataUrlBlob(url)))
        } else await ctx.clipboard.write(e.text)
        ctx.toast(t('Copied'))
      } catch (err) {
        ctx.toast(t('Could not copy: {error}', { error: (err as Error).message }))
      }
    }
    const entryRow = (e: HistoryEntry) => {
      let preview: HTMLElement
      if (e.kind === 'image') {
        const img = el('img', { class: 'clip-thumb', alt: t('clipboard image') }) as HTMLImageElement
        void historyImageUrl(e.id).then((u) => {
          if (u) img.src = u
        })
        preview = img
      } else preview = el('span', { class: 'clip-text', text: e.text.length > 400 ? `${e.text.slice(0, 400)}…` : e.text })
      return el('div', { class: 'clip-entry' }, [
        el('span', { class: 'muted small clip-when', text: when(e.ts) }),
        preview,
        button(icon(Copy), () => void copyEntry(e), 'icon sm', t('Copy this again')),
        button(
          icon(Trash),
          () =>
            void removeFromHistory(e.id).then((next) => {
              entries = next
              paintHistory()
            }),
          'icon sm',
          t('Delete this from the history'),
        ),
      ])
    }
    function paintHistory() {
      histCount.textContent = entries.length ? tp(entries.length, '{n} saved on this device', '{n} saved on this device') : ''
      clearBtn.classList.toggle('hidden', !entries.length)
      histList.replaceChildren(
        ...(entries.length
          ? entries.map(entryRow)
          : [el('div', { class: 'muted small', text: keep.checked ? t('Nothing yet. What this card reads lands here.') : t('History is off.') })]),
      )
    }
    paintHistory()
    /** Saves what the card just read, oldest first so the newest ends on top. */
    const record = async (items: Detected[]) => {
      if (!keep.checked) return
      for (const d of [...items].reverse()) {
        try {
          if (d.kind === 'image' && d.blob) {
            const sig = `image:${toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', await d.blob.arrayBuffer())))}`
            entries = await addToHistory({ kind: 'image', blob: d.blob, sig })
          } else if (d.text) {
            const text = d.kind === 'html' ? (await import('../html-strip')).stripHtml(d.text) : d.text
            const kind: HistoryKind = d.kind === 'url' || d.kind === 'json' ? d.kind : 'text'
            entries = await addToHistory({ kind, text, sig: `text:${text}` })
          }
        } catch {
          /* the store refused it (locked or full); the card itself still shows the item */
        }
      }
      paintHistory()
    }

    const render = (items: Detected[]) => {
      shown = ''
      void signature(items).then((sig) => (shown = sig))
      results.replaceChildren(...items.map((d) => renderItem(d, ctx, () => (shown = ''))))
      status.textContent = items.length ? '' : t('Clipboard is empty or holds an unsupported type.')
      void record(items)
    }

    const scan = async () => {
      status.textContent = t('Reading clipboard...')
      try {
        render(await detectItems(await ctx.clipboard.read()))
      } catch {
        status.textContent = t('Clipboard read blocked. Press Ctrl/Cmd+V to paste here, or click Scan clipboard.')
      }
    }

    // A paste aimed at a text field (the composer, another tool's textarea, the Connect
    // modal) belongs to that field. The listener is document-wide and this card opens by
    // itself whenever clipboard-read is granted, so cancelling every paste would stop
    // Ctrl/Cmd+V from working anywhere in the app while the card is open.
    const onPaste = (e: ClipboardEvent) => {
      if (!e.clipboardData || isTextField(document.activeElement)) return
      // A picture or a file is also the console's, which puts it by the message box to send.
      if (!e.clipboardData.files.length) e.preventDefault()
      void handlePaste(e.clipboardData).then(render)
    }
    document.addEventListener('paste', onPaste)
    local.push(() => document.removeEventListener('paste', onPaste))

    // Focus re-scan is unattended, so it takes the same permission gate as the boot
    // pre-read. With it on by default, an ungranted browser must not paint "Clipboard read
    // blocked" over the card every time the tab is refocused. Only a non-empty read
    // replaces what is on screen, so refocusing with an unchanged or unreadable clipboard
    // leaves the routed results alone instead of wiping them.
    const onFocus = () => {
      if (!watch.checked) return
      void readClipboardIfGranted(ctx.clipboard.read).then(async (items) => {
        if (items.length && (await signature(items)) !== shown) render(items)
      })
    }
    window.addEventListener('focus', onFocus)
    local.push(() => window.removeEventListener('focus', onFocus))

    container.append(
      el('div', { class: 'row' }, [
        button(t('Scan clipboard'), () => void scan(), 'primary'),
        el('label', { class: 'row' }, [watch, el('span', { text: t('Re-scan the clipboard when this tab regains focus') })]),
        el('label', { class: 'row' }, [el('span', { text: t('Text in images (OCR)') }), ocrSel]),
      ]),
      el('p', { class: 'muted', text: t('Auto-reads on supported browsers once permission is granted; otherwise paste or scan.') }),
      status,
      results,
      el('div', { class: 'row clip-history-head' }, [
        el('strong', { text: t('History') }),
        histCount,
        el('span', { class: 'spacer' }),
        el('label', { class: 'row small' }, [keep, el('span', { text: t('Keep a history') })]),
        clearBtn,
      ]),
      histList,
    )

    // Open with the clipboard already read, but only where the permission is already
    // granted, because opening a card must never raise a permission prompt. No grant, no
    // Permissions API or an empty clipboard all fall through in silence to the paste
    // listener and the Scan button. Nothing is reported as blocked because nothing was
    // attempted; the Scan button is the one that may ask, since a click is the asking.
    const preread = await readClipboardIfGranted(ctx.clipboard.read)
    if (preread.length) render(preread)
    else status.textContent = t('Press Ctrl/Cmd+V to paste here, or click Scan clipboard.')
  },

  deactivate(container: HTMLElement) {
    for (const fn of cleanups.get(container) ?? []) fn()
    cleanups.delete(container)
  },
}

/** Whether a focused element takes typed text. Checkboxes and buttons take focus too, and
 *  a paste made while one of those is focused has nowhere else to go, so they do not count. */
function isTextField(n: Element | null): boolean {
  if (n instanceof HTMLTextAreaElement) return true
  if (n instanceof HTMLInputElement) return !/^(checkbox|radio|button|submit|reset|range|color|file|image|hidden)$/.test(n.type)
  return n instanceof HTMLElement && n.isContentEditable
}

async function handlePaste(dt: DataTransfer): Promise<Detected[]> {
  const out: Detected[] = []
  for (let i = 0; i < dt.files.length; i++) {
    const f = dt.files[i]
    if (f && f.type.startsWith('image/')) out.push({ kind: 'image', mime: f.type, blob: f })
  }
  if (out.length) return out
  const html = dt.getData('text/html')
  if (html) return [{ kind: 'html', mime: 'text/html', text: html }]
  return detectText(dt.getData('text/plain'))
}

function renderItem(d: Detected, ctx: ToolContext, failed: () => void): HTMLElement {
  const card = el('div', { class: 'card stack' }, [el('strong', { class: 'with-icon' }, [icon(kindIcon(d.kind)), kindLabel(d.kind)])])
  const body = el('div', { class: 'stack' })
  card.append(body)
  void buildActions(d, body, ctx, failed)
  return card
}

async function buildActions(d: Detected, body: HTMLElement, ctx: ToolContext, failed: () => void): Promise<void> {
  switch (d.kind) {
    case 'image': {
      const img = el('img', { class: 'preview', alt: t('clipboard image') }) as HTMLImageElement
      if (d.blob) {
        const u = URL.createObjectURL(d.blob)
        img.src = u
        img.onload = () => URL.revokeObjectURL(u)
        img.onerror = () => URL.revokeObjectURL(u) // revoke even if the image fails to decode
      }
      const out = el('pre', { class: 'muted', text: t('Reading text...') })
      const run = async (copyAfter: boolean) => {
        out.classList.add('muted')
        out.textContent = t('Reading text...')
        try {
          const { recognizeImage, offerTranslation } = await import('../ocr')
          const { text, confidence } = await recognizeImage(d.blob as Blob, (p) => {
            out.textContent = t('Recognizing... {pct}%', { pct: Math.round(p * 100) })
          })
          const clean = text.trim()
          out.classList.remove('muted')
          out.textContent = clean || t('(no text found)')
          offerTranslation(out, clean, confidence)
          if (clean && copyAfter) {
            try {
              await ctx.clipboard.write(clean)
              ctx.toast(t('Image text copied'))
            } catch {
              failed() // clipboard blocked, often by the tab losing focus; the text is on the card
            }
          }
        } catch (e) {
          out.textContent = t('OCR failed: {message}', { message: (e as Error).message })
          failed()
        }
      }
      // Same three modes the feed's image cards use, read from the one preference owner.
      // This branch used to ignore it and always render a Run OCR button, so an image on
      // the clipboard was read automatically in the feed but not here.
      const mode = await getOcrMode()
      const actions = el('div', { class: 'row' }, [copyButton(() => out.textContent ?? '', ctx.clipboard.write)])
      if (mode === 'off') {
        out.textContent = t('OCR is off in Settings.')
        actions.prepend(button(t('Run OCR'), () => void run(false), 'primary'))
      }
      body.append(img, actions, out)
      if (mode !== 'off') void run(mode === 'copy')
      break
    }
    case 'html': {
      const { stripHtml } = await import('../html-strip')
      const out = el('pre', { text: stripHtml(d.text ?? '') })
      body.append(el('div', { class: 'muted', text: t('Tags stripped:') }), out, el('div', { class: 'row' }, [copyButton(() => out.textContent ?? '', ctx.clipboard.write)]))
      break
    }
    case 'json': {
      let formatted = d.text ?? ''
      try {
        const { parseJson } = await import('../json-lossless')
        formatted = JSON.stringify(parseJson(d.text ?? ''), null, 2)
      } catch {
        /* leave as-is, including when reformatting would change a number */
      }
      const out = el('pre', { text: formatted })
      body.append(out, el('div', { class: 'row' }, [copyButton(() => out.textContent ?? '', ctx.clipboard.write)]))
      break
    }
    case 'url': {
      // The verdict, then the breakdown. This branch used to render only the breakdown, so
      // the card that opens on arrival answered "what is in this link" and never "is it
      // safe", while the pasted-link card in the feed answered the second. Same order as
      // the URL Check tool, meaning blocklist result, structural read, then the parts.
      const { parseUrl, partsBlock, renderPasteVerdict } = await import('../url-safety')
      const raw = d.text ?? ''
      const verdict = el('div', { class: 'stack url-check-card' }, [el('div', { class: 'muted small', text: t('Checking blocklist feeds...') })])
      const parts = parseUrl(raw)
      body.append(verdict, ...(parts ? [partsBlock(parts)] : []), el('div', { class: 'row' }, [copyButton(() => raw, ctx.clipboard.write)]))
      // Never fetches the URL itself; the feeds are downloaded and matched locally.
      void renderPasteVerdict(raw, verdict)
      break
    }
    case 'text': {
      const { textStats } = await import('../text-utils')
      const s = textStats(d.text ?? '')
      const out = el('pre', { text: d.text ?? '' })
      // The text leads. This branch used to open with "N words, N chars, N lines", so
      // copied prose arrived as a measurement of itself. The count stays, below the text.
      body.append(
        out,
        el('div', {
          class: 'muted',
          text: new Intl.ListFormat(locale(), { type: 'unit' }).format([
            tp(s.words, '{n} word', '{n} words'),
            tp(s.chars, '{n} char', '{n} chars'),
            tp(s.lines, '{n} line', '{n} lines'),
          ]),
        }),
        el('div', { class: 'row' }, [copyButton(() => d.text ?? '', ctx.clipboard.write)]),
      )
      break
    }
  }
}

export default tool
