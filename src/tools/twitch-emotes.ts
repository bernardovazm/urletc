// The emotes that BetterTTV, FrankerFaceZ and 7TV add to Twitch's chat (ARCHITECTURE 4.7). Each has a
// public list for every channel and one of the channel's own.

import { bttvEmotes, ffzEmotes, sevenEmotes, type Added } from './twitch-chat-core'

const ANSWER_MS = 15_000
const KEEP_MS = 10 * 60_000 // a channel changes its own from time to time

type Read = (said: unknown) => Added[]
/** Later ones win where two have a name in common: what the channel chose goes before what is for all. */
const lists = (room: string): [string, Read][] => [
  ['https://api.betterttv.net/3/cached/emotes/global', bttvEmotes],
  ['https://api.frankerfacez.com/v1/set/global', ffzEmotes],
  ['https://7tv.io/v3/emote-sets/global', sevenEmotes],
  [`https://api.betterttv.net/3/cached/users/twitch/${room}`, bttvEmotes],
  [`https://api.frankerfacez.com/v1/room/id/${room}`, ffzEmotes],
  [`https://7tv.io/v3/users/twitch/${room}`, sevenEmotes],
]

const kept = new Map<string, { said: Promise<Added[]>; at: number }>()
/** What one list has. A channel that never used the service has none, which it answers with 404. */
function ask(url: string, read: Read): Promise<Added[]> {
  const had = kept.get(url)
  if (had && Date.now() - had.at < KEEP_MS) return had.said
  const said = fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(ANSWER_MS) }).then(async (r) => (r.ok ? read(await r.json()) : []))
  kept.set(url, { said, at: Date.now() })
  said.catch(() => kept.delete(url)) // asked again with the next chat
  return said
}

/** The emotes of a channel by name, told anew as each list arrives. */
export function addedEmotes(room: string, tell: (all: Map<string, Added>, fresh: Added[]) => void): void {
  const got: Added[][] = []
  lists(room).forEach(([url, read], i) => {
    ask(url, read).then(
      (some) => {
        if (!some.length) return
        got[i] = some
        tell(new Map(got.flat().map((x) => [x.name, x])), some)
      },
      () => {},
    )
  })
}
