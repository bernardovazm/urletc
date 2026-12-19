import { getItem, removeItem, setItem } from '../../core/store'

// The Clipboard tool's history: what it read, newest first, in the encrypted local store,
// like the system clipboard history of Windows without turning that on. Text entries are
// kept whole up to TEXT_MAX; an image is kept as a data URL under a key of its own, so the
// list itself stays small to read and write. Old entries go first past MAX_ENTRIES, and
// images past MAX_IMAGES, since one screenshot weighs as much as thousands of texts.

export type HistoryKind = 'text' | 'url' | 'json' | 'image'
export interface HistoryEntry {
  id: string
  ts: number
  kind: HistoryKind
  /** The text, or for an image its size in bytes as a label. */
  text: string
  /** What tells two entries apart: the text, or the SHA-256 of an image's bytes. */
  sig: string
}

const LIST_KEY = 'clip-history'
const ON_KEY = 'clip-history-on'
const IMG_KEY = (id: string) => `clip-history-img:${id}`
export const MAX_ENTRIES = 100
const MAX_IMAGES = 20
const TEXT_MAX = 100_000
const IMAGE_MAX = 4 * 1024 * 1024

export async function historyOn(): Promise<boolean> {
  return (await getItem<boolean>(ON_KEY)) ?? true
}
export function setHistoryOn(on: boolean): Promise<void> {
  return setItem(ON_KEY, on)
}

export async function loadHistory(): Promise<HistoryEntry[]> {
  const list = await getItem<HistoryEntry[]>(LIST_KEY)
  return Array.isArray(list) ? list : []
}

// Writes run one after another: a paste and a focus re-scan landing together would
// otherwise each read the old list and the second write would drop the first one's entry.
let queue: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn)
  queue = run.catch(() => {})
  return run
}

const toDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error ?? new Error('read failed'))
    r.readAsDataURL(blob)
  })

/** Adds an entry, or moves the same content to the top. Returns the list as stored. */
export function addToHistory(item: { kind: HistoryKind; text?: string; blob?: Blob; sig: string }): Promise<HistoryEntry[]> {
  return serial(async () => {
    const list = await loadHistory()
    const same = list.find((e) => e.sig === item.sig)
    if (same) {
      same.ts = Date.now()
      const next = [same, ...list.filter((e) => e !== same)]
      await setItem(LIST_KEY, next)
      return next
    }
    let text = item.text ?? ''
    if (item.kind === 'image') {
      if (!item.blob || item.blob.size > IMAGE_MAX) return list
      text = String(item.blob.size)
    } else if (!text.trim() || text.length > TEXT_MAX) return list
    const entry: HistoryEntry = { id: crypto.randomUUID(), ts: Date.now(), kind: item.kind, text, sig: item.sig }
    if (item.blob) await setItem(IMG_KEY(entry.id), await toDataUrl(item.blob))
    let next = [entry, ...list]
    const images = next.filter((e) => e.kind === 'image')
    const drop = new Set([...next.slice(MAX_ENTRIES), ...images.slice(MAX_IMAGES)])
    next = next.filter((e) => !drop.has(e))
    await setItem(LIST_KEY, next)
    for (const e of drop) if (e.kind === 'image') await removeItem(IMG_KEY(e.id)).catch(() => {})
    return next
  })
}

export function removeFromHistory(id: string): Promise<HistoryEntry[]> {
  return serial(async () => {
    const next = (await loadHistory()).filter((e) => e.id !== id)
    await setItem(LIST_KEY, next)
    await removeItem(IMG_KEY(id)).catch(() => {})
    return next
  })
}

export function clearHistory(): Promise<void> {
  return serial(async () => {
    for (const e of await loadHistory()) if (e.kind === 'image') await removeItem(IMG_KEY(e.id)).catch(() => {})
    await removeItem(LIST_KEY)
  })
}

/** An image entry's picture as a data URL, or null when it is gone. */
export function historyImageUrl(id: string): Promise<string | null> {
  return getItem<string>(IMG_KEY(id)).then((u) => u ?? null)
}

/** The bytes of a data URL. Decoded here: fetch() of a data: URL is a connection, and the
 *  page's connect-src does not list data:. */
export function dataUrlBlob(url: string): Blob {
  const comma = url.indexOf(',')
  const type = /^data:([^;,]+)/.exec(url)?.[1] ?? 'application/octet-stream'
  const bin = atob(url.slice(comma + 1))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type })
}

/** A PNG of `blob`, the type the Clipboard API writes; others are redrawn. */
export async function asPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob
  const bmp = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bmp.width
  canvas.height = bmp.height
  canvas.getContext('2d')?.drawImage(bmp, 0, 0)
  bmp.close()
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'))
}
