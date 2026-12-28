// The words of a private call (ARCHITECTURE 5.10), which the session checks and the call follows.

/** 'on' answers a pick: only then do both sides send. 'with' names a stream before it goes out. */
export const CALL_OPS = ['ring', 'pick', 'on', 'no', 'busy', 'end', 'took', 'with'] as const
export type CallOp = (typeof CALL_OPS)[number]
export const PRIVATE_KINDS = ['mic', 'cam', 'screen'] as const
export type PrivateKind = (typeof PRIVATE_KINDS)[number]

/** What a page takes of one message, in characters: the rest is cut where it arrives. */
export const MAX_CHAT_CHARS = 4000
