import type {
  AgentCapabilities,
  AgentKind,
  AgentMessage,
  ApprovalPolicy,
  CacheRetention,
  RunEvent,
  SelectedDocumentBank,
  ThinkingLevel,
  ToolGroup,
  UploadedFileContext,
  WorkspaceSpace,
} from "@/types/agent"

export interface TurnStartInput {
  threadId: string
  runId: string
  runOrdinal: number
  agentId: string
  provider: string
  modelId: string
  thinkingLevel?: ThinkingLevel
  cacheRetention?: CacheRetention
  space: WorkspaceSpace
  workspacePath: string | null
  approvalPolicy: ApprovalPolicy
  userContent: string
  /** Leading characters of `promptText` that are inline handoff context (not the user's words). */
  inlineContextLength?: number
  /** Full text sent to the agent (either userContent or inline handoff + userContent). */
  promptText: string
  /** Optional native config option overrides (ACP mode/model/effort). */
  configOverrides?: Record<string, string>
  /** Optional handoff divider part to prepend to the assistant message if handoff applied. */
  handoffDivider?: {
    fromAgentName: string
    toAgentName: string
    strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
    coveredTurns: number
    omittedItems: number
  }
  /** Optional callback to rebuild a fallback handoff if ACP native resume fails. */
  buildResumeFallbackPrompt?: (newNativeSessionId: string) => Promise<{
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
  /** Pre-created user message id (if persisted by RunManager). */
  userMessageId?: string
  /** Pre-created assistant message id (if persisted by RunManager). */
  assistantMessageId?: string
  /** Built-in-only fields (ignored by ACP agents in Code space). */
  builtinOptions?: {
    ephemeral?: boolean
    ephemeralHistory?: AgentMessage[]
    deepResearch?: boolean
    webSearch?: boolean
    enabledToolGroups: ToolGroup[]
    selectedDocumentBanks: SelectedDocumentBank[]
    attachedFiles: UploadedFileContext[]
    forceCompact?: boolean
  }
  signal: AbortSignal
  emit: (event: RunEvent) => void
  onPromptAccepted?: (
    nativeSessionId?: string | null,
    extraHandoffId?: string | null
  ) => Promise<void>
  onWaitingForUser?: (waiting: boolean) => void
}

export interface TurnUsageStats {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface TurnExecutionResult {
  status: "completed" | "interrupted" | "failed" | "cancelled"
  assistantMessage?: AgentMessage
  nativeSessionId?: string | null
  contextUsage?: { usedTokens?: number; maxTokens?: number; cacheHitRatio?: number }
  usage?: TurnUsageStats
  errorMessage?: string
  /** True if the provider rejected the turn before consuming/persisting the prompt. */
  refusedBeforePrompt?: boolean
  /** True if the provider dropped the prompt mid-flight (handoff should be restored). */
  promptDropped?: boolean
  /** True if an auth_required error was encountered. */
  authRequired?: boolean
  /** Handoff ID created during a fallback resume inside the backend, if any. */
  fallbackHandoffId?: string | null
}

export interface HistoricalContextPayload {
  coverageHeader: string
  messages: Array<{
    role: "user" | "assistant"
    kind: string
    messageId: string
    runOrdinal: number
    text: string
  }>
}

export interface AgentBackend {
  readonly id: string
  readonly kind: AgentKind
  getCapabilities(): Promise<AgentCapabilities>
  startTurn(input: TurnStartInput): Promise<TurnExecutionResult>
  steerTurn?(
    runId: string,
    input: { steerId?: string; content: string; files?: UploadedFileContext[] }
  ): Promise<{ steerId: string; createdAt: string }>
  removeSteer?(runId: string, steerId: string): boolean
  cancelTurn(runId: string): Promise<void>
  /** Optional: native structured history injection (e.g., future Codex thread/inject_items). */
  injectHistory?(
    threadId: string,
    nativeSessionId: string,
    payload: HistoricalContextPayload
  ): Promise<boolean>
  /** Optional: native conversation rollback (returns false if unsupported). */
  rollbackSession?(threadId: string, targetRunOrdinal: number): Promise<boolean>
  /** Close any live child process held for a thread (e.g., on delete, rollback, or shutdown). */
  closeSession?(threadId: string): Promise<void>
}

export const BUILTIN_AGENT_ID = "builtin"

export type BackendResolver = (agentId: string) => AgentBackend | null

const globalForBackends = globalThis as unknown as {
  __infloBackendResolvers?: BackendResolver[]
}

export function registerBackendResolver(resolver: BackendResolver): void {
  const list = (globalForBackends.__infloBackendResolvers ??= [])
  if (!list.includes(resolver)) {
    list.push(resolver)
  }
}

export function resolveBackendForAgent(agentId: string): AgentBackend | null {
  const list = globalForBackends.__infloBackendResolvers ?? []
  for (const resolver of list) {
    const backend = resolver(agentId)
    if (backend) return backend
  }
  return null
}
