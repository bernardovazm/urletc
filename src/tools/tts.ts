import type { ToolContext, ToolModule } from '../shell/registry'
import { button, el, toast } from '../shell/ui'

// Default TTS uses the browser's built-in SpeechSynthesis, filtered to on-device
// (localService) voices only. Cloud voices silently POST text off-device, which breaks
// privacy-by-default (ARCHITECTURE section 4.4). Kokoro is a planned opt-in add-on with
// higher quality behind a large download and explicit consent.

// Per-card cleanup keyed by container. The cached module is shared across open cards, so a
// module-level handle would let one card's teardown detach another card's listener.
const cleanups = new WeakMap<HTMLElement, () => void>()

// Chrome can stop speaking partway through a long utterance, so the
// text is queued sentence by sentence, joined up to MAX_CHUNK characters, and a sentence
// longer than that is cut at its last space before the limit.
const MAX_CHUNK = 200
export function speechChunks(text: string): string[] {
  const out: string[] = []
  let cur = ''
  const push = (s: string) => {
    if (cur && cur.length + s.length > MAX_CHUNK) {
      out.push(cur.trim())
      cur = ''
    }
    cur += s
  }
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)) {
    let rest = segment
    while (rest.length > MAX_CHUNK) {
      const space = rest.lastIndexOf(' ', MAX_CHUNK)
      const cut = space > 0 ? space + 1 : MAX_CHUNK - (/[\uD800-\uDBFF]/.test(rest[MAX_CHUNK - 1]) ? 1 : 0)
      push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    push(rest)
  }
  if (cur.trim()) out.push(cur.trim())
  return out.filter(Boolean)
}

const tool: ToolModule = {
  activate(container: HTMLElement, ctx: ToolContext) {
    if (!('speechSynthesis' in window)) {
      container.append(el('p', { class: 'muted', text: 'SpeechSynthesis is not supported in this browser.' }))
      return
    }

    const input = el('textarea', { placeholder: 'Text to speak' }) as HTMLTextAreaElement
    const voiceSel = el('select') as HTMLSelectElement
    const rate = el('input', { type: 'range', min: '0.5', max: '2', step: '0.1', value: '1' }) as HTMLInputElement
    const note = el('div', { class: 'muted small' })
    // Some platforms, Chrome on Linux among them, ship no on-device voices, so the
    // private default would render an empty list. Cloud voices stay opt-in and labelled.
    const cloudChk = el('input', { type: 'checkbox' }) as HTMLInputElement
    let shownVoices: SpeechSynthesisVoice[] = []

    const fillVoices = () => {
      const all = speechSynthesis.getVoices()
      const local = all.filter((v) => v.localService)
      shownVoices = cloudChk.checked ? all : local
      voiceSel.replaceChildren(...shownVoices.map((v, i) => el('option', { value: String(i), text: `${v.name} (${v.lang}${v.localService ? '' : ', cloud'})` })))
      note.textContent = shownVoices.length
        ? cloudChk.checked
          ? `${shownVoices.length} voice(s). Cloud voices send the text to the browser vendor to synthesize.`
          : `${shownVoices.length} on-device voice(s). Text never leaves this device.`
        : local.length === 0 && all.length > 0
          ? 'This platform has no on-device voices. Tick Show cloud voices to use the browser-vendor ones.'
          : 'No voices found yet. Voice lists load asynchronously and appear in a moment.'
    }
    fillVoices()
    speechSynthesis.addEventListener('voiceschanged', fillVoices)
    cloudChk.addEventListener('change', fillVoices)

    const speak = () => {
      speechSynthesis.cancel()
      const v = shownVoices[Number(voiceSel.value)]
      for (const part of speechChunks(input.value)) {
        const u = new SpeechSynthesisUtterance(part)
        if (v) u.voice = v
        u.rate = Number(rate.value)
        // Stop and a new Speak cancel the queue, and every queued part reports that.
        u.onerror = (e) => {
          if (e.error !== 'interrupted' && e.error !== 'canceled') toast('Speech failed')
        }
        speechSynthesis.speak(u)
      }
    }

    const pasteAndSpeak = async () => {
      try {
        input.value = await ctx.clipboard.readText()
        speak()
      } catch {
        toast('Clipboard read blocked')
      }
    }

    container.append(
      input,
      el('div', { class: 'row' }, [
        el('label', { class: 'row' }, [el('span', { text: 'Voice' }), voiceSel]),
        el('label', { class: 'row' }, [el('span', { text: 'Rate' }), rate]),
        el('label', { class: 'row small' }, [cloudChk, el('span', { text: 'Show cloud voices' })]),
      ]),
      el('div', { class: 'row' }, [
        button('Speak', speak, 'primary', 'Speak the text above'),
        button('Paste & speak', () => void pasteAndSpeak(), 'ghost', 'Read the clipboard and speak it'),
        button('Pause', () => speechSynthesis.pause(), 'ghost'),
        button('Resume', () => speechSynthesis.resume(), 'ghost'),
        button('Stop', () => speechSynthesis.cancel(), 'ghost'),
      ]),
      note,
    )

    cleanups.set(container, () => {
      speechSynthesis.cancel()
      speechSynthesis.removeEventListener('voiceschanged', fillVoices)
    })
  },
  deactivate(container: HTMLElement) {
    cleanups.get(container)?.()
    cleanups.delete(container)
  },
}

export default tool
