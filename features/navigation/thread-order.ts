import type { Thread } from "@/shared/contracts/threads"
export function threadActivityMs(thread: Thread): number {
  const ts = thread.lastMessageAt || thread.updatedAt || thread.createdAt
  const parsed = Date.parse(ts)
  return Number.isFinite(parsed) ? parsed : 0
}

export function threadMessageSentMs(thread: Thread): number {
  const ts = thread.lastMessageAt || thread.createdAt
  const parsed = Date.parse(ts)
  return Number.isFinite(parsed) ? parsed : 0
}
