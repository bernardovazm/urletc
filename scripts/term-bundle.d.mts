export const TERM_AGENT: string
export function buildCommit(): string
export function bundleTermAgent(commit?: string): Promise<{ code: string; sha256: string; commit: string }>
