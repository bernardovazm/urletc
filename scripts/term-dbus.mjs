// A D-Bus client for the urletc program's icon, notices and menu on a Linux desktop
// (scripts/term-linux.mjs): the wire format, the EXTERNAL handshake, calls both ways, signals and
// properties over the session bus's Unix socket. Plain JavaScript, so the single file needs no
// native module. Little-endian only, as every Linux Node runs on is, and no file descriptors.
//
// Values follow their signature: numbers, booleans and strings as themselves, x and t as BigInt,
// arrays as arrays (ay as a Buffer), structs as arrays, a{..} as a plain object, and a variant as
// {type, value} to send (v below) and as its bare value when read.

import net from 'node:net'
import { existsSync } from 'node:fs'
import path from 'node:path'

const ALIGN = { y: 1, g: 1, v: 1, n: 2, q: 2, b: 4, i: 4, u: 4, a: 4, s: 4, o: 4, x: 8, t: 8, d: 8, '(': 8, '{': 8 }
const CALL = 1
const RETURN = 2
const ERROR = 3
const SIGNAL = 4
const NO_REPLY = 1
const FIELDS = { path: [1, 'o'], interface: [2, 's'], member: [3, 's'], errorName: [4, 's'], replySerial: [5, 'u'], destination: [6, 's'], sender: [7, 's'], signature: [8, 'g'] }
const FIELD_NAMES = Object.fromEntries(Object.entries(FIELDS).map(([name, [code]]) => [code, name]))
// The specification allows 128 MiB. The bus hands over what other programs of this account send,
// and nothing read here comes near this.
const MAX_MESSAGE = 16 * 1024 * 1024
const CALL_MS = 25_000

/** A variant of `type` holding `value`. */
export const v = (type, value) => ({ type, value })

/** The first complete type of `sig` from `at`, as the index after it. */
function typeEnd(sig, at) {
  const c = sig[at]
  if (c === 'a') return typeEnd(sig, at + 1)
  if (c === '(' || c === '{') {
    const close = c === '(' ? ')' : '}'
    let i = at + 1
    while (sig[i] !== close) {
      if (i >= sig.length) throw new Error(`bad signature ${sig}`)
      i = typeEnd(sig, i)
    }
    return i + 1
  }
  if (!ALIGN[c]) throw new Error(`bad signature ${sig}`)
  return at + 1
}

/** `sig` as its complete types: 'sa{sv}' is ['s', 'a{sv}']. */
export function types(sig) {
  const out = []
  for (let at = 0; at < sig.length;) {
    const end = typeEnd(sig, at)
    out.push(sig.slice(at, end))
    at = end
  }
  return out
}

class Writer {
  b = Buffer.alloc(512)
  n = 0
  room(size) {
    if (this.n + size <= this.b.length) return
    const next = Buffer.alloc(Math.max(this.b.length * 2, this.n + size))
    this.b.copy(next, 0, 0, this.n)
    this.b = next
  }
  align(to) {
    const pad = (to - (this.n % to)) % to
    this.room(pad)
    this.b.fill(0, this.n, this.n + pad)
    this.n += pad
  }
  bytes(buf) {
    this.room(buf.length)
    buf.copy(this.b, this.n)
    this.n += buf.length
  }
  u8(x) {
    this.room(1)
    this.b[this.n++] = x
  }
  u32(x) {
    this.align(4)
    this.room(4)
    this.b.writeUInt32LE(x >>> 0, this.n)
    this.n += 4
  }
  fixed(size, method, x) {
    this.align(size)
    this.room(size)
    this.b[method](x, this.n)
    this.n += size
  }
  text(s, length) {
    const t = Buffer.from(String(s), 'utf8')
    if (t.includes(0)) throw new Error('a D-Bus string cannot hold a NUL')
    length(t.length)
    this.bytes(t)
    this.u8(0)
  }
  put(type, x) {
    const c = type[0]
    if (c === 's' || c === 'o') this.text(x, (n) => this.u32(n))
    else if (c === 'g') this.text(x, (n) => this.u8(n))
    else if (c === 'u') this.u32(x)
    else if (c === 'b') this.u32(x ? 1 : 0)
    else if (c === 'i') this.fixed(4, 'writeInt32LE', x)
    else if (c === 'y') this.u8(x)
    else if (c === 'n') this.fixed(2, 'writeInt16LE', x)
    else if (c === 'q') this.fixed(2, 'writeUInt16LE', x)
    else if (c === 'x') this.fixed(8, 'writeBigInt64LE', BigInt(x))
    else if (c === 't') this.fixed(8, 'writeBigUInt64LE', BigInt(x))
    else if (c === 'd') this.fixed(8, 'writeDoubleLE', x)
    else if (c === 'v') {
      this.put('g', x.type)
      this.put(x.type, x.value)
    } else if (c === '(') {
      this.align(8)
      types(type.slice(1, -1)).forEach((t, i) => this.put(t, x[i]))
    } else if (c === 'a') {
      const item = type.slice(1)
      this.u32(0)
      const at = this.n - 4
      this.align(ALIGN[item[0]])
      const start = this.n
      if (item === 'y') this.bytes(Buffer.from(x))
      else if (item[0] === '{') {
        const [key, value] = types(item.slice(1, -1))
        for (const [k, y] of Object.entries(x)) {
          this.align(8)
          this.put(key, 'nqiuyd'.includes(key) ? Number(k) : k)
          this.put(value, y)
        }
      } else for (const y of x) this.put(item, y)
      this.b.writeUInt32LE(this.n - start, at)
    }
  }
  done() {
    return Buffer.from(this.b.subarray(0, this.n))
  }
}

/** `values` marshalled as `sig`. */
export function marshal(sig, values) {
  const w = new Writer()
  types(sig).forEach((t, i) => w.put(t, values[i]))
  return w.done()
}

class Reader {
  constructor(b, at = 0) {
    this.b = b
    this.n = at
  }
  align(to) {
    this.n += (to - (this.n % to)) % to
  }
  take(size) {
    if (size < 0 || this.n + size > this.b.length) throw new Error('a D-Bus message ends early')
    const at = this.n
    this.n += size
    return at
  }
  fixed(size, method) {
    this.align(size)
    return this.b[method](this.take(size))
  }
  text(length) {
    const at = this.take(length + 1)
    return this.b.toString('utf8', at, at + length)
  }
  get(type) {
    const c = type[0]
    if (c === 's' || c === 'o') return this.text(this.fixed(4, 'readUInt32LE'))
    if (c === 'g') return this.text(this.fixed(1, 'readUInt8'))
    if (c === 'u') return this.fixed(4, 'readUInt32LE')
    if (c === 'b') return this.fixed(4, 'readUInt32LE') === 1
    if (c === 'i') return this.fixed(4, 'readInt32LE')
    if (c === 'y') return this.fixed(1, 'readUInt8')
    if (c === 'n') return this.fixed(2, 'readInt16LE')
    if (c === 'q') return this.fixed(2, 'readUInt16LE')
    if (c === 'x') return this.fixed(8, 'readBigInt64LE')
    if (c === 't') return this.fixed(8, 'readBigUInt64LE')
    if (c === 'd') return this.fixed(8, 'readDoubleLE')
    if (c === 'v') {
      const [type, ...more] = types(this.get('g'))
      if (!type || more.length) throw new Error('a D-Bus variant holds one value')
      return this.get(type)
    }
    if (c === '(') {
      this.align(8)
      return types(type.slice(1, -1)).map((t) => this.get(t))
    }
    const item = type.slice(1)
    const length = this.fixed(4, 'readUInt32LE')
    this.align(ALIGN[item[0]])
    const end = this.n + length
    if (end > this.b.length) throw new Error('a D-Bus message ends early')
    if (item === 'y') return Buffer.from(this.b.subarray(this.take(length), end))
    if (item[0] === '{') {
      const [key, value] = types(item.slice(1, -1))
      const out = Object.create(null)
      while (this.n < end) {
        this.align(8)
        const k = this.get(key)
        out[k] = this.get(value)
      }
      return out
    }
    const out = []
    while (this.n < end) out.push(this.get(item))
    return out
  }
}

/** The values of `sig` in `b`. */
export function unmarshal(sig, b) {
  const r = new Reader(b)
  return types(sig).map((t) => r.get(t))
}

/** One message as bytes. `m` has type, serial, the header fields by name and body. */
export function encode(m) {
  const body = m.signature ? marshal(m.signature, m.body) : Buffer.alloc(0)
  const w = new Writer()
  w.bytes(Buffer.from(['l'.charCodeAt(0), m.type, m.flags ?? 0, 1]))
  w.u32(body.length)
  w.u32(m.serial)
  const fields = []
  for (const [name, [code, type]] of Object.entries(FIELDS)) if (m[name] !== undefined && m[name] !== '') fields.push([code, v(type, m[name])])
  w.put('a(yv)', fields)
  w.align(8)
  w.bytes(body)
  return w.done()
}

/** The first whole message in `b` as [message, bytes used], or null while more has to come. */
export function decode(b) {
  if (b.length < 16) return null
  if (b[0] !== 'l'.charCodeAt(0)) throw new Error('a D-Bus message in another byte order')
  const bodyLength = b.readUInt32LE(4)
  const header = 16 + b.readUInt32LE(12)
  const start = header + ((8 - (header % 8)) % 8)
  if (start + bodyLength > MAX_MESSAGE) throw new Error('a D-Bus message too long')
  if (b.length < start + bodyLength) return null
  const m = { type: b[1], flags: b[2], serial: b.readUInt32LE(8), signature: '', body: [] }
  for (const [code, value] of new Reader(b.subarray(0, header), 12).get('a(yv)')) if (FIELD_NAMES[code]) m[FIELD_NAMES[code]] = value
  if (m.signature) m.body = unmarshal(m.signature, b.subarray(start, start + bodyLength))
  return [m, start + bodyLength]
}

/** The Unix sockets a bus address names, in order: 'unix:path=/run/user/1000/bus' and the like,
 *  several joined by ';', values with %xx escapes. An abstract socket's name starts with a NUL. */
export function busSockets(address, runtimeDir = '') {
  const out = []
  for (const part of String(address ?? '').split(';')) {
    const at = part.indexOf(':')
    if (part.slice(0, at) !== 'unix') continue
    const keys = {}
    for (const kv of part.slice(at + 1).split(',')) {
      const eq = kv.indexOf('=')
      if (eq > 0) keys[kv.slice(0, eq)] = decodeURIComponent(kv.slice(eq + 1))
    }
    if (keys.path) out.push(keys.path)
    else if (keys.abstract) out.push(`\0${keys.abstract}`)
    else if (keys.runtime === 'yes' && runtimeDir) out.push(path.join(runtimeDir, 'bus'))
  }
  return out
}

/** The session bus's sockets for this environment; a systemd session has one at
 *  $XDG_RUNTIME_DIR/bus even where the address variable is missing. */
export function sessionSockets(env = process.env) {
  if (env.DBUS_SESSION_BUS_ADDRESS) return busSockets(env.DBUS_SESSION_BUS_ADDRESS, env.XDG_RUNTIME_DIR)
  const bus = env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, 'bus') : ''
  return bus && existsSync(bus) ? [bus] : []
}

/** A socket past the EXTERNAL handshake: the bus reads this process's uid from the kernel and
 *  compares it with the one named here. */
function open(file) {
  return new Promise((resolve, reject) => {
    const s = net.connect(file)
    const timer = setTimeout(() => s.destroy(new Error('the session bus did not answer')), 10_000)
    let line = ''
    const onData = (b) => {
      line += b.toString('latin1')
      if (!line.includes('\r\n')) return
      s.off('data', onData)
      if (!line.startsWith('OK ')) return s.destroy(new Error(`the session bus refused this account: ${line.trim()}`))
      clearTimeout(timer)
      s.off('error', failed)
      s.write('BEGIN\r\n')
      resolve(s)
    }
    const failed = (e) => {
      clearTimeout(timer)
      reject(e)
    }
    s.on('error', failed)
    s.on('data', onData)
    s.on('connect', () => s.write(`\0AUTH EXTERNAL ${Buffer.from(String(process.getuid())).toString('hex')}\r\n`))
  })
}

const PROPERTIES = 'org.freedesktop.DBus.Properties'
const xml = (s) => String(s).replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * The session bus: {name, call, signal, export, on, request, closed, close}.
 *   call({destination, path, interface, member, signature, body, timeout}) resolves to the reply's
 *     values and rejects with the error's name in `dbus`.
 *   export(path, interface, {methods, props, signals}): methods are {Name: [in, out, fn, hidden]},
 *     fn getting the arguments and the message, and returning the values, alone when there is one;
 *     a hidden one is answered without being named to Introspect. props are {Name: [type, value or
 *     function]}, signals {Name: signature}, for Introspect.
 *   on({sender, path, interface, member, arg0}, fn) asks for a signal and calls fn(values, message).
 * `closed` resolves when the connection ends, whoever ended it.
 */
export async function sessionBus(env = process.env) {
  const sockets = sessionSockets(env)
  if (!sockets.length) throw new Error('no session bus here')
  let socket = null
  let why = null
  for (const f of sockets) {
    try {
      socket = await open(f)
      break
    } catch (e) {
      why = e
    }
  }
  if (!socket) throw why
  let serial = 0
  const waiting = new Map()
  const objects = new Map()
  const watchers = []
  let ended = null
  const closed = new Promise((resolve) => (ended = resolve))
  const end = () => {
    for (const w of waiting.values()) w.reject(new Error('the session bus closed'))
    waiting.clear()
    ended()
  }
  socket.on('error', () => {})
  socket.on('close', end)

  const send = (m) => {
    m.serial = serial = (serial % 0xffffffff) + 1
    if (socket.writable) socket.write(encode(m))
    return m.serial
  }
  function call({ timeout = CALL_MS, body = [], ...m }) {
    return new Promise((resolve, reject) => {
      if (!socket.writable) return reject(new Error('the session bus closed'))
      const id = send({ type: CALL, body, ...m })
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error(`${m.destination} did not answer ${m.member}`))
      }, timeout)
      timer.unref()
      const settle = (fn) => (x) => {
        clearTimeout(timer)
        fn(x)
      }
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
    })
  }
  const bus = (member, signature = '', body = []) => call({ destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', interface: 'org.freedesktop.DBus', member, signature, body })
  const reply = (m, signature, body) => m.flags & NO_REPLY || send({ type: RETURN, replySerial: m.serial, destination: m.sender, signature, body })
  const refuse = (m, name, text) => m.flags & NO_REPLY || send({ type: ERROR, replySerial: m.serial, destination: m.sender, errorName: `org.freedesktop.DBus.Error.${name}`, signature: 's', body: [text] })

  const prop = (def) => v(def[0], typeof def[1] === 'function' ? def[1]() : def[1])
  function introspect(at) {
    const arg = (sig, dir) =>
      types(sig)
        .map((t) => `<arg type="${xml(t)}"${dir ? ` direction="${dir}"` : ''}/>`)
        .join('')
    const parts = Object.entries(objects.get(at) ?? {}).map(
      ([name, o]) =>
        `<interface name="${xml(name)}">` +
        Object.entries(o.methods ?? {})
          .filter(([, d]) => !d[3])
          .map(([k, [i, out]]) => `<method name="${k}">${arg(i, 'in')}${arg(out, 'out')}</method>`)
          .join('') +
        Object.entries(o.props ?? {})
          .map(([k, [t]]) => `<property name="${k}" type="${xml(t)}" access="read"/>`)
          .join('') +
        Object.entries(o.signals ?? {})
          .map(([k, t]) => `<signal name="${k}">${arg(t)}</signal>`)
          .join('') +
        '</interface>',
    )
    const below = new Set()
    const prefix = at === '/' ? '/' : `${at}/`
    for (const p of objects.keys()) if (p.startsWith(prefix) && p !== at) below.add(p.slice(prefix.length).split('/')[0])
    return `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd"><node>${parts.join('')}${[...below].map((n) => `<node name="${xml(n)}"/>`).join('')}</node>`
  }
  async function serve(m) {
    const at = objects.get(m.path)
    if (m.interface === 'org.freedesktop.DBus.Peer' && m.member === 'Ping') return reply(m)
    if (m.interface === 'org.freedesktop.DBus.Introspectable') return reply(m, 's', [introspect(m.path)])
    if (!at) return refuse(m, 'UnknownObject', `nothing at ${m.path}`)
    if (m.interface === PROPERTIES) {
      const [name, key] = m.body
      const props = at[name]?.props
      if (m.member === 'GetAll') return reply(m, 'a{sv}', [Object.fromEntries(Object.entries(props ?? {}).map(([k, d]) => [k, prop(d)]))])
      if (m.member === 'Get' && props?.[key]) return reply(m, 'v', [prop(props[key])])
      return refuse(m, m.member === 'Get' ? 'UnknownProperty' : 'PropertyReadOnly', `${name}.${key}`)
    }
    const found = m.interface ? at[m.interface]?.methods?.[m.member] : Object.values(at).find((o) => o.methods?.[m.member])?.methods[m.member]
    if (!found) return refuse(m, 'UnknownMethod', `${m.interface}.${m.member}`)
    const [want, out, fn] = found
    if (m.signature !== want) return refuse(m, 'InvalidArgs', `${m.member} takes ${want || 'nothing'}`)
    const value = await fn(...m.body, m)
    const count = types(out).length
    reply(m, out, count === 0 ? [] : count === 1 ? [value] : value)
  }
  function take(m) {
    if (m.type === RETURN || m.type === ERROR) {
      const w = waiting.get(m.replySerial)
      waiting.delete(m.replySerial)
      if (m.type === RETURN) w?.resolve(m.body)
      else w?.reject(Object.assign(new Error(typeof m.body[0] === 'string' ? m.body[0] : m.errorName), { dbus: m.errorName }))
    } else if (m.type === SIGNAL) {
      for (const { rule, fn } of [...watchers])
        if ((!rule.path || rule.path === m.path) && (!rule.interface || rule.interface === m.interface) && (!rule.member || rule.member === m.member) && (rule.arg0 === undefined || rule.arg0 === m.body[0]))
          fn(m.body, m)
    } else if (m.type === CALL) serve(m).catch((e) => refuse(m, 'Failed', e?.message ?? String(e)))
  }
  let held = Buffer.alloc(0)
  socket.on('data', (b) => {
    held = held.length ? Buffer.concat([held, b]) : b
    try {
      for (let got = decode(held); got; got = decode(held)) {
        held = held.subarray(got[1])
        take(got[0])
      }
    } catch (e) {
      // What cannot be read leaves no way to find the next message.
      socket.destroy(e)
    }
  })

  const [name] = await bus('Hello')
  return {
    name,
    call,
    signal: (at, iface, member, signature = '', body = []) => void send({ type: SIGNAL, flags: NO_REPLY, path: at, interface: iface, member, signature, body }),
    export: (at, iface, def) => void objects.set(at, { ...objects.get(at), [iface]: def }),
    async on(rule, fn) {
      watchers.push({ rule, fn })
      await bus('AddMatch', 's', [`type='signal',${Object.entries(rule).map(([k, x]) => `${k}='${x}'`).join(',')}`])
    },
    /** Takes a well-known name; resolves to whether it is this connection's now. */
    request: async (wellKnown) => [1, 4].includes((await bus('RequestName', 'su', [wellKnown, 4]))[0]),
    owner: (wellKnown) => bus('GetNameOwner', 's', [wellKnown]).then(([o]) => o, () => ''),
    closed,
    close: () => socket.end(),
  }
}
