import { Camera, Circle, CircleStop, Download, Mic, RefreshCw, Volume2 } from 'lucide'
import { t } from '../core/i18n'
import { icon } from '../shell/icons'
import type { ToolModule } from '../shell/registry'
import { openMic, type MicLine } from '../shell/mic'
import { micSettings } from '../shell/mic-settings'
import { button, el, setLabel, toast } from '../shell/ui'

// Pre-meeting gear check, in-app: see yourself, watch the mic level, hear yourself through
// a delayed loopback so the echo is distinguishable from your own voice, record a short
// sample to play back or download, and beep the speakers. Everything stays on-device.

// Per-card teardown, keyed by container. Several open cards share this module object, so a
// module-scoped handle would let a second card's teardown clobber the first's.
const cleanups = new WeakMap<HTMLElement, () => void>()

const tool: ToolModule = {
  activate(container: HTMLElement) {
    let stream: MediaStream | null = null
    let mic = '' // the microphone's name
    let ac: AudioContext | null = null
    let raf = 0
    let loop: { src: MediaStreamAudioSourceNode; delay: DelayNode } | null = null
    let recorder: MediaRecorder | null = null
    let recInterval = 0
    let lastUrl = ''
    // Bumped by every stopAll, so a start() whose getUserMedia resolves after a newer
    // start, a Stop or the card closing can tell, and stops the stream it was handed.
    // Without it that stream stays live with no control left that reaches it.
    let gen = 0

    const video = el('video', { class: 'preview mirror', autoplay: '', playsinline: '' }) as HTMLVideoElement
    video.muted = true
    const meterFill = el('div', { class: 'meter-fill' })
    const meter = el('div', { class: 'meter', title: t('Mic level') }, [meterFill])
    const status = el('div', { class: 'muted small', text: t('Everything runs on this device; nothing is uploaded.') })
    const info = el('div', { class: 'muted small row gap' })
    const camSel = el('select', { title: t('Camera') }) as HTMLSelectElement
    const micSel = el('select', { title: t('Microphone') }) as HTMLSelectElement
    const results = el('div', { class: 'stack' })

    const fillDevices = async () => {
      try {
        const devs = await navigator.mediaDevices.enumerateDevices()
        const fill = (kind: MediaDeviceKind, sel: HTMLSelectElement, label: (n: number) => string, first: HTMLElement[] = []) => {
          const cur = sel.value
          const found = devs.filter((d) => d.kind === kind && (!first.length || (d.deviceId && d.deviceId !== 'default')))
          sel.replaceChildren(...first, ...found.map((d, i) => el('option', { value: d.deviceId, text: d.label || label(i + 1) })))
          if (cur) sel.value = cur
        }
        fill('videoinput', camSel, (n) => t('Camera {n}', { n }))
        // The one a room gets, unless another is picked here.
        fill('audioinput', micSel, (n) => t('Microphone {n}', { n }), [el('option', { value: '', text: t('Default microphone') })])
      } catch {
        /* enumeration blocked until permission is granted */
      }
    }

    const stopAll = () => {
      gen++
      cancelAnimationFrame(raf)
      if (recInterval) {
        window.clearInterval(recInterval)
        recInterval = 0
      }
      try {
        if (recorder?.state === 'recording') recorder.stop()
      } catch {
        /* already stopped */
      }
      recorder = null
      loop?.src.disconnect()
      loop?.delay.disconnect()
      loop = null
      loopChk.checked = false
      if (ac) {
        void ac.close()
        ac = null
      }
      stream?.getTracks().forEach((tr) => tr.stop())
      stream = null
      video.srcObject = null
      video.classList.add('hidden')
      meterFill.style.width = '0%'
      startBtn.textContent = t('Start test')
    }

    const start = async () => {
      stopAll()
      const my = gen
      status.textContent = t('Requesting camera and microphone...')
      // Opened as a room gets it, so what is heard here is what the others hear.
      const device = micSel.value || undefined
      const onStale = () => void (stream && start())
      const videoC: MediaStreamConstraints['video'] = camSel.value ? { deviceId: { exact: camSel.value } } : true
      let got: MicLine
      let micOnly = false
      try {
        got = await openMic({ device, video: videoC, onStale })
      } catch {
        try {
          got = await openMic({ device, onStale })
          micOnly = true
        } catch {
          if (my === gen) status.textContent = t('Microphone/camera denied or unavailable. Check the browser permission prompt.')
          return
        }
      }
      if (my !== gen) {
        got.stream.getTracks().forEach((tr) => tr.stop())
        return
      }
      stream = got.stream
      mic = got.label
      if (micOnly) toast(t('Camera unavailable. Testing the mic only'))
      await fillDevices() // device labels only appear after permission
      if (my !== gen) return // stopAll ran meanwhile and already stopped this stream
      const vt = stream.getVideoTracks()[0]
      const at = stream.getAudioTracks()[0]
      if (vt) {
        video.srcObject = stream
        video.classList.remove('hidden')
      }
      const vs = vt?.getSettings()
      info.replaceChildren(
        el('span', { class: 'with-icon' }, [
          icon(Camera),
          vt
            ? vs?.frameRate
              ? t('{label} ({width}x{height} @ {rate} fps)', { label: vt.label || t('camera'), width: vs?.width ?? '?', height: vs?.height ?? '?', rate: Math.round(vs.frameRate) })
              : t('{label} ({width}x{height})', { label: vt.label || t('camera'), width: vs?.width ?? '?', height: vs?.height ?? '?' })
            : t('no camera'),
        ]),
        el('span', { class: 'with-icon' }, [icon(Mic), at ? mic || t('microphone') : t('no microphone')]),
      )
      if (at) {
        ac = new AudioContext()
        const src = ac.createMediaStreamSource(new MediaStream([at]))
        const an = ac.createAnalyser()
        an.fftSize = 512
        src.connect(an)
        const buf = new Float32Array(an.fftSize)
        const tick = () => {
          an.getFloatTimeDomainData(buf)
          let peak = 0
          for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]))
          meterFill.style.width = `${Math.min(100, Math.round(peak * 140))}%`
          meterFill.classList.toggle('hot', peak > 0.9)
          raf = requestAnimationFrame(tick)
        }
        tick()
      }
      status.textContent = t('Live. Speak, and the level bar should move. If the picture and the bar look right, you are meeting-ready.')
      setLabel(startBtn, [icon(RefreshCw), t('Restart')])
    }

    const startBtn = button(t('Start test'), () => void start(), 'primary', t('Turn the camera and microphone on locally; nothing is shared'))

    // Loopback routes the mic to the speakers a beat later, so the delay separates the
    // echo from your own voice. Needs headphones, or it feeds back.
    const loopChk = el('input', { type: 'checkbox' }) as HTMLInputElement
    loopChk.addEventListener('change', () => {
      if (!ac || !stream?.getAudioTracks().length) {
        loopChk.checked = false
        toast(t('Start the test first'))
        return
      }
      if (loopChk.checked) {
        const src = ac.createMediaStreamSource(new MediaStream(stream.getAudioTracks()))
        const delay = ac.createDelay(1)
        delay.delayTime.value = 0.25
        src.connect(delay)
        delay.connect(ac.destination)
        loop = { src, delay }
      } else {
        loop?.src.disconnect()
        loop?.delay.disconnect()
        loop = null
      }
    })

    const record = () => {
      if (!stream) {
        toast(t('Start the test first'))
        return
      }
      if (recorder) return
      const isVideo = stream.getVideoTracks().length > 0
      const chunks: Blob[] = []
      const r = new MediaRecorder(stream)
      recorder = r
      r.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data)
      }
      r.onstop = () => {
        recorder = null
        setLabel(recBtn, [icon(Circle, 'rec'), t('Record 5s sample')])
        const blob = new Blob(chunks, { type: chunks[0]?.type || (isVideo ? 'video/webm' : 'audio/webm') })
        if (lastUrl) URL.revokeObjectURL(lastUrl)
        lastUrl = URL.createObjectURL(blob)
        const media = el(isVideo ? 'video' : 'audio', { controls: '', class: isVideo ? 'preview' : '' }) as HTMLMediaElement
        media.src = lastUrl
        results.replaceChildren(
          el('div', { class: 'muted small', text: t('Play it back. This is exactly what others would get.') }),
          media,
          el('a', { href: lastUrl, download: `device-check-${Date.now()}.webm`, class: 'small with-icon' }, [icon(Download), t('Download recording')]),
        )
      }
      r.start()
      let left = 5
      setLabel(recBtn, [icon(CircleStop), t('Recording {s}s', { s: left })])
      recInterval = window.setInterval(() => {
        left--
        setLabel(recBtn, [icon(CircleStop), t('Recording {s}s', { s: left })])
        if (left <= 0) {
          window.clearInterval(recInterval)
          recInterval = 0
          if (r.state === 'recording') r.stop()
        }
      }, 1000)
    }
    const recBtn = button([icon(Circle, 'rec'), t('Record 5s sample')], record, 'ghost', t('Record the mic and camera, then play it back or download it'))

    // Speaker check, a short beep through the default output.
    const tone = () => {
      const a = ac ?? new AudioContext()
      const osc = a.createOscillator()
      const g = a.createGain()
      g.gain.value = 0.08
      osc.frequency.value = 440
      osc.connect(g)
      g.connect(a.destination)
      osc.start()
      osc.stop(a.currentTime + 0.6)
      if (!ac) osc.onended = () => void a.close()
      toast(t('Playing a beep; if you hear it, output works'))
    }

    for (const sel of [camSel, micSel]) {
      sel.addEventListener('change', () => {
        if (stream) void start() // live switch, so restart on the newly chosen device
      })
    }

    video.classList.add('hidden')
    container.append(
      el('div', { class: 'row' }, [
        startBtn,
        button(
          [icon(CircleStop), t('Stop')],
          () => {
            stopAll()
            status.textContent = t('Stopped. Camera and microphone are off.')
          },
          'ghost',
          t('Turn the camera and microphone off'),
        ),
        button([icon(Volume2), t('Test speakers')], tone, 'ghost', t('Play a short beep through the default output')),
        recBtn,
      ]),
      el('div', { class: 'row' }, [
        el('label', { class: 'row small' }, [el('span', { text: t('Camera') }), camSel]),
        el('label', { class: 'row small' }, [el('span', { text: t('Mic') }), micSel]),
      ]),
      el('details', { class: 'small' }, [el('summary', { text: t('Microphone settings') }), micSettings({ device: false })]),
      status,
      video,
      meter,
      el('label', { class: 'row small' }, [loopChk, el('span', { text: t('Hear myself, delayed by a quarter second. Wear headphones, open speakers will feed back') })]),
      info,
      results,
    )
    void fillDevices()

    cleanups.set(container, () => {
      // A recording still running when the card closes stops below and would mint a URL
      // nothing revokes, so its handler is detached first.
      if (recorder) recorder.onstop = null
      stopAll()
      if (lastUrl) URL.revokeObjectURL(lastUrl)
    })
  },

  deactivate(container: HTMLElement) {
    cleanups.get(container)?.()
    cleanups.delete(container)
  },
}

export default tool
