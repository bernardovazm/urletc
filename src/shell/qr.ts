// QR codes for the links that go from one screen to another device: a room, a pairing link.
// ISO/IEC 18004 in byte mode at error correction M, versions 1 to 10, which holds 213 bytes;
// every link here is under 120. Small enough to write out rather than take a dependency for,
// and checked against a decoder for every version (scripts/units-check.mjs keeps the results).

const MAX_VERSION = 10
/** Error correction codewords in each block, and the number of blocks, by version at level M. */
const ECC = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26]
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5]

/** Modules left for data and error correction once a version's fixed patterns are drawn. */
function rawModules(v: number): number {
  let n = (16 * v + 128) * v + 64
  if (v >= 2) {
    const align = Math.floor(v / 7) + 2
    n -= (25 * align - 10) * align - 55
    if (v >= 7) n -= 36
  }
  return n
}
const dataCodewords = (v: number) => (rawModules(v) >> 3) - ECC[v - 1] * BLOCKS[v - 1]

/** Product in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function mul(a: number, b: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((b >>> i) & 1) * a
  }
  return z
}

/** The Reed-Solomon codewords for one block. */
function correction(data: Uint8Array, n: number): Uint8Array {
  const divisor = new Uint8Array(n)
  divisor[n - 1] = 1
  let root = 1
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) divisor[j] = mul(divisor[j], root) ^ (j + 1 < n ? divisor[j + 1] : 0)
    root = mul(root, 2)
  }
  const out = new Uint8Array(n)
  for (const b of data) {
    const f = b ^ out[0]
    out.copyWithin(0, 1)
    out[n - 1] = 0
    for (let i = 0; i < n; i++) out[i] ^= mul(divisor[i], f)
  }
  return out
}

/** `bytes` as the codewords of version `v`: header, padding, blocks interleaved. */
function codewords(bytes: Uint8Array, v: number): Uint8Array {
  const size = dataCodewords(v)
  let bits = '0100' + bytes.length.toString(2).padStart(v < 10 ? 8 : 16, '0')
  for (const b of bytes) bits += b.toString(2).padStart(8, '0')
  bits += '0'.repeat(Math.min(4, size * 8 - bits.length))
  bits += '0'.repeat(-bits.length & 7)
  const data = new Uint8Array(size)
  for (let i = 0; i < size; i++) data[i] = i * 8 < bits.length ? parseInt(bits.slice(i * 8, i * 8 + 8), 2) : (i - bits.length / 8) % 2 ? 0x11 : 0xec
  const blocks = BLOCKS[v - 1]
  const short = Math.floor(size / blocks)
  const long = size % blocks // the last blocks carry one more
  const parts: Uint8Array[] = []
  for (let i = 0, at = 0; i < blocks; i++) {
    const n = short + (i >= blocks - long ? 1 : 0)
    parts.push(data.subarray(at, (at += n)))
  }
  const checks = parts.map((p) => correction(p, ECC[v - 1]))
  const out: number[] = []
  for (let i = 0; i <= short; i++) for (const p of parts) if (i < p.length) out.push(p[i])
  for (let i = 0; i < ECC[v - 1]; i++) for (const c of checks) out.push(c[i])
  return Uint8Array.from(out)
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

/** How hard a symbol is to read, by the standard's four rules; the mask scoring least wins. */
function penalty(m: boolean[][]): number {
  const n = m.length
  const rows = m.map((r) => r.map(Number).join(''))
  const cols = rows.map((_, x) => rows.map((r) => r[x]).join(''))
  let score = 0
  for (const line of [...rows, ...cols]) {
    for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2
    score += 40 * (line.match(/(?=10111010{4}|0{4}1011101)/g)?.length ?? 0) // reads like a corner mark
  }
  for (let y = 0; y < n - 1; y++) for (let x = 0; x < n - 1; x++) if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3
  const dark = rows.join('').replaceAll('0', '').length
  return score + 10 * Math.floor(Math.abs((dark * 20) / (n * n) - 10))
}

/** The symbol for `text`, true for a dark module, or null when it is too long. */
export function qrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text)
  let v = 1
  while (v <= MAX_VERSION && dataCodewords(v) < bytes.length + (v < 10 ? 2 : 3)) v++
  if (v > MAX_VERSION) return null
  const n = v * 4 + 17
  const grid = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
  const fixed = Array.from({ length: n }, () => new Array<boolean>(n).fill(false))
  const set = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= n || y >= n) return
    grid[y][x] = dark
    fixed[y][x] = true
  }
  for (let i = 0; i < n; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [
    [3, 3],
    [n - 4, 3],
    [3, n - 4],
  ])
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy))
        set(cx + dx, cy + dy, d !== 2 && d !== 4)
      }
  const spots: number[] = []
  if (v > 1) {
    const count = Math.floor(v / 7) + 2
    const step = Math.ceil((v * 4 + 4) / (count * 2 - 2)) * 2
    for (let i = 0; i < count - 1; i++) spots.unshift(n - 7 - i * step)
    spots.unshift(6)
  }
  const last = spots.length - 1
  spots.forEach((cy, i) =>
    spots.forEach((cx, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }),
  )
  const format = (mask: number) => {
    let rem = mask // level M is 00, so the five data bits are the mask alone
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((mask << 10) | rem) ^ 0x5412
    const bit = (i: number) => ((bits >>> i) & 1) === 1
    for (let i = 0; i <= 5; i++) set(8, i, bit(i))
    set(8, 7, bit(6))
    set(8, 8, bit(7))
    set(7, 8, bit(8))
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) set(n - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) set(8, n - 15 + i, bit(i))
    set(8, n - 8, true)
  }
  format(0)
  if (v >= 7) {
    let rem = v
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (v << 12) | rem
    for (let i = 0; i < 18; i++) {
      const a = n - 11 + (i % 3)
      const b = Math.floor(i / 3)
      set(a, b, ((bits >>> i) & 1) === 1)
      set(b, a, ((bits >>> i) & 1) === 1)
    }
  }
  // Two columns at a time from the right, up then down, skipping the timing column.
  const all = codewords(bytes, v)
  let at = 0
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let i = 0; i < n; i++)
      for (const x of [right, right - 1]) {
        const y = ((right + 1) & 2) === 0 ? n - 1 - i : i
        if (fixed[y][x]) continue
        if (at < all.length * 8) grid[y][x] = ((all[at >>> 3] >>> (7 - (at & 7))) & 1) === 1
        at++
      }
  }
  let best: boolean[][] | null = null
  let least = Infinity
  MASKS.forEach((flip, mask) => {
    format(mask)
    const m = grid.map((row, y) => row.map((dark, x) => (fixed[y][x] ? dark : dark !== flip(x, y))))
    const score = penalty(m)
    if (score < least) [best, least] = [m, score]
  })
  return best
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/** `text` as a QR code image, dark on white with its quiet zone whatever the theme, since
 *  phones read an inverted one badly. Null when it is too long. */
export function qrImage(text: string, label: string): SVGSVGElement | null {
  const m = qrMatrix(text)
  if (!m) return null
  const n = m.length + 8
  const svg = document.createElementNS(SVG_NS, 'svg')
  for (const [k, v] of Object.entries({ viewBox: `0 0 ${n} ${n}`, class: 'qr', role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges' })) svg.setAttribute(k, v)
  const back = document.createElementNS(SVG_NS, 'rect')
  for (const [k, v] of Object.entries({ width: `${n}`, height: `${n}`, fill: '#fff' })) back.setAttribute(k, v)
  const dark = document.createElementNS(SVG_NS, 'path')
  dark.setAttribute('d', m.flatMap((row, y) => row.flatMap((on, x) => (on ? [`M${x + 4} ${y + 4}h1v1h-1z`] : []))).join(''))
  dark.setAttribute('fill', '#000')
  svg.append(back, dark)
  return svg
}
