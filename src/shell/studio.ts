// Studio controller, the seam between the console (which owns all live P2P media and its
// routing) and the Studio tool (a lazy control-panel module). Same pattern as
// getActiveSession(), where the console implements this and registers it here, and the
// tool drives the shared video stage through it without touching streams directly.

export type SourceKind = 'cam' | 'screen' | 'mic'
export type StageLayout = 'grid' | 'spotlight' | 'solo'

/** Rides Trystero per-stream metadata so recipients can label a source. */
export interface StreamMeta {
  kind: SourceKind
  label: string
}

export interface StudioSource {
  id: string
  kind: SourceKind
  label: string
  local: boolean
  hasVideo: boolean
  spotlighted: boolean
  recording: boolean
  /** Behind the cover (console.ts coverTile): not recordable until shown. */
  covered: boolean
}

export interface DeviceOption {
  deviceId: string
  label: string
}

export interface PublishOptions {
  kind: 'cam' | 'screen' | 'mic'
  cameraId?: string
  micId?: string
  width?: number // camera capture width (height derived 16:9)
  /** What a tool plays, sent as a shared screen. */
  stream?: MediaStream
}

export interface StudioController {
  /** True while a chromeless #/stage/<code> view, which publishes nothing. */
  isStageView(): boolean
  listDevices(): Promise<{ cameras: DeviceOption[]; mics: DeviceOption[] }>
  publish(opts: PublishOptions): Promise<void>
  unpublishAll(): void
  unpublish(stream: MediaStream): void
  hasLocal(): boolean
  sources(): StudioSource[]
  layout(): StageLayout
  setLayout(l: StageLayout): void
  spotlight(id: string): void
  toggleRecord(id: string): void
  /** Puts what a tool plays on the stage, among what is shared, and gives the way to take it off. It stays
   *  where it was put until then, since a frame that is moved in the page loads anew. `asked`: by a press
   *  here, which brings a stage that was put away back. */
  place(node: HTMLElement, asked: boolean): () => void
  /** Whether that one is the large one of several. */
  pinned(node: HTMLElement): boolean
  /** Makes it that, or all of them the same size again. */
  pin(node: HTMLElement, on: boolean): void
  /** What stands beside the stage, over the messages: the chat of a channel. `hidden` takes it away. */
  beside(node: HTMLElement): { show(on: boolean): void; leave(): void }
  /** #/stage/<code> link for an OBS browser source, or null when no code room is active. */
  stageLink(): string | null
  /** Subscribe to source/layout changes; returns an unsubscribe fn. */
  onChange(cb: () => void): () => void
}

let controller: StudioController | null = null
export function setStudio(c: StudioController | null): void {
  controller = c
}
export function getStudio(): StudioController | null {
  return controller
}
