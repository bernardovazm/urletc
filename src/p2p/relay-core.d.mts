// Types for relay-core.mjs, which stays plain JavaScript so the Node program can import it.

export function answersOverAll(
  Native: typeof WebSocket,
  sockets: () => Record<string, WebSocket | undefined>,
  sign: (topic: string, content: string) => Promise<string>,
): typeof WebSocket

export function closeWhenLost(pc: RTCPeerConnection): void
