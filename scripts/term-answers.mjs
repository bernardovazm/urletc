// The AI chat answered from this computer (ARCHITECTURE 4.6): the agent sits in the answers room
// of its code (deriveShellRoom) and puts the questions of the devices there to a chat site, in
// the browser term-ai.mjs runs. The room is apart from the shell room because a join there is
// for one shell or command, while a chat's stays for as long as the chat is on; and it is
// joined with terminal access off too, since a question runs nothing here.
//
// The handshake is the shell room's: the signed hello, the join, frames sealed under the room's
// key or the computer's password. With asking before each device on, the first question of an
// unknown one waits here, unread and with no browser started, until somebody at this computer
// lets it in (term-asks.mjs). Only a question asks: warming the browser up or showing it does not.

import * as core from '../src/p2p/term-core.mjs'

const MAX_WATCHERS = 32 // devices that got a hello and did not join
const MAX_DEVICES = 8
const MAX_ASKS = 4 // questions going at once, all devices together
const MAX_OWN_ASKS = 2 // and of one device
const PART_MS = 30_000 // between the parts of a question
const SHOW_MS = 2_000 // between two times a device brings the browser's window up
const MAX_QUESTION = 8_000_000 // characters, its pictures included
const MAX_BACKLOG = 1024 * 1024
const HANDSHAKE_MS = 15_000
const ID = /^[\w-]{1,40}$/

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @param {object} o
 * @param {{code: string, name: string, password: string | null, ai: boolean, access: boolean}} o.cfg the agent's settings, read as they are at each use
 * @param {{id: string, pub: Uint8Array, privateKey: CryptoKey}} o.keys
 * @param {string} o.os
 * @param {(code: string) => Promise<any>} o.derive deriveShellRoom, kept per code
 * @param {(derived: any) => any} o.join joins a room: {room, th, tf}
 * @param {(pc: any, n: number) => Promise<boolean>} o.channelRoom waits until a connection takes n bytes
 * @param {() => boolean} o.asking whether this computer asks before each device
 * @param {ReturnType<typeof import('./term-asks.mjs').doorkeeper>} o.door who was let in, and how to ask
 * @param {any} o.browser term-ai.mjs's chatBrowser, or null where there is none to use
 * @param {(event: string, data?: object) => void} o.audit
 * @param {() => void} o.quiet the last question being answered here ended
 */
export function answersRoom({ cfg, keys, os, derive, join, channelRoom, asking, door, browser, audit, quiet }) {
  let current = null
  let ended = false
  let queue = Promise.resolve()
  let pwKey = null
  const peers = new Map()
  const log = (what, e) => process.stderr.write(`${what}: ${e?.code || e?.name || 'error'}\n`)

  // A computer that asks first and has terminal access off lets nobody in, so it does not offer
  // to answer either.
  const wanted = () => (!ended && cfg.ai && browser && (cfg.access || !asking()) ? cfg.code : '')
  const asks = (of = () => true) => [...peers.values()].reduce((n, p) => n + [...p.asks.values()].filter((q) => of(q, p)).length, 0)
  const running = () => asks((q) => q.running) > 0
  /** Lets go of a question that was not put to the site yet. */
  function forget(p, id, why) {
    const q = p.asks.get(id)
    if (!q) return
    p.asks.delete(id)
    clearTimeout(q.timer)
    q.unask?.(why)
  }

  /** `ours`: this end closes the connection, not something its device did. */
  function drop(p, bye = '', ours = false) {
    if (p.gone) return
    if (bye) send(p, core.F.BYE, { reason: bye })
    p.gone = true
    clearTimeout(p.timer)
    if (peers.get(p.id) === p) peers.delete(p.id)
    const answered = running()
    for (const [id, q] of p.asks) {
      if (q.running) browser.left(q.key)
      forget(p, id, ours ? 'ended' : 'left')
    }
    if (answered && !running()) quiet()
    const pc = p.room.room.getPeers()[p.id]
    void p.sent.then(() => setTimeout(() => pc?.close(), p.channel ? 500 : 0))
  }

  function send(p, type, body) {
    if (!p.channel || p.gone) return
    const payload = core.encodeJson(body)
    if (p.backlog > MAX_BACKLOG) return drop(p)
    p.backlog += payload.length
    p.sent = p.sent
      .then(async () => {
        const frame = await p.channel.seal(type, payload)
        if (await channelRoom(p.room.room.getPeers()[p.id], frame.length)) await p.room.tf.send(frame, { target: p.id })
        else drop(p)
      })
      .catch(() => drop(p))
      .finally(() => (p.backlog -= payload.length))
  }

  async function hello(p) {
    const gen = ++p.gen
    const { password, name } = cfg
    if (password && pwKey?.password !== password) pwKey = { password, roomId: p.room.roomId, psk: core.passwordPsk(p.room, keys.id, password) }
    const psk = password ? await pwKey.psk : p.room.psk
    const made = await core.makeHello({ kind: core.ANSWERS_KIND, roomId: p.room.roomId, keys, fps: p.fps, name, os, pw: !!password, ask: asking() })
    if (p.gone || p.gen !== gen || cfg.password !== password) return
    Object.assign(p, { made, psk })
    await p.room.th.send(made.message, { target: p.id })
  }

  async function onPeer(r, id) {
    if (current !== r || peers.has(id)) return
    const p = {
      id,
      room: r,
      gen: 0,
      made: null,
      psk: null,
      channel: null,
      taken: false,
      agent: false,
      gone: false,
      sent: Promise.resolve(),
      backlog: 0,
      asks: new Map(),
      timer: null,
      second: 0,
      frames: 0,
      shown: 0,
      turnedAway: '', // the last question refused: what is still coming of it asks nobody again
    }
    const waiting = [...peers.values()].filter((x) => !x.channel)
    if (waiting.length >= MAX_WATCHERS) drop(waiting.find((x) => !x.agent) ?? waiting[0])
    peers.set(id, p)
    p.fps = core.dtlsFingerprints(r.room.getPeers()[id])
    if (!p.fps) return drop(p)
    await hello(p)
  }

  async function onJoin(p, data) {
    if (p.agent || p.taken) return
    // Another computer in the room says hello as this one does: it asks nothing.
    if (data?.t === 'hello') {
      p.agent = true
      return
    }
    if (!p.made) return drop(p)
    p.taken = true
    const { gen, psk, made } = p
    const { channel, dev, code, error } = await core.acceptJoin({ kind: core.ANSWERS_KIND, roomId: p.room.roomId, fps: p.fps, psk, made, data })
    if (p.gone) return
    if (error || p.gen !== gen) return drop(p)
    const joined = [...peers.values()].filter((x) => x.channel)
    if (joined.length >= MAX_DEVICES) {
      // One nobody let in, that asks nothing either, keeps no place from the others.
      const idle = asking() ? joined.find((x) => !x.asks.size && !door.allows(x.dev, true)) : null
      if (!idle) return drop(p)
      drop(idle, '', true)
    }
    Object.assign(p, { channel, dev, code })
    send(p, core.F.STATE, { name: cfg.name, device: code, os, agent: keys.id, over: true })
    // Its first frame shows it holds the key.
    p.timer = setTimeout(() => drop(p), HANDSHAKE_MS)
  }

  async function onFrame(p, data) {
    if (!p.channel) return
    const now = Math.floor(Date.now() / 1000)
    if (p.second !== now) Object.assign(p, { second: now, frames: 0 })
    if (++p.frames > 400 || !(data instanceof Uint8Array || data instanceof ArrayBuffer)) return drop(p)
    const f = await p.channel.open(data instanceof Uint8Array ? data : new Uint8Array(data))
    if (p.gone) return
    clearTimeout(p.timer)
    if (f.type !== core.F.ASK) return drop(p)
    onMessage(p, core.decodeJson(f.payload))
  }

  function onMessage(p, m) {
    const unknown = asking() && !door.allows(p.dev, true)
    if (m?.op === 'warm') return void (unknown || browser.warm(p.dev, typeof m.site === 'string' ? m.site : ''))
    if (m?.op === 'show') {
      if (unknown || Date.now() - p.shown < SHOW_MS) return
      p.shown = Date.now()
      return browser.show(p.dev, String(m.site))
    }
    if (typeof m?.id !== 'string' || !ID.test(m.id)) return
    const tell = (ev) => send(p, core.F.ASK, { ...ev, id: m.id })
    let q = p.asks.get(m.id)
    if (m.op === 'stop') return void (q?.running ? browser.stop(q.key) : forget(p, m.id, 'left'))
    if (m.op !== 'ask' || typeof m.part !== 'string' || q?.whole || p.turnedAway === m.id) return
    if (!q) {
      // One waiting for a yes takes no place from the devices that have it.
      if (!unknown && (asks((x, of) => of.dev === p.dev) >= MAX_OWN_ASKS || asks((x) => !x.waits) >= MAX_ASKS)) {
        p.turnedAway = m.id
        return tell({ ev: 'error', code: 'full' })
      }
      p.asks.set(m.id, (q = { key: `${p.id}/${m.id}`, parts: [], length: 0, whole: null, running: false, timer: null, waits: unknown, unask: null }))
      if (unknown) {
        const mine = q
        // Of one device only the last waits, on the same question here: its page was reloaded, or
        // lost its connection and came back.
        const before = [...peers.values()].filter((x) => x.dev === p.dev).flatMap((x) => [...x.asks].filter(([, y]) => y.waits && y !== mine).map(([id]) => [x, id]))
        const unask = door.ask(p.dev, p.code, true, (why) => {
          mine.waits = false
          mine.unask = null
          if (p.asks.get(m.id) !== mine) return
          if (why) {
            p.turnedAway = m.id
            tell({ ev: 'error', code: 'ask', why })
            return forget(p, m.id)
          }
          tell({ ev: 'allowed' })
          if (!mine.whole) return
          try {
            put(p, mine)
          } catch (e) {
            log('AI chat', e)
            drop(p)
          }
        })
        if (!unask) return
        q.unask = unask
        for (const [x, id] of before) {
          x.turnedAway = id
          send(x, core.F.ASK, { ev: 'error', code: 'closed', id })
          forget(x, id, 'left')
        }
        tell({ ev: 'wait' })
      }
    }
    clearTimeout(q.timer)
    q.parts.push(m.part)
    q.length += m.part.length
    if (q.length > MAX_QUESTION) {
      p.turnedAway = m.id
      forget(p, m.id, 'left')
      return tell({ ev: 'error', code: 'failed' })
    }
    if (m.more) {
      q.timer = setTimeout(() => {
        p.turnedAway = m.id
        forget(p, m.id, 'left')
      }, PART_MS)
      return
    }
    q.whole = m
    if (!q.waits) put(p, q)
  }

  /** Puts a question that is all here, from a device that may ask, to the site. */
  function put(p, q) {
    const m = q.whole
    const tell = (ev) => send(p, core.F.ASK, { ...ev, id: m.id })
    const { prompt, images } = JSON.parse(q.parts.join(''))
    q.parts = []
    q.running = true
    audit('ai', { device: p.code, site: String(m.site).slice(0, 20), ...(m.over === true ? { over: true } : {}) })
    // The site's text comes whole each time; only what changed at its end is sent on.
    let shown = ''
    const write = (text) => {
      let at = 0
      while (at < shown.length && at < text.length && shown[at] === text[at]) at++
      if (at === text.length && at === shown.length) return
      for (const add of core.askParts(text.slice(at))) {
        tell({ ev: 'text', at, add })
        at += add.length
      }
      shown = text
    }
    browser.ask(
      {
        key: q.key,
        chat: p.dev,
        site: String(m.site),
        fresh: m.fresh === true,
        over: m.over === true,
        prompt: String(prompt),
        images: Array.isArray(images) ? images.map(String) : [],
      },
      (ev) => {
        if (ev.ev === 'text' || ev.ev === 'done') {
          // A device that is behind gets the text a little later, whole.
          if (ev.ev === 'text' && p.backlog > MAX_BACKLOG / 4) return
          write(String(ev.text ?? ''))
          if (ev.ev === 'text') return
        }
        if ((ev.ev === 'done' || ev.ev === 'error') && p.asks.delete(m.id) && !running()) quiet()
        tell(ev.ev === 'error' ? { ev: 'error', code: String(ev.code) } : { ev: ev.ev })
      },
    )
  }

  async function enter(code) {
    const d = (await derive(code)).answers
    if (wanted() !== code) return
    const r = { ...join(d), code }
    current = r
    pwKey = null
    const guard = (id, fn) => {
      const p = peers.get(id)
      if (p?.room === r && !p.gone)
        fn(p).catch((e) => {
          log('AI chat', e)
          drop(p)
        })
    }
    r.room.onPeerJoin = (id) => void onPeer(r, id).catch((e) => log('AI chat', e))
    r.room.onPeerLeave = (id) => guard(id, async (p) => drop(p))
    r.th.onMessage = (data, { peerId }) => guard(peerId, (p) => onJoin(p, data))
    r.tf.onMessage = (data, { peerId }) => guard(peerId, (p) => onFrame(p, data))
  }

  async function leave(bye) {
    const old = current
    current = null
    if (!old) return
    for (const p of [...peers.values()]) drop(p, bye, true)
    if (Object.keys(old.room.getPeers()).length) await sleep(600)
    await old.room.leave().catch(() => {})
  }

  return {
    /** Puts this computer in the room its settings say, or in none. `again` joins afresh: the
     *  network or the clock moved. */
    sync(again = false) {
      queue = queue
        .then(async () => {
          const code = wanted()
          if (current && (again || current.code !== code)) await leave('')
          if (!current && code) await enter(code)
          if (!code) await browser?.close()
        })
        .catch((e) => log('AI chat', e))
      return queue
    },
    /** The name, the password or the asking changed. Under another password every device
     *  connects anew. */
    changed(password = false) {
      for (const p of [...peers.values()]) {
        if (password && p.taken) drop(p, '', true)
        else if (!p.taken && !p.agent) void hello(p).catch(() => drop(p))
      }
    },
    /** Answers through `b` from now on: there was no browser to use when the agent started. */
    use(b) {
      browser = b
      return this.sync()
    },
    /** Whether a question is being answered. */
    running,
    /** Whether a device is connected here now. */
    live: () => [...peers.values()].some((p) => p.channel && current?.room.getPeers()[p.id]?.connectionState === 'connected'),
    async end() {
      ended = true
      await Promise.all([leave(''), browser?.close()])
    },
  }
}
