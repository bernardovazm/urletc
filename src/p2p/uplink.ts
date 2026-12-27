// What each outgoing picture is asked to be: how many bits, how many frames, which encoder, and
// what to give up first when there is not enough of something. The loop that reads the statistics
// and writes the answer is in session.ts; the decisions are here, and scripts/units-check.mjs
// runs them without a browser.
//
// Left alone, Chromium sends any picture above 960x540 at 2.5 Mb/s at most, whatever the link
// carries, and codes it with VP8 on the processor, beside the game being shared. A shared screen
// keeps its size there and loses frames instead ('balanced' is read as 'maintain-resolution' for
// a screen). That is right for a document and unwatchable for a game.

export type SourceClass = 'cam' | 'screen'
/** What the person sharing chose under "Optimize for". */
export type ShareMode = 'auto' | 'detail' | 'motion' | 'max'

/** What one outgoing track is and does, shared by every connection that carries it. */
interface TrackState {
  mode: ShareMode
  /** In auto: the picture has been moving for a while (a game, a video). */
  moving: boolean
  busyFrom: number
  busyAt: number
  rates: Map<string, SentRate>
}
/** What one viewer is being sent, for the line under the picture. */
export interface SentRate {
  width: number
  height: number
  fps: number
  bps: number
  hardware: boolean
  limit: 'none' | 'cpu' | 'bandwidth'
  at: number
}
const tracks = new WeakMap<MediaStreamTrack, TrackState>()
function stateOf(track: MediaStreamTrack): TrackState {
  let s = tracks.get(track)
  if (!s) tracks.set(track, (s = { mode: 'auto', moving: false, busyFrom: 0, busyAt: 0, rates: new Map() }))
  return s
}

const HINT = { auto: '', detail: 'detail', motion: 'motion', max: 'motion' } as const
export const shareMode = (track: MediaStreamTrack): ShareMode => stateOf(track).mode
export const isMoving = (track: MediaStreamTrack): boolean => stateOf(track).moving
export function setShareMode(track: MediaStreamTrack, mode: ShareMode): void {
  const s = stateOf(track)
  s.mode = mode
  s.moving = false
  s.busyFrom = s.busyAt = 0
  hint(track, HINT[mode])
}
/** Assigned only on a change: each one rebuilds the encoder. */
function hint(track: MediaStreamTrack, value: string): void {
  if ('contentHint' in track && track.contentHint !== value) track.contentHint = value
}

// --- Auto: is it a game or a document? ---
// Judged by what is sent, and not by frames alone: a mouse crossing a still page makes 30 frames a
// second of nearly nothing.
const BUSY_FPS = 10
const BUSY_BPS = 1_200_000
const BUSY_FOR = 4_000 // this long before it counts as moving
const BUSY_GAP = 5_000 // a pause this short does not start the count again
const STILL_FOR = 30_000 // and this long without before it counts as still

/** One reading of a sender. */
export interface Reading {
  sourceFps: number
  /** What it sends, what it may send at most, and what the link is thought to carry (0: unknown). */
  bps: number
  asked: number
  link: number
  /** The encoder has fewer bits than it wants: limited by the link, or the picture is in blocks. */
  starved: boolean
}
/** Whether that much goes out only for a picture that moves. A sender held to little, by its limit
 *  or by its link, is judged by how much of that little it takes. */
const isBusy = (r: Reading) => r.sourceFps >= BUSY_FPS && (r.bps >= Math.min(BUSY_BPS, r.asked / 2) || (r.starved && r.link > 0 && r.bps >= 0.6 * r.link))

/** One reading of a track in auto. True while its picture counts as moving. */
export function noteMotion(s: { moving: boolean; busyFrom: number; busyAt: number }, now: number, r: Reading): boolean {
  if (isBusy(r)) {
    if (now - s.busyAt > BUSY_GAP) s.busyFrom = now
    s.busyAt = now
    if (now - s.busyFrom >= BUSY_FOR) s.moving = true
  } else if (s.moving && now - s.busyAt >= STILL_FOR) s.moving = false
  return s.moving
}
export function watchMotion(track: MediaStreamTrack, now: number, r: Reading): void {
  const s = stateOf(track)
  if (s.mode === 'auto') hint(track, noteMotion(s, now, r) ? 'motion' : '')
}

// --- Sound ---
// Left alone, Chromium codes any sound as speech: Opus in mono at 32 kbit/s, and once a twentieth of
// the packets are lost it narrows what is heard to make room for a second copy of it.

/** Marks a track as music rather than speech, before it is sent. */
export function markSound(stream: MediaStream): void {
  for (const track of stream.getAudioTracks()) if ('contentHint' in track) track.contentHint = 'music'
}
export const isSound = (track: MediaStreamTrack | null | undefined): boolean => track?.kind === 'audio' && track.contentHint === 'music'
/** Bits for the sound of a share, stereo. `link` is what the connection is thought to carry, 0 when
 *  unknown: on a poor one the picture needs them more. */
export const soundBits = (mode: ShareMode, relayed: boolean, link: number): number => (link > 0 && link < 800_000 ? 64_000 : relayed ? 96_000 : mode === 'max' ? 256_000 : 160_000)
const raw = new WeakSet<MediaStreamTrack>()
/** Marks a microphone that goes out as it was picked up. */
export const markRaw = (track: MediaStreamTrack, on: boolean): void => void (on ? raw.add(track) : raw.delete(track))
export const isRaw = (track: MediaStreamTrack): boolean => raw.has(track)
/** Bits for a microphone, in mono. Chromium's own 32 kbit/s is heard as a phone call beside what
 *  other voice programs send. `asPicked`: with nothing taken out there is more in it. `link` is 0 for a
 *  call without a picture, whose estimate stays where it starts whatever the connection carries. */
export const voiceBits = (asPicked: boolean, link: number): number => (link > 0 && link < 800_000 ? 32_000 : asPicked ? 128_000 : 64_000)

/** A description with the Opus parameters of each audio section passed through `edit`, which gets the
 *  section's mid. They say what the side that made the description wants to receive. */
export function opusLines(sdp: string, edit: (params: string[], mid: string) => string[]): string {
  return sdp
    .split(/^(?=m=)/m)
    .map((section) => {
      if (!section.startsWith('m=audio')) return section
      const mid = /^a=mid:(\S+)/m.exec(section)?.[1] ?? ''
      const type = /^a=rtpmap:(\d+) opus\/48000\/2/im.exec(section)?.[1]
      return section.replace(
        new RegExp(`^(a=fmtp:${type} )(.*?)(\r?)$`, 'm'),
        (_line, head: string, params: string, end: string) => head + edit(params.split(';'), mid).join(';') + end,
      )
    })
    .join('')
}
/** Both channels are asked for: without it Chromium decodes to one. */
export const wantStereo = (params: string[]): string[] => (params.includes('stereo=1') ? params : [...params, 'stereo=1'])
/** What the other side asks for, read for what goes there: both channels and no second copy for the
 *  sound of a share, and speech as it always was for a microphone. */
export const sendAs = (params: string[], sound: boolean): string[] => [
  ...params.filter((p) => !/^stereo=/.test(p) && !(sound && /^useinbandfec=/.test(p))),
  ...(sound ? ['stereo=1'] : []),
]

// --- The target ---
export interface Target {
  /** The picture may not stutter: frames are kept and pixels given up. */
  moving: boolean
  maxBitrate: number
  maxFps: number
  /** Below this many frames a second something has to give. */
  minFps: number
  /** Divides each side before the loop has shed anything. */
  baseScale: number
  degradation: RTCDegradationPreference
  /** Worth an encoder of the graphics card, where there is one. */
  hardware: boolean
}

/** Chromium's own ceiling, kept for a link through a relay: that traffic is somebody's quota. */
const RELAY_BPS = 2_500_000
const MAX_BPS = 30_000_000
/** Bits for a moving picture, near what video sites ask of H.264: 8 Mb/s for 1080p30, 13 for
 *  1080p60, 21 for 1440p60. Detail grows slower than pixels, and change slower than frames. */
export const bitsFor = (width: number, height: number, fps: number): number => 8_000_000 * ((width * height) / (1920 * 1080)) ** 0.8 * (fps / 30) ** 0.75

export interface Situation {
  kind: SourceClass
  mode: ShareMode
  moving: boolean
  width: number
  height: number
  /** How many get it from here: each has an encoder and an upload of its own. */
  viewers: number
  relayed: boolean
  /** The encoder in use, or the one that will be, is the graphics card's. */
  hardware: boolean
}

export function targetFor(s: Situation): Target {
  const moving = s.kind === 'cam' || s.mode === 'motion' || s.mode === 'max' || (s.mode === 'auto' && s.moving)
  const still = s.kind === 'screen' && !moving
  // Sixty frames and more than 1080 lines take the graphics card, unless they were asked for.
  const heavy = s.hardware || s.mode === 'max'
  const maxFps = s.relayed || s.viewers > 3 ? 30 : s.mode === 'detail' && s.kind === 'screen' ? 15 : still || s.kind === 'cam' || !heavy ? 30 : 60
  const lines = s.viewers > 5 ? 720 : s.viewers > 2 || s.relayed || !heavy ? 1080 : Infinity
  // A document keeps every pixel: scaled down, small text cannot be read.
  const baseScale = still ? 1 : Math.max(1, Math.min(s.width, s.height) / lines)
  const full = bitsFor(s.width / baseScale, s.height / baseScale, Math.max(30, maxFps)) * (s.mode === 'max' && s.kind === 'screen' ? 1.5 : 1)
  // From the third viewer on they share what two would take.
  const share = Math.min(1, 2 / Math.max(1, s.viewers))
  return {
    moving,
    maxBitrate: Math.round(Math.min(s.relayed ? RELAY_BPS : MAX_BPS, Math.max(1_000_000, full * share))),
    maxFps,
    minFps: still ? 8 : s.kind === 'cam' ? 18 : s.mode === 'max' ? 24 : maxFps > 30 ? 36 : 21,
    baseScale,
    degradation: still ? (s.mode === 'detail' ? 'maintain-resolution' : 'balanced') : 'maintain-framerate',
    hardware: s.kind === 'screen' && moving,
  }
}

// --- The encoder ---
/** Codecs worth asking the graphics card for, best first. H.265 is left out: Chromium has no
 *  software to fall back on when the card's encoder or a viewer's decoder gives up. */
const HARDWARE = [/^video\/h264$/i, /^video\/av1$/i, /^video\/vp9$/i]
/** High, then Main, then Baseline. Constrained Baseline (42e0) is coded by the processor in
 *  Chromium on Windows even where the card does the other three, and the browser says which. */
const H264 = ['640', '4d0', '420', '42e']
const h264Rank = (fmtp = '') => H264.indexOf(/profile-level-id=(...)/i.exec(fmtp)?.[1].toLowerCase() ?? '')

export function hardwareOrder<T extends { mimeType: string; sdpFmtpLine?: string }>(codecs: readonly T[]): T[] {
  const rank = (c: T) => HARDWARE.findIndex((re) => re.test(c.mimeType)) * 10 + (/h264/i.test(c.mimeType) ? h264Rank(c.sdpFmtpLine) : 0)
  return codecs
    .filter((c) => HARDWARE.some((re) => re.test(c.mimeType)))
    .filter((c) => !/packetization-mode=0/.test(c.sdpFmtpLine ?? ''))
    .sort((a, b) => rank(a) - rank(b))
}

const asked = new Map<string, Promise<boolean>>()
/** Whether the browser says the graphics card codes this. Asked once per page and size. */
function onCard(codec: RTCRtpCodec, width: number, height: number, framerate: number, bitrate: number): Promise<boolean> {
  const contentType = codec.sdpFmtpLine ? `${codec.mimeType};${codec.sdpFmtpLine}` : codec.mimeType
  const key = `${contentType} ${width}x${height}@${framerate}`
  let p = asked.get(key)
  if (!p) {
    p = Promise.resolve()
      .then(() => navigator.mediaCapabilities.encodingInfo({ type: 'webrtc', video: { contentType, width, height, framerate, bitrate } }))
      .then((r) => r.supported && r.powerEfficient)
      .catch(() => false)
    asked.set(key, p)
  }
  return p
}

/** The first codec both sides agreed on that the graphics card codes, or null. */
export async function pickHardware(codecs: readonly RTCRtpCodec[], width: number, height: number, fps: number, bps: number): Promise<RTCRtpCodec | null> {
  for (const c of hardwareOrder(codecs)) if (await onCard(c, Math.round(width), Math.round(height), fps, bps)) return c
  return null
}

// --- What to give up ---
/** Average quantizer above which a picture is visibly made of blocks. The scales differ by codec. */
const BLOCKY: Record<string, number> = { h264: 37, h265: 36, vp8: 95, vp9: 205, av1: 205 }
export const isBlocky = (codec: string, qp: number): boolean => qp > (BLOCKY[codec.toLowerCase()] ?? Infinity)

export interface Rung {
  fps: number
  scale: number
}
/** The rungs a picture goes down, one at a time: from 60 frames to 30 first, then size. */
export function rung(step: number, t: Pick<Target, 'maxFps' | 'moving'>): Rung {
  const halved = t.moving && t.maxFps > 30
  return { fps: halved && step > 0 ? 30 : t.maxFps, scale: 1.5 ** Math.max(0, halved ? step - 1 : step) }
}

/** Whether the rung above would hold. An encoder on the processor is timed: a frame there takes
 *  longer in proportion to its pixels, and has to fit well inside its share of a second. The game
 *  being shared wants the rest. */
export function canClimb(step: number, t: Pick<Target, 'maxFps' | 'moving'>, now: { hardware: boolean; msPerFrame: number; codec: string; qp: number }): boolean {
  if (!t.moving) return true
  const [here, above] = [rung(step, t), rung(step - 1, t)]
  const pixels = (here.scale / above.scale) ** 2
  if (pixels > 1 && isBlocky(now.codec, now.qp * 1.4)) return false
  return now.hardware || now.msPerFrame * pixels <= 600 / above.fps
}

// --- The line under the picture ---
export function noteRate(track: MediaStreamTrack, viewer: string, rate: SentRate): void {
  stateOf(track).rates.set(viewer, rate)
}
/** What each viewer has been sent lately. */
export function sentRates(track: MediaStreamTrack): SentRate[] {
  const { rates } = stateOf(track)
  for (const [k, r] of rates) if (Date.now() - r.at > 8_000) rates.delete(k)
  return [...rates.values()]
}
