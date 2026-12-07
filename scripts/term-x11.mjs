// The X11 side of screen share (ARCHITECTURE section 5.8): a minimal X protocol client over the
// display's Unix socket, in plain JavaScript so the single-file download needs nothing
// installed. It reads the root window (GetImage), the pointer (QueryPointer) and injects
// pointer and key events through the XTEST extension, which is what xdotool does.
//
// Only what screen share needs is here: the connection setup with MIT-MAGIC-COOKIE-1 from
// XAUTHORITY or ~/.Xauthority, replies matched by sequence number, errors turned into
// rejections, and events skipped. Under Wayland the X server is Xwayland, whose root window
// shows no native Wayland window, so the caller refuses that session type before connecting.

import { readFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const pad4 = (n) => (4 - (n % 4)) % 4

/** {socket path, display number} for DISPLAY=:N or :N.S, or null for a remote display. */
export function parseDisplay(display) {
  const m = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(String(display ?? ''))
  return m ? { socket: `/tmp/.X11-unix/X${m[1]}`, number: m[1] } : null
}

/** The MIT-MAGIC-COOKIE-1 for display `number` on this host from an Xauthority file, or null. */
export function findCookie(buf, number, host = os.hostname()) {
  let o = 0
  const str = () => {
    const n = buf.readUInt16BE(o)
    if (o + 2 + n > buf.length) throw new RangeError('truncated')
    const s = buf.subarray(o + 2, o + 2 + n)
    o += 2 + n
    return s
  }
  let wild = null
  try {
    while (o + 2 <= buf.length) {
      const family = buf.readUInt16BE(o)
      o += 2
      const address = str().toString('latin1')
      const num = str().toString('latin1')
      const name = str().toString('latin1')
      const data = str()
      if (name !== 'MIT-MAGIC-COOKIE-1' || (num !== '' && num !== number)) continue
      if (family === 256 && address === host) return data
      if (family === 65535) wild ??= data
    }
  } catch {
    /* a truncated file: whatever was read so far */
  }
  return wild
}

export class X11 {
  /** Connects and runs the setup. Rejects with the server's reason when it refuses. */
  static async connect(display = process.env.DISPLAY) {
    const d = parseDisplay(display)
    if (!d) throw new Error(`screen share needs a local X display; DISPLAY is ${display ? `"${display}"` : 'not set'}`)
    let cookie = null
    for (const f of [process.env.XAUTHORITY, path.join(os.homedir(), '.Xauthority')]) {
      if (!f) continue
      try {
        cookie = findCookie(readFileSync(f), d.number)
        if (cookie) break
      } catch {
        /* no such file */
      }
    }
    const x = new X11(net.createConnection(d.socket))
    await x.#setup(cookie)
    return x
  }

  constructor(sock) {
    this.sock = sock
    this.buf = Buffer.alloc(0)
    this.seq = 0
    this.pending = new Map()
    this.waiter = null
    this.closed = false
    sock.on('data', (b) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b
      this.#pump()
    })
    const fail = (e) => {
      this.closed = true
      const err = e instanceof Error ? e : new Error('the X connection closed')
      for (const p of this.pending.values()) p.reject(err)
      this.pending.clear()
      this.waiter?.reject(err)
    }
    sock.on('error', fail)
    sock.on('close', () => fail())
  }

  async #setup(cookie) {
    await new Promise((res, rej) => {
      this.sock.once('connect', res)
      this.sock.once('error', rej)
    })
    const name = cookie ? Buffer.from('MIT-MAGIC-COOKIE-1') : Buffer.alloc(0)
    const data = cookie ?? Buffer.alloc(0)
    const req = Buffer.alloc(12 + name.length + pad4(name.length) + data.length + pad4(data.length))
    req[0] = 0x6c // 'l': little-endian
    req.writeUInt16LE(11, 2)
    req.writeUInt16LE(name.length, 6)
    req.writeUInt16LE(data.length, 8)
    name.copy(req, 12)
    data.copy(req, 12 + name.length + pad4(name.length))
    this.sock.write(req)
    const head = await this.#read(8)
    const more = await this.#read(head.readUInt16LE(6) * 4)
    if (head[0] !== 1) {
      const why = head[0] === 0 ? more.subarray(0, head[1]).toString('latin1') : 'the server asked for another authentication'
      throw new Error(`the X server refused the connection: ${why.trim() || 'no reason given'}`)
    }
    const vendorLen = more.readUInt16LE(16)
    this.maxRequest = more.readUInt16LE(18) * 4
    const formats = more[21]
    this.imageByteOrder = more[22]
    this.minKeycode = more[26]
    this.maxKeycode = more[27]
    let o = 32 + vendorLen + pad4(vendorLen)
    this.formats = []
    for (let i = 0; i < formats; i++, o += 8) this.formats.push({ depth: more[o], bpp: more[o + 1], pad: more[o + 2] })
    this.root = more.readUInt32LE(o)
    this.rootDepth = more[o + 38]
    this.width = more.readUInt16LE(o + 20)
    this.height = more.readUInt16LE(o + 22)
    const ext = await this.queryExtension('XTEST')
    this.xtest = ext.present ? ext.major : 0
  }

  // A raw read used only during the setup, before replies are parsed.
  #read(n) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.buf.length < n) return false
        const out = this.buf.subarray(0, n)
        this.buf = this.buf.subarray(n)
        this.waiter = null
        resolve(out)
        return true
      }
      if (!check()) this.waiter = { check, reject }
    })
  }

  #pump() {
    if (this.waiter) {
      this.waiter.check()
      return
    }
    while (this.buf.length >= 32) {
      const kind = this.buf[0]
      let len = 32
      if (kind === 1 || kind === 35) len += this.buf.readUInt32LE(4) * 4 // reply, generic event
      if (this.buf.length < len) return
      const pkt = this.buf.subarray(0, len)
      this.buf = this.buf.subarray(len)
      if (kind > 1) continue // an event nobody selected, e.g. MappingNotify
      const seq = pkt.readUInt16LE(2)
      const p = this.pending.get(seq)
      if (!p) continue // an error on a request that has no reply, e.g. a FakeInput
      this.pending.delete(seq)
      if (kind === 0) p.reject(new Error(`X error ${pkt[1]} on request ${p.op}`))
      else p.resolve(pkt)
    }
  }

  /** Sends one request; resolves with the reply packet when `reply`, else on the next sync. */
  #request(op, body, reply) {
    if (this.closed) return Promise.reject(new Error('the X connection closed'))
    this.seq = (this.seq + 1) & 0xffff
    this.sock.write(body)
    if (!reply) return Promise.resolve(null)
    return new Promise((resolve, reject) => this.pending.set(this.seq, { resolve, reject, op }))
  }

  async queryExtension(name) {
    const n = Buffer.from(name, 'latin1')
    const b = Buffer.alloc(8 + n.length + pad4(n.length))
    b[0] = 98
    b.writeUInt16LE(b.length / 4, 2)
    b.writeUInt16LE(n.length, 4)
    n.copy(b, 8)
    const r = await this.#request('QueryExtension', b, true)
    return { present: r[8] === 1, major: r[9] }
  }

  /** The root window's current size; it changes when a monitor is added or the mode changes. */
  async geometry() {
    const b = Buffer.alloc(8)
    b[0] = 14
    b.writeUInt16LE(2, 2)
    b.writeUInt32LE(this.root, 4)
    const r = await this.#request('GetGeometry', b, true)
    this.width = r.readUInt16LE(16)
    this.height = r.readUInt16LE(18)
    return { width: this.width, height: this.height }
  }

  /** Rows y..y+h of the root window as 32-bit pixels, BGRX in memory order. */
  async getImage(x, y, w, h) {
    const b = Buffer.alloc(20)
    b[0] = 73
    b[1] = 2 // ZPixmap
    b.writeUInt16LE(5, 2)
    b.writeUInt32LE(this.root, 4)
    b.writeInt16LE(x, 8)
    b.writeInt16LE(y, 10)
    b.writeUInt16LE(w, 12)
    b.writeUInt16LE(h, 14)
    b.writeUInt32LE(0xffffffff, 16)
    const r = await this.#request('GetImage', b, true)
    const depth = r[1]
    const bpp = this.formats.find((f) => f.depth === depth)?.bpp
    if (bpp !== 32 || this.imageByteOrder !== 0) throw new Error(`screen share needs a 24- or 32-bit little-endian display (this one is ${depth}-bit at ${bpp} bpp)`)
    return r.subarray(32, 32 + w * h * 4)
  }

  /** The pointer's position on the root window. */
  async pointer() {
    const b = Buffer.alloc(8)
    b[0] = 38
    b.writeUInt16LE(2, 2)
    b.writeUInt32LE(this.root, 4)
    const r = await this.#request('QueryPointer', b, true)
    return { x: r.readInt16LE(16), y: r.readInt16LE(18) }
  }

  #fake(type, detail, x = 0, y = 0) {
    if (!this.xtest) throw new Error('the X server has no XTEST extension, so input cannot be injected')
    const b = Buffer.alloc(36)
    b[0] = this.xtest
    b[1] = 2 // FakeInput
    b.writeUInt16LE(9, 2)
    b[4] = type
    b[5] = detail
    b.writeUInt32LE(type === 6 ? this.root : 0, 12)
    b.writeInt16LE(x, 24)
    b.writeInt16LE(y, 26)
    return this.#request('FakeInput', b, false)
  }

  move(x, y) {
    return this.#fake(6, 0, x, y)
  }
  /** X buttons: 1 left, 2 middle, 3 right, 4/5 wheel up/down, 6/7 wheel left/right, 8/9 back/forward. */
  button(n, down) {
    return this.#fake(down ? 4 : 5, n)
  }
  /** `keycode` is an X keycode: on evdev-based servers, the Linux input code + 8. */
  key(keycode, down) {
    if (keycode < this.minKeycode || keycode > this.maxKeycode) return Promise.resolve(null)
    return this.#fake(down ? 2 : 3, keycode)
  }

  /** Resolves once the server has handled every request sent so far. */
  async sync() {
    await this.pointer()
  }

  close() {
    this.closed = true
    this.sock.destroy()
  }
}
