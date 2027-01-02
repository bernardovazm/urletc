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
//
// Over a relay that opens late, or again after it closed, Trystero offers only once it hears the other
// side announce itself there, up to 5.3 s later, and answers only once that offer comes. So as soon as
// a socket has its subscription (its first EOSE), the offers not answered yet go over it, and the
// answers whose offer still comes: an offer brings its answer back over the same relay, where it is
// now heard.

/** An answer or an address of the answering side, by the order of the fields in Trystero's message. */
const ANSWERS = /^\["EVENT",.*"content":"\{\\"peerId\\":\\"\w+\\",\\"(answer|candidate)\\":/
/** An offer, the same way. */
const OFFERS = /^\["EVENT",.*"content":"\{\\"peerId\\":\\"\w+\\",\\"offerId\\":\\"\w+\\",\\"offer\\":/
/** How long Trystero waits for a connection once it answered. */
const WAITS_MS = 23_300
/** An offer this soon after its answer was on its way before the answer arrived. */
const CROSSED_MS = 400
/** Trystero offers again about every 5.3 s until it has the answer, so an answer whose offer has not
 *  come for this long was most likely taken. Where it was not, the offer brings it again. */
const TAKEN_MS = 6_500

/** `Native` with that done by its sockets. `sockets` is Trystero's getRelaySockets and `sign` its
 *  createEvent: what goes out later is stamped anew, since a relay hands on nothing from before the
 *  other side's subscription. */
export function answersOverAll(Native, sockets, sign) {
  /** By the id of the offer: what answered it, each with the sockets it went over, when, and its id
   *  there; and when the offer last came. */
  const answers = new Map()
  /** By its id: an offer made here and not answered yet, the same way. */
  const offers = new Map()
  /** Sockets whose subscription a relay has. */
  const subscribed = new WeakSet()
  const isRelay = (ws) => Object.values(sockets()).includes(ws)
  const send = (ws, data) => Native.prototype.send.call(ws, data)
  const again = (ws, m) => {
    const now = { id: '', at: Date.now() }
    m.over.set(ws, now)
    void Promise.resolve(sign(m.topic, m.content)).then((signed) => {
      if (ws.readyState !== 1) return
      now.id = JSON.parse(signed)[1].id
      send(ws, signed)
    })
  }

  const sent = (from, data) => {
    if (typeof data !== 'string') return
    // Trystero closes its subscription on a relay once it has left every room, and asks the same of
    // all of them: what it offered or answered there is dropped, and sent again it would be answered
    // after the next join, which makes the other side wait 23 s for an offer that no room has.
    if (data.startsWith('["CLOSE"') && isRelay(from)) {
      offers.clear()
      answers.clear()
      return
    }
    const kind = ANSWERS.exec(data)?.[1] ?? (OFFERS.test(data) && 'offer')
    if (!kind || !isRelay(from)) return
    const { id, content, tags } = JSON.parse(data)[1]
    const { offerId } = JSON.parse(content)
    const topic = tags[0][1]
    const at = Date.now()
    const over = new Map([[from, { id, at }]])
    // Trystero drops its offer to a peer for a newer one, and when it answers that peer's. Sent
    // again, the old one could be answered, and the peer would take no other offer for 23 s.
    for (const [offer, of] of offers) if (of.said[0].topic === topic) offers.delete(offer)
    if (kind === 'offer') {
      // It goes over the relay Trystero chose.
      if (offerId) offers.set(offerId, { until: at + WAITS_MS, said: [{ kind, topic, content, over }] })
      return
    }
    for (const ws of Object.values(sockets())) {
      if (!ws || ws === from || ws.readyState !== 1) continue
      send(ws, data)
      over.set(ws, { id, at })
    }
    if (!offerId) return
    let of = answers.get(offerId)
    // A second answer to the same offer comes from another connection, and ends what the first said.
    if (!of || (kind === 'answer' && of.said.some((m) => m.kind === kind))) answers.set(offerId, (of = { until: at + WAITS_MS, asked: at, said: [] }))
    of.said.push({ kind, topic, content, over })
  }

  const heard = (ws, data) => {
    if (typeof data !== 'string') return
    const subscribes = !subscribed.has(ws) && data.startsWith('["EOSE"')
    if (subscribes) subscribed.add(ws)
    if ((!subscribes && !answers.size && !offers.size) || !isRelay(ws)) return
    for (const map of [answers, offers]) for (const [offer, { until }] of map) if (Date.now() > until) map.delete(offer)
    if (subscribes) {
      const wanted = [...answers.values()].filter((of) => Date.now() - of.asked < TAKEN_MS)
      for (const { said } of [...wanted, ...offers.values()]) for (const m of said) if (!m.over.has(ws)) again(ws, m)
      return
    }
    if (data.includes('\\"answer\\":')) for (const offer of offers.keys()) if (data.includes(offer)) offers.delete(offer)
    const refused = /^\["OK","(\w+)",false/.exec(data)?.[1]
    for (const [offer, of] of answers) {
      const { said } = of
      if (refused) {
        for (const m of said) if (m.over.get(ws)?.id === refused) m.over.delete(ws)
      } else if (data.includes('\\"offer\\":') && data.includes(offer)) {
        of.asked = Date.now()
        for (const m of said) {
          const before = m.over.get(ws)
          if (!before || Date.now() - before.at >= CROSSED_MS) again(ws, m)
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
