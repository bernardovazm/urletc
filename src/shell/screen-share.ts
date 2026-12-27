// Screen sharing belongs to the browser. The window that lists screens, windows and tabs,
// the audio checkbox on it and the permission prompt are all the browser's; this app only
// receives whatever track comes back. What differs between browsers is whether audio can
// be captured alongside the picture, which is the thing people actually want when they
// share a tab, so the copy below is derived from a capability probe rather than from a
// user-agent string.

import { t } from '../core/i18n'
import { el } from './ui'

export interface ScreenShareSupport {
  /** getDisplayMedia exists on MediaDevices at all. */
  capture: boolean
  /** The browser reports `suppressLocalAudioPlayback`, which the Screen Capture spec
   *  defines only for audio tracks produced by getDisplayMedia. Reporting it is the
   *  closest the API comes to stating that display audio is implemented. */
  audio: boolean
  /** One line, short enough to serve as a title attribute or a <summary>. */
  line: string
  /** The rest, revealed on demand. */
  detail: string[]
}

const picker = () => t('The list of screens, windows and tabs, its audio checkbox and the permission prompt all belong to the browser. Nothing in this app changes what it offers.')
const split = () => t('Chrome, Edge and Brave capture the audio of a shared tab. Firefox and LibreWolf capture picture only.')

/**
 * What getDisplayMedia is asked for. Members a browser does not know are ignored.
 * - frameRate 60: the browser takes 30 when nothing is asked, and a share with sound cannot be
 *   raised later. What is sent is limited per viewer (p2p/uplink.ts), and a still screen makes
 *   no frames at any rate.
 * - windowAudio 'window' (Chrome 141): a shared window offers its own sound rather than
 *   the whole system's, so a game can be shared without the call playing beside it.
 * - systemAudio 'include': an entire screen still offers the system's sound where the
 *   platform has it.
 * - restrictOwnAudio: that system sound leaves out what this tab plays, the room's own
 *   voices, which would otherwise reach the room again as an echo.
 * - echoCancellation, noiseSuppression, autoGainControl off and two channels: Chromium treats
 *   shared sound as a microphone unless told not to, on by default and in mono, and what is
 *   made to pull a voice out of a room takes music for noise.
 * - selfBrowserSurface 'exclude': this tab is left out of the list. Sharing it shows the
 *   stage inside itself, endlessly, and it is never what anyone meant to pick.
 * - surfaceSwitching 'include': Chrome offers "Share this tab instead" on its bar, so the
 *   shared tab can be changed without stopping and starting again.
 */
export const DISPLAY_MEDIA_OPTIONS = {
  video: { frameRate: { ideal: 60, max: 60 } },
  audio: { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
  windowAudio: 'window',
  systemAudio: 'include',
  selfBrowserSurface: 'exclude',
  surfaceSwitching: 'include',
} as DisplayMediaStreamOptions

/** Probe on every call: a cached answer would survive a browser that gains the capability
 *  mid-session, and the probe is two property reads. */
export function screenShareSupport(): ScreenShareSupport {
  // Undefined on an insecure origin, where the whole interface is withheld.
  const md = navigator.mediaDevices as MediaDevices | undefined
  const capture = typeof md?.getDisplayMedia === 'function'
  const constraints = (md?.getSupportedConstraints?.() ?? {}) as Record<string, boolean | undefined>
  const audio = capture && constraints.suppressLocalAudioPlayback === true
  if (!capture) return { capture, audio, line: t('This browser exposes no screen capture.'), detail: [picker(), split()] }
  if (audio) {
    return {
      capture,
      audio,
      line: t('Your browser runs the picker, and this one can capture audio along with the picture.'),
      // Which surface carries the checkbox is settled inside the picker, and no API
      // reports it beforehand, so the copy says that instead of guessing.
      detail: [
        picker(),
        t(
          'Audio is offered only where the browser allows it, and only when you tick the box there: a tab carries its own sound; from Chrome 141 a window can carry its own sound alone, such as a game without the voice call running beside it; an entire screen carries everything the computer plays, such as a call in another app, on the systems that offer it, apart from the sound of this tab. Which entries offer it is decided inside the picker, so it cannot be read here in advance.',
        ),
        t('With the urletc app open on a Windows computer, in the same room, an entire screen can leave the sound of chosen programs out, Discord to begin with.'),
        split(),
      ],
    }
  }
  return {
    capture,
    audio,
    line: t('Your browser runs the picker, and this one reports no audio capture, so picture only.'),
    detail: [picker(), t('With no audio capture reported, a share carries picture only, and sound playing in the shared tab stays on this machine.'), split()],
  }
}

/** The same note for every screen-share affordance: one line in the summary, the rest
 *  behind it. A <details> rather than a title attribute wherever there is room for a
 *  block, since a tooltip is unreachable by touch and cannot hold three lines. */
export function screenShareNote(): HTMLElement {
  const cap = screenShareSupport()
  const summary = el('summary', {}, [el('span', { class: 'chev', text: '>', 'aria-hidden': 'true' }), el('span', { text: cap.line })])
  const body = el(
    'div',
    { class: 'note-body' },
    cap.detail.map((t) => el('div', { class: 'muted small', text: t })),
  )
  return el('details', { class: 'note' }, [summary, body])
}
