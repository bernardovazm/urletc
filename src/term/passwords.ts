// Computers' passwords typed in this page, by room code and agent id: a second command, or a
// question to the AI chat after a command, does not ask for one again.
export const passwords = new Map<string, string>()
export const passwordKey = (code: string, agentId: string): string => `${code}/${agentId}`
