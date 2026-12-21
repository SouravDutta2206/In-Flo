import { getAgentSession, updateAgentSession } from "@/server/db"
import {
  BUILTIN_AGENT_ID,
  type AgentBackend,
  type TurnExecutionResult,
  type TurnStartInput,
} from "@/server/agent/backend"
import { resetSessionPrefixTracker } from "@/server/llm/caching/cache-hardening"
import type { AgentCapabilities } from "@/shared/contracts/agents/configuration"
import { runAgentTurn } from "@/server/agent/builtin/run-turn"

const BUILTIN_CAPABILITIES: AgentCapabilities = {
  supportsPersistentSession: false,
  supportsNativeResume: false,
  supportsSessionLoad: false,
  supportsMidTurnSteer: true,
  supportsModelSwitchInSession: true,
  supportsModeSwitchInSession: true,
  supportsNativeHistoryInjection: false,
  supportsNativeRollback: true,
  supportedPermissionModes: ["ask", "auto-edits", "auto-all"],
}

export class BuiltinPiBackend implements AgentBackend {
  readonly id = BUILTIN_AGENT_ID
  readonly kind = "builtin" as const

  async getCapabilities(): Promise<AgentCapabilities> {
    return BUILTIN_CAPABILITIES
  }

  async startTurn(input: TurnStartInput): Promise<TurnExecutionResult> {
    const opts = input.builtinOptions
    return runAgentTurn({
      threadId: input.threadId,
      runId: input.runId,
      runOrdinal: input.runOrdinal,
      userMessageId: input.userMessageId,
      assistantMessageId: input.assistantMessageId,
      handoffDivider: input.handoffDivider,
      promptText: input.promptText,
      forceCompact: opts?.forceCompact,
      compactInstructions: opts?.compactInstructions,
      planMode: opts?.planMode,
      cacheRetention: input.cacheRetention,
      ephemeral: opts?.ephemeral,
      ephemeralHistory: opts?.ephemeralHistory,
      userContent: input.userContent,
      modelId: input.modelId,
      provider: input.provider,
      space: input.space,
      deepResearch: opts?.deepResearch,
      thinkingLevel: input.thinkingLevel,
      webSearch: opts?.webSearch,
      enabledToolGroups: opts?.enabledToolGroups ?? ["web", "documents", "coding"],
      approvalPolicy: input.approvalPolicy,
      workspacePath: input.workspacePath,
      selectedDocumentBanks: opts?.selectedDocumentBanks ?? [],
      attachedFiles: opts?.attachedFiles ?? [],
      attachmentReadMode: opts?.attachmentReadMode,
      emit: input.emit,
      onPromptAccepted: input.onPromptAccepted ? () => input.onPromptAccepted!(null) : undefined,
      signal: input.signal,
    })
  }

  async cancelTurn(_runId: string): Promise<void> {}

  async rollbackSession(threadId: string, _targetRunOrdinal: number): Promise<boolean> {
    const session = getAgentSession(threadId, BUILTIN_AGENT_ID)
    if (session) updateAgentSession(session.id, { builtinTranscriptJson: null, builtinSystemDate: null })
    resetSessionPrefixTracker(threadId)
    return true
  }
}

const globalForBuiltin = globalThis as unknown as { __infloBuiltinBackend?: BuiltinPiBackend }

export function getBuiltinPiBackend(): BuiltinPiBackend {
  return (globalForBuiltin.__infloBuiltinBackend ??= new BuiltinPiBackend())
}
