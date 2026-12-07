// Screen share on the agent side (ARCHITECTURE section 5.8): turns captures of the desktop into
// the SCREEN frames of src/p2p/term-core.mjs, and a controller's POINTER and KEY frames into
// input. The capture and input themselves come from a source: X11 here (scripts/term-x11.mjs),
// Windows through the helper in scripts/term-win.mjs.
//
// Each capture is compared with the previous one in 64-pixel tiles, and every device keeps
// its own set of tiles changed since its last update. A device gets its next update only once
// it acknowledged the previous one, with the current content of every tile changed meanwhile,
// so a slow connection skips intermediate states instead of queueing them.

import { deflateSync } from 'node:zlib'
import * as core from '../src/p2p/term-core.mjs'
import { X11 } from './term-x11.mjs'

const T = core.TILE

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()
export function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

/** An 8-bit RGB PNG of the w×h block at (x, y) of a 32-bit BGRX image with `stride` bytes per
 *  row. Each row takes whichever of the None, Sub and Up filters leaves the smallest residue,
 *  the usual encoder heuristic, which suits flat interface colours. */
export function pngTile(img, stride, x, y, w, h) {
  const row = w * 3
  const raw = Buffer.alloc((row + 1) * h)
  let prev = Buffer.alloc(row)
  let cur = Buffer.alloc(row)
  const sub = Buffer.alloc(row)
  const up = Buffer.alloc(row)
  const cost = (b) => {
    let s = 0
    for (let i = 0; i < b.length; i++) s += b[i] < 128 ? b[i] : 256 - b[i]
    return s
  }
  for (let r = 0; r < h; r++) {
    let o = (y + r) * stride + x * 4
    for (let i = 0; i < row; i += 3, o += 4) {
      cur[i] = img[o + 2]
      cur[i + 1] = img[o + 1]
      cur[i + 2] = img[o]
    }
    for (let i = 0; i < row; i++) {
      sub[i] = (cur[i] - (i >= 3 ? cur[i - 3] : 0)) & 0xff
      up[i] = (cur[i] - prev[i]) & 0xff
    }
    const c0 = cost(cur)
    const c1 = cost(sub)
    const c2 = cost(up)
    const at = r * (row + 1)
    if (c0 <= c1 && c0 <= c2) {
      raw[at] = 0
      cur.copy(raw, at + 1)
    } else if (c1 <= c2) {
      raw[at] = 1
      sub.copy(raw, at + 1)
    } else {
      raw[at] = 2
      up.copy(raw, at + 1)
    }
    ;[prev, cur] = [cur, prev]
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw, { level: 6 })), pngChunk('IEND', Buffer.alloc(0))])
}

/** The desktop as tiles: which changed between captures, and their PNGs, encoded once per
 *  capture however many devices need them. */
export class TileScreen {
  constructor() {
    this.width = 0
    this.height = 0
    this.img = null
    this.cols = 0
    this.rows = 0
    this.cache = new Map()
  }
  get count() {
    return this.cols * this.rows
  }
  /** Takes a capture; returns the indexes of the tiles that changed, or 'resized'. */
  update(img, width, height) {
    this.cache.clear()
    if (width !== this.width || height !== this.height || !this.img) {
      this.width = width
      this.height = height
      this.cols = Math.ceil(width / T)
      this.rows = Math.ceil(height / T)
      this.img = Buffer.from(img)
      return 'resized'
    }
    const stride = width * 4
    const changed = []
    for (let ty = 0; ty < this.rows; ty++) {
      const y0 = ty * T
      const y1 = Math.min(height, y0 + T)
      for (let tx = 0; tx < this.cols; tx++) {
        const a = tx * T * 4
        const b = Math.min(width, (tx + 1) * T) * 4
        for (let y = y0; y < y1; y++) {
          const s = y * stride
          if (img.compare(this.img, s + a, s + b, s + a, s + b) !== 0) {
            changed.push(ty * this.cols + tx)
            break
          }
        }
      }
    }
    if (changed.length) this.img = Buffer.from(img)
    return changed
  }
  tile(i) {
    let t = this.cache.get(i)
    if (!t) {
      const x = (i % this.cols) * T
      const y = Math.floor(i / this.cols) * T
      const w = Math.min(T, this.width - x)
      const h = Math.min(T, this.height - y)
      t = { x, y, w, h, png: pngTile(this.img, this.width * 4, x, y, w, h) }
      this.cache.set(i, t)
    }
    return t
  }
  /** SCREEN payloads carrying the given tiles, each within one frame. */
  payloads(indexes) {
    const out = []
    let batch = []
    let size = 2
    for (const i of indexes) {
      const t = this.tile(i)
      if (batch.length && (size + 8 + t.png.length > core.MAX_PAYLOAD || batch.length === 255)) {
        out.push(core.encodeScreen(core.SCREEN_OP.TILES, { tiles: batch }))
        batch = []
        size = 2
      }
      batch.push(t)
      size += 8 + t.png.length
    }
    if (batch.length) out.push(core.encodeScreen(core.SCREEN_OP.TILES, { tiles: batch }))
    return out
  }
}

/** What a controller holds down, so leaving, a pause or the end of the session lets go of it:
 *  a modifier left down on the host would change every key its owner types next. */
export class HeldInput {
  constructor(source) {
    this.source = source
    this.keys = new Set()
    this.buttons = new Set()
  }
  key(code, down) {
    if (down) this.keys.add(code)
    else if (!this.keys.delete(code)) return
    this.source.key(code, down)
  }
  button(n, down) {
    if (down) this.buttons.add(n)
    else if (!this.buttons.delete(n)) return
    this.source.button(n, down)
  }
  release() {
    for (const k of this.keys) this.source.key(k, false)
    for (const b of this.buttons) this.source.button(b, false)
    this.keys.clear()
    this.buttons.clear()
  }
}

// MouseEvent.button → X button.
const X_BUTTON = [1, 2, 3, 8, 9]

/** The X display in DISPLAY as a screen source. Refuses a Wayland session: its Xwayland root
 *  window does not show native Wayland windows, so a share would show a desktop with holes. */
export async function x11Source(env = process.env) {
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland')
    throw new Error(
      'Screen share works in an X11 session for now, and this one is Wayland. Choose an Xorg session at the login screen (on Ubuntu, the gear icon: "Ubuntu on Xorg"), or share the screen from the browser in urletc and the terminal with share.',
    )
  const x = await X11.connect(env.DISPLAY)
  if (!x.xtest) {
    x.close()
    throw new Error('This X server has no XTEST extension, so a controller could not use the mouse or keyboard.')
  }
  return {
    kind: 'X11',
    async capture() {
      const { width, height } = await x.geometry()
      const img = Buffer.alloc(width * height * 4)
      const strips = []
      for (let y = 0; y < height; y += T) strips.push({ y, data: x.getImage(0, y, width, Math.min(T, height - y)) })
      for (const s of strips) (await s.data).copy(img, s.y * width * 4)
      return { img, width, height, pointer: await x.pointer() }
    },
    move: (px, py) => void x.move(px, py).catch(() => {}),
    button: (b, down) => void x.button(X_BUTTON[b] ?? 1, down).catch(() => {}),
    wheel(dx, dy) {
      const click = (n, times) => {
        for (let i = 0; i < Math.min(times, 10); i++) {
          void x.button(n, true).catch(() => {})
          void x.button(n, false).catch(() => {})
        }
      }
      if (dy) click(dy > 0 ? 5 : 4, Math.abs(dy))
      if (dx) click(dx > 0 ? 7 : 6, Math.abs(dx))
    },
    key: (code, down) => void x.key(core.KEY_CODES[code][0] + 8, down).catch(() => {}),
    close: () => x.close(),
  }
}
