import type { ChatState } from "@/features/chat/use-chat-state"
import { useMemo } from "react"
import type { AcpConfigOption } from "@/shared/contracts/agents/configuration"
import type { QueuedTurn } from "@/shared/contracts/runs/queue"
import type { AgentStartupPhase } from "@/shared/contracts/runs/status"
import { BUILTIN_AGENT_ID } from "@/features/chat/chat-defaults"
import { isActiveRunStatus } from "@/features/chat/streaming/run-status"

const EMPTY_CONFIG_OPTIONS: AcpConfigOption[] = []
const EMPTY_QUEUED: QueuedTurn[] = []

type ActiveRunOptions = Pick<
  ChatState,
  | "threadRuns"
  | "currentThread"
  | "activeSpace"
  | "externalAgents"
  | "selectedAgentIdState"
  | "selectedAgentIdRef"
  | "liveConfigOptions"
  | "attachedThreadId"
  | "attachedRunId"
  | "activeRunIdRef"
  | "activeRunThreadIdRef"
  | "liveStartupStatus"
  | "isRunSteerable"
  | "deepResearch"
>

export function useActiveRun({
  threadRuns,
  currentThread,
  activeSpace,
  externalAgents,
  selectedAgentIdState,
  selectedAgentIdRef,
  liveConfigOptions,
  attachedThreadId,
  attachedRunId,
  activeRunIdRef,
  activeRunThreadIdRef,
  liveStartupStatus,
  isRunSteerable,
  deepResearch,
}: ActiveRunOptions) {
  // Effective selectedAgentId: Chat space ALWAYS uses built-in agent
  const selectedAgentId =
    activeSpace === "code" && !currentThread?.ephemeral ? selectedAgentIdState : BUILTIN_AGENT_ID
  selectedAgentIdRef.current = selectedAgentId

  const selectedExternalAgent = useMemo(
    () => externalAgents.find((a) => a.id === selectedAgentId && a.enabled) ?? null,
    [externalAgents, selectedAgentId]
  )

  const activeAgentConfigOptions = useMemo<AcpConfigOption[]>(() => {
    if (selectedAgentId === BUILTIN_AGENT_ID) return EMPTY_CONFIG_OPTIONS
    if (liveConfigOptions.length > 0) return liveConfigOptions
    return selectedExternalAgent?.advertisedConfigOptions || EMPTY_CONFIG_OPTIONS
  }, [liveConfigOptions, selectedAgentId, selectedExternalAgent])

  const currentThreadRun = currentThread ? (threadRuns[currentThread.id] ?? null) : null
  const isGenerating = Boolean(
    currentThread &&
    ((currentThreadRun && isActiveRunStatus(currentThreadRun.status)) ||
      (attachedThreadId === currentThread.id && attachedRunId !== null))
  )

  const activeRunId =
    (currentThreadRun && isActiveRunStatus(currentThreadRun.status) ? currentThreadRun.runId : null) ||
    (attachedThreadId === currentThread?.id ? attachedRunId : null)

  const activeRunThreadId = isGenerating ? (currentThread?.id ?? null) : null
  activeRunIdRef.current = activeRunId
  activeRunThreadIdRef.current = activeRunThreadId

  const currentThreadId = currentThread?.id ?? null
  const activeStartupStatus = useMemo<{
    phase: AgentStartupPhase
    agentId: string
    agentName: string
  } | null>(() => {
    if (!currentThreadId || !isGenerating) return null
    if (liveStartupStatus && liveStartupStatus.threadId === currentThreadId) {
      return {
        phase: liveStartupStatus.phase,
        agentId: liveStartupStatus.agentId,
        agentName: liveStartupStatus.agentName,
      }
    }
    if (currentThreadRun?.startupPhase && currentThreadRun.startupAgentName) {
      return {
        phase: currentThreadRun.startupPhase,
        agentId: currentThreadRun.agentId,
        agentName: currentThreadRun.startupAgentName,
      }
    }
    return null
  }, [
    currentThreadId,
    isGenerating,
    liveStartupStatus,
    currentThreadRun?.startupPhase,
    currentThreadRun?.startupAgentName,
    currentThreadRun?.agentId,
  ])

  const activeRunningAgentId = currentThreadRun?.agentId || selectedAgentId
  const canSteer = Boolean(
    isGenerating &&
    isRunSteerable &&
    !(activeSpace === "chat" && deepResearch) &&
    activeRunId &&
    activeRunId !== "starting" &&
    currentThread &&
    activeRunningAgentId === selectedAgentId
  )
  const willQueue = Boolean(isGenerating && !canSteer && !currentThread?.ephemeral)

  const queuedMessages = currentThread?.queuedMessages ?? EMPTY_QUEUED
  const queueHeld = Boolean(currentThreadRun?.queueHeld ?? currentThread?.queueHeld)

  const isWaitingForUser = useMemo(() => {
    if (currentThreadRun?.waitingForUser) return true
    const lastMsg = currentThread?.messages?.[currentThread.messages.length - 1]
    if (!lastMsg?.parts) return false
    return lastMsg.parts.some(
      (p) =>
        (p.type === "ask_user" && p.status === "pending") ||
        (p.type === "tool_call" && p.status === "awaiting_approval")
    )
  }, [currentThread, currentThreadRun?.waitingForUser])
  return {
    selectedAgentId,
    isGenerating,
    activeRunId,
    activeRunThreadId,
    canSteer,
    willQueue,
    queuedMessages,
    queueHeld,
    activeStartupStatus,
    isWaitingForUser,
    activeAgentConfigOptions,
  }
}
