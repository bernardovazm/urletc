// What arrives of the pictures others share, read for the usage reports (core/report.ts): only the
// receiving side knows whether one froze.

import { noteSeen, reporting } from '../core/report'

const EVERY = 5_000

type Inbound = RTCInboundRtpStreamStats & { powerEfficientDecoder?: boolean; decoderImplementation?: string; totalFreezesDuration?: number; freezeCount?: number }

export interface Received {
  add(peerId: string, stream: MediaStream, kind: string | undefined): void
  stop(): void
}

/** Reads each live picture every few seconds, and nothing while there is none or reports are off. */
export function watchReceived(place: number, connections: () => Record<string, RTCPeerConnection>, relayed: (peerId: string) => boolean): Received {
  const streams = new Map<MediaStream, { peerId: string; kind: string | undefined; lost: number; got: number }>()
  let timer: ReturnType<typeof setInterval> | null = null
  let reading = false

  const inbound = async (pc: RTCPeerConnection, track: MediaStreamTrack | undefined): Promise<{ report: RTCStatsReport; s: Inbound } | null> => {
    const report = await pc
      .getReceivers()
      .find((r) => r.track === track)
      ?.getStats()
    let s: Inbound | undefined
    report?.forEach((x: Inbound) => {
      if (x.type === 'inbound-rtp') s = x
    })
    return report && s ? { report, s } : null
  }

  async function read(): Promise<void> {
    const pcs = connections()
    for (const [stream, of] of streams) {
      const picture = stream.getVideoTracks().find((t) => t.readyState === 'live')
      const pc = pcs[of.peerId]
      if (!picture || !pc) {
        // One started as sound has its picture a moment later.
        if (!stream.getTracks().some((t) => t.readyState === 'live') || !pc) streams.delete(stream)
        continue
      }
      if (!reporting()) continue
      const seen = await inbound(pc, picture)
      if (!seen) continue
      const { report, s } = seen
      const heard = await inbound(pc, stream.getAudioTracks()[0])
      let rtt: number | undefined
      report.forEach((x: RTCIceCandidatePairStats) => {
        if (x.type === 'candidate-pair' && x.nominated && x.currentRoundTripTime !== undefined) rtt = x.currentRoundTripTime * 1000
      })
      const [lost, got] = [Math.max(0, s.packetsLost ?? 0), s.packetsReceived ?? 0]
      const packets = lost - of.lost + got - of.got
      noteSeen(`${place}:${of.peerId}`, stream.id, {
        at: Date.now(),
        kind: of.kind,
        codec: String((report.get(s.codecId ?? '') as { mimeType?: string } | undefined)?.mimeType ?? '').slice(6),
        decoder: s.decoderImplementation ?? '',
        hardware: s.powerEfficientDecoder,
        width: s.frameWidth ?? 0,
        height: s.frameHeight ?? 0,
        bytes: s.bytesReceived ?? 0,
        frames: s.framesDecoded ?? 0,
        ms: (s.totalDecodeTime ?? 0) * 1000,
        dropped: s.framesDropped ?? 0,
        freezes: s.freezeCount ?? 0,
        frozen: s.totalFreezesDuration ?? 0,
        buffer: [s.jitterBufferDelay ?? 0, s.jitterBufferEmittedCount ?? 0],
        nack: s.nackCount ?? 0,
        pli: s.pliCount ?? 0,
        rtt,
        loss: packets > 0 ? Math.max(0, lost - of.lost) / packets : undefined,
        jitter: s.jitter === undefined ? undefined : s.jitter * 1000,
        relay: relayed(of.peerId),
        sound: heard
          ? {
              bytes: heard.s.bytesReceived ?? 0,
              samples: heard.s.totalSamplesReceived ?? 0,
              concealed: heard.s.concealedSamples ?? 0,
              buffer: [heard.s.jitterBufferDelay ?? 0, heard.s.jitterBufferEmittedCount ?? 0],
            }
          : undefined,
      })
      Object.assign(of, { lost, got })
    }
    if (!streams.size) stop()
  }
  function stop(): void {
    if (timer !== null) clearInterval(timer)
    timer = null
    streams.clear()
  }
  return {
    add(peerId, stream, kind) {
      streams.set(stream, { peerId, kind, lost: 0, got: 0 })
      timer ??= setInterval(() => {
        if (reading) return
        reading = true
        void read()
          .catch(() => {}) // a connection that closed under the reading
          .finally(() => (reading = false))
      }, EVERY)
    },
    stop,
  }
}
