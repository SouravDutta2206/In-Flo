import type { ApprovalPolicy, CacheRetention } from "@/shared/contracts/agents/configuration"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { AttachmentReadMode, ToolGroup } from "@/shared/contracts/settings"

export interface QueuedSubmissionOptions {
  approvalPolicy?: ApprovalPolicy
  thinkingLevel?: ThinkingLevel
  cacheRetention?: CacheRetention
  enabledToolGroups?: ToolGroup[]
  selectedDocumentBanks?: SelectedDocumentBank[]
  attachmentReadMode?: AttachmentReadMode
}

export interface QueuedTurn {
  id: string
  threadId: string
  content: string
  files: UploadedFileContext[]
  targetAgentId?: string | null
  targetProvider?: string | null
  targetModel?: string | null
  deepResearch?: boolean
  webSearch?: boolean
  configOverrides?: Record<string, string>
  submissionOptions?: QueuedSubmissionOptions
  position: number
  createdAt: string
}

export interface QueuedSteerMessage {
  files?: UploadedFileContext[]
  id: string
  content: string
  createdAt: string
}

// A started run is streamed. Only these outcomes are returned as JSON.
export type DispatchResponse =
  | { status: "steered"; runId: string; steerId: string; createdAt: string }
  | { status: "queued"; queuedTurn: QueuedTurn; queuedCount: number }
  | { status: "command_handled"; message: string; command: string }
