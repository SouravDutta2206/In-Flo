import type { Thread } from "@/shared/contracts/threads"
import type { QueueAction, QueueSnapshot } from "./queue-api"

export function reconcileQueue(
  prev: Thread | null,
  thread: Thread,
  action: QueueAction,
  snapshot: QueueSnapshot
): Thread | null {
  if (prev?.id !== thread.id) return prev
  if (prev.queuedMessages === thread.queuedMessages)
    return { ...prev, queuedMessages: snapshot.queued, queueHeld: snapshot.queueHeld }
  // An intervening stream event or another mutation owns the newer
  // snapshot. Only reconcile the affected row if it still matches.
  if (action.type === "resume") return prev
  const before = thread.queuedMessages?.find((item) => item.id === action.id)
  const current = prev.queuedMessages?.find((item) => item.id === action.id)
  if (!current || !before || (action.type === "edit" && current.content !== before.content)) return prev
  const updated = snapshot.queued.find((item) => item.id === action.id)
  return {
    ...prev,
    queuedMessages: prev.queuedMessages?.flatMap((item) => (item.id === action.id ? (updated ?? []) : item)),
  }
}
