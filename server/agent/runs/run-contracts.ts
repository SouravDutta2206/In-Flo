import type { DispatchResponse } from "@/shared/contracts/runs/queue"
import { type AgentBackend } from "@/server/agent/backend"
import { type LiveRun } from "@/server/agent/runs/run-event-bus"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { ApprovalPolicy, CacheRetention } from "@/shared/contracts/agents/configuration"
import type { CheckpointSummary } from "@/shared/contracts/runs/status"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { AttachmentReadMode, ToolGroup } from "@/shared/contracts/settings"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export interface DispatchTurnParams {
  threadId: string
  draftId?: string | null
  ephemeral?: boolean
  ephemeralHistory?: AgentMessage[]
  userContent: string
  agentId?: string
  modelId?: string
  provider?: string
  space: WorkspaceSpace
  deepResearch?: boolean
  thinkingLevel?: ThinkingLevel
  cacheRetention?: CacheRetention
  attachmentReadMode?: AttachmentReadMode
  webSearch?: boolean
  enabledToolGroups: ToolGroup[]
  approvalPolicy: ApprovalPolicy
  workspacePath: string | null
  selectedDocumentBanks: SelectedDocumentBank[]
  attachedFiles: UploadedFileContext[]
  configOverrides?: Record<string, string>
  forceQueue?: boolean
  sentByPerson?: boolean
}

export type DispatchTurnResult = { status: "started"; runId: string; liveRun: LiveRun } | DispatchResponse

export interface HandoffPrepareResult {
  handoffId: string | null
  promptText: string
  inlineContextLength: number
  injectedNatively: boolean
  deferred?: boolean
  divider?: {
    fromAgentName: string
    toAgentName: string
    strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
    coveredTurns: number
    omittedItems: number
  }
}

export interface RunManagerHandoffHooks {
  prepareForTurn: (opts: {
    threadId: string
    runId: string
    runOrdinal: number
    targetAgentId: string
    targetBackend: AgentBackend
    targetModelId: string
    userContent: string
    attachedFiles: UploadedFileContext[]
    workspacePath: string | null
  }) => Promise<HandoffPrepareResult>
  buildResumeFallback: (opts: {
    threadId: string
    runId: string
    runOrdinal: number
    targetAgentId: string
    targetModelId: string
    newNativeSessionId: string
    userContent: string
    attachedFiles: UploadedFileContext[]
  }) => Promise<{
    promptText: string
    inlineContextLength: number
    handoffId: string
    divider: {
      fromAgentName: string
      toAgentName: string
      strategy: "resume_fallback"
      coveredTurns: number
      omittedItems: number
    }
  } | null>
  markAccepted: (handoffId: string, nativeSessionId?: string | null) => void
  markDropped: (handoffId: string) => void
}

export interface CapturedBeforeTurnCheckpoint {
  checkpointId: string
  repoRoot: string
  beforeTreeHash: string
}

export interface RunManagerCheckpointHooks {
  captureBeforeTurn: (opts: {
    threadId: string
    runId: string
    runOrdinal: number
    workspacePath: string
  }) => Promise<CapturedBeforeTurnCheckpoint | null>
  captureAfterTurn: (
    opts: CapturedBeforeTurnCheckpoint & {
      threadId: string
      runId: string
      runOrdinal: number
      workspacePath: string
    }
  ) => Promise<CheckpointSummary | null>
}

export interface RunManagerAuthHooks {
  tryHandleLogoutCommand: (
    agentId: string,
    text: string,
    hasAttachments: boolean,
    sentByPerson: boolean
  ) => Promise<{ handled: boolean; message?: string }>
  isAgentChangingCredentials: (agentId: string) => boolean
  withAgentAccess: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>
}
