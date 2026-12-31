// What the page (session.ts) and the Node program (scripts/urletc.mjs) both do on Trystero's relay
// sockets and connections. Plain JavaScript so the two share it.
//
// Trystero answers an offer, and sends the addresses that follow, over the one relay whose copy of
// the offer came first. Where that relay refuses either for its rate limit, the pair waits 23 s and
// reads "could not connect" before the next try. So these go over every open relay, and over one
// that opened later, or refused them, as soon as the same offer comes over it. Which copy arrives
// makes no difference: the first answer to an offer is taken and the others are ignored.
//
// Trystero offers nothing more to a peer whose answer it has. An offer that comes again is one whose
// answer was lost, most often because it went over a relay the other side had not opened yet, so the
// answer goes over that relay again.

/** An answer or an address of the answering side, by the order of the fields in Trystero's message. */
const ANSWERS = /^\["EVENT",.*"content":"\{\\"peerId\\":\\"\w+\\",\\"(answer|candidate)\\":/
/** How long Trystero waits for a connection once it answered. */
const WAITS_MS = 23_300
/** An offer this soon after its answer was on its way before the answer arrived. */
const CROSSED_MS = 400

/** `Native` with that done by its sockets. `sockets` is Trystero's getRelaySockets and `sign` its
 *  createEvent: what goes out later is stamped anew, since a relay hands on nothing from before the
 *  other side's subscription. */
export function answersOverAll(Native, sockets, sign) {
  /** By the id of the offer: what answered it, each with the sockets it went over, when, and its id there. */
  const answers = new Map()
  const isRelay = (ws) => Object.values(sockets()).includes(ws)
  const send = (ws, data) => Native.prototype.send.call(ws, data)

  const sent = (from, data) => {
    const kind = typeof data === 'string' && ANSWERS.exec(data)?.[1]
    if (!kind || !isRelay(from)) return
    const { id, content, tags } = JSON.parse(data)[1]
    const { offerId } = JSON.parse(content)
    const at = Date.now()
    const over = new Map([[from, { id, at }]])
    for (const ws of Object.values(sockets())) {
      if (!ws || ws === from || ws.readyState !== 1) continue
      send(ws, data)
      over.set(ws, { id, at })
    }
    if (!offerId) return
    let of = answers.get(offerId)
    // A second answer to the same offer comes from another connection, and ends what the first said.
    if (!of || (kind === 'answer' && of.said.some((m) => m.kind === kind))) answers.set(offerId, (of = { until: Date.now() + WAITS_MS, said: [] }))
    of.said.push({ kind, topic: tags[0][1], content, over })
  }

  const heard = (ws, data) => {
    if (!answers.size || typeof data !== 'string' || !isRelay(ws)) return
    const refused = /^\["OK","(\w+)",false/.exec(data)?.[1]
    for (const [offer, { until, said }] of answers) {
      if (Date.now() > until) answers.delete(offer)
      else if (refused) {
        for (const m of said) if (m.over.get(ws)?.id === refused) m.over.delete(ws)
      } else if (data.includes('\\"offer\\":') && data.includes(offer)) {
        for (const m of said) {
          const before = m.over.get(ws)
          if (before && Date.now() - before.at < CROSSED_MS) continue
          const now = { id: '', at: Date.now() }
          m.over.set(ws, now)
          void Promise.resolve(sign(m.topic, m.content)).then((again) => {
            if (ws.readyState !== 1) return
            now.id = JSON.parse(again)[1].id
            send(ws, again)
          })
        }
      }
    }
  }

  return class extends Native {
    constructor(...args) {
      super(...args)
      this.addEventListener('message', (e) => heard(this, e.data))
    }
    send(data) {
      super.send(data)
      sent(this, data)
    }
  }
}

/** A little less than the 5 s Trystero gives a connection that reads 'disconnected'. */
const LOST_MS = 4_900

/**
 * Closes a connection that Trystero is about to give up. It would leave it open, and an open one
 * goes on answering: a computer that stood still for ten seconds (asleep, or out of memory) finds
 * its side as it was once it goes on, takes no new connection from a page it still has one with, and
 * neither hears the other again until one of them reloads.
 */
export function closeWhenLost(pc) {
  let timer = 0
  const look = () => {
    const states = [pc.connectionState, pc.iceConnectionState]
    if (!states.includes('disconnected') || states.includes('closed')) {
      clearTimeout(timer)
      timer = 0
    } else
      timer ||= setTimeout(() => {
        pc.close()
        // close() tells the other side and nobody here.
        pc.onconnectionstatechange?.(new Event('connectionstatechange'))
      }, LOST_MS)
  }
  pc.addEventListener('connectionstatechange', look)
  pc.addEventListener('iceconnectionstatechange', look)
}
