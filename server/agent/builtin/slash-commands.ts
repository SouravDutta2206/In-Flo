import { getAgentSession, getLatestCompaction, getThreadWithMessages } from "@/server/db"
import { BUILTIN_AGENT_ID } from "@/server/agent/backend"
import { buildPiModelAsync } from "@/server/llm/adapters/pi-adapter"
import type { ParsedSlashCommand } from "@/shared/chat/slash-commands"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export type BuiltinSlashResolution =
  | { kind: "command_handled"; command: string; message: string }
  | { kind: "turn_override"; promptText: string; planMode?: boolean }
  | null

function formatNumber(n: number): string {
  return n.toLocaleString("en-US")
}

async function buildContextSummary(opts: {
  threadId: string
  ephemeral: boolean
  provider: string
  modelId: string
  attachedFiles: UploadedFileContext[]
  selectedDocumentBanks: SelectedDocumentBank[]
}): Promise<string> {
  const { threadId, ephemeral, provider, modelId, attachedFiles, selectedDocumentBanks } = opts
  let contextWindow = 0
  try {
    if (provider && modelId) {
      const { model } = await buildPiModelAsync(provider, modelId)
      contextWindow = model.contextWindow || 0
    }
  } catch {
    /* ignore */
  }

  if (ephemeral) {
    const windowStr = contextWindow > 0 ? ` / ${formatNumber(contextWindow)} tokens` : ""
    return `Ephemeral chat (${modelId || "default"}${windowStr}). No persisted thread history.`
  }

  const thread = getThreadWithMessages(threadId)
  const session = getAgentSession(threadId, BUILTIN_AGENT_ID)
  const latestCompaction = getLatestCompaction(threadId, BUILTIN_AGENT_ID)
  const clearedAfter = thread?.contextClearedAfterOrdinal || 0
  const activeMessages = (thread?.messages ?? []).filter(
    (m) => !clearedAfter || (m.runOrdinal ?? 0) > clearedAfter
  )
  const transcriptChars = session?.builtinTranscriptJson
    ? session.builtinTranscriptJson.length
    : activeMessages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0) +
      (latestCompaction?.summaryText?.length ?? 0)
  const estimatedTokens = Math.ceil(transcriptChars / 3.5)
  const lastMeasured = session?.contextUsage?.usedTokens ?? 0
  const usedTokens = lastMeasured > 0 ? lastMeasured : estimatedTokens
  const maxTokens = session?.contextUsage?.maxTokens || contextWindow

  const parts: string[] = []
  if (maxTokens > 0) {
    const pct = Math.min(100, Math.round((usedTokens / maxTokens) * 100))
    parts.push(`Context: ~${formatNumber(usedTokens)} / ${formatNumber(maxTokens)} tokens (${pct}%)`)
  } else {
    parts.push(`Context: ~${formatNumber(usedTokens)} tokens estimated`)
  }
  parts.push(`Active messages: ${activeMessages.length}`)
  if (latestCompaction) parts.push(`Compacted through turn ${latestCompaction.compactedThroughOrdinal}`)
  if (clearedAfter > 0) parts.push(`Cleared after turn ${clearedAfter}`)
  if (selectedDocumentBanks.length > 0) {
    parts.push(`Banks: ${selectedDocumentBanks.map((b) => b.name).join(", ")}`)
  }
  const activeFiles = thread?.activeAttachments ?? attachedFiles
  if (activeFiles.length > 0) {
    parts.push(`Files: ${activeFiles.map((f) => f.name).join(", ")}`)
  }
  return parts.join(" · ")
}

export async function resolveBuiltinSlashCommand(opts: {
  parsed: ParsedSlashCommand
  threadId: string
  ephemeral: boolean
  space: WorkspaceSpace
  provider: string
  modelId: string
  attachedFiles: UploadedFileContext[]
  selectedDocumentBanks: SelectedDocumentBank[]
}): Promise<BuiltinSlashResolution> {
  const { parsed, threadId, ephemeral, space, provider, modelId, attachedFiles, selectedDocumentBanks } = opts

  if ((parsed.name === "context" || parsed.name === "usage") && attachedFiles.length === 0) {
    const message = await buildContextSummary({
      threadId,
      ephemeral,
      provider,
      modelId,
      attachedFiles,
      selectedDocumentBanks,
    })
    return { kind: "command_handled", command: `/${parsed.name}`, message }
  }

  if (parsed.name === "compact" && ephemeral && attachedFiles.length === 0) {
    return {
      kind: "command_handled",
      command: "/compact",
      message: "Compaction requires a saved conversation.",
    }
  }

  if (parsed.name === "plan" && space === "code") {
    if (!parsed.args) {
      return {
        kind: "command_handled",
        command: "/plan",
        message: "Provide a task after /plan (e.g. /plan add caching to the API route).",
      }
    }
    return {
      kind: "turn_override",
      planMode: true,
      promptText:
        "You are in read-only /plan mode. Inspect the codebase using read-only tools only — do NOT modify files, run mutating shell commands, or call update_plan / create a task checklist. Write a clear, concrete step-by-step implementation plan directly in Markdown covering affected files, edge cases, and verification steps.\n\n" +
        `Task to plan:\n${parsed.args}`,
    }
  }

  if (parsed.name === "review" && space === "code") {
    const scopeText = parsed.args
      ? `Focus your review on: ${parsed.args}`
      : "Inspect the current uncommitted git diff (use git_diff and git_log) and any relevant surrounding files."
    return {
      kind: "turn_override",
      planMode: true,
      promptText:
        "Perform a thorough, read-only code review. Do NOT modify files. " +
        `${scopeText}\n\n` +
        "Report concrete findings grouped by severity (bugs, regressions, edge cases, security/boundary issues, and missing test coverage) with exact file paths and line references. If everything looks solid, say so concisely.",
    }
  }

  return null
}
