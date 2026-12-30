// Where the AI chat's answers come from (ARCHITECTURE 4.6). The way in is a chat site the
// person already uses, with no key: asked by the browser extension (bridge.ts) where it is
// installed and knows the site, and otherwise by copy and paste. The rest are for whoever
// has an API key or runs a model: each is called from this page with the person's own key,
// sent only to that provider's origin, all of them listed in the CSP's connect-src, so an
// address typed in could not be reached and there is no free-form endpoint. One streaming
// client covers every OpenAI-compatible API; Anthropic and the browser's own model have
// their own.

import { currentLang, t } from '../../core/i18n'

export type ProviderId = 'gemini' | 'openrouter' | 'openai' | 'anthropic' | 'groq' | 'mistral' | 'deepseek' | 'venice' | 'ollama' | 'lmstudio' | 'chrome' | 'paste'

export interface Preset {
  id: ProviderId
  /** Product name, never translated. */
  name: string
  kind: 'openai' | 'anthropic' | 'chrome' | 'paste'
  /** The OpenAI-compatible base address, without a trailing slash. */
  base?: string
  needsKey: boolean
  model: string
  models: string[]
  /** Where it says which model each of its own names stands for now, for one that has such names. */
  names?: string
  keyUrl?: string
  /** A server on this computer, which the browser asks before reaching. */
  local?: boolean
  /** Its models take images. */
  sees?: boolean
  /** Context budget in characters: a small model's window holds less. */
  budget: number
  /** Who receives what is sent, and on what terms. */
  note(): string
}

export const PRESETS: Preset[] = [
  {
    id: 'paste',
    name: '',
    kind: 'paste',
    needsKey: false,
    model: '',
    models: [],
    budget: 24_000,
    note: () => '',
  },
  {
    id: 'gemini',
    name: 'Google Gemini', // i18n-ignore product name
    kind: 'openai',
    base: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needsKey: true,
    model: 'gemini-3.5-flash-lite',
    models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'],
    keyUrl: 'https://aistudio.google.com/apikey',
    sees: true,
    budget: 24_000,
    note: () => t('Free key from Google AI Studio, about 500 answers a day. On the free tier Google may use what is sent to improve its products.'),
  },
  {
    id: 'openrouter',
    name: 'OpenRouter', // i18n-ignore product name
    kind: 'openai',
    base: 'https://openrouter.ai/api/v1',
    needsKey: true,
    model: 'openrouter/free',
    models: ['openrouter/free', 'z-ai/glm-5.3:free', 'google/gemma-4-31b-it:free'],
    keyUrl: 'https://openrouter.ai/settings/keys',
    sees: true,
    budget: 24_000,
    note: () => t('Many models behind one account; free models allow about 50 answers a day, and some of their providers may train on what is sent.'),
  },
  {
    id: 'openai',
    name: 'OpenAI', // i18n-ignore product name
    kind: 'openai',
    base: 'https://api.openai.com/v1',
    needsKey: true,
    model: 'gpt-5-mini',
    models: ['gpt-5-mini', 'gpt-5'],
    keyUrl: 'https://platform.openai.com/api-keys',
    sees: true,
    budget: 24_000,
    note: () => t('Paid per use. OpenAI does not train on API requests by default and keeps them up to 30 days.'),
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude', // i18n-ignore product name
    kind: 'anthropic',
    needsKey: true,
    model: 'claude-sonnet-5-6',
    models: ['claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-6'],
    keyUrl: 'https://platform.claude.com/settings/keys',
    sees: true,
    budget: 24_000,
    note: () => t('Paid per use. The key is sent from this page, which Anthropic allows when asked to.'),
  },
  {
    id: 'groq',
    name: 'Groq', // i18n-ignore product name
    kind: 'openai',
    base: 'https://api.groq.com/openai/v1',
    needsKey: true,
    model: 'openai/gpt-oss-120b',
    models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    keyUrl: 'https://console.groq.com/keys',
    budget: 16_000,
    note: () => t('Fast; the free tier allows about 100 answers a day.'),
  },
  {
    id: 'mistral',
    name: 'Mistral', // i18n-ignore product name
    kind: 'openai',
    base: 'https://api.mistral.ai/v1',
    needsKey: true,
    model: 'mistral-small-latest',
    models: ['mistral-small-latest', 'mistral-medium-latest'],
    keyUrl: 'https://console.mistral.ai/api-keys',
    sees: true,
    budget: 24_000,
    note: () => t('The free plan may use what is sent for training unless that is turned off in its settings.'),
  },
  {
    id: 'deepseek',
    name: 'DeepSeek', // i18n-ignore product name
    kind: 'openai',
    base: 'https://api.deepseek.com',
    needsKey: true,
    model: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-chat'],
    keyUrl: 'https://platform.deepseek.com/api_keys',
    budget: 24_000,
    note: () => t('Paid per use, at a low price.'),
  },
  {
    id: 'venice',
    name: 'Venice', // i18n-ignore product name
    kind: 'openai',
    base: 'https://api.venice.ai/api/v1',
    needsKey: true,
    // Its models are replaced every few weeks; these names stay.
    model: 'default',
    models: ['default', 'default_reasoning', 'most_uncensored'],
    names: 'https://api.venice.ai/api/v1/models/traits',
    keyUrl: 'https://venice.ai/settings/api',
    sees: true,
    budget: 24_000,
    note: () => t('Paid per use. Venice keeps no prompts. What goes to a model it lists as Anonymized is answered by another company, which is not told who asks.'),
  },
  {
    id: 'ollama',
    name: 'Ollama', // i18n-ignore product name
    kind: 'openai',
    base: 'http://localhost:11434/v1',
    needsKey: false,
    model: '',
    models: [],
    local: true,
    budget: 12_000,
    note: () => t('A model on this computer: nothing leaves it. Start Ollama with OLLAMA_ORIGINS={origin} so this page may reach it.', { origin: location.origin }),
  },
  {
    id: 'lmstudio',
    name: 'LM Studio', // i18n-ignore product name
    kind: 'openai',
    base: 'http://localhost:1234/v1',
    needsKey: false,
    model: '',
    models: [],
    local: true,
    budget: 12_000,
    note: () => t("A model on this computer: nothing leaves it. Turn on CORS in LM Studio's server settings so this page may reach it."),
  },
  {
    id: 'chrome',
    name: 'Chrome', // i18n-ignore product name
    kind: 'chrome',
    needsKey: false,
    model: '',
    models: [],
    budget: 6_000,
    note: () => t("The browser's built-in model: nothing leaves this device. It downloads a few GB once, and answers in English or Spanish only."),
  },
]

export const preset = (id: string): Preset => PRESETS.find((p) => p.id === id) ?? PRESETS[0]
/** The ones that need a key, a server of one's own or a model download. */
export const ADVANCED = PRESETS.filter((p) => p.kind !== 'paste')

/** `images` are data URLs. */
export type Msg = { role: 'user' | 'assistant'; content: string; images?: string[] }

export interface StreamRequest {
  preset: Preset
  key: string
  model: string
  /** '' for none. */
  system: string
  messages: Msg[]
  signal: AbortSignal
}

/** A failure to show as is. */
export class ProviderError extends Error {}

type LocalInit = RequestInit & { targetAddressSpace?: 'loopback' }

async function call(p: Preset, url: string, init: RequestInit): Promise<Response> {
  let res: Response
  try {
    // Chrome asks before a public page reaches a server on this computer; naming the address
    // space lets http://localhost through the mixed-content check once allowed.
    res = await fetch(url, p.local ? ({ ...init, targetAddressSpace: 'loopback' } as LocalInit) : init)
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e
    throw new ProviderError(
      p.local
        ? t('{name} did not answer at {address}. Is it running, and does it allow this page?', { name: p.name, address: p.base ?? '' })
        : t('{name} could not be reached. Check the connection.', { name: p.name }),
    )
  }
  if (res.ok) return res
  let detail = ''
  try {
    const j = (await res.json()) as unknown
    const e = (Array.isArray(j) ? (j[0] as { error?: unknown })?.error : (j as { error?: unknown })?.error) as { message?: unknown } | string | undefined
    detail = String((typeof e === 'string' ? e : e?.message) ?? (j as { message?: unknown })?.message ?? '').slice(0, 400)
  } catch {
    // no body worth showing
  }
  const wait = Number(res.headers.get('retry-after'))
  if (res.status === 401 || res.status === 403) throw new ProviderError(t('{name} refused the key ({status}). {detail}', { name: p.name, status: res.status, detail }).trim())
  if (res.status === 429)
    throw new ProviderError(
      wait > 0
        ? t('{name} limits how often it answers: try again in {s} s, or pick another model.', { name: p.name, s: Math.ceil(wait) })
        : t('{name} limits how often it answers: try again in a moment, or pick another model.', { name: p.name }),
    )
  if (res.status === 404) throw new ProviderError(t('{name} has no model by that name. {detail}', { name: p.name, detail }).trim())
  throw new ProviderError(`${p.name} ${res.status}${detail ? `: ${detail}` : ''}`)
}

/** Server-sent events of a response, as {event, data}. */
async function* events(res: Response): AsyncGenerator<{ event: string; data: string }> {
  if (!res.body) return
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  const take = function* (final: boolean) {
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buf)
      if (!m && !final) return
      const chunk = m ? buf.slice(0, m.index) : buf
      buf = m ? buf.slice(m.index + m[0].length) : ''
      let event = 'message'
      const data: string[] = []
      for (const line of chunk.split(/\r?\n/)) {
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        else if (line.startsWith('event:')) event = line.slice(6).trim()
      }
      if (data.length) yield { event, data: data.join('\n') }
      if (!m) return
    }
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += value
    yield* take(false)
  }
  yield* take(true)
}

/** The model `name` stands for now, asked once a page. */
const named = new Map<string, Record<string, unknown>>()
async function modelOf(p: Preset, name: string, signal: AbortSignal): Promise<string> {
  if (!p.names) return name
  if (!named.has(p.names)) named.set(p.names, ((await (await call(p, p.names, { signal })).json()) as { data?: Record<string, unknown> }).data ?? {})
  return String(named.get(p.names)?.[name] ?? name)
}

const headers = (p: Preset, key: string): Record<string, string> =>
  p.kind === 'anthropic'
    ? { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }
    : { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }

/** The answer, as it streams. */
export async function* stream(r: StreamRequest): AsyncGenerator<string> {
  const p = r.preset
  if (p.kind === 'chrome') return yield* onDeviceStream(r)
  if (p.kind === 'anthropic') {
    // Turns of one role in a row are merged: the API takes them alternating.
    const messages: Msg[] = []
    for (const m of r.messages) {
      const last = messages[messages.length - 1]
      if (last?.role === m.role) {
        last.content += `\n\n${m.content}`
        last.images = [...(last.images ?? []), ...(m.images ?? [])]
      } else messages.push({ ...m })
    }
    const source = (url: string) => ({ type: 'base64', media_type: url.slice(5, url.indexOf(';')), data: url.slice(url.indexOf(',') + 1) })
    const turns = messages.map(({ role, content, images }) => ({
      role,
      content: images?.length ? [...images.map((url) => ({ type: 'image', source: source(url) })), { type: 'text', text: content }] : content,
    }))
    const res = await call(p, 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: headers(p, r.key),
      body: JSON.stringify({ model: r.model, max_tokens: 8192, ...(r.system ? { system: r.system } : {}), messages: turns, stream: true }),
      signal: r.signal,
    })
    for await (const e of events(res)) {
      let j: { type?: string; delta?: { type?: string; text?: string }; error?: { message?: string } }
      try {
        j = JSON.parse(e.data)
      } catch {
        continue
      }
      if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta' && j.delta.text) yield j.delta.text
      else if (j.type === 'error') throw new ProviderError(j.error?.message ?? 'error')
      else if (j.type === 'message_stop') return
    }
    return
  }
  const messages = r.messages.map(({ role, content, images }) => ({
    role,
    content: images?.length ? [{ type: 'text', text: content }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] : content,
  }))
  const res = await call(p, `${p.base}/chat/completions`, {
    method: 'POST',
    headers: headers(p, r.key),
    body: JSON.stringify({ model: await modelOf(p, r.model, r.signal), messages: [...(r.system ? [{ role: 'system', content: r.system }] : []), ...messages], stream: true }),
    signal: r.signal,
  })
  // A server that ignores stream answers in one piece.
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const j = (await res.json().catch(() => null)) as { choices?: { message?: { content?: string } }[] } | null
    const text = j?.choices?.[0]?.message?.content
    if (text) yield text
    return
  }
  for await (const e of events(res)) {
    if (e.data === '[DONE]') return
    let j: { choices?: { delta?: { content?: string | null } }[]; error?: { message?: string } }
    try {
      j = JSON.parse(e.data)
    } catch {
      continue
    }
    if (j.error) throw new ProviderError(j.error.message ?? 'error')
    const text = j.choices?.[0]?.delta?.content
    if (text) yield text
  }
}

/** The models a provider lists for this key, by id. */
export async function listModels(p: Preset, key: string): Promise<string[]> {
  if (p.kind === 'chrome' || p.kind === 'paste') return []
  const url = p.kind === 'anthropic' ? 'https://api.anthropic.com/v1/models?limit=100' : `${p.base}/models`
  const res = await call(p, url, { headers: headers(p, key) })
  const j = (await res.json()) as { data?: { id?: unknown }[] }
  return (j.data ?? [])
    .map((m) => String(m.id ?? '').replace(/^models\//, ''))
    .filter(Boolean)
    .sort()
}

// ---------- the browser's own model ----------

// Chrome's Prompt API (stable for pages since Chrome 148, desktop only). Its model takes
// English, Spanish, Japanese, German and French, so a Portuguese page does not offer it.
// Feature-detected by `'LanguageModel' in self`: a bare reference throws where it is absent.
type Availability = 'unavailable' | 'downloadable' | 'downloading' | 'available'
interface ModelSession {
  promptStreaming(input: string, o?: { signal?: AbortSignal }): ReadableStream<string>
  destroy(): void
}
interface ModelOptions {
  expectedInputs: Array<{ type: 'text'; languages: string[] }>
  expectedOutputs: Array<{ type: 'text'; languages: string[] }>
  initialPrompts?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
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

/** Whether this browser's model can answer in the page's language. */
export async function onDevice(): Promise<Availability> {
  const api = modelApi()
  if (!api || !MODEL_LANGS.has(currentLang())) return 'unavailable'
  try {
    return await api.availability(modelOptions())
  } catch {
    return 'unavailable'
  }
}

async function* onDeviceStream(r: StreamRequest): AsyncGenerator<string> {
  const api = modelApi()
  if (!api) throw new ProviderError(t('This browser has no built-in model.'))
  const last = r.messages[r.messages.length - 1]
  const session = await api.create({
    ...modelOptions(),
    signal: r.signal,
    initialPrompts: [...(r.system ? [{ role: 'system' as const, content: r.system }] : []), ...r.messages.slice(0, -1)],
  })
  try {
    const reader = session.promptStreaming(last?.content ?? '', { signal: r.signal }).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    session.destroy()
  }
}

// ---------- chat sites ----------

export interface Site {
  name: string
  /** The address that opens it with an encoded prompt filled in; null for one whose links take none. */
  link: ((q: string) => string) | null
  home: string
  /** The longest address it was seen to accept, in characters of the encoded URL. */
  max: number
  /** Its id in the extension (extension/site.js), for one it can ask. */
  drive?: string
}

/** The extension's page in a store, which adds it in two clicks; empty until one lists it.
 *  From anywhere else a browser takes it only in developer mode, as the zip at EXTENSION_ZIP. */
export const EXTENSION_URL = ''
export const EXTENSION_ZIP = '/urletc-extension.zip'

// Measured 2026-12-22 in a headed browser, signed out: ChatGPT took a 64,024-character address
// and refused 96,024; Le Chat 12,032; Duck.ai 10,020; Grok 7,021; Bing's Copilot search 4,038.
// Claude's link redirects a signed-out visitor to sign in with the prompt kept. Gemini fills
// nothing in from a link. These links are undocumented and can change; a site that stops
// taking them still opens.
// The first one answers until the person picks another: signed out, ChatGPT keeps answering
// where Gemini wants a sign-in after two questions, and its link takes the whole page.
export const SITES: Site[] = [
  { name: 'ChatGPT', link: (q) => `https://chatgpt.com/?q=${q}`, home: 'https://chatgpt.com/', max: 60_000, drive: 'chatgpt' },
  { name: 'Gemini', link: null, home: 'https://gemini.google.com/app', max: 0, drive: 'gemini' },
  { name: 'Claude', link: (q) => `https://claude.ai/new?q=${q}`, home: 'https://claude.ai/new', max: 12_000 },
  { name: 'Copilot', link: (q) => `https://www.bing.com/copilotsearch?q=${q}`, home: 'https://copilot.microsoft.com/', max: 4_000 },
  { name: 'Perplexity', link: (q) => `https://www.perplexity.ai/search?q=${q}`, home: 'https://www.perplexity.ai/', max: 7_000 },
  { name: 'Duck.ai', link: (q) => `https://duck.ai/?q=${q}`, home: 'https://duck.ai/', max: 10_000 },
  { name: 'Grok', link: (q) => `https://grok.com/?q=${q}`, home: 'https://grok.com/', max: 7_000 },
  // Signed out it answers, and takes no question from its address. Its terms allow no asking by a program
  // on the site, only by key.
  { name: 'Venice', link: null, home: 'https://venice.ai/chat', max: 0 },
  { name: 'Le Chat', link: (q) => `https://chat.mistral.ai/chat?q=${q}`, home: 'https://chat.mistral.ai/chat', max: 12_000 },
]

/** Where a site is opened for `prompt`: its link with the prompt when that fits, else its home. */
export function siteTarget(s: Site, prompt: string): { href: string; filled: boolean } {
  if (!prompt || !s.link) return { href: s.home, filled: false }
  const href = s.link(encodeURIComponent(prompt))
  return href.length <= s.max ? { href, filled: true } : { href: s.home, filled: false }
}

// ---------- OpenRouter sign-in ----------

// OAuth PKCE with no app registration (openrouter.ai/docs, OAuth PKCE): the page goes to
// OpenRouter, which returns to this origin with ?code=, and the code with this tab's verifier
// buys a key. The verifier lives in sessionStorage for the round trip only.
const PKCE_KEY = 'urletc-ai-pkce'
const b64u = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

export async function openRouterSignIn(): Promise<void> {
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  sessionStorage.setItem(PKCE_KEY, verifier)
  location.assign(`https://openrouter.ai/auth?callback_url=${encodeURIComponent(`${location.origin}/`)}&code_challenge=${challenge}&code_challenge_method=S256`)
}

export async function openRouterKey(code: string): Promise<string> {
  const verifier = sessionStorage.getItem(PKCE_KEY)
  sessionStorage.removeItem(PKCE_KEY)
  if (!verifier) throw new ProviderError(t('The OpenRouter sign-in expired. Start it again.'))
  const res = await call(preset('openrouter'), 'https://openrouter.ai/api/v1/auth/keys', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
  })
  const key = ((await res.json()) as { key?: unknown }).key
  if (typeof key !== 'string' || !key) throw new ProviderError(t('OpenRouter returned no key.'))
  return key
}
