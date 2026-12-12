import type { QueuedTurn } from "@/shared/contracts/runs/queue"

export type QueueAction =
  { type: "edit"; id: string; content: string } | { type: "remove"; id: string } | { type: "resume" }

export interface QueueSnapshot {
  queued: QueuedTurn[]
  queueHeld: boolean
}

export async function updateQueue(threadId: string, action: QueueAction): Promise<QueueSnapshot> {
  const target = action.type === "resume" ? "resume" : encodeURIComponent(action.id)
  const options: RequestInit =
    action.type === "edit"
      ? {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: action.content.trim() }),
        }
      : { method: action.type === "resume" ? "POST" : "DELETE" }
  const response = await fetch("/api/threads/" + encodeURIComponent(threadId) + "/queue/" + target, options)
  if (!response.ok) throw new Error("Queue update failed")
  const data = await response.json()
  if (!Array.isArray(data?.queued) || typeof data.queueHeld !== "boolean")
    throw new Error("Invalid queue response")
  return data
}
