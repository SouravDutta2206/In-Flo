import type { ChatState } from "@/features/chat/use-chat-state"
import { beginAssistantTurn, reduceAssistantEvent, settleOpenAssistantParts } from "./event-reducer"
import { useCallback } from "react"
import { toast } from "sonner"
import { streamSSE } from "@/shared/streaming/sse-parser"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { RunEvent } from "@/shared/contracts/runs/events"
import type { Thread } from "@/shared/contracts/threads"

interface RunStreamOptions extends Pick<
  ChatState,
  | "currentThreadRef"
  | "setLiveConfigOptions"
  | "setAuthRequiredBanner"
  | "setCurrentThread"
  | "attachedStreamRef"
  | "setAttachedRunId"
  | "setAttachedThreadId"
  | "setLiveStartupStatus"
  | "setQueuedSteers"
  | "isRunSteerableRef"
  | "setIsRunSteerable"
  | "sentFileIdsInRunRef"
> {
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  loadThreads: (selectFirst?: boolean) => Promise<void>
  loadProjects: () => Promise<void>
}

export function useRunStream({
  currentThreadRef,
  setLiveConfigOptions,
  setAuthRequiredBanner,
  setCurrentThread,
  attachedStreamRef,
  setAttachedRunId,
  setAttachedThreadId,
  setLiveStartupStatus,
  setQueuedSteers,
  isRunSteerableRef,
  setIsRunSteerable,
  refreshExternalAgents,
  loadThreads,
  loadProjects,
  sentFileIdsInRunRef,
}: RunStreamOptions) {
  // Shared SSE consumer for both newly dispatched runs AND reattached background runs
  const consumeRunStream = useCallback(
    async (opts: {
      res: Response
      threadId: string
      isEphemeral: boolean
      initialAssistantId: string
      controller: AbortController
    }) => {
      const { res, threadId, isEphemeral, controller } = opts
      let activeAssistantId = opts.initialAssistantId
      let thinkingStart: number | null = null
      const toolNamesByCallId = new Map<string, string>()

      const updateAssistant = (updater: (msg: AgentMessage) => AgentMessage) => {
        const currentId = activeAssistantId
        if (!currentId) return
        setCurrentThread((prev) => {
          if (!prev || prev.id !== threadId) return prev
          const msgs = prev.messages || []
          const exists = msgs.some((m) => m.id === currentId)
          if (!exists) {
            const placeholder: AgentMessage = {
              id: currentId,
              threadId,
              role: "assistant",
              content: "",
              parts: [],
              createdAt: new Date().toISOString(),
            }
            return { ...prev, messages: [...msgs, updater(placeholder)] }
          }
          return {
            ...prev,
            messages: msgs.map((m) => (m.id === currentId ? updater(m) : m)),
          }
        })
      }

      try {
        await streamSSE<RunEvent>(res, (event) => {
          if (controller.signal.aborted) return

          switch (event.type) {
            case "assistant_turn_started":
            case "run_started": {
              if (event.type === "run_started") {
                if (attachedStreamRef.current?.controller === controller)
                  attachedStreamRef.current.runId = event.runId
                setAttachedRunId(event.runId)
                setAttachedThreadId(threadId)
                const steerable = event.steerable !== false
                isRunSteerableRef.current = steerable
                setIsRunSteerable(steerable)
              }
              const placeholderId = event.type === "run_started" ? opts.initialAssistantId : ""
              activeAssistantId = event.messageId
              thinkingStart = null
              const createdAt = new Date().toISOString()
              setCurrentThread((prev) =>
                prev?.id === threadId
                  ? {
                      ...prev,
                      messages: beginAssistantTurn(
                        prev.messages ?? [],
                        threadId,
                        event,
                        placeholderId,
                        createdAt
                      ),
                    }
                  : prev
              )
              break
            }

            case "handoff_applied":
              updateAssistant((m) => {
                if (m.parts.some((p) => p.type === "handoff_divider")) return m
                return {
                  ...m,
                  parts: [
                    {
                      type: "handoff_divider",
                      fromAgentName: event.fromAgentName,
                      toAgentName: event.toAgentName,
                      strategy: event.strategy,
                      coveredTurns: event.coveredTurns,
                      omittedItems: event.omittedItems,
                    },
                    ...m.parts,
                  ],
                }
              })
              break

            case "session_phase":
              setLiveStartupStatus(
                event.phase
                  ? {
                      threadId,
                      phase: event.phase,
                      agentId: event.agentId,
                      agentName: event.agentName,
                    }
                  : null
              )
              break

            case "config_options_updated":
              setLiveConfigOptions(event.configOptions)
              break

            case "queue_updated":
              setCurrentThread((prev) =>
                prev && prev.id === threadId
                  ? { ...prev, queuedMessages: event.queued, queueHeld: event.queueHeld }
                  : prev
              )
              break

            case "checkpoint_ready":
              setCurrentThread((prev) => {
                if (!prev || prev.id !== threadId) return prev
                const existing = prev.checkpoints || []
                const filtered = existing.filter((c) => c.id !== event.checkpoint.id)
                return { ...prev, checkpoints: [...filtered, event.checkpoint] }
              })
              break

            case "auth_required":
              setAuthRequiredBanner({ agentId: event.agentId, message: event.message })
              void refreshExternalAgents(false)
              break

            case "steer_queued":
              setQueuedSteers((prev) =>
                prev.some((q) => q.id === event.steerId)
                  ? prev
                  : [...prev, { id: event.steerId, content: event.content, createdAt: event.createdAt }]
              )
              break

            case "steer_removed":
              setQueuedSteers((prev) => prev.filter((q) => q.id !== event.steerId))
              break

            case "steer_delivered": {
              setQueuedSteers((prev) => prev.filter((q) => q.id !== event.steerId))
              const prevActiveId = activeAssistantId
              activeAssistantId = ""
              thinkingStart = null
              setCurrentThread((prev) => {
                if (!prev || prev.id !== threadId) return prev
                let nextMsgs = [...(prev.messages || [])]
                if (event.previousAssistantMessage) {
                  const idx = nextMsgs.findIndex(
                    (m) => m.id === prevActiveId || m.id === event.previousAssistantMessage!.id
                  )
                  if (idx >= 0) nextMsgs[idx] = event.previousAssistantMessage
                  else nextMsgs.push(event.previousAssistantMessage)
                } else if (event.discardEmptyAssistantId) {
                  nextMsgs = nextMsgs.filter(
                    (m) => m.id !== event.discardEmptyAssistantId && m.id !== prevActiveId
                  )
                }
                if (!nextMsgs.some((m) => m.id === event.message.id)) {
                  nextMsgs.push(event.message)
                }
                return { ...prev, messages: nextMsgs }
              })
              break
            }

            case "thinking_delta":
            case "thinking_done":
            case "text_delta":
            case "tool_start":
            case "tool_approval_required":
            case "tool_approval_resolved":
            case "tool_update":
            case "tool_end":
            case "plan_update":
            case "ask_user":
            case "ask_user_answered":
            case "research_update":
            case "html_render":
            case "sources": {
              if (event.type === "thinking_delta") thinkingStart ??= Date.now()
              if (
                [
                  "thinking_done",
                  "text_delta",
                  "tool_start",
                  "tool_approval_required",
                  "plan_update",
                  "ask_user",
                ].includes(event.type)
              )
                thinkingStart = null
              if (
                [
                  "thinking_delta",
                  "text_delta",
                  "tool_start",
                  "tool_approval_required",
                  "plan_update",
                  "ask_user",
                ].includes(event.type)
              )
                setLiveStartupStatus((prev) => (prev?.threadId === threadId ? null : prev))
              if (event.type === "tool_start" || event.type === "tool_approval_required")
                toolNamesByCallId.set(event.callId, event.name)
              const elapsed = thinkingStart === null ? 0 : Date.now() - thinkingStart
              updateAssistant((message) => reduceAssistantEvent(message, event, elapsed))
              if (event.type === "tool_end") {
                const name = toolNamesByCallId.get(event.callId)
                toolNamesByCallId.delete(event.callId)
                if (
                  !name ||
                  ["write_file", "edit_file", "run_command", "save_to_document_bank"].includes(name)
                )
                  useRightPanelStore.getState().bumpRefreshTick()
              }
              break
            }
            case "run_complete":
            case "run_interrupted": {
              thinkingStart = null
              const fallbackStatus = event.type === "run_interrupted" ? "error" : "done"
              const rawFinal = event.message
              const finalMsg = rawFinal
                ? {
                    ...rawFinal,
                    parts: settleOpenAssistantParts(rawFinal.parts || [], fallbackStatus),
                  }
                : undefined
              if (finalMsg) {
                setCurrentThread((prev) => {
                  if (!prev || prev.id !== threadId) return prev
                  const msgs = prev.messages || []
                  const idx = msgs.findIndex((m) => m.id === activeAssistantId || m.id === finalMsg.id)
                  if (idx >= 0) {
                    const next = [...msgs]
                    next[idx] = finalMsg
                    return { ...prev, messages: next }
                  }
                  return { ...prev, messages: [...msgs, finalMsg] }
                })
              } else {
                updateAssistant((m) => ({
                  ...m,
                  parts: settleOpenAssistantParts(m.parts, fallbackStatus),
                }))
              }
              break
            }

            case "run_error":
              thinkingStart = null
              toast.error(event.error)
              updateAssistant((m) => ({
                ...m,
                content: m.content || `Error: ${event.error}`,
                parts:
                  m.parts.length > 0
                    ? settleOpenAssistantParts(m.parts, "error")
                    : [{ type: "text", text: `**Error:** ${event.error}` }],
              }))
              break
          }
        })

        // Refresh persisted thread & sidebar metadata if we stayed on this thread
        if (!isEphemeral && !controller.signal.aborted) {
          void loadThreads(false)
          if (currentThreadRef.current?.space === "code") {
            void loadProjects()
            useRightPanelStore.getState().bumpRefreshTick()
          }
          if (currentThreadRef.current?.id === threadId) {
            const synced = await fetch(`/api/threads/${threadId}`, { signal: controller.signal })
            if (synced.ok) {
              const fresh = (await synced.json()) as Thread
              if (!controller.signal.aborted && attachedStreamRef.current?.controller === controller)
                setCurrentThread((prev) => (prev?.id === threadId ? fresh : prev))
            }
          }
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          // Detached cleanly when switching threads
        } else {
          const msg = err instanceof Error ? err.message : "Stream disconnected"
          toast.error(msg)
          updateAssistant((m) => ({
            ...m,
            parts: settleOpenAssistantParts(m.parts, "error"),
          }))
        }
      } finally {
        if (attachedStreamRef.current?.controller === controller) {
          attachedStreamRef.current = null
          setAttachedRunId(null)
          setAttachedThreadId(null)
          setLiveStartupStatus(null)
          setIsRunSteerable(false)
          isRunSteerableRef.current = false
          setQueuedSteers([])
          sentFileIdsInRunRef.current.clear()
        }
      }
    },
    [
      attachedStreamRef,
      currentThreadRef,
      isRunSteerableRef,
      loadProjects,
      loadThreads,
      refreshExternalAgents,
      sentFileIdsInRunRef,
      setAttachedRunId,
      setAttachedThreadId,
      setAuthRequiredBanner,
      setCurrentThread,
      setIsRunSteerable,
      setLiveConfigOptions,
      setLiveStartupStatus,
      setQueuedSteers,
    ]
  )
  return { consumeRunStream }
}
