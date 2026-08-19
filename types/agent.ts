import type { ThinkingLevel } from "@/types/models"

export type { ThinkingLevel }

export type WorkspaceSpace = "chat" | "code"

/** @deprecated Legacy mode kept only for backward-compatible API payloads */
export type AgentMode = "agent" | "chat" | "research"

export type ToolGroup = "web" | "documents" | "coding"

export interface ProjectGitInfo {
  branch: string | null
  dirty: boolean
  added: number
  removed: number
}

export interface Project {
  id: string
  name: string
  rootPath: string
  pinned: boolean
  createdAt: string
  updatedAt: string
  git?: ProjectGitInfo
}

export type ApprovalPolicy = "ask" | "auto-edits" | "auto-all"

export type ApprovalDecision = "allow" | "allow-thread" | "deny"

export interface SourceItem {
  url: string
  title?: string
  score?: number
  snippet?: string
}

export interface PlanStep {
  id: string
  title: string
  status: "pending" | "in_progress" | "done" | "failed"
}

export interface ClarificationOption {
  label: string
  value?: string
  description?: string
}

export interface ClarificationQuestion {
  id: string
  header?: string
  question: string
  options?: ClarificationOption[]
  multiSelect?: boolean
  allowCustom?: boolean
}

export type ClarificationQuestionInput = string | ClarificationQuestion

export type MessagePart =
  | {
      type: "thinking"
      text: string
      durationMs?: number
    }
  | {
      type: "text"
      text: string
    }
  | {
      type: "tool_call"
      callId: string
      name: string
      args: Record<string, unknown>
      status: "running" | "awaiting_approval" | "done" | "error" | "denied"
      output?: string
      diff?: string
      summary?: string
      durationMs?: number
      approvalId?: string
    }
  | {
      type: "plan"
      steps: PlanStep[]
    }
  | {
      type: "ask_user"
      requestId: string
      questions: ClarificationQuestionInput[]
      answers?: string[]
      status: "pending" | "answered"
    }
  | {
      type: "research"
      phase: "clarifying" | "planning" | "researching" | "writing" | "complete" | "error"
      statusMessage?: string
      planMd?: string
      notesMd?: string
    }
  | {
      type: "html_render"
      id: string
      title: string
      html: string
      height?: number
    }
  | {
      type: "handoff_divider"
      fromAgentName: string
      toAgentName: string
      strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
      coveredTurns: number
      omittedItems: number
    }

export type AgentKind = "builtin" | "acp" | "native_claude" | "native_codex"

export type CacheRetention = "short" | "long" | "none"

export interface AgentCapabilities {
  supportsPersistentSession: boolean
  supportsNativeResume: boolean
  supportsSessionLoad: boolean
  supportsMidTurnSteer: boolean
  supportsModelSwitchInSession: boolean
  supportsModeSwitchInSession: boolean
  supportsNativeHistoryInjection: boolean
  supportsNativeRollback: boolean
  supportedPermissionModes: string[]
}

export interface AcpConfigOption {
  id: string
  name: string
  category?: "model" | "mode" | "thought_level" | string
  currentValue: string
  options: Array<{ value: string; name: string; description?: string }>
}

export type AgentAuthDriverKind =
  | "antigravity"
  | "claude"
  | "codex_cli"
  | "codex_chatgpt"
  | "opencode"

export interface CredentialBinding {
  owner: "provider" | "inflo"
  key: string
}

export interface AgentAuthStatus {
  status: "authenticated" | "unauthenticated" | "unknown"
  type?: string
  label?: string
  email?: string | null
  canAuthenticate?: boolean
  canLogout?: boolean
  checkedAt?: string
}

export interface AgentAuthMethod {
  id: string
  name: string
  description: string | null
  type: "agent" | "terminal" | "credentials"
  accountEmail?: string
  canRemove?: boolean
  envVarNames?: string[]
  command?: string
  link?: string
}

export type AgentAuthInteraction =
  | {
      type: "browser"
      id: string
      url: string
      requiresConsent: boolean
      acceptsCallback?: boolean
    }
  | {
      type: "deviceCode"
      id: string
      url: string
      userCode: string
    }
  | {
      type: "terminal"
      id: string
      output: string
      outputOffset: number
    }
  | {
      type: "credentials"
      id: string
      fields: Array<{ name: string; label: string; secret: boolean }>
    }

export type AgentAuthResponse =
  | { type: "browser"; action: "accept" | "decline" }
  | { type: "terminal"; data: string; binary?: boolean; size?: { cols: number; rows: number } }
  | { type: "credentials"; values: Record<string, string> }

export interface AgentAuthState {
  agentId: string
  revision?: number
  phase: "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled"
  flowId: string | null
  authorizationUrl: string | null
  expiresAt: string | null
  message: string | null
  methods?: AgentAuthMethod[]
  interaction?: AgentAuthInteraction | null
  credentialOwner?: "provider" | "inflo"
}

export interface ExternalAgentConfig {
  id: string
  name: string
  kind: Exclude<AgentKind, "builtin">
  command: string
  args: string[]
  env: Record<string, string>
  secretEnvKeys: string[]
  authDriver: AgentAuthDriverKind
  authMethodId?: string | null
  authConfig?: Record<string, string>
  authStatus?: AgentAuthStatus | null
  enabled: boolean
  isPreset: boolean
  icon?: string | null
  defaultModel?: string | null
  capabilities?: AgentCapabilities | null
  advertisedConfigOptions?: AcpConfigOption[]
  lastProbedAt?: string | null
  binaryDetected?: boolean
  binaryVersion?: string | null
  createdAt: string
  updatedAt: string
}

export type RunStatus =
  | "starting"
  | "running"
  | "waiting_input"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back"

export type AgentStartupPhase = "launch" | "resume"

export interface ThreadRunStatusSummary {
  threadId: string
  runId: string | null
  status: RunStatus | "idle"
  agentId: string
  waitingForUser: boolean
  queuedCount: number
  queueHeld: boolean
  startupPhase?: AgentStartupPhase | null
  startupAgentName?: string | null
}

export interface QueuedTurn {
  id: string
  threadId: string
  content: string
  files: UploadedFileContext[]
  targetAgentId?: string | null
  targetProvider?: string | null
  targetModel?: string | null
  configOverrides?: Record<string, string>
  position: number
  createdAt: string
}

export interface CheckpointSummary {
  id: string
  threadId: string
  runId: string
  runOrdinal: number
  filesChanged: string[]
  status: "pending" | "ready" | "skipped" | "failed" | "rolled_back"
  createdAt: string
}

export interface RunSummary {
  id: string
  threadId: string
  ordinal: number
  agentId: string
  provider: string
  model: string
  status: RunStatus
  userMessageId?: string | null
  assistantMessageId?: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  errorMessage?: string | null
  startedAt?: string | null
  completedAt?: string | null
  createdAt: string
}

export interface ThreadUsageTelemetry {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheHitRatio: number | null
  usedTokens?: number
  maxTokens?: number
}

export interface AgentMessage {
  id: string
  threadId: string
  role: "user" | "assistant" | "system"
  content: string
  parts: MessagePart[]
  sources?: Record<string, SourceItem>
  model?: string
  provider?: string
  runId?: string
  agentId?: string
  runOrdinal?: number
  durationMs?: number
  createdAt: string
}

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
  queuedMessages?: QueuedTurn[]
  checkpoints?: CheckpointSummary[]
  runs?: RunSummary[]
  usageTelemetry?: ThreadUsageTelemetry
  createdAt: string
  updatedAt: string
}

export interface ProviderConfigClient {
  provider: string
  hasKey: boolean
  keyPreview: string
  models: string[]
}

export interface AppSettingsClient {
  providers: ProviderConfigClient[]
  activeModel: string
  activeProvider: string
  thinkingLevel: ThinkingLevel
  geminiFreeTier: boolean
  nvidiaRateLimit: boolean
  defaultWorkspace: string
  approvalPolicy: ApprovalPolicy
  enabledToolGroups: ToolGroup[]
  cacheRetention?: CacheRetention
  idleCompactionEnabled?: boolean
}

export interface UploadedFileContext {
  id: string
  name: string
  tokens: number
  chunks: number
  status: "uploaded"
}

export interface DocumentBankFile {
  id: string
  name: string
  tokens: number
  chunks: number
  uploadedAt: string
}

export interface DocumentBank {
  id: string
  name: string
  files: DocumentBankFile[]
  createdAt: string
  updatedAt: string
}

export interface SelectedDocumentBank {
  id: string
  name: string
}

export interface QueuedSteerMessage {
  id: string
  content: string
  createdAt: string
}

export type RunEvent =
  | {
      type: "run_started"
      runId: string
      messageId: string
      model: string
      provider: string
      agentId?: string
      runOrdinal?: number
      steerable?: boolean
    }
  | { type: "assistant_turn_started"; messageId: string; model: string; provider: string }
  | { type: "steer_queued"; steerId: string; content: string; createdAt: string }
  | { type: "steer_removed"; steerId: string }
  | {
      type: "steer_delivered"
      steerId: string
      message: AgentMessage
      previousAssistantMessage?: AgentMessage
      discardEmptyAssistantId?: string
    }
  | { type: "thinking_delta"; delta: string }
  | { type: "thinking_done"; durationMs: number }
  | { type: "text_delta"; delta: string }
  | {
      type: "tool_start"
      callId: string
      name: string
      args: Record<string, unknown>
      summary?: string
    }
  | {
      type: "tool_approval_required"
      callId: string
      approvalId: string
      name: string
      args: Record<string, unknown>
      diff?: string
      summary?: string
    }
  | {
      type: "tool_approval_resolved"
      callId: string
      approvalId: string
      decision: ApprovalDecision
    }
  | {
      type: "tool_update"
      callId: string
      output: string
    }
  | {
      type: "tool_end"
      callId: string
      status: "done" | "error" | "denied"
      output: string
      diff?: string
      durationMs: number
      sources?: Record<string, SourceItem>
    }
  | { type: "plan_update"; steps: PlanStep[] }
  | { type: "ask_user"; requestId: string; questions: ClarificationQuestionInput[] }
  | { type: "ask_user_answered"; requestId: string; answers: string[] }
  | {
      type: "research_update"
      phase: "clarifying" | "planning" | "researching" | "writing" | "complete" | "error"
      statusMessage?: string
      planMd?: string
      notesMd?: string
    }
  | {
      type: "html_render"
      id: string
      title: string
      html: string
      height?: number
    }
  | { type: "sources"; sources: Record<string, SourceItem> }
  | {
      type: "handoff_applied"
      fromAgentName: string
      toAgentName: string
      strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
      coveredTurns: number
      omittedItems: number
    }
  | { type: "checkpoint_ready"; checkpoint: CheckpointSummary }
  | { type: "queue_updated"; queued: QueuedTurn[]; queueHeld: boolean }
  | {
      type: "session_phase"
      phase: AgentStartupPhase | null
      agentId: string
      agentName: string
    }
  | { type: "config_options_updated"; configOptions: AcpConfigOption[] }
  | { type: "auth_required"; agentId: string; message: string }
  | { type: "run_interrupted"; message?: AgentMessage }
  | { type: "run_complete"; message: AgentMessage }
  | { type: "run_error"; error: string }
