// Links that carry a long-lived key: a persistent room's member link (#/r/<S>) and read link
// (#/v/<R>), which read the room's whole history, past and future; the pairing link
// (#/pair?s=<secret>), which holds the secret this person's paired devices share, with their
// clipboard auto-share; and a #/join/ or #/stage/ link with a persistent room's 28-character
// live code, which is derived from S and joins its live room. None can be revoked
// (ARCHITECTURE 5.6), so the app never passes one on: not to a link shortener, whose short
// codes are public and enumerable, not in history replayed to whoever joins a room later, and
// not in a transcript copied for an AI chat. A #/join/<code> invite with an ordinary code is
// meant to travel and is not one of them.
//
// A terminal link, #/shell/<code>[/<agent id or name>] (ARCHITECTURE 5.8), is kept out the same
// ways and out of the persistent room log: it reaches the terminals of the computers in that
// code's room. The #/join/<code> invite carries the same code and is meant to travel, which 5.8
// states as the cost of room-based access and why urletc asks before each device connects
// unless turned off; a #/shell link is the direct way in and stays with whoever was handed it.
// The earlier shape, #/shell/<room>/<name>/<password>[/<agent id>], is still caught: an agent
// of that version not yet replaced still answers it.
//
// Each run of printable ASCII is checked as it is and after percent-decoding, since mail link
// rewriters and redirectors (Outlook Safe Links, google.com/url) carry a link with its # as
// %23. After #/r/ or #/v/, 16 key characters are enough: a key cut short or run into the next
// word still gives most of its bits away, and after #/shell/<room>/<name>/ so does any start
// of a password. Without the #, only whole links count, the forms urletc's connect and run
// also take: the shapes parseLink (log-core.mjs) opens; a /shell/<code>/<agent id> path, as
// the agent id's 16 hex is no ordinary path segment while /shell/<word>/<word> paths are
// common; and an earlier /shell/ path ending in a password of the generated shape (12
// characters of its alphabet, plain or dashed in fours as urletc printed it) and an optional
// agent id, since an ordinary path like /shell/scripts/deploy/standard-setup also has a 12-14
// character last segment. A reddit /r/<name> is at most 21 characters.

const ROOM = /#\/[rv]\/[A-Za-z0-9_-]{16}|\/(?:r\/[A-Za-z0-9_-]{22}|v\/[A-Za-z0-9_-]{64})(?![A-Za-z0-9_-])|#\/(?:join|stage)\/[2-9a-hjkmnp-z]{28}(?![A-Za-z0-9-])/i
const PAIR = /#\/pair/i
// No further path may follow a whole link; a % there is an encoded character, which the
// decoded pass checks.
const WHOLE = String.raw`\/?(?![\w%~/-]|\.\w)`
const PASSWORD = String.raw`(?:[2-9a-hjkmnp-z]{4}-[2-9a-hjkmnp-z]{4}-[2-9a-hjkmnp-z]{4}|[2-9a-hjkmnp-z]{12})`
const TERM = new RegExp(
  [
    String.raw`#\/shell\/[a-z0-9]{8,32}(?![a-z0-9])`,
    String.raw`#\/shell\/[a-z0-9-]+\/[a-z0-9-]+\/[2-9a-hjkmnp-z]`,
    String.raw`\/shell\/[a-z0-9]{8,32}\/[0-9a-f]{16}${WHOLE}`,
    String.raw`\/shell\/[a-z0-9-]{4,32}\/[a-z0-9-]{1,32}\/${PASSWORD}(?:\/[0-9a-f]{16})?${WHOLE}`,
  ].join('|'),
  'i',
)
const TOKEN = /[!-~]+/g
const ROOM_NOTE = '[urletc room link removed: it holds the room key]'
const PAIR_NOTE = '[urletc pairing link removed: it holds the key shared by paired devices]'
const TERM_NOTE = '[urletc terminal link removed: it opens a shared terminal]'

const decodeOnce = (t: string) => t.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))

function keyIn(token: string): 'room' | 'pair' | 'term' | null {
  let t = token
  for (let i = 0; i < 4; i++) {
    if (PAIR.test(t)) return 'pair'
    if (TERM.test(t)) return 'term'
    if (ROOM.test(t)) return 'room'
    const next = decodeOnce(t)
    if (next === t) break
    t = next
  }
  return null
}

/** Whether `text` holds one of those links anywhere, or is the fragment of one. */
export const carriesKeyLink = (text: string): boolean => (text.match(TOKEN) ?? []).some((t) => keyIn(t) !== null)

/** Whether `text` holds a terminal link. */
export const carriesTermLink = (text: string): boolean => (text.match(TOKEN) ?? []).some((t) => keyIn(t) === 'term')

/** `text` with every word holding such a link replaced by a note saying what was there. */
export const maskKeyLinks = (text: string): string =>
  text.replace(TOKEN, (t) => {
    const k = keyIn(t)
    return k === 'room' ? ROOM_NOTE : k === 'pair' ? PAIR_NOTE : k === 'term' ? TERM_NOTE : t
  })
