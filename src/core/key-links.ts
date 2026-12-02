// Links whose fragment is a long-lived key: a persistent room's member link (#/r/<S>), its
// read link (#/v/<R>) and the pairing link (#/pair?s=<secret>). The first two read the room's
// whole history, past and future, and the last joins this person's own devices, with their
// clipboard auto-share. None can be revoked (ARCHITECTURE 5.6), so such a link must not be
// passed on by the app: not to a link shortener, whose short codes are public and
// enumerable, and not in history replayed to whoever joins a room later. A #/join/<code>
// invite is meant to travel and is not one of them.

const KEY_LINK = /#\/(?:r\/[A-Za-z0-9_-]{22}|v\/[A-Za-z0-9_-]{64})(?![A-Za-z0-9_-])|#\/pair\?s=/

/** Whether `text` holds one of those links anywhere, or is the fragment of one. */
export const carriesKeyLink = (text: string): boolean => KEY_LINK.test(text)
