// The single tool contract. Built-in tools and Workshop tools implement the same
// ToolManifest/ToolModule (ARCHITECTURE section 3). The shell distinguishes them only by
// `source`/trust level and load path. Heavy code lives behind `load()` (a dynamic
// import) so it is fetched only on activation.

import { t } from '../core/i18n'
import type { IconNode } from './icons'

export type TrustTier = 'builtin' | 'trusted' | 'self' | 'unverified' | 'unsigned'

// 'room': the code of the room this device is in (RoomCaps). The code admits its holder to that
// room and to its computers' terminals (ARCHITECTURE 5.8); the Workshop manifest schema has no
// 'room', so only built-in tools can declare it.
export type Permission = 'clipboard-read' | 'clipboard-write' | 'storage' | 'notifications' | 'room' | { net: string[] } // explicit origin allow-list; all traffic proxied via the host (section 8.2)

export interface ToolManifest {
  id: string // built-in: slug; workshop: SHA-256 content id
  name: string
  description?: string
  /** What people may type looking for it, beyond its name and description. */
  keywords?: string
  category: 'clipboard' | 'media' | 'p2p' | 'workshop' | 'util'
  /** For particular work. Listed once somebody asks for more tools; a search, a link or a pin finds
   *  it either way. 'computer': only until this browser met a computer that runs urletc, without
   *  which the tool does little. */
  more?: true | 'computer'
  version: string // semver
  icon?: IconNode // a Lucide icon node, drawn by shell/icons.ts
  permissions: Permission[]
  source: 'builtin' | 'workshop'
  load: () => Promise<ToolModule | { default: ToolModule }>
}

export interface ToolModule {
  activate(container: HTMLElement, ctx: ToolContext): void | Promise<void>
  // Receives the same container passed to activate. A tool's `load()` resolves to the
  // cached ES-module singleton, so several open cards share one ToolModule object. A tool
  // that owns per-card resources must key them by `container` rather than module scope, so
  // this tears down the exact instance being removed. Older no-arg impls stay valid.
  deactivate?(container: HTMLElement): void
  /** What this card holds, as text for the AI chat (src/shell/ai). null: nothing that may be
   *  sent. Absent: the chat reads the card's DOM (readCard), fields included, password fields
   *  and parts marked data-ai="omit" left out. */
  context?(container: HTMLElement): string | null | Promise<string | null>
}

export interface ToolStorage {
  get<T = unknown>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  keys(): Promise<string[]>
}

export interface ClipboardCaps {
  /** Rich read (ClipboardItems), gated by 'clipboard-read'. */
  read(): Promise<ClipboardItem[]>
  /** Plain-text read, gated by 'clipboard-read'. */
  readText(): Promise<string>
  /** Plain-text write, gated by 'clipboard-write'. */
  write(text: string): Promise<void>
  /** Image write (PNG, the one image type every Clipboard API takes), gated by 'clipboard-write'. */
  writeImage(png: Blob): Promise<void>
}

/** The join code of the code room this device is in; null when it is in none, or in a
 *  persistent room, whose live code is never handed out. Gated by 'room'. */
export interface RoomCaps {
  code(): string | null
  /** Called with the new code (or null) each time the device changes room; returns the
   *  unsubscribe. */
  subscribe(fn: (code: string | null) => void): () => void
}

/**
 * The capability facade is the security boundary. For built-in (host-realm) tools it is a
 * direct object; for sandboxed Workshop tools it will be the postMessage RPC surface
 * (section 8.2). Either way it exposes only declared and consented capabilities.
 */
export interface ToolContext {
  manifest: ToolManifest
  storage: ToolStorage
  clipboard: ClipboardCaps
  room: RoomCaps
  toast(message: string): void
}

class Registry {
  private tools = new Map<string, ToolManifest>()

  register(manifest: ToolManifest): void {
    // Storage-namespace invariant: ids must be delimiter-free so `tool:<id>:<key>`
    // prefixes can never collide across tools (store.ts).
    if (!/^[A-Za-z0-9_-]+$/.test(manifest.id)) {
      throw new Error(t('invalid tool id (allowed: A-Z a-z 0-9 _ -): {id}', { id: manifest.id }))
    }
    if (this.tools.has(manifest.id)) {
      throw new Error(t('duplicate tool id: {id}', { id: manifest.id }))
    }
    this.tools.set(manifest.id, manifest)
  }

  get(id: string): ToolManifest | undefined {
    return this.tools.get(id)
  }

  list(): ToolManifest[] {
    return [...this.tools.values()]
  }
}

export const registry = new Registry()

/**
 * Ids built-in tools no longer have, by the id that took their place: URL Inspector was merged
 * into URL Check, and Terminal access became Download App. Links, pins and the launcher order
 * saved under an old id are already out there, so they reach the tool under its new one, which
 * is also the only id its views are counted under.
 */
export const FORMER_IDS: Readonly<Record<string, string>> = { 'url-info': 'url-check', 'term-share': 'download' }

/** A tool id as it is now: an id from FORMER_IDS becomes the one that replaced it. */
export const currentId = (id: string): string => FORMER_IDS[id] ?? id
