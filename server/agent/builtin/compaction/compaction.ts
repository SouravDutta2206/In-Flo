import type { AgentMessage as PiAgentMessage } from "@/server/agent/engine"
import type { Message as PiMessage } from "@earendil-works/pi-ai"
import {
  countQueuedMessages,
  getAgentSession,
  getClientSettings,
  getDb,
  getThreadById,
  getThreadWithMessages,
  runInTransaction,
  saveThreadCompaction,
  updateAgentSession,
} from "@/server/db"
import { BUILTIN_AGENT_ID } from "@/server/agent/backend"
import {
  formatImageCompactionPlaceholder,
  formatImageOmittedPlaceholder,
  isPersistedImageRefBlock,
  reconstructImageRefsFromMessageParts,
} from "@/server/agent/builtin/builtin-attachments"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { truncateKeepEnds } from "@/server/agent/turns/turn-formatting"
import { summarizeToolArgs } from "@/server/agent/builtin/tool-assembly"
import { resetSessionPrefixTracker } from "@/server/llm/caching/cache-hardening"
import { buildPiModelAsync, piCompleteText } from "@/server/llm/adapters/pi-adapter"
import { expandComposerCitations } from "@/shared/chat/composer-citation"
import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"

export const EPOCH_COMPACTION_THRESHOLD = 0.8
export const IDLE_COMPACTION_THRESHOLD = 0.7
export const EMERGENCY_COMPACTION_THRESHOLD = 0.95
export const KEEP_RECENT_TURNS_ON_COMPACT = 4

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}
const joinTextBlocks = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .flatMap((b) => {
            if (isPersistedImageRefBlock(b)) return [formatImageCompactionPlaceholder(b)]
            if (b?.type === "image") return ["[Attached image]"]
            return b?.type === "text" ? [b.text] : []
          })
          .join("\n")
      : ""

function summarizeAssistantFallbackText(parts: MessagePart[] | undefined): string {
  if (!Array.isArray(parts) || parts.length === 0) return ""
  const toolCalls = parts.filter(
    (p): p is Extract<MessagePart, { type: "tool_call" }> => p.type === "tool_call"
  )
  if (toolCalls.length > 0) {
    return `[Executed tools: ${toolCalls.map((tc) => `${tc.name}${tc.summary ? `(${tc.summary})` : ""}${tc.status === "error" || tc.status === "denied" ? ` [${tc.status}]` : ""}`).join(", ")}]`
  }
  return parts.some(
    (p) => p.type === "thinking" || p.type === "plan" || p.type === "html_render" || p.type === "ask_user"
  )
    ? "[Work in progress before follow-up]"
    : ""
}

export function convertHistoryToPiMessages(
  history: AgentMessage[],
  attachmentThreadId?: string | null
): PiMessage[] {
  const out: PiMessage[] = []
  for (const m of history) {
    const ts = new Date(m.createdAt).getTime() || Date.now()
    if (m.role === "user") {
      const images = Array.isArray(m.parts)
        ? m.parts.filter(
            (part): part is Extract<MessagePart, { type: "attachment" }> =>
              part?.type === "attachment" && part.kind === "image" && typeof part.name === "string"
          )
        : []
      if (images.length) {
        const refs = reconstructImageRefsFromMessageParts(images, attachmentThreadId)
        const imageBlocks = images.map(
          (part) =>
            refs.find((ref) => ref.fileId === part.fileId) ?? {
              type: "text",
              text: formatImageOmittedPlaceholder(part),
            }
        )
        out.push({
          role: "user",
          content: [{ type: "text", text: expandComposerCitations(m.content) }, ...imageBlocks],
          timestamp: ts,
        } as unknown as PiMessage)
      } else if (m.content?.trim()) {
        out.push({ role: "user", content: expandComposerCitations(m.content), timestamp: ts })
      }
    } else if (m.role === "assistant") {
      const text = m.content?.trim() ? m.content : summarizeAssistantFallbackText(m.parts)
      if (text) {
        out.push({
          role: "assistant",
          content: [{ type: "text", text }],
          api: "openai-completions",
          provider: m.provider || "openrouter",
          model: m.model || "unknown",
          usage: ZERO_USAGE,
          stopReason: "stop",
          timestamp: ts,
        })
      }
    }
  }
  return out
}

const msgCharsCache = new WeakMap<object, number>()

export function estimateMessageChars(msg: PiAgentMessage): number {
  const m = msg as PiMessage
  if (!m || typeof m !== "object") return 0
  const cached = msgCharsCache.get(m)
  if (cached !== undefined) return cached
  let total = 0
  if (typeof m.content === "string") {
    total = m.content.length
  } else if (Array.isArray(m.content)) {
    const fallback = m.role === "user" || m.role === "toolResult" ? 256 : 0
    for (const b of m.content) {
      total +=
        b.type === "text"
          ? b.text.length
          : b.type === "thinking"
            ? b.thinking.length
            : b.type === "toolCall"
              ? b.name.length + JSON.stringify(b.arguments || {}).length
              : fallback
    }
  }
  msgCharsCache.set(m, total)
  return total
}

export function compactTranscriptForContextWindow(
  messages: PiAgentMessage[],
  contextWindowTokens: number
): PiAgentMessage[] {
  const charBudget = Math.floor(
    Math.max(4096, contextWindowTokens || 32_768) * EMERGENCY_COMPACTION_THRESHOLD * 3.5
  )
  let currentTotal = messages.reduce((sum, m) => sum + estimateMessageChars(m), 0)
  if (currentTotal <= charBudget) return messages

  const compacted = messages.slice()
  const toolResultIndices: number[] = []
  for (let i = 0; i < compacted.length; i++) {
    if ((compacted[i] as PiMessage).role === "toolResult") toolResultIndices.push(i)
  }
  const protectedTools = new Set(toolResultIndices.slice(-2))

  const compactToolResults = (limit: number, minChars: number) => {
    for (const idx of toolResultIndices) {
      if (currentTotal <= charBudget) break
      if (protectedTools.has(idx)) continue
      const msg = compacted[idx] as Extract<PiMessage, { role: "toolResult" }>
      const before = estimateMessageChars(msg)
      if (before <= minChars) continue
      const nextMsg = {
        ...msg,
        content: msg.content.map((b) =>
          b.type === "text"
            ? { ...b, text: truncateKeepEnds(b.text, limit, "older tool output compacted") }
            : b
        ),
      }
      compacted[idx] = nextMsg
      currentTotal -= before - estimateMessageChars(nextMsg)
    }
  }

  compactToolResults(1200, 1200)
  if (currentTotal > charBudget) {
    let lastAssistantIdx = -1
    for (let i = compacted.length - 1; i >= 0; i--)
      if ((compacted[i] as PiMessage).role === "assistant") {
        lastAssistantIdx = i
        break
      }
    for (let i = 0; i < compacted.length && currentTotal > charBudget; i++) {
      if (i === lastAssistantIdx) continue
      const msg = compacted[i] as PiMessage
      if (msg.role !== "assistant" || !msg.content.some((b) => b.type === "thinking")) continue
      const filtered = msg.content.filter((b) => b.type !== "thinking")
      if (!filtered.length) continue
      const nextMsg = { ...msg, content: filtered }
      currentTotal -= estimateMessageChars(msg) - estimateMessageChars(nextMsg)
      compacted[i] = nextMsg
    }
  }
  if (currentTotal > charBudget) compactToolResults(400, 450)
  return compacted
}

export interface CompactionContext {
  summaryText: string
  compactedThroughOrdinal?: number
  compactedThroughMessageId?: string
}

export function loadBuiltinTranscriptMessages(
  transcriptJson: string | null,
  priorMessages: AgentMessage[],
  latestCompaction: CompactionContext | string | null,
  attachmentThreadId?: string | null
): PiMessage[] {
  if (transcriptJson) {
    try {
      const parsed = JSON.parse(transcriptJson)
      if (Array.isArray(parsed) && parsed.length > 0)
        return parsed.filter((m: PiMessage) => m && typeof m === "object" && m.role !== "system")
    } catch {
      /* fall back */
    }
  }
  const compaction: CompactionContext | null =
    typeof latestCompaction === "string"
      ? latestCompaction.trim()
        ? { summaryText: latestCompaction }
        : null
      : latestCompaction?.summaryText?.trim()
        ? latestCompaction
        : null
  if (!compaction) return convertHistoryToPiMessages(priorMessages, attachmentThreadId)

  let retainedMessages: AgentMessage[] | null = null
  if (compaction.compactedThroughMessageId) {
    const boundaryIdx = priorMessages.findIndex((m) => m.id === compaction.compactedThroughMessageId)
    if (boundaryIdx >= 0) {
      const recordedOrdinal = compaction.compactedThroughOrdinal ?? 0
      const msgOrdinal = priorMessages[boundaryIdx].runOrdinal ?? 0
      // Legacy compaction rows stored the thread's latest message ID even when only earlier ordinals were summarized.
      // Only trust compactedThroughMessageId when it matches compactedThroughOrdinal (or no ordinal is recorded).
      if (recordedOrdinal <= 0 || msgOrdinal <= 0 || msgOrdinal === recordedOrdinal) {
        retainedMessages = priorMessages.slice(boundaryIdx + 1)
      }
    }
  }
  if (retainedMessages === null && (compaction.compactedThroughOrdinal ?? 0) > 0) {
    retainedMessages = priorMessages.filter(
      (m) => (m.runOrdinal ?? 0) > (compaction.compactedThroughOrdinal ?? 0)
    )
  }
  const tail =
    retainedMessages !== null
      ? convertHistoryToPiMessages(retainedMessages, attachmentThreadId)
      : convertHistoryToPiMessages(priorMessages, attachmentThreadId).slice(-KEEP_RECENT_TURNS_ON_COMPACT * 2)
  return [
    {
      role: "user",
      content: `${COMPACTED_SUMMARY_PREFIX}${compaction.summaryText.trim()}`,
      timestamp: Date.now(),
    },
    ...tail,
  ]
}

export const estimateTranscriptTokens = (messages: PiAgentMessage[]): number =>
  Math.ceil(messages.reduce((sum, m) => sum + estimateMessageChars(m), 0) / 3.5)

export const shouldCompactTranscript = (
  messages: PiAgentMessage[],
  contextWindowTokens: number,
  thresholdRatio: number
): boolean =>
  messages.length >= KEEP_RECENT_TURNS_ON_COMPACT * 2 + 2 &&
  estimateTranscriptTokens(messages) >=
    Math.floor(Math.max(4096, contextWindowTokens || 32_768) * thresholdRatio)

export function renderPiMessageForCompaction(m: PiMessage): string {
  if (m.role === "user") return `USER:\n${joinTextBlocks(m.content).slice(0, 3000)}`
  if (m.role === "assistant") {
    const calls = m.content
      .filter((b): b is Extract<(typeof m.content)[number], { type: "toolCall" }> => b.type === "toolCall")
      .map(
        (tc) => `${tc.name}(${summarizeToolArgs(tc.name, (tc.arguments || {}) as Record<string, unknown>)})`
      )
    return `ASSISTANT:\n${joinTextBlocks(m.content).slice(0, 3000)}${calls.length ? `\n[Tools: ${calls.join(", ")}]` : ""}`
  }
  return m.role === "toolResult"
    ? `TOOL_RESULT (${m.toolName || "tool"}):\n${joinTextBlocks(m.content).slice(-800)}`
    : ""
}

const COMPACTED_SUMMARY_PREFIX = "[Compacted Conversation Summary]\n"
const COMPACTION_CHUNK_CHAR_LIMIT = 48_000

function extractExistingCompactionSummary(msg: PiMessage | undefined): string | null {
  if (!msg || msg.role !== "user") return null
  const text = joinTextBlocks(msg.content)
  return text.startsWith(COMPACTED_SUMMARY_PREFIX) ? text.slice(COMPACTED_SUMMARY_PREFIX.length).trim() : null
}

function partitionMessagesForCompaction(messages: PiMessage[]): string[] {
  // Group into complete user-turn segments so prompts stay paired with their replies/tools.
  const turnSegments: string[] = []
  let currentParts: string[] = []
  for (const m of messages) {
    const rendered = renderPiMessageForCompaction(m)
    if (!rendered) continue
    if (m.role === "user" && currentParts.length > 0) {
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
    if (currentChunk.length + 7 + seg.length <= COMPACTION_CHUNK_CHAR_LIMIT) {
      currentChunk += `\n\n---\n\n${seg}`
    } else {
      chunks.push(currentChunk)
      currentChunk = seg
    }
  }
  if (currentChunk) chunks.push(currentChunk)
  return chunks
}
export async function runEpochCompaction(opts: {
  threadId: string
  provider: string
  modelId: string
  instructions?: string
  existingMessages?: PiMessage[]
  sourceMessages?: AgentMessage[]
  signal?: AbortSignal
}): Promise<{ summaryText: string; compactedThroughOrdinal: number; estimatedTokens: number } | null> {
  const session = getAgentSession(opts.threadId, BUILTIN_AGENT_ID)
  const thread = getThreadWithMessages(opts.threadId)
  if (!session || !thread) return null

  const cleared = thread.contextClearedAfterOrdinal || 0
  const initialMessageIds = (thread.messages || []).map((m) => m.id).join(",")
  const initialTranscriptJson = session.builtinTranscriptJson
  const allPi =
    opts.existingMessages ??
    loadBuiltinTranscriptMessages(
      session.builtinTranscriptJson,
      (thread.messages || []).filter((m) => !cleared || (m.runOrdinal ?? 0) > cleared),
      null,
      opts.threadId
    )
  const existingSummary = extractExistingCompactionSummary(allPi[0])
  const realPi = existingSummary !== null ? allPi.slice(1) : allPi
  const userIndices: number[] = []
  for (let i = 0; i < realPi.length; i++) {
    if (realPi[i].role === "user") userIndices.push(i)
  }
  if (userIndices.length <= KEEP_RECENT_TURNS_ON_COMPACT) return null
  const splitIdx = userIndices[userIndices.length - KEEP_RECENT_TURNS_ON_COMPACT]
  const older = realPi.slice(0, splitIdx)
  if (!older.length) return null

  const { model, apiKey } = await buildPiModelAsync(opts.provider, opts.modelId)
  if (opts.provider !== "ollama" && !apiKey) return null

  const compactionChunks = partitionMessagesForCompaction(older)
  if (!compactionChunks.length) return null
  const systemPrompt =
    "You are compacting an ongoing engineering/research conversation into a concise, high-signal working memory summary. Preserve: (1) original user goals & constraints, (2) files created/modified & key architectural decisions, (3) commands/tests run and their outcomes, (4) unresolved issues or next steps. Use crisp bullet points."
  const focusSuffix = opts.instructions?.trim() ? `\n\nFocus instructions:\n${opts.instructions.trim()}` : ""

  let summaryText = existingSummary ?? ""
  for (const chunk of compactionChunks) {
    opts.signal?.throwIfAborted()
    const userPrompt = summaryText
      ? `Update and merge the running summary below with these additional earlier conversation turns (preserve all important facts from both):\n\n[Running Summary]\n${summaryText}\n\n[Additional Earlier Turns]\n${chunk}${focusSuffix}`
      : `Summarize the following earlier conversation turns:\n\n${chunk}${focusSuffix}`
    summaryText = (
      await piCompleteText({
        model,
        apiKey,
        signal: opts.signal,
        thinkingLevel: "off",
        systemPrompt,
        userPrompt,
      })
    ).trim()
    opts.signal?.throwIfAborted()
    if (!summaryText) return null
  }

  const nextTranscript: PiMessage[] = [
    { role: "user", content: `${COMPACTED_SUMMARY_PREFIX}${summaryText}`, timestamp: Date.now() },
    ...realPi.slice(splitIdx),
  ]
  const estimatedTokens = estimateTranscriptTokens(nextTranscript)
  const runs = thread.runs || []
  const activeMessages =
    opts.sourceMessages ?? (thread.messages || []).filter((m) => !cleared || (m.runOrdinal ?? 0) > cleared)
  const activeUserIndices: number[] = []
  for (let i = 0; i < activeMessages.length; i++) {
    if (activeMessages[i].role === "user" && activeMessages[i].content?.trim()) activeUserIndices.push(i)
  }
  const lastCompactedMsg =
    activeUserIndices.length > KEEP_RECENT_TURNS_ON_COMPACT
      ? activeMessages[activeUserIndices[activeUserIndices.length - KEEP_RECENT_TURNS_ON_COMPACT] - 1]
      : activeMessages[activeMessages.length - 1]
  const compactedOrdinal =
    lastCompactedMsg?.runOrdinal ??
    (runs.length > KEEP_RECENT_TURNS_ON_COMPACT
      ? runs[runs.length - KEEP_RECENT_TURNS_ON_COMPACT - 1].ordinal
      : runs[runs.length - 1]?.ordinal || 0)
  const compactedMsgId = lastCompactedMsg?.id || ""

  const committed = runInTransaction(getDb(), () => {
    const freshThread = getThreadWithMessages(opts.threadId)
    const freshSession = getAgentSession(opts.threadId, BUILTIN_AGENT_ID)
    if (!freshThread || !freshSession || freshSession.id !== session.id) return false
    if ((freshThread.contextClearedAfterOrdinal || 0) !== cleared) return false
    if ((freshThread.messages || []).map((m) => m.id).join(",") !== initialMessageIds) return false
    if (freshSession.builtinTranscriptJson !== initialTranscriptJson) return false

    saveThreadCompaction({
      threadId: opts.threadId,
      agentId: BUILTIN_AGENT_ID,
      compactedThroughMessageId: compactedMsgId,
      compactedThroughOrdinal: compactedOrdinal,
      summaryText,
      estimatedTokens,
    })
    updateAgentSession(session.id, {
      builtinTranscriptJson: JSON.stringify(nextTranscript),
      builtinSystemDate: new Date().toISOString().slice(0, 10),
      contextUsage: {
        usedTokens: estimatedTokens,
        maxTokens: model.contextWindow,
        cacheHitRatio: freshSession.contextUsage?.cacheHitRatio,
      },
    })
    return true
  })
  if (!committed) return null
  resetSessionPrefixTracker(opts.threadId)
  return { summaryText, compactedThroughOrdinal: compactedOrdinal, estimatedTokens }
}

const globalForIdleCompact = globalThis as unknown as {
  __infloIdleCompactionTimers?: Map<string, ReturnType<typeof setTimeout>>
}

export function scheduleIdleCompaction(threadId: string): void {
  const settings = getClientSettings()
  if (!settings.idleCompactionEnabled) return
  const timers = (globalForIdleCompact.__infloIdleCompactionTimers ??= new Map())
  const prev = timers.get(threadId)
  if (prev) clearTimeout(prev)

  const timer = setTimeout(
    () => {
      timers.delete(threadId)
      void (async () => {
        const rm = getRunManager()
        if (rm.hasActiveRun(threadId) || countQueuedMessages(threadId) > 0) return
        const thread = getThreadById(threadId)
        if (
          !thread ||
          thread.space !== "code" ||
          (thread.activeAgentId || BUILTIN_AGENT_ID) !== BUILTIN_AGENT_ID
        )
          return
        const session = getAgentSession(threadId, BUILTIN_AGENT_ID)
        const provider = thread.provider || settings.activeProvider,
          modelId = thread.model || settings.activeModel
        if (!session?.builtinTranscriptJson || !provider || !modelId) return
        const { model } = await buildPiModelAsync(provider, modelId)
        const piMsgs = loadBuiltinTranscriptMessages(session.builtinTranscriptJson, [], null)
        if (!shouldCompactTranscript(piMsgs, model.contextWindow, IDLE_COMPACTION_THRESHOLD)) return
        await rm.withThreadLock(threadId, async () => {
          if (
            !rm.hasActiveRun(threadId) &&
            countQueuedMessages(threadId) === 0 &&
            getAgentSession(threadId, BUILTIN_AGENT_ID)?.builtinTranscriptJson ===
              session.builtinTranscriptJson
          ) {
            await runEpochCompaction({ threadId, provider, modelId, existingMessages: piMsgs })
          }
        })
      })().catch((err) => console.warn("[In-Flo] Idle pre-expiry compaction skipped:", err))
    },
    settings.cacheRetention === "long" ? 55 * 60_000 : 4 * 60_000
  )
  timer.unref?.()
  timers.set(threadId, timer)
}

export function clearAllIdleCompactionTimers(): void {
  const timers = globalForIdleCompact.__infloIdleCompactionTimers
  if (!timers) return
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
}
