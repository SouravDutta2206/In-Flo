import { parseSlashCommand } from "@/shared/chat/slash-commands"
import type { ChatState } from "@/features/chat/use-chat-state"
import type { Thread } from "@/shared/contracts/threads"
import { type ExternalAgentConfig, BUILTIN_AGENT_ID } from "@/shared/contracts/agents/configuration"
import type { UploadedFileContext } from "@/shared/contracts/documents"

interface RequestOptions extends Pick<
  ChatState,
  | "agentConfigOverrides"
  | "liveConfigOptions"
  | "settings"
  | "enabledToolGroups"
  | "webSearch"
  | "selectedDocumentBanks"
  | "approvalPolicy"
> {
  targetThread: Thread
  agentId: string
  extAgent?: ExternalAgentConfig | null
  trimmed: string
  files?: UploadedFileContext[]
  draftId?: string
  useDeepResearch: boolean
}

export function isImmediateServerCommand(content: string, agentId: string, fileCount: number) {
  if (fileCount) return false
  const name = parseSlashCommand(content)?.name
  return (
    name === "clear" ||
    name === "logout" ||
    (agentId === BUILTIN_AGENT_ID && (name === "compact" || name === "context" || name === "usage"))
  )
}

export function buildMessageRequest({
  targetThread,
  agentId,
  extAgent,
  trimmed,
  files,
  draftId,
  useDeepResearch,
  agentConfigOverrides,
  liveConfigOptions,
  settings,
  enabledToolGroups,
  webSearch,
  selectedDocumentBanks,
  approvalPolicy,
}: RequestOptions) {
  const isBuiltin = agentId === BUILTIN_AGENT_ID
  const isEphemeral = Boolean(targetThread.ephemeral)
  const extModelOpt = !isBuiltin
    ? (liveConfigOptions.length > 0 ? liveConfigOptions : extAgent?.advertisedConfigOptions || []).find(
        (o) => o.category === "model" || o.id === "model"
      )
    : null
  const savedDefault = extAgent?.defaultModel
  const savedDefaultValid = Boolean(
    savedDefault &&
    (!extModelOpt ||
      extModelOpt.options.length === 0 ||
      extModelOpt.options.some((o) => o.value === savedDefault))
  )
  const resolvedModel = isBuiltin
    ? settings.activeModel
    : (extModelOpt ? agentConfigOverrides[extModelOpt.id] : undefined) ||
      agentConfigOverrides.model ||
      (savedDefaultValid ? savedDefault : null) ||
      extModelOpt?.currentValue ||
      savedDefault ||
      ""
  const resolvedProvider = isBuiltin ? settings.activeProvider : "acp"

  return {
    ephemeral: isEphemeral,
    history: isEphemeral ? [...(targetThread.messages || [])] : undefined,
    content: trimmed,
    agentId,
    model: resolvedModel,
    provider: resolvedProvider,
    thinkingLevel: settings.thinkingLevel,
    space: isEphemeral ? "chat" : targetThread.space,
    deepResearch: useDeepResearch,
    webSearch: targetThread.space === "code" ? true : webSearch,
    enabledToolGroups: targetThread.space === "code" ? ["web", "documents", "coding"] : enabledToolGroups,
    approvalPolicy,
    workspacePath:
      !isEphemeral && targetThread.space === "code"
        ? targetThread.workspacePath || settings.defaultWorkspace || undefined
        : null,
    documentBanks: targetThread.space === "code" || !isBuiltin ? [] : selectedDocumentBanks,
    files:
      isEphemeral && !isImmediateServerCommand(trimmed, agentId, files?.length ?? 0)
        ? Array.from(
            new Map(
              [...(targetThread.activeAttachments ?? []), ...(files ?? [])].map((file) => [file.id, file])
            ).values()
          )
        : (files ?? []),
    ...(draftId ? { draftId } : {}),
    configOverrides: !isBuiltin ? agentConfigOverrides : undefined,
    sentByPerson: true,
  }
}
