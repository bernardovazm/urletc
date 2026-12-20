// Types for clock-core.mjs, which stays plain JavaScript so the Node program can import it.

export const SKEW_MIN_MS: number
export const SINCE_SLACK_S: number
export function clockOffsetMs(): number
export function nostrNow(): number
export function syncClock(fetchImpl: typeof fetch, url: string, timeoutMs?: number): Promise<number>
