import type { WorkspaceSpace } from "@/shared/contracts/projects"
import type { QueuedTurn } from "@/shared/contracts/runs/queue"
import type { CheckpointSummary, RunSummary, ThreadUsageTelemetry } from "@/shared/contracts/runs/status"

import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { UploadedFileContext } from "@/shared/contracts/documents"

export interface ThreadSearchResult {
  threadId: string
  threadTitle: string
  space: WorkspaceSpace
  snippet: string
  updatedAt: string
  messageId?: string
}

export interface Thread {
  id: string
  title: string
  space: WorkspaceSpace
  projectId: string | null
  workspacePath: string | null
  selectedBankIds: string[]
  pinned: boolean
  archived: boolean
  ephemeral?: boolean
  model?: string | null
  provider?: string | null
  activeAgentId?: string
  parentThreadId?: string | null
  contextClearedAfterOrdinal?: number
  queueHeld?: boolean
  lastEditedBranch?: string | null
  lastMessageAt?: string | null
  messages?: AgentMessage[]
  activeAttachments?: UploadedFileContext[]
  queuedMessages?: QueuedTurn[]
  checkpoints?: CheckpointSummary[]
  runs?: RunSummary[]
  usageTelemetry?: ThreadUsageTelemetry
  createdAt: string
  updatedAt: string
}
