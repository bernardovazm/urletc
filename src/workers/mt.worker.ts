/// <reference lib="webworker" />
// Machine translation via transformers.js, off the main thread (ARCHITECTURE section 4.5).
// Excluded from the app tsconfig because it runs in a worker global scope, and built by Vite.
// Used where the browser has no Translator of its own. Receives paragraphs, one model, an
// optional target-language token and whether a download was consented to; posts back
// status, progress and the translated paragraphs. Models and files are held to the pins in
// mt-assets.ts (hf-pin.ts).

import { pipeline, Tensor } from '@huggingface/transformers'
import { FILES, MT_CACHE, REVISIONS } from './mt-assets'
import { pinModels } from './hf-pin'

// Set per request. A file not in the cache intact is fetched only for a request whose
// download was consented to; otherwise the load fails with NEEDS_DOWNLOAD and the page asks
// first. The page sees only that a file is cached, not that it still matches its pin, so
// the decision is made here.
let mayDownload = false
const NEEDS_DOWNLOAD = 'needs-download'

let current = null // the request being served, told the download progress
function progress(data) {
  if (current !== null) postMessage({ id: current, type: 'progress', data })
}

pinModels({ revisions: REVISIONS, files: FILES, cacheName: MT_CACHE, onProgress: progress, mayDownload: () => mayDownload, refusal: NEEDS_DOWNLOAD })

// Requests run one at a time, and one model is loaded at a time: a Marian model is about
// 300 MB in memory once its sessions are up, and a request through English uses its two
// models one after the other. Interleaved requests in two languages once held three copies.
let loaded = null // { model, translator }
let queue = Promise.resolve()

async function translatorFor(model, post) {
  if (loaded?.model === model) return loaded.translator
  const prev = loaded
  loaded = null
  if (prev) await Promise.resolve(prev.translator.dispose?.()).catch(() => {})
  // The page words each step in its own language (tools/translate.ts).
  post({ type: 'status', step: 'load' })
  const translator = await pipeline('translation', model, { dtype: 'q8', progress_callback: progress })
  loaded = { model, translator }
  return translator
}

// Marian reads at most 512 positions, so a long paragraph goes sentence by sentence, and a
// sentence too long for that is cut at the last space before the limit.
const MAX_CHARS = 600
function pieces(text) {
  if (text.length <= MAX_CHARS) return [text]
  const out = []
  let cur = ''
  const push = (s) => {
    if (cur && cur.length + s.length > MAX_CHARS) {
      out.push(cur)
      cur = ''
    }
    cur += s
  }
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)) {
    let rest = segment
    while (rest.length > MAX_CHARS) {
      const space = rest.lastIndexOf(' ', MAX_CHARS)
      // No space: cut at the limit, but never between the halves of a surrogate pair.
      const cut = space > 0 ? space + 1 : MAX_CHARS - (/[\uD800-\uDBFF]/.test(rest[MAX_CHARS - 1]) ? 1 : 0)
      push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    push(rest)
  }
  if (cur) out.push(cur)
  return out
}

// The ROMANCE detokenizer leaves a space after a hyphen inside a word ("e- mail", "Lembre-
// se"). A hyphen followed by a conjunction is a suspended one ("pré- e pós-operatório") and
// keeps its space.
const fixHyphens = (s) => s.replace(/(\p{L})- (?!(?:e|ou|y|o|et|ni)\s)(?=\p{Ll})/gu, '$1-')

/** One piece of text through the model, with `token` (a ROMANCE target such as
 *  ">>pt_BR<<") first when given. */
async function translateOne(translator, text, token) {
  if (!token) {
    const r = await translator(text, { max_new_tokens: 400 })
    return Array.isArray(r) ? (r[0]?.translation_text ?? '') : ''
  }
  // transformers.js 4.3.2 encodes through the tokenizers library, which bypasses
  // MarianTokenizer's handling of a leading >>xx<< token: it was split as text, and the
  // model answered in its default target (English to Portuguese came out in Spanish). So
  // the token goes in by id, as the Python tokenizer places it, with room left for it under
  // the model's 512 positions.
  const tok = translator.tokenizer
  const id = tok.get_vocab().get(token)
  if (id === undefined) throw new Error(`the model has no ${token} token`)
  const enc = tok(text, { truncation: true, max_length: (tok.model_max_length ?? 512) - 1 })
  const ids = [BigInt(id), ...enc.input_ids.data]
  const input_ids = new Tensor('int64', BigInt64Array.from(ids), [1, ids.length])
  const attention_mask = new Tensor('int64', new BigInt64Array(ids.length).fill(1n), [1, ids.length])
  const out = await translator.model.generate({ input_ids, attention_mask, max_new_tokens: 400 })
  // Only this model's output: in German, Dutch or English that space is often right ("Ein-
  // und Ausgang").
  return fixHyphens(tok.batch_decode(out, { skip_special_tokens: true })[0] ?? '')
}

async function serve({ id, model, texts, token, download }) {
  const post = (m) => postMessage({ id, ...m })
  try {
    if (!Object.hasOwn(REVISIONS, model)) throw new Error(`model not allowed: ${model}`)
    if (!Array.isArray(texts) || texts.some((t) => typeof t !== 'string')) throw new Error('nothing to translate')
    mayDownload = download === true
    current = id
    let translator
    try {
      translator = await translatorFor(model, post)
    } finally {
      current = null
      mayDownload = false
    }
    const out = []
    for (const [i, text] of texts.entries()) {
      post({ type: 'status', step: 'translate', done: i + 1, total: texts.length })
      const parts = []
      for (const piece of pieces(text)) parts.push(await translateOne(translator, piece, typeof token === 'string' ? token : ''))
      out.push(parts.join(' ').trim())
    }
    post({ type: 'result', texts: out })
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    post({ type: 'error', message: message.includes(NEEDS_DOWNLOAD) ? NEEDS_DOWNLOAD : message })
  }
}

self.onmessage = (e) => {
  queue = queue.then(() => serve(e.data))
}
