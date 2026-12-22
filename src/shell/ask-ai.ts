// Ask an AI about a text (ARCHITECTURE 4.6): the text, with an optional question, is handed to
// a chat assistant the person picks, as a link that opens it with the prompt filled in, or on
// the clipboard for one whose link takes none. urletc holds no key, calls no API and runs no
// backend for it; the text goes from this page to that service in the person's own browser or
// app, under that service's terms. A browser with a built-in model (Chrome's Prompt API) can
// answer on the device instead, after the person agrees to download it.
//
// Room, pairing and terminal links are replaced by a note first (key-links.ts), as Copy as text
// does: the service would keep them, and they cannot be revoked.

import { BotMessageSquare } from 'lucide'
import { currentLang, t } from '../core/i18n'
import { carriesKeyLink, maskKeyLinks } from '../core/key-links'
import { icon } from './icons'
import { button, el, openModal, toast } from './ui'

interface Provider {
  name: string
  /** The address that opens it with an encoded prompt filled in; null for one whose links take none. */
  link: ((q: string) => string) | null
  home: string
  /** The longest address it was seen to accept, in characters of the encoded URL. */
  max: number
  /** Sends the prompt as it opens instead of waiting for Send (signed out, for ChatGPT). */
  sends: boolean
}

// Measured 2026-12-22 in a headed browser, signed out: ChatGPT took a 64,024-character address
// and refused 96,024; Le Chat 12,032 (not 16,032); Duck.ai 10,020 (not 12,020); Grok 7,021 (not
// 8,021, and it asks before sending); Bing's Copilot search 4,038 (not 6,038). Claude's web link
// redirects a signed-out visitor to sign in with the prompt kept; its desktop link documents
// about 14,000. Perplexity was not measured. Gemini, Meta AI and DeepSeek fill nothing in from a
// link. copilot.microsoft.com/?q= drops the prompt when signed out, hence Bing's address. These
// links are undocumented and can change; a provider that stops taking them still opens.
export const PROVIDERS: Provider[] = [
  { name: 'ChatGPT', link: (q) => `https://chatgpt.com/?q=${q}`, home: 'https://chatgpt.com/', max: 60_000, sends: true },
  { name: 'Claude', link: (q) => `https://claude.ai/new?q=${q}`, home: 'https://claude.ai/new', max: 12_000, sends: false },
  { name: 'Gemini', link: null, home: 'https://gemini.google.com/app', max: 0, sends: false },
  { name: 'Copilot', link: (q) => `https://www.bing.com/copilotsearch?q=${q}`, home: 'https://copilot.microsoft.com/', max: 4_000, sends: true },
  { name: 'Perplexity', link: (q) => `https://www.perplexity.ai/search?q=${q}`, home: 'https://www.perplexity.ai/', max: 7_000, sends: true },
  { name: 'Duck.ai', link: (q) => `https://duck.ai/?q=${q}`, home: 'https://duck.ai/', max: 10_000, sends: false },
  { name: 'Grok', link: (q) => `https://grok.com/?q=${q}`, home: 'https://grok.com/', max: 7_000, sends: false },
  { name: 'Le Chat', link: (q) => `https://chat.mistral.ai/chat?q=${q}`, home: 'https://chat.mistral.ai/chat', max: 12_000, sends: true },
]

/** The prompt: the question, then the text it is about, with key links replaced by a note. */
export function askPrompt(question: string, text: string): string {
  const q = question.trim()
  const body = maskKeyLinks(text.trim())
  return q && body ? `${q}\n\n---\n${body}` : q || body
}

/** Where a provider is sent for `prompt`: its link with the prompt when that fits, else its
 *  home page, for which the prompt goes on the clipboard. */
export function providerTarget(p: Provider, prompt: string): { href: string; filled: boolean } {
  if (!prompt || !p.link) return { href: p.home, filled: false }
  const href = p.link(encodeURIComponent(prompt))
  return href.length <= p.max ? { href, filled: true } : { href: p.home, filled: false }
}

// ---------- the browser's own model ----------

// Chrome's Prompt API (stable for web pages since Chrome 148, desktop only). Its model takes
// English, Spanish, Japanese, German and French, so a Portuguese page does not offer it; Edge
// has it behind a flag. Feature-detected by `'LanguageModel' in self`: a bare reference throws
// where it is absent.
type Availability = 'unavailable' | 'downloadable' | 'downloading' | 'available'
interface ModelSession {
  promptStreaming(input: string, o?: { signal?: AbortSignal }): ReadableStream<string>
  destroy(): void
}
interface ModelOptions {
  expectedInputs: Array<{ type: 'text'; languages: string[] }>
  expectedOutputs: Array<{ type: 'text'; languages: string[] }>
  monitor?: (m: EventTarget) => void
  signal?: AbortSignal
}
interface LanguageModelApi {
  availability(o: ModelOptions): Promise<Availability>
  create(o: ModelOptions): Promise<ModelSession>
}
const MODEL_LANGS = new Set(['en', 'es'])
const modelApi = (): LanguageModelApi | null => ('LanguageModel' in self ? ((self as unknown as { LanguageModel: LanguageModelApi }).LanguageModel ?? null) : null)
const modelOptions = (): ModelOptions => {
  const languages = [currentLang()]
  return { expectedInputs: [{ type: 'text', languages }], expectedOutputs: [{ type: 'text', languages }] }
}

/** Whether this browser can answer on the device in the page's language, and whether the
 *  model has to be downloaded first. */
async function onDevice(): Promise<Availability> {
  const api = modelApi()
  if (!api || !MODEL_LANGS.has(currentLang())) return 'unavailable'
  try {
    return await api.availability(modelOptions())
  } catch {
    return 'unavailable'
  }
}

// ---------- the panel ----------

/**
 * The question field, the text it is about (if any), a link per service, Share and Copy, and
 * an on-device answer where the browser has a model. With no `text` the question field is the
 * whole prompt (the Ask AI tool).
 */
export function askPanel(text: string): HTMLElement {
  const question = el('textarea', {
    rows: text ? '2' : '4',
    placeholder: text ? t('Your question about it (optional)') : t('Your question, or text to ask about'),
    'aria-label': text ? t('Your question about it') : t('Question'),
  }) as HTMLTextAreaElement
  const prompt = () => askPrompt(question.value, text)
  const masked = !!text && carriesKeyLink(text)

  const links = PROVIDERS.map((p) => {
    const a = el('a', { class: 'ask-link', target: '_blank', rel: 'noopener noreferrer' }, [p.name]) as HTMLAnchorElement
    // The prompt is read at the click, so a link always carries what the field holds. One that
    // does not fit, or a service whose links take none, gets it on the clipboard, written inside
    // the click as Safari requires, while the link opens the service.
    a.addEventListener('click', (e) => {
      const q = prompt()
      if (!q) {
        e.preventDefault()
        toast(t('Write something to ask first'))
        question.focus()
        return
      }
      const target = providerTarget(p, q)
      a.href = target.href
      if (!target.filled)
        navigator.clipboard.writeText(q).then(
          () => toast(t('Copied. Paste it into {name}.', { name: p.name })),
          () => toast(t('Copy blocked')),
        )
    })
    return { p, a }
  })
  const refresh = () => {
    const q = prompt()
    for (const { p, a } of links) {
      const target = providerTarget(p, q)
      a.href = target.href
      a.title = !target.filled
        ? p.link
          ? t('Too long for a {name} link: copies it, then opens {name} to paste it', { name: p.name })
          : t('{name} takes nothing from a link: copies it, then opens {name} to paste it', { name: p.name })
        : p.sends
          ? t('Opens {name} and sends it right away', { name: p.name })
          : t('Opens {name} with it filled in; you press Send there', { name: p.name })
    }
  }
  question.addEventListener('input', refresh)
  refresh()

  const actions: HTMLElement[] = [
    button(
      t('Copy'),
      () => {
        const q = prompt()
        if (!q) return void toast(t('Write something to ask first'))
        navigator.clipboard.writeText(q).then(
          () => toast(t('Copied')),
          () => toast(t('Copy blocked')),
        )
      },
      'ghost small',
      t('Copy it, for any other assistant'),
    ),
  ]
  // The share sheet reaches whichever assistant app the phone has, Gemini's included.
  if (typeof navigator.share === 'function')
    actions.unshift(
      button(
        t('Share…'),
        () => {
          const q = prompt()
          if (!q) return void toast(t('Write something to ask first'))
          navigator.share({ text: q }).catch((e: Error) => {
            if (e.name !== 'AbortError') toast(t('Sharing is not available here'))
          })
        },
        'ghost small',
        t('Send it to an app on this device'),
      ),
    )

  const local = el('div', { class: 'stack ask-local hidden' })
  void offerOnDevice(local, prompt)

  return el('div', { class: 'stack ask-panel' }, [
    ...(text
      ? [
          el('details', { class: 'ask-about' }, [
            el('summary', { text: t('The text it is about ({n} characters)', { n: text.length }) }),
            el('pre', { class: 'ask-text', text: maskKeyLinks(text) }),
          ]),
        ]
      : []),
    question,
    el(
      'div',
      { class: 'ask-providers', role: 'group', 'aria-label': t('Open in') },
      links.map((l) => l.a),
    ),
    el('div', { class: 'row' }, actions),
    el('p', {
      class: 'muted small',
      text: masked
        ? t('It goes to the service you pick, under its terms; urletc sends nothing itself. Room, pairing and terminal links in it are left out.')
        : t('It goes to the service you pick, under its terms; urletc sends nothing itself.'),
    }),
    local,
  ])
}

/** The on-device answer, shown only where the browser's model can answer in this language. */
async function offerOnDevice(box: HTMLElement, prompt: () => string): Promise<void> {
  const state = await onDevice()
  if (state === 'unavailable') return
  const api = modelApi()!
  const out = el('pre', { class: 'ask-answer', 'aria-live': 'polite' })
  const status = el('p', { class: 'muted small' })
  let controller: AbortController | null = null
  const stop = button(t('Stop'), () => controller?.abort(), 'ghost small hidden')
  const go = button(
    t('Answer on this device'),
    () => {
      const q = prompt()
      if (!q) return void toast(t('Write something to ask first'))
      if (state !== 'available' && !confirm(t("The first answer downloads the browser's built-in model, a few GB, once. Continue?"))) return
      void (async () => {
        controller = new AbortController()
        go.setAttribute('disabled', '')
        stop.classList.remove('hidden')
        out.textContent = ''
        status.textContent = t('Starting the model...')
        let session: ModelSession | null = null
        try {
          session = await api.create({
            ...modelOptions(),
            signal: controller.signal,
            monitor: (m) =>
              m.addEventListener('downloadprogress', (e) => {
                const loaded = (e as Event & { loaded?: number }).loaded ?? 0
                status.textContent = t('Downloading the model... {pct}%', { pct: Math.round(loaded * 100) })
              }),
          })
          status.textContent = t('Answering on this device...')
          const reader = session.promptStreaming(q, { signal: controller.signal }).getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            out.textContent += value
          }
          status.textContent = t('Answered on this device. Nothing was sent anywhere.')
        } catch (e) {
          status.textContent = (e as Error).name === 'AbortError' ? t('Stopped.') : t('The model could not answer: {error}', { error: (e as Error).message })
        } finally {
          session?.destroy()
          controller = null
          go.removeAttribute('disabled')
          stop.classList.add('hidden')
        }
      })()
    },
    'ghost small',
    t("Uses the browser's built-in model: nothing leaves this device"),
  )
  box.append(el('div', { class: 'row' }, [icon(BotMessageSquare), go, stop]), status, out)
  box.classList.remove('hidden')
}

/** The panel in a dialog, for a card or a room's messages. */
export function openAskDialog(text: string): void {
  if (!text.trim()) return void toast(t('Nothing to ask about'))
  const m = openModal(t('Ask an AI'))
  m.box.append(el('div', { class: 'row' }, [el('h3', { text: t('Ask an AI') }), el('span', { class: 'spacer' }), button(t('Close'), m.close, 'ghost small')]), askPanel(text))
  m.box.querySelector('textarea')?.focus()
}
