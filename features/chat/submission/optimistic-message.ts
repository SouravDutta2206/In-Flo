import { v4 as uuidv4 } from "uuid"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { Thread } from "@/shared/contracts/threads"
import type { DispatchResponse } from "@/shared/contracts/runs/dispatch"
import { threadTitleFromPrompt } from "@/shared/chat/composer-citation"

export function optimisticMessages(
  threadId: string,
  agentId: string,
  trimmed: string,
  assistantId: string,
  provider: string,
  model?: string
) {
  const now = new Date().toISOString()
  const optimisticUser: AgentMessage = {
    id: uuidv4(),
    threadId,
    role: "user",
    content: trimmed,
    parts: [{ type: "text", text: trimmed }],
    agentId,
    createdAt: now,
  }
  const optimisticAssistant: AgentMessage = {
    id: assistantId,
    threadId,
    role: "assistant",
    content: "",
    parts: [],
    model,
    provider,
    agentId,
    createdAt: now,
  }

  return [optimisticUser, optimisticAssistant] as const
}
type Pair = ReturnType<typeof optimisticMessages>

export function appendOptimistic(thread: Thread, pair: Pair): Thread {
  return {
    ...thread,
    title: threadTitleFromPrompt(thread.title, pair[0].content),
    messages: [...(thread.messages ?? []), ...pair],
  }
}

// HTTP acknowledgements can arrive in either order. Keep their arrays tied to
// the same server snapshot until a stream update, refresh or queue mutation
// replaces the array. Weak keys let old queues be collected with their threads.
type Queue = NonNullable<Thread["queuedMessages"]>
const initialQueue: Queue = []
const acknowledgedQueues = new WeakMap<Queue, Queue>()

function queueSnapshot(queue: Queue = initialQueue) {
  return acknowledgedQueues.get(queue) ?? queue
}

export function reconcileDispatch(
  thread: Thread,
  response: DispatchResponse,
  submittedThread: Thread,
  pair?: Pair
): Thread {
  let next = thread
  if (pair) {
    const originalTitle = submittedThread.title
    const [user, assistant] = pair
    const messages = thread.messages ?? []
    const remaining = messages.filter((m) => m.id !== user.id && m.id !== assistant.id)
    if (remaining.length !== messages.length)
      next = {
        ...thread,
        messages: remaining,
        title:
          thread.title === threadTitleFromPrompt(originalTitle, user.content) ? originalTitle : thread.title,
      }
  }
  if (response.status !== "queued" || response.queuedTurn.threadId !== thread.id) return next
  const snapshot = queueSnapshot(next.queuedMessages)
  if (snapshot !== queueSnapshot(submittedThread.queuedMessages)) return next
  const queued = next.queuedMessages ?? []
  if (queued.some((item) => item.id === response.queuedTurn.id)) return next
  const queuedMessages = [...queued, response.queuedTurn].sort((a, b) => a.position - b.position)
  acknowledgedQueues.set(queuedMessages, snapshot)
  return { ...next, queuedMessages }
}
