import type React from "react"
import type {
  AcpConfigOption,
  CacheRetention,
  ExternalAgentConfig,
  ApprovalDecision,
  ApprovalPolicy,
} from "@/shared/contracts/agents/configuration"
import type { AgentStartupPhase, ThreadRunStatusSummary } from "@/shared/contracts/runs/status"
import type { AppSettingsClient, AttachmentReadMode, ToolGroup } from "@/shared/contracts/settings"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { Project, WorkspaceSpace } from "@/shared/contracts/projects"
import type { QueuedSteerMessage, QueuedTurn } from "@/shared/contracts/runs/queue"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { Thread } from "@/shared/contracts/threads"

export interface ExtendedSettings extends AppSettingsClient {
  ollamaBaseUrl: string
  ollamaNumCtx: number
}

export interface SendOptions {
  forceQueue?: boolean
  draftId?: string
  onThreadCreated?: (threadId: string) => void
}

export interface ChatContextType {
  activeSpace: WorkspaceSpace
  setActiveSpace: (space: WorkspaceSpace) => void
  projects: Project[]
  projectsLoaded: boolean
  loadProjects: () => Promise<void>
  addProject: (
    rootPath: string,
    name?: string,
    options?: { createIfMissing?: boolean }
  ) => Promise<Project | null>
  deleteProjectById: (id: string) => Promise<void>
  togglePinProject: (id: string) => Promise<void>
  threads: Thread[]
  currentThread: Thread | null
  settings: ExtendedSettings
  isLoading: boolean
  isGenerating: boolean
  canSteer: boolean
  willQueue: boolean
  queuedSteers: QueuedSteerMessage[]
  queuedMessages: QueuedTurn[]
  queueHeld: boolean
  threadRuns: Record<string, ThreadRunStatusSummary>
  activeRunId: string | null
  activeRunThreadId: string | null
  activeStartupStatus: {
    phase: AgentStartupPhase
    agentId: string
    agentName: string
  } | null
  isWaitingForUser: boolean
  externalAgents: ExternalAgentConfig[]
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  discoverAgentCommands: (
    agentId: string,
    opts?: { workspacePath?: string | null; force?: boolean }
  ) => Promise<unknown>
  selectedAgentId: string
  setSelectedAgentId: (agentId: string, initialOverrides?: Record<string, string>) => void
  activeAgentConfigOptions: AcpConfigOption[]
  agentConfigOverrides: Record<string, string>
  setAgentConfigOverride: (configId: string, value: string) => void
  authRequiredBanner: { agentId: string; message: string } | null
  dismissAuthRequiredBanner: () => void
  webSearch: boolean
  setWebSearch: (value: boolean) => void
  deepResearch: boolean
  setDeepResearch: (value: boolean) => void
  enabledToolGroups: ToolGroup[]
  toggleToolGroup: (group: ToolGroup) => void
  approvalPolicy: ApprovalPolicy
  setApprovalPolicy: (policy: ApprovalPolicy) => void
  selectedDocumentBanks: SelectedDocumentBank[]
  setSelectedDocumentBanks: React.Dispatch<React.SetStateAction<SelectedDocumentBank[]>>
  activeThreadAttachments: UploadedFileContext[]
  releaseThreadAttachment: (fileId: string) => Promise<boolean>
  loadThreads: () => Promise<void>
  selectThread: (id: string) => Promise<Thread | null>
  createNewThread: (opts?: { space?: WorkspaceSpace; projectId?: string | null }) => Promise<Thread | null>
  createEphemeralThread: () => Thread
  renameThreadById: (id: string, title: string) => Promise<void>
  togglePinThreadById: (id: string) => Promise<void>
  settleThreadById: (id: string) => Promise<void>
  unsettleThreadById: (id: string) => Promise<void>
  deleteThreadById: (id: string) => Promise<void>
  deleteCurrentThread: () => Promise<void>
  updateThreadWorkspace: (workspacePath: string) => Promise<void>
  refreshSettings: () => Promise<void>
  updatePreferences: (patch: {
    activeModel?: string
    activeProvider?: string
    thinkingLevel?: ThinkingLevel
    geminiFreeTier?: boolean
    nvidiaRateLimit?: boolean
    defaultWorkspace?: string
    approvalPolicy?: ApprovalPolicy
    enabledToolGroups?: ToolGroup[]
    cacheRetention?: CacheRetention
    idleCompactionEnabled?: boolean
    attachmentReadMode?: AttachmentReadMode
    ollamaBaseUrl?: string
    ollamaNumCtx?: number
  }) => Promise<boolean>
  sendMessage: (content: string, files?: UploadedFileContext[], opts?: SendOptions) => Promise<boolean>
  removeQueuedSteer: (steerId: string) => Promise<QueuedSteerMessage | null>
  removeQueuedMessage: (queuedId: string) => Promise<void>
  editQueuedMessage: (queuedId: string, content: string) => Promise<void>
  resumeQueue: () => Promise<void>
  rollbackToTurn: (targetRunOrdinal: number) => Promise<boolean>
  editAndResendMessage: (messageId: string, newContent: string) => Promise<void>
  deleteMessagePair: (messageId: string) => Promise<void>
  stopRun: () => Promise<void>
  submitApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  submitAnswers: (requestId: string, answers: string[]) => Promise<void>
}
