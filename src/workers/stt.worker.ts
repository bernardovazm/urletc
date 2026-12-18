/// <reference lib="webworker" />
// Whisper speech-to-text via transformers.js, off the main thread (ARCHITECTURE section 4.3).
// Excluded from the app tsconfig because it runs in a worker global scope, and built by Vite.
// Receives 16 kHz mono Float32 audio plus model and language, posts back status, progress
// and result. Models load at a pinned Hugging Face commit (REVISIONS), and every file is
// checked against the byte length and SHA-256 kept for it in this repo (FILES) before
// transformers.js reads it, so neither a later push to the repo, the host serving other
// bytes for that commit, nor a stored copy changes what runs here.

import { pipeline, Tensor } from '@huggingface/transformers'
// The model pins and digests, and the loader that holds every file to them (hf-pin.ts).
import { FILES, MODEL_CACHE, REVISIONS } from './stt-assets'
import { pinModels } from './hf-pin'

// The cache name is fixed in stt-assets.ts.
pinModels({ revisions: REVISIONS, files: FILES, cacheName: MODEL_CACHE, onProgress: progress })

// One load per model, shared by every request for it. Switching models disposes the
// previous pipeline: its ONNX sessions held hundreds of MB in this shared worker. Not
// while a request is still transcribing with it, since STT cards share this worker, so
// the last such request disposes it when it ends.
let loading = null // { model, promise, users, superseded, settled }
const waiting = new Set() // request ids waiting on a load, each told its download progress
function progress(data) {
  for (const wid of waiting) postMessage({ id: wid, type: 'progress', data })
}

// transformers.js 4.3.2 does not detect the language: with none given, Whisper is prompted
// with <|en|>, which transcribes English and turns any other speech into an English
// rendering of it. So "auto" is done here, the way Whisper itself does it: one decoder step
// after <|startoftranscript|> on the first 30 s, and the most likely language token wins.
// Decoding settings per model against loops (see the transcriber call). tiny still looped
// with the penalty alone ("ter que ter que ..." to the end of a chunk), so it also bans
// repeating any 3-token sequence.
const ANTI_LOOP = {
  'Xenova/whisper-tiny': { repetition_penalty: 1.15, no_repeat_ngram_size: 3 },
  'Xenova/whisper-base': { repetition_penalty: 1.15 },
}

/** Any run of 1 to 8 words repeated more than twice in a row is cut to one occurrence. The
 *  last guard against a decoding loop, for whatever the settings above miss. */
function collapseRepeats(text) {
  const words = text.split(/\s+/).filter(Boolean)
  const key = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  for (let n = 8; n >= 1; n--) {
    const out = []
    for (let i = 0; i < words.length;) {
      let reps = 1
      while (i + (reps + 1) * n <= words.length && words.slice(i + reps * n, i + (reps + 1) * n).every((w, k) => key(w) === key(words[i + k]))) reps++
      if (reps > 2 && words.slice(i, i + n).some((w) => key(w))) {
        out.push(...words.slice(i, i + n))
        i += reps * n
      } else {
        out.push(words[i])
        i++
      }
    }
    words.splice(0, words.length, ...out)
  }
  return words.join(' ')
}

async function detectLanguage(transcriber, audio) {
  const { model, processor } = transcriber
  const gc = model.generation_config
  const langs = gc?.lang_to_id
  const sot = gc?.decoder_start_token_id
  if (!langs || typeof sot !== 'number') return null
  const { input_features } = await processor(audio.subarray(0, 16000 * 30))
  const { logits } = await model({ input_features, decoder_input_ids: new Tensor('int64', BigInt64Array.from([BigInt(sot)]), [1, 1]) })
  const row = logits.data.subarray(logits.data.length - logits.dims[logits.dims.length - 1])
  let best = null
  let bestScore = -Infinity
  for (const [token, tokenId] of Object.entries(langs)) {
    const v = row[tokenId]
    if (v > bestScore) {
      bestScore = v
      best = token
    }
  }
  return best ? best.slice(2, -2) : null // '<|pt|>' -> 'pt'
}

function release(entry) {
  if (--entry.users > 0 || !entry.superseded) return
  void entry.promise.then((p) => p?.dispose?.()).catch(() => {})
}

self.onmessage = async (e) => {
  const { id, audio, model, language } = e.data
  const post = (m) => postMessage({ id, ...m }) // echo the request id so callers can demux
  let entry = null
  try {
    if (!Object.hasOwn(REVISIONS, model)) throw new Error(`model not allowed: ${model}`)
    if (!loading || loading.model !== model) {
      const prev = loading
      if (prev) {
        prev.superseded = true
        if (prev.users === 0) void prev.promise.then((p) => p?.dispose?.()).catch(() => {})
      }
      const next = {
        model,
        users: 0,
        superseded: false,
        settled: false,
        promise: pipeline('automatic-speech-recognition', model, {
          dtype: 'q8',
          progress_callback: progress,
        }),
      }
      next.promise.then(
        () => (next.settled = true),
        () => {
          if (loading === next) loading = null
        },
      )
      loading = next
    }
    entry = loading
    entry.users++
    // Every request waiting on a load hears about it, not only the one that started it.
    waiting.add(id)
    // `step` is for a page that words the status in its own language (tools/stt); `text` is the
    // English line for one that shows it as it is.
    if (!entry.settled) post({ type: 'status', step: 'load', text: 'Loading model. First run downloads and caches it...' }) // i18n-ignore
    let transcriber
    try {
      transcriber = await entry.promise
    } finally {
      waiting.delete(id)
    }
    let lang = language || null
    let detected = false
    if (!lang) {
      post({ type: 'status', step: 'detect', text: 'Detecting the language...' }) // i18n-ignore
      lang = await detectLanguage(transcriber, audio).catch(() => null)
      detected = !!lang
    }
    post({ type: 'status', step: 'transcribe', text: 'Transcribing...' }) // i18n-ignore
    const out = await transcriber(audio, {
      chunk_length_s: 30,
      stride_length_s: 5,
      language: lang,
      task: 'transcribe',
      // Greedy decoding on the smaller models falls into loops on unclear speech, one phrase
      // repeated to the end of the chunk; a Portuguese voice note came back with "que eu vou
      // lá" 80 times. A mild penalty ends the loop and leaves clear speech as it was.
      ...(ANTI_LOOP[model] ?? {}),
    })
    const text = Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text
    post({ type: 'result', text: typeof text === 'string' ? collapseRepeats(text) : '', language: lang, detected, model })
  } catch (err) {
    post({ type: 'error', message: err && err.message ? err.message : String(err) })
  } finally {
    if (entry) release(entry)
  }
}
