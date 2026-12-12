import type { ChatState } from "@/features/chat/use-chat-state"
import { toast } from "sonner"
import { useCallback } from "react"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import type { Thread } from "@/shared/contracts/threads"
import type { SendOptions } from "@/features/chat/chat-contract"

interface MessageActionsOptions extends Pick<
  ChatState,
  "navigationRef" | "currentThreadRef" | "setCurrentThread"
> {
  sendMessage: (content: string, files?: UploadedFileContext[], opts?: SendOptions) => Promise<void>
}

export function useMessageActions({
  navigationRef,
  currentThreadRef,
  setCurrentThread,
  sendMessage,
}: MessageActionsOptions) {
  const editAndResendMessage = useCallback(
    async (messageId: string, newContent: string) => {
      const navigation = navigationRef.current
      const cur = currentThreadRef.current
      if (!cur || !newContent.trim()) return
      if (cur.ephemeral) {
        const msgs = cur.messages || []
        const idx = msgs.findIndex((m) => m.id === messageId)
        if (idx < 0) return
        const truncated = msgs.slice(0, idx)
        const nextThread: Thread = { ...cur, messages: truncated }
        setCurrentThread(nextThread)
        currentThreadRef.current = nextThread
        await sendMessage(newContent)
        return
      }
      const res = await fetch(
        `/api/threads/${cur.id}/messages?messageId=${encodeURIComponent(messageId)}&action=truncate`,
        { method: "DELETE" }
      ).catch(() => null)
      if (res?.ok) {
        const updated = (await res.json()) as Thread
        if (navigation !== navigationRef.current || currentThreadRef.current?.id !== cur.id) return
        setCurrentThread(updated)
        currentThreadRef.current = updated
        await sendMessage(newContent)
      } else toast.error("Could not update the message. Refresh the conversation and try again.")
    },
    [navigationRef, currentThreadRef, sendMessage, setCurrentThread]
  )

  const deleteMessagePair = useCallback(
    async (messageId: string) => {
      const navigation = navigationRef.current
      const cur = currentThreadRef.current
      if (!cur) return
      if (cur.ephemeral) {
        const msgs = cur.messages || []
        const idx = msgs.findIndex((m) => m.id === messageId)
        if (idx < 0) return
        const nextMsgs = [...msgs]
        if (msgs[idx].role === "user" && msgs[idx + 1]?.role === "assistant") {
          nextMsgs.splice(idx, 2)
        } else if (msgs[idx].role === "assistant" && idx > 0 && msgs[idx - 1]?.role === "user") {
          nextMsgs.splice(idx - 1, 2)
        } else {
          nextMsgs.splice(idx, 1)
        }
        const nextThread: Thread = { ...cur, messages: nextMsgs }
        setCurrentThread(nextThread)
        currentThreadRef.current = nextThread
        return
      }
      const res = await fetch(
        `/api/threads/${cur.id}/messages?messageId=${encodeURIComponent(messageId)}&action=pair`,
        { method: "DELETE" }
      ).catch(() => null)
      if (res?.ok) {
        const updated = (await res.json()) as Thread
        if (navigation !== navigationRef.current || currentThreadRef.current?.id !== cur.id) return
        setCurrentThread(updated)
      } else toast.error("Could not update the message. Refresh the conversation and try again.")
    },
    [navigationRef, currentThreadRef, setCurrentThread]
  )
  return { editAndResendMessage, deleteMessagePair }
}
