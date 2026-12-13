import type { AgentMessage as PiAgentMessage } from "@/server/agent/engine"
import type { Message as PiMessage } from "@earendil-works/pi-ai"
import {
  countQueuedMessages,
  getAgentSession,
  getClientSettings,
  getThreadWithMessages,
  saveThreadCompaction,
  updateAgentSession,
} from "@/server/db"
import { BUILTIN_AGENT_ID } from "@/server/agent/backend"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { truncateKeepEnds } from "@/server/agent/turns/output-formatting"
import { summarizeToolArgs } from "@/server/agent/builtin/tool-assembly"
import { resetSessionPrefixTracker } from "@/server/llm/caching/cache-hardening"
import { buildPiModelAsync, piCompleteText } from "@/server/llm/adapters/pi-adapter"
import { expandComposerCitations } from "@/shared/chat/composer-citation"
import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"

export { truncateKeepEnds }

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
          .filter((b): b is { type: "text"; text: string } => b?.type === "text")
          .map((b) => b.text)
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

export function convertHistoryToPiMessages(history: AgentMessage[]): PiMessage[] {
  const out: PiMessage[] = []
  for (const m of history) {
    const ts = new Date(m.createdAt).getTime() || Date.now()
    if (m.role === "user" && m.content?.trim()) {
      out.push({ role: "user", content: expandComposerCitations(m.content), timestamp: ts })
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

export function estimateMessageChars(msg: PiAgentMessage): number {
  const m = msg as PiMessage
  if (!m || typeof m !== "object") return 0
  if (typeof m.content === "string") return m.content.length
  if (!Array.isArray(m.content)) return 0
  const fallback = m.role === "user" || m.role === "toolResult" ? 256 : 0
  return m.content.reduce(
    (acc, b) =>
      acc +
      (b.type === "text"
        ? b.text.length
        : b.type === "thinking"
          ? b.thinking.length
          : b.type === "toolCall"
            ? b.name.length + JSON.stringify(b.arguments || {}).length
            : fallback),
    0
  )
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
  const toolResultIndices = compacted.reduce<number[]>(
    (acc, m, i) => ((m as PiMessage).role === "toolResult" ? [...acc, i] : acc),
    []
  )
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

export function loadBuiltinTranscriptMessages(
  transcriptJson: string | null,
  priorMessages: AgentMessage[],
  latestCompactionSummary: string | null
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
  const rebuilt = convertHistoryToPiMessages(priorMessages)
  return latestCompactionSummary?.trim()
    ? [
        {
          role: "user",
          content: `[Compacted Conversation Summary]\n${latestCompactionSummary.trim()}`,
          timestamp: Date.now(),
        },
        ...rebuilt.slice(-KEEP_RECENT_TURNS_ON_COMPACT * 2),
      ]
    : rebuilt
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

export async function runEpochCompaction(opts: {
  threadId: string
  provider: string
  modelId: string
  instructions?: string
  existingMessages?: PiMessage[]
  signal?: AbortSignal
}): Promise<{ summaryText: string; compactedThroughOrdinal: number; estimatedTokens: number } | null> {
  const session = getAgentSession(opts.threadId, BUILTIN_AGENT_ID)
  const thread = getThreadWithMessages(opts.threadId)
  if (!session || !thread) return null

  const cleared = thread.contextClearedAfterOrdinal || 0
  const allPi =
    opts.existingMessages ??
    loadBuiltinTranscriptMessages(
      session.builtinTranscriptJson,
      (thread.messages || []).filter((m) => !cleared || (m.runOrdinal ?? 0) > cleared),
      null
    )
  const userIndices = allPi.reduce<number[]>((acc, m, i) => (m.role === "user" ? [...acc, i] : acc), [])
  if (userIndices.length <= KEEP_RECENT_TURNS_ON_COMPACT) return null
  const splitIdx = userIndices[userIndices.length - KEEP_RECENT_TURNS_ON_COMPACT]
  const older = allPi.slice(0, splitIdx)
  if (!older.length) return null

  const { model, apiKey } = await buildPiModelAsync(opts.provider, opts.modelId)
  if (opts.provider !== "ollama" && !apiKey) return null

  const transcriptChunk = older
    .map(renderPiMessageForCompaction)
    .filter(Boolean)
    .join("\n\n---\n\n")
    .slice(0, 48_000)
  const summaryText = (
    await piCompleteText({
      model,
      apiKey,
      signal: opts.signal,
      thinkingLevel: "off",
      systemPrompt:
        "You are compacting an ongoing engineering/research conversation into a concise, high-signal working memory summary. Preserve: (1) original user goals & constraints, (2) files created/modified & key architectural decisions, (3) commands/tests run and their outcomes, (4) unresolved issues or next steps. Use crisp bullet points.",
      userPrompt:
        `Summarize the following earlier conversation turns:\n\n${transcriptChunk}` +
        (opts.instructions?.trim() ? `\n\nFocus instructions:\n${opts.instructions.trim()}` : ""),
    })
  ).trim()
  opts.signal?.throwIfAborted()
  if (!summaryText) return null

  const nextTranscript: PiMessage[] = [
    { role: "user", content: `[Compacted Conversation Summary]\n${summaryText}`, timestamp: Date.now() },
    ...allPi.slice(splitIdx),
  ]
  const estimatedTokens = estimateTranscriptTokens(nextTranscript)
  const runs = thread.runs || []
  const compactedOrdinal =
    runs.length > KEEP_RECENT_TURNS_ON_COMPACT
      ? runs[runs.length - KEEP_RECENT_TURNS_ON_COMPACT - 1].ordinal
      : runs[runs.length - 1]?.ordinal || 0
  const compactedMsgId = thread.messages?.[Math.max(0, (thread.messages.length || 1) - 1)]?.id || ""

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
      cacheHitRatio: session.contextUsage?.cacheHitRatio,
    },
  })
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
        const thread = getThreadWithMessages(threadId)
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
