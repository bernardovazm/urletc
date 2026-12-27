// The microphone's choices (mic.ts), in the three places they are looked for: Settings, the button
// beside a live microphone, and the device check. Every copy follows the others.

import { t } from '../core/i18n'
import { MAX_VOLUME, MIC_EVENT, micPrefs, setMicPrefs, TROUBLE_EVENT, voiceTrouble, type MicNoise, type MicPrefs, type MicProfile } from './mic'
import { el } from './ui'

const PROFILES = (): [MicProfile, string, string][] => [
  ['voice', t('Voice isolation'), t('Takes out keyboards, fans and other noise, on this device. People talking near you are still heard.')],
  ['standard', t('Standard'), t("The browser's own noise reduction.")],
  ['studio', t('Studio'), t('Everything the microphone picks up, with no processing. Wear headphones.')],
  ['custom', t('Custom'), t('Choose each part yourself.')],
]
const TROUBLE = () => ({
  '': '',
  failed: t("Voice isolation could not start here, so the browser's own noise reduction is in use."),
  slow: t("This device is too busy for voice isolation now, so the browser's own noise reduction is in use."),
})

let copies = 0

/** `device`: with the choice of microphone, for where the page has none of its own. */
export function micSettings({ device = true } = {}): HTMLElement {
  const box = el('div', { class: 'stack mic-settings' })
  void micPrefs().then((prefs) => box.append(...build(box, prefs, device)))
  return box
}

function build(box: HTMLElement, prefs: MicPrefs, withDevice: boolean): HTMLElement[] {
  const group = `mic-profile-${++copies}`
  const save = (change: Partial<MicPrefs>) => {
    prefs = { ...prefs, ...change }
    void setMicPrefs(prefs)
  }
  const custom = (change: Partial<MicPrefs['custom']>) => save({ custom: { ...prefs.custom, ...change } })

  const devices = el('select', { class: 'full mic-device', 'aria-label': t('Microphone') }) as HTMLSelectElement
  devices.addEventListener('change', () => save({ device: devices.value }))
  const fill = async () => {
    const found = await navigator.mediaDevices.enumerateDevices().catch(() => [])
    // Unnamed until the microphone was allowed once; Chromium lists its default a second time.
    const mics = found.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.label)
    devices.replaceChildren(el('option', { value: '', text: t('Default microphone') }), ...mics.map((d) => el('option', { value: d.deviceId, text: d.label })))
    devices.value = mics.some((d) => d.deviceId === prefs.device) ? prefs.device : ''
  }

  const radios = PROFILES().map(([id, name, what]) => {
    const radio = el('input', { type: 'radio', name: group, value: id }) as HTMLInputElement
    radio.addEventListener('change', () => save({ profile: id }))
    return {
      id,
      radio,
      row: el('label', { class: 'choice' }, [radio, el('span', { class: 'stack' }, [el('strong', { text: name }), el('span', { class: 'muted small', text: what })])]),
    }
  })

  const noise = el('select', { class: 'mic-noise' }, [
    el('option', { value: 'voice', text: t('Voice isolation') }),
    el('option', { value: 'browser', text: t("The browser's own") }),
    el('option', { value: 'off', text: t('Off') }),
  ]) as HTMLSelectElement
  noise.addEventListener('change', () => custom({ noise: noise.value as MicNoise }))
  const check = (cls: string, text: string, set: (on: boolean) => void) => {
    const box = el('input', { type: 'checkbox', class: cls }) as HTMLInputElement
    box.addEventListener('change', () => set(box.checked))
    return { box, row: el('label', { class: 'row small' }, [box, el('span', { text })]) }
  }
  const echo = check('mic-echo', t('Take out what the speakers play (echo cancellation)'), (echo) => custom({ echo }))
  const gain = check('mic-gain', t('Even out how loud you are (automatic gain)'), (gain) => custom({ gain }))
  const volume = el('input', { type: 'range', class: 'mic-volume', min: '0', max: String(MAX_VOLUME * 100), step: '5' }) as HTMLInputElement
  const percent = el('span', { class: 'muted small tabular' })
  const showPercent = () => (percent.textContent = `${volume.value}%`)
  volume.addEventListener('input', () => {
    showPercent()
    custom({ volume: Number(volume.value) / 100 })
  })
  const parts = el('div', { class: 'stack mic-custom' }, [
    el('label', { class: 'row small' }, [el('span', { text: t('Noise reduction') }), noise]),
    echo.row,
    gain.row,
    el('label', { class: 'row small' }, [el('span', { text: t('Volume') }), volume, percent]),
  ])
  const note = el('p', { class: 'small warn-line mic-trouble', role: 'status' })

  const show = () => {
    for (const r of radios) r.radio.checked = r.id === prefs.profile
    parts.classList.toggle('hidden', prefs.profile !== 'custom')
    noise.value = prefs.custom.noise
    echo.box.checked = prefs.custom.echo
    gain.box.checked = prefs.custom.gain
    if (document.activeElement !== volume) volume.value = String(Math.round(prefs.custom.volume * 100))
    showPercent()
    note.textContent = TROUBLE()[voiceTrouble()]
    note.classList.toggle('hidden', !note.textContent)
  }
  show()
  void fill()

  // Taken off with the card or the window it is in, which tell nobody: noticed at the next event.
  const listen = (target: EventTarget, event: string, f: (e: Event) => void) => {
    const on = (e: Event) => (box.isConnected ? f(e) : target.removeEventListener(event, on))
    target.addEventListener(event, on)
  }
  listen(window, MIC_EVENT, (e) => {
    prefs = (e as CustomEvent<MicPrefs>).detail
    show()
    if (devices.value !== prefs.device) void fill()
  })
  listen(window, TROUBLE_EVENT, show)
  if (withDevice && navigator.mediaDevices) listen(navigator.mediaDevices, 'devicechange', () => void fill())

  return [
    ...(withDevice ? [devices] : []),
    el(
      'div',
      { class: 'choices', role: 'radiogroup', 'aria-label': t('How your microphone sounds') },
      radios.map((r) => r.row),
    ),
    parts,
    note,
  ]
}
