import type { AgentMessage as PiAgentMessage } from "@/server/agent/engine"
import type { Message as PiMessage } from "@/server/llm/types"
import {
  type TranscriptEntryRecord,
  appendTranscriptEntry,
  getAgentSession,
  getDb,
  getThreadWithMessages,
  listTranscriptEntries,
  recordRequestUsage,
  runInTransaction,
  saveThreadCompaction,
  updateAgentSession,
} from "@/server/db"
import { BUILTIN_AGENT_ID } from "@/server/agent/backend"
import {
  formatImageCompactionPlaceholder,
  isPersistedImageRefBlock,
} from "@/server/agent/builtin/builtin-attachments"
import { estimateContextTokens, estimateMessageTokens } from "@/server/llm/context-estimate"
import { getCurrentSystemMessage } from "@/server/llm/transcript-utils"
import { truncateKeepEnds } from "@/server/agent/turns/turn-formatting"
import { summarizeToolArgs } from "@/server/agent/builtin/tool-assembly"
import {
  buildPiModelAsync,
  completeTextWithMetadata,
  resetProviderSessionResources,
} from "@/server/llm/adapters/pi-adapter"
import { isRetryableAssistantError, retryDelayMs } from "@/server/llm/error-classification"
import { setTimeout as delay } from "node:timers/promises"

export const EPOCH_COMPACTION_THRESHOLD = 0.8
export const EMERGENCY_COMPACTION_THRESHOLD = 0.95

import {
  COMPACTED_SUMMARY_PREFIX,
  projectTranscriptEntries,
  TEXT_ONLY_PROJECTION,
} from "@/server/agent/builtin/transcript/projection"
export { convertHistoryToPiMessages } from "@/server/agent/builtin/transcript/projection"

const joinTextBlocks = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .flatMap((block) => {
            if (isPersistedImageRefBlock(block)) return [formatImageCompactionPlaceholder(block)]
            if (block?.type === "image") return ["[Attached image]"]
            return block?.type === "text" ? [block.text] : []
          })
          .join("\n")
      : ""

export function compactTranscriptForContextWindow(
  messages: PiAgentMessage[],
  contextWindowTokens: number
): PiAgentMessage[] {
  const budget = Math.floor(Math.max(4096, contextWindowTokens || 32768) * EMERGENCY_COMPACTION_THRESHOLD)
  // Budget the folded effective system prompt once so superseded system_patch entries do not double-count.
  const effectiveSystem = getCurrentSystemMessage(messages)
  const systemTokens = effectiveSystem ? estimateMessageTokens(effectiveSystem) : 0
  let total =
    systemTokens + messages.reduce((sum, m) => sum + (m.role === "system" ? 0 : estimateMessageTokens(m)), 0)
  if (total <= budget) return messages
  const result = messages.slice()
  const tools = result.flatMap((m, i) => (m.role === "toolResult" ? [i] : []))
  const replace = (i: number, m: PiMessage) => {
    total += estimateMessageTokens(m) - estimateMessageTokens(result[i])
    result[i] = m
  }
  const shrink = (indices: number[], limit: number) => {
    for (const i of indices) {
      if (total <= budget) break
      const m = result[i]
      if (m.role !== "toolResult") continue
      replace(i, {
        ...m,
        content: m.content.map((b) =>
          b.type === "text" && b.text.length > limit
            ? { ...b, text: truncateKeepEnds(b.text, limit - 80, "tool output compacted") }
            : b
        ),
      })
    }
  }
  shrink(tools.slice(0, -2), 1200)
  const lastAssistant = result.findLastIndex((m) => m.role === "assistant")
  for (let i = 0; i < lastAssistant && total > budget; i++) {
    const m = result[i]
    if (m.role === "assistant") replace(i, { ...m, content: m.content.filter((b) => b.type !== "thinking") })
  }
  shrink(tools.slice(0, -2), 400)
  shrink(tools.slice(-2), 800)
  if (total <= budget) return result
  const isSyntheticOrSummaryUser = (message: PiAgentMessage): boolean => {
    if (message.role !== "user") return false
    const text = joinTextBlocks(message.content).trim()
    return (
      text.startsWith(COMPACTED_SUMMARY_PREFIX.trim()) ||
      text.startsWith("You have reached the tool step limit for this turn.") ||
      text.startsWith("Your previous response was cut off by the output length limit") ||
      text.startsWith("You paused without outputting a final answer or calling a tool.")
    )
  }
  const latestGenuine = result.findLastIndex((m) => m.role === "user" && !isSyntheticOrSummaryUser(m))
  const latest = latestGenuine >= 0 ? latestGenuine : result.findLastIndex((m) => m.role === "user")
  const dropped = new Set<number>()
  // Drop entire tool exchanges together so results never outlive their calls.
  for (let i = 0; i < result.length && total > budget; i++) {
    if (i === latest || result[i].role === "system") continue
    do {
      dropped.add(i)
      total -= estimateMessageTokens(result[i])
      if (result[i + 1]?.role !== "toolResult") break
      i++
    } while (true)
  }
  const user = result[latest]
  if (total > budget && user?.role === "user") {
    const available = budget - total + estimateMessageTokens(user)
    if (available <= 0) throw new Error("System prompt and tools exceed the context budget")
    const text =
      typeof user.content === "string"
        ? user.content
        : user.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n")
    const start = Math.max(text.lastIndexOf("User request:"), text.lastIndexOf("User steering message:"))
    const request = start < 0 ? text : text.slice(start)
    const images = typeof user.content === "string" ? [] : user.content.filter((b) => b.type === "image")
    let remaining = available
    const kept = images.filter((image) => {
      const cost = estimateMessageTokens({ ...user, content: [image] })
      if (remaining - cost < Math.ceil(request.length / 3.5)) return false
      remaining -= cost
      return true
    })
    const limit = Math.floor(remaining * 3.5)
    const trimmed =
      limit <= 0
        ? ""
        : request.length > limit
          ? truncateKeepEnds(request, Math.max(1, limit - 40), "request trimmed for context budget")
          : text.slice(-limit)
    replace(latest, { ...user, content: kept.length ? [{ type: "text", text: trimmed }, ...kept] : trimmed })
  }
  if (total > budget) throw new Error("System prompt and tools exceed the context budget")
  return result.filter((_, i) => !dropped.has(i))
}

export function shouldCompactTranscript(
  messages: PiAgentMessage[],
  contextWindow: number,
  thresholdRatio = EPOCH_COMPACTION_THRESHOLD,
  minUsageIndex = 0
) {
  const reserveTokens = Math.min(16384, Math.floor(contextWindow * 0.25))
  return (
    messages.filter((m) => m.role !== "system").length >= 3 &&
    estimateContextTokens(messages, { minUsageIndex }).tokens >=
      Math.min(contextWindow - reserveTokens, Math.floor(contextWindow * thresholdRatio))
  )
}

export type CompactionOutcome =
  | { status: "compacted"; summaryText: string; compactedThroughOrdinal: number; estimatedTokens: number }
  | { status: "unnecessary" }
  | { status: "stale" }
  | { status: "failed"; reason: string }

const TRACKED_FILES_HEADER = "\n\n<tracked-files>\n"

function stripTrackedFilesFooter(summary: string): string {
  const idx = summary.indexOf(TRACKED_FILES_HEADER.trim())
  return idx >= 0 ? summary.slice(0, idx).trimEnd() : summary.trimEnd()
}

function appendTrackedFilesFooter(
  summary: string,
  trackedFiles: { read: string[]; modified: string[] }
): string {
  const base = stripTrackedFilesFooter(summary)
  const lines: string[] = []
  if (trackedFiles.read.length > 0)
    lines.push(`Read-only files:\n${trackedFiles.read.map((p) => `- ${p}`).join("\n")}`)
  if (trackedFiles.modified.length > 0)
    lines.push(`Modified files:\n${trackedFiles.modified.map((p) => `- ${p}`).join("\n")}`)
  if (lines.length === 0) return base
  return `${base}${TRACKED_FILES_HEADER}${lines.join("\n")}\n</tracked-files>`
}

export function renderTranscriptEntryForCompaction(
  entry: TranscriptEntryRecord,
  replacementText?: string
): string {
  switch (entry.entryType) {
    case "user_input": {
      if (replacementText !== undefined) {
        return ["USER:", truncateKeepEnds(replacementText, 6000, "middle omitted")].filter(Boolean).join("\n")
      }
      const { userText, handoffContext, retrievedEvidence, imageRefs } = entry.content
      return [
        "USER:",
        truncateKeepEnds(userText, 6000, "middle omitted"),
        handoffContext &&
          "Historical agent context:\n" + truncateKeepEnds(handoffContext, 6000, "middle omitted"),
        ...(imageRefs ?? []).map(formatImageCompactionPlaceholder),
        retrievedEvidence?.slice(0, 600),
      ]
        .filter(Boolean)
        .join("\n")
    }
    case "research_result": {
      const { planTitle, reportText } = entry.content
      const body = replacementText ?? reportText
      return (
        "RESEARCH REPORT" +
        (planTitle ? " (" + planTitle + ")" : "") +
        ":\n" +
        truncateKeepEnds(body, 3000, "middle omitted")
      )
    }
    case "assistant_message": {
      const msg = entry.content.message
      if (replacementText === undefined) return renderPiMessageForCompaction(msg)
      const toolCalls = msg.content.filter((block) => block.type === "toolCall")
      return renderPiMessageForCompaction({
        ...msg,
        content: [{ type: "text", text: replacementText }, ...toolCalls],
      })
    }
    case "tool_result": {
      const msg = entry.content.message
      if (replacementText === undefined) return renderPiMessageForCompaction(msg)
      return renderPiMessageForCompaction({
        ...msg,
        content: [{ type: "text", text: replacementText }],
      })
    }
    default:
      return ""
  }
}

export function renderPiMessageForCompaction(m: PiMessage): string {
  if (m.role === "user")
    return `USER:\n${truncateKeepEnds(joinTextBlocks(m.content), 3000, "middle omitted")}`
  if (m.role === "assistant") {
    const calls = m.content
      .filter((b): b is Extract<(typeof m.content)[number], { type: "toolCall" }> => b.type === "toolCall")
      .map(
        (tc) => `${tc.name}(${summarizeToolArgs(tc.name, (tc.arguments || {}) as Record<string, unknown>)})`
      )
    return `ASSISTANT:\n${truncateKeepEnds(joinTextBlocks(m.content), 3000, "middle omitted")}${calls.length ? `\n[Tools: ${calls.join(", ")}]` : ""}`
  }
  return m.role === "toolResult"
    ? `TOOL_RESULT (${m.toolName || "tool"}):\n${joinTextBlocks(m.content).slice(-800)}`
    : ""
}

function partitionMessagesForCompaction(
  messages: TranscriptEntryRecord[],
  replacements?: ReadonlyMap<string, string>,
  chunkCharLimit = 48_000
): string[] {
  const limit = Math.max(4_000, chunkCharLimit)
  // Group into complete user-turn segments so prompts stay paired with their replies/tools.
  const turnSegments: string[] = []
  let currentParts: string[] = []
  for (const m of messages) {
    const rendered = renderTranscriptEntryForCompaction(m, replacements?.get(m.id))
    if (!rendered) continue
    if (m.entryType === "user_input" && currentParts.length > 0) {
      turnSegments.push(currentParts.join("\n\n---\n\n"))
      currentParts = []
    }
    currentParts.push(rendered)
  }
  if (currentParts.length > 0) {
    turnSegments.push(currentParts.join("\n\n---\n\n"))
  }

  const chunks: string[] = []
  let currentChunk = ""
  for (const seg of turnSegments) {
    if (!currentChunk) {
      currentChunk = seg
      continue
    }
    if (currentChunk.length + 7 + seg.length <= limit) {
      currentChunk += `\n\n---\n\n${seg}`
    } else {
      chunks.push(currentChunk)
      currentChunk = seg
    }
  }
  if (currentChunk) chunks.push(currentChunk)
  return chunks.flatMap((chunk) => {
    const parts: string[] = []
    for (let i = 0; i < chunk.length; i += limit) parts.push(chunk.slice(i, i + limit))
    return parts
  })
}

async function completeCompactionChunkWithRetry(opts: {
  model: Awaited<ReturnType<typeof buildPiModelAsync>>["model"]
  apiKey: string
  signal?: AbortSignal
  systemPrompt: string
  userPrompt: string
  record: (result: Awaited<ReturnType<typeof completeTextWithMetadata>>) => void
}) {
  let attempt = 0
  while (true) {
    opts.signal?.throwIfAborted()
    try {
      const result = await completeTextWithMetadata({
        model: opts.model,
        apiKey: opts.apiKey,
        signal: opts.signal,
        thinkingLevel: "off",
        systemPrompt: opts.systemPrompt,
        cacheRetention: "none",
        userPrompt: opts.userPrompt,
      })
      opts.record(result)
      opts.signal?.throwIfAborted()
      if (result.stopReason === "error") {
        if (attempt < 2 && isRetryableAssistantError(result)) {
          await delay(retryDelayMs(attempt++, result), undefined, { signal: opts.signal })
          continue
        }
        throw new Error(result.errorMessage || "Compaction model completion failed")
      }
      if (result.stopReason === "aborted") {
        throw new Error(result.errorMessage || "Compaction aborted")
      }
      return result
    } catch (err) {
      opts.signal?.throwIfAborted()
      if (attempt < 2 && isRetryableAssistantError(err)) {
        await delay(retryDelayMs(attempt++, err), undefined, { signal: opts.signal })
        continue
      }
      throw err
    }
  }
}

export async function runEpochCompactionDetailed(opts: {
  threadId: string
  provider: string
  modelId: string
  preserveEntryId?: string
  keepRecentTokens?: number
  instructions?: string
  runId?: string | null
  runOrdinal?: number
  signal?: AbortSignal
}): Promise<CompactionOutcome> {
  const session = getAgentSession(opts.threadId, BUILTIN_AGENT_ID)
  const thread = getThreadWithMessages(opts.threadId)
  if (!session || !thread) return { status: "unnecessary" }

  const cleared = thread.contextClearedAfterOrdinal || 0
  const history = (thread.messages || []).filter((m) => !m.runFailedBeforeOutput)
  const initialMessageIds = history.map((m) => m.id).join(",")
  const entries = listTranscriptEntries(opts.threadId, session.id)
  const projected = projectTranscriptEntries(entries, {
    ...TEXT_ONLY_PROJECTION,
    contextClearedAfterOrdinal: cleared,
  })
  const existingCompaction = projected.activeEntries.findLast((entry) => entry.entryType === "compaction")
  const existingSummary = existingCompaction?.content.summaryText
    ? stripTrackedFilesFooter(existingCompaction.content.summaryText)
    : undefined
  const dialogue = projected.activeEntries.filter(
    (entry) => entry.role !== "system" && entry.entryType !== "compaction"
  )
  const realPi = projected.canonicalMessages
    .filter((message) => message.role !== "system")
    .slice(existingCompaction ? 1 : 0)

  if (dialogue.length < 2) return { status: "unnecessary" }
  const { model, apiKey } = await buildPiModelAsync(opts.provider, opts.modelId)
  if (opts.provider !== "ollama" && !apiKey) {
    return { status: "failed", reason: `No API key configured for provider "${opts.provider}".` }
  }
  const keep = opts.keepRecentTokens ?? Math.min(20000, Math.floor(model.contextWindow * 0.35))
  let splitIdx = dialogue.length,
    tokens = 0
  while (splitIdx > 0 && tokens < Math.max(1, keep)) {
    splitIdx--
    if (dialogue[splitIdx].entryType !== "synthetic_continuation")
      tokens += estimateMessageTokens(realPi[splitIdx])
  }
  const pinned = dialogue.findIndex((e) => e.id === opts.preserveEntryId)
  if (pinned >= 0) splitIdx = Math.min(splitIdx, pinned)
  while (splitIdx > 0 && ["tool_result", "synthetic_continuation"].includes(dialogue[splitIdx].entryType))
    splitIdx--
  const older = dialogue.slice(0, splitIdx)
  if (!older.some((e) => e.entryType !== "synthetic_continuation")) return { status: "unnecessary" }

  // Track cumulative file operations while excluding failed/denied calls and search patterns.
  const failedCallIds = new Set<string>()
  for (const entry of older) {
    if (entry.entryType === "tool_result" && entry.content.message.isError) {
      failedCallIds.add(entry.content.message.toolCallId)
    }
  }
  const previous = existingCompaction?.content.trackedFiles
  const read = new Set(previous?.read),
    modified = new Set(previous?.modified)
  for (const entry of older) {
    if (entry.entryType !== "assistant_message") continue
    for (const call of entry.content.message.content) {
      if (call.type !== "toolCall" || failedCallIds.has(call.id)) continue
      const args = call.arguments
      const file = args.path ?? args.file_path ?? args.filePath ?? args.file_id
      if (typeof file !== "string" || !file) continue
      if (["read_file", "read_document"].includes(call.name)) read.add(file)
      if (["write_file", "edit_file"].includes(call.name)) modified.add(file)
    }
  }
  for (const path of modified) read.delete(path)
  const trackedFiles = { read: [...read].sort(), modified: [...modified].sort() }

  const keepFromSequence = dialogue[splitIdx].sequence
  const lastCompactedEntry = dialogue[splitIdx - 1]
  const compactedOrdinal = lastCompactedEntry.runOrdinal
  const compactedMsgId = dialogue.slice(0, splitIdx).findLast((entry) => entry.messageId)?.messageId ?? ""
  const runOrdinal =
    opts.runOrdinal ?? entries.reduce((latest, entry) => Math.max(latest, entry.runOrdinal), 0)

  const focusSuffix = opts.instructions?.trim() ? `\n\nFocus instructions:\n${opts.instructions.trim()}` : ""
  const reservedOutputTokens = Math.min(4096, Math.max(1024, Math.floor(model.contextWindow * 0.2)))
  const overheadTokens =
    1200 + Math.ceil((existingSummary?.length ?? 0) / 3.5) + Math.ceil(focusSuffix.length / 3.5)
  const availableChunkTokens = Math.max(
    1024,
    Math.floor((model.contextWindow - reservedOutputTokens - overheadTokens) * 0.65)
  )
  const chunkCharLimit = Math.min(48_000, Math.max(4_000, Math.floor(availableChunkTokens * 3.5)))

  // Detect split-turn compaction when the cut falls mid-turn rather than on a user_input boundary.
  let historyEntries = older
  let splitTurnPrefix: TranscriptEntryRecord[] = []
  if (dialogue[splitIdx]?.entryType !== "user_input") {
    let turnStartIdx = splitIdx - 1
    while (turnStartIdx >= 0 && dialogue[turnStartIdx].entryType !== "user_input") turnStartIdx--
    if (turnStartIdx > 0) {
      historyEntries = dialogue.slice(0, turnStartIdx)
      splitTurnPrefix = dialogue.slice(turnStartIdx, splitIdx)
    }
  }

  const historyChunks = partitionMessagesForCompaction(historyEntries, projected.replacements, chunkCharLimit)
  const splitTurnChunks = partitionMessagesForCompaction(
    splitTurnPrefix,
    projected.replacements,
    chunkCharLimit
  )
  if (!historyChunks.length && !splitTurnChunks.length) return { status: "unnecessary" }

  const recordCompactionUsage = (result: Awaited<ReturnType<typeof completeTextWithMetadata>>) => {
    recordRequestUsage({
      threadId: opts.threadId,
      sessionId: session.id,
      runId: opts.runId,
      runOrdinal,
      purpose: "compaction",
      provider: result.provider || opts.provider,
      prefixHash: result.prefixHash,
      requestedModel: opts.modelId,
      servedModel: result.model,
      inputTokens: result.usage?.input,
      outputTokens: result.usage?.output,
      cacheReadTokens: result.usage?.cacheRead,
      cacheWriteTokens: result.usage?.cacheWrite,
      costUsd: result.usage?.cost?.total,
      stopReason: result.stopReason,
    })
  }

  const systemPrompt =
    "Merge the conversation into concise working memory. Use bullet points under Goals & Constraints, Completed Work (including tests and outcomes), Decisions, Open Issues / Next Steps, and Files Read / Modified. Preserve all tracked paths."
  let summaryText = existingSummary ?? ""
  for (const chunk of historyChunks) {
    const userPrompt = summaryText
      ? `Update and merge the running summary below with these additional earlier conversation turns (preserve all important facts from both):\n\n[Running Summary]\n${summaryText}\n\n[Additional Earlier Turns]\n${chunk}${focusSuffix}`
      : `Summarize the following earlier conversation turns:\n\n${chunk}${focusSuffix}`
    const result = await completeCompactionChunkWithRetry({
      model,
      apiKey,
      signal: opts.signal,
      systemPrompt,
      userPrompt: userPrompt + "\n\nTracked files: " + JSON.stringify(trackedFiles),
      record: recordCompactionUsage,
    })
    if (result.stopReason === "length") {
      return { status: "failed", reason: "Compaction summary hit the model output token limit." }
    }
    if (!result.text.trim()) {
      return { status: "failed", reason: "Compaction model returned an empty summary." }
    }
    summaryText = result.text.trim()
  }

  if (splitTurnChunks.length > 0) {
    let splitSummary = ""
    const splitSystemPrompt =
      "Summarize the earlier prefix of an IN-PROGRESS turn whose most recent steps remain in context. State the original user request/goal, actions already completed in this prefix, and what remains to finish."
    for (const chunk of splitTurnChunks) {
      const userPrompt = splitSummary
        ? `Update the in-progress turn prefix summary with these additional steps:\n\n[Current Prefix Summary]\n${splitSummary}\n\n[Additional Steps]\n${chunk}${focusSuffix}`
        : `Summarize this in-progress turn prefix:\n\n${chunk}${focusSuffix}`
      const result = await completeCompactionChunkWithRetry({
        model,
        apiKey,
        signal: opts.signal,
        systemPrompt: splitSystemPrompt,
        userPrompt,
        record: recordCompactionUsage,
      })
      if (result.stopReason === "length") {
        return { status: "failed", reason: "Split-turn compaction summary hit the model output token limit." }
      }
      if (!result.text.trim()) {
        return { status: "failed", reason: "Split-turn compaction model returned an empty summary." }
      }
      splitSummary = result.text.trim()
    }
    summaryText = summaryText
      ? `${summaryText}\n\n### Active Turn Prefix (Split-Turn Context)\n${splitSummary}`
      : `### Active Turn Prefix (Split-Turn Context)\n${splitSummary}`
  }

  summaryText = appendTrackedFilesFooter(summaryText, trackedFiles)

  const nextTranscript: PiMessage[] = [
    { role: "user", content: `${COMPACTED_SUMMARY_PREFIX}${summaryText}`, timestamp: Date.now() },
    ...projected.canonicalMessages.filter((message) => message.role === "system"),
    ...realPi.slice(splitIdx),
  ]
  const estimatedTokens = estimateContextTokens(nextTranscript).tokens
  const committed = runInTransaction(getDb(), () => {
    const freshThread = getThreadWithMessages(opts.threadId)
    const freshSession = getAgentSession(opts.threadId, BUILTIN_AGENT_ID)
    if (!freshThread || !freshSession || freshSession.id !== session.id) return false
    if ((freshThread.contextClearedAfterOrdinal || 0) !== cleared) return false
    if (
      (freshThread.messages || [])
        .filter((m) => !m.runFailedBeforeOutput)
        .map((m) => m.id)
        .join(",") !== initialMessageIds
    )
      return false
    const freshEntries = listTranscriptEntries(opts.threadId, session.id)
    if (
      freshEntries.length !== entries.length ||
      freshEntries.some((entry, index) => entry.id !== entries[index].id)
    )
      return false

    const transcriptEntry = appendTranscriptEntry({
      threadId: opts.threadId,
      sessionId: session.id,
      runId: opts.runId,
      runOrdinal,
      entryType: "compaction",
      content: {
        summaryText,
        trackedFiles,
        keepFromSequence,
        compactedThroughEntryId: lastCompactedEntry.id,
        compactedThroughMessageId: compactedMsgId,
        compactedThroughOrdinal: compactedOrdinal,
        estimatedTokens,
      },
    })

    saveThreadCompaction({
      threadId: opts.threadId,
      agentId: BUILTIN_AGENT_ID,
      transcriptEntryId: transcriptEntry.id,
      compactedThroughMessageId: compactedMsgId,
      compactedThroughOrdinal: compactedOrdinal,
      summaryText,
      estimatedTokens,
    })
    updateAgentSession(session.id, {
      contextUsage: {
        usedTokens: estimatedTokens,
        maxTokens: model.contextWindow,
        cacheHitRatio: freshSession.contextUsage?.cacheHitRatio,
      },
    })
    return true
  })
  if (!committed) return { status: "stale" }
  resetProviderSessionResources(opts.threadId)
  return { status: "compacted", summaryText, compactedThroughOrdinal: compactedOrdinal, estimatedTokens }
}

export async function runEpochCompaction(opts: {
  threadId: string
  provider: string
  modelId: string
  preserveEntryId?: string
  keepRecentTokens?: number
  instructions?: string
  runId?: string | null
  runOrdinal?: number
  signal?: AbortSignal
}): Promise<{ summaryText: string; compactedThroughOrdinal: number; estimatedTokens: number } | null> {
  const outcome = await runEpochCompactionDetailed(opts)
  return outcome.status === "compacted"
    ? {
        summaryText: outcome.summaryText,
        compactedThroughOrdinal: outcome.compactedThroughOrdinal,
        estimatedTokens: outcome.estimatedTokens,
      }
    : null
}
