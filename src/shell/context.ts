// Builds the ToolContext capability facade for a built-in (host-realm) tool: exposes
// ONLY the capabilities the manifest declares (clipboard and room gated; storage and room
// gated to a denied facade if undeclared). Shared by the console's tool launcher and direct
// tool routes so the gating logic lives in one place.

import { t } from '../core/i18n'
import { toolStorage } from '../core/store'
import { toast } from './ui'
import type { RoomCaps, ToolContext, ToolManifest, ToolStorage } from './registry'

function deniedStorage(id: string): ToolStorage {
  const fail = (): never => {
    throw new Error(t("'storage' not declared by tool '{id}'", { id }))
  }
  return { get: async () => fail(), set: async () => fail(), remove: async () => fail(), keys: async () => fail() }
}

function deniedRoom(id: string): RoomCaps {
  const fail = (): never => {
    throw new Error(t("'room' not declared by tool '{id}'", { id }))
  }
  return { code: fail, subscribe: fail }
}

/** `room` is the console's view of the code room this device is in. */
export function createContext(m: ToolManifest, room: RoomCaps): ToolContext {
  const can = (p: 'clipboard-read' | 'clipboard-write') => m.permissions.includes(p)
  const deny = (p: string): never => {
    throw new Error(t("'{permission}' not declared by tool '{id}'", { permission: p, id: m.id }))
  }
  return {
    manifest: m,
    storage: m.permissions.includes('storage') ? toolStorage(m.id) : deniedStorage(m.id),
    room: m.permissions.includes('room') ? room : deniedRoom(m.id),
    toast,
    clipboard: {
      read: async () => (can('clipboard-read') ? navigator.clipboard.read() : deny('clipboard-read')),
      readText: async () => (can('clipboard-read') ? navigator.clipboard.readText() : deny('clipboard-read')),
      write: async (text: string) => (can('clipboard-write') ? navigator.clipboard.writeText(text) : deny('clipboard-write')),
      writeImage: async (png: Blob) => (can('clipboard-write') ? navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]) : deny('clipboard-write')),
    },
  }
}
