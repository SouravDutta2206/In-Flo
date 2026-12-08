import { v4 as uuidv4 } from "uuid"
import { Agent, type AgentMessage as PiAgentMessage, type AgentTool } from "@/server/agent/engine"
import type { Message as PiMessage } from "@earendil-works/pi-ai"
import {
  addMessage,
  countQueuedMessages,
  deleteMessageById,
  getAgentSession,
  getClientSettings,
  getLatestCompaction,
  getOrCreateAgentSession,
  getProviderApiKey,
  getThreadWithMessages,
  listDocumentBanks,
  saveThreadCompaction,
  updateAgentSession,
  updateMessage,
  updateThread,
} from "@/server/db"
import {
  BUILTIN_AGENT_ID,
  type AgentBackend,
  type TurnExecutionResult,
  type TurnStartInput,
} from "@/server/agent/backend"
import { getRunManager } from "@/server/agent/run-manager"
import { runGitCommand } from "@/server/git"
import {
  buildPiModel,
  buildPiModelAsync,
  piCompleteText,
  piStreamFn,
  resolveThinkingLevelForModel,
} from "@/server/llm/pi-adapter"
import { resetSessionPrefixTracker } from "@/server/llm/cache-hardening"
import {
  CitationRegistry,
  isThreadAutoApproved,
  registerRun,
  registerRunSteerHandlers,
  setThreadAutoApproved,
  unregisterRun,
  waitForApproval,
  waitForUserAnswers,
} from "@/server/agent/runtime-store"
import { computeCodingDiffPreview, createCodingTools } from "@/server/tools/coding"
import { createDocumentTools, createWebTools } from "@/server/tools/knowledge"
import { createMetaTools } from "@/server/tools/meta"
import { createGitReadTools } from "@/server/tools/git"
import { createHtmlRenderTool } from "@/server/tools/html"
import { createThreadTools } from "@/server/tools/thread"
import { normalizeClarificationQuestions } from "@/lib/clarification"
import { formatRagContext, queryDocuments } from "@/server/rag/documents"
import { searchAndScrapePages } from "@/server/web/search"
import type {
  AgentCapabilities,
  AgentMessage,
  ApprovalPolicy,
  CacheRetention,
  MessagePart,
  RunEvent,
  SelectedDocumentBank,
  SourceItem,
  ThinkingLevel,
  ToolGroup,
  UploadedFileContext,
  WorkspaceSpace,
} from "@/types/agent"

export interface RunAgentParams {
  threadId: string
  runId?: string
  runOrdinal?: number
  userMessageId?: string
  assistantMessageId?: string
  handoffDivider?: TurnStartInput["handoffDivider"]
  promptText?: string
  forceCompact?: boolean
  cacheRetention?: CacheRetention
  ephemeral?: boolean
  ephemeralHistory?: AgentMessage[]
  userContent: string
  modelId: string
  provider: string
  space: WorkspaceSpace
  deepResearch?: boolean
  thinkingLevel?: ThinkingLevel
  webSearch?: boolean
  enabledToolGroups: ToolGroup[]
  approvalPolicy: ApprovalPolicy
  workspacePath: string | null
  selectedDocumentBanks: SelectedDocumentBank[]
  attachedFiles: UploadedFileContext[]
  emit: (event: RunEvent) => void
  onPromptAccepted?: () => Promise<void>
  signal: AbortSignal
}

const MAX_SINGLE_TOOL_OUTPUT_CHARS = 24_576
const WEB_TOOL_NAMES = new Set(["web_search", "web_fetch"])
const DOCUMENT_TOOL_NAMES = new Set([
  "list_documents",
  "search_documents",
  "save_to_document_bank",
])

const EPOCH_COMPACTION_THRESHOLD = 0.8
const IDLE_COMPACTION_THRESHOLD = 0.7
const EMERGENCY_COMPACTION_THRESHOLD = 0.95
const KEEP_RECENT_TURNS_ON_COMPACT = 4

const APPROVAL_REQUIRED_TOOLS = new Set([
  "write_file",
  "edit_file",
  "run_command",
  "save_to_document_bank",
])

const EDIT_TOOLS = new Set(["write_file", "edit_file", "save_to_document_bank"])

function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "read_file":
    case "write_file":
    case "edit_file":
    case "list_dir":
      return String(args.path || ".")
    case "glob_files":
      return String(args.pattern || "")
    case "grep_search":
      return `"${String(args.pattern || "")}"${args.path ? ` in ${args.path}` : ""}`
    case "run_command":
      return String(args.command || "").slice(0, 90)
    case "web_search":
    case "search_documents":
      return `"${String(args.query || "").slice(0, 80)}"`
    case "web_fetch":
      return String(args.url || "").slice(0, 80)
    case "save_to_document_bank":
      return String(args.filename || "")
    case "html_render":
      return String(args.title || "Visual")
    case "thread_search":
      return `"${String(args.query || "").slice(0, 60)}"`
    case "thread_read":
    case "thread_organize":
      return String(args.threadId || "").slice(0, 12)
    case "git_diff":
      return String(args.path || (args.staged ? "--cached" : "HEAD"))
    case "git_log":
      return `last ${String(args.limit || 15)} commits`
    default:
      return ""
  }
}

/**
 * Token-0 static system prompt (frozen systemDate, zero volatile per-turn file/bank lists)
 * to maximize provider prompt cache hit rates (80-95%).
 */
function buildSystemPrompt(opts: {
  space: WorkspaceSpace
  workspacePath: string | null
  systemDate: string
  enabledToolGroups: ToolGroup[]
}): string {
  const parts: string[] = [
    `You are In-Flo, a capable local AI coding and research assistant.`,
    `Session date: ${opts.systemDate}.`,
    `Format responses cleanly using GitHub-flavored Markdown. Use LaTeX ($...$ or $$...$$) for mathematical formulas.`,
  ]

  if (opts.space === "code") {
    parts.push(
      `You have direct access to workspace, web search, document, git, and visualization tools. Decide autonomously when to call tools to inspect code, edit files, run commands, search the web, or query indexed documents. Prefer reading files before editing them, and verify code changes when appropriate.`
    )
    if (opts.workspacePath) {
      parts.push(`Active workspace directory: ${opts.workspacePath}`)
    }
  } else {
    parts.push(
      `You are in Chat space (conversational, writing, research, and Document Bank Q&A). Answer clearly and concisely; use web search or document tools when available and helpful.`
    )
  }

  if (
    opts.space === "code" ||
    opts.enabledToolGroups.includes("documents") ||
    opts.enabledToolGroups.includes("web")
  ) {
    parts.push(
      `Citation rules: Whenever you use facts from numbered sources [1], [2], etc. (from Document Banks, uploaded files, or web search results), cite them inline immediately after the claim using bracketed numbers like [1] or [2]. Never invent citation numbers.`
    )
  }

  return parts.join("\n\n")
}

function summarizeAssistantFallbackText(parts: MessagePart[] | undefined): string {
  if (!Array.isArray(parts) || parts.length === 0) return ""
  const toolCalls = parts.filter(
    (p): p is Extract<MessagePart, { type: "tool_call" }> => p.type === "tool_call"
  )
  if (toolCalls.length > 0) {
    const items = toolCalls.map((tc) => {
      const target = tc.summary ? `(${tc.summary})` : ""
      const suffix = tc.status === "error" || tc.status === "denied" ? ` [${tc.status}]` : ""
      return `${tc.name}${target}${suffix}`
    })
    return `[Executed tools: ${items.join(", ")}]`
  }
  const hasOtherWork = parts.some(
    (p) => p.type === "thinking" || p.type === "plan" || p.type === "html_render" || p.type === "ask_user"
  )
  return hasOtherWork ? "[Work in progress before follow-up]" : ""
}

function convertHistoryToPiMessages(history: AgentMessage[]): PiMessage[] {
  const out: PiMessage[] = []
  for (const m of history) {
    const ts = new Date(m.createdAt).getTime() || Date.now()
    if (m.role === "user") {
      if (!m.content || !m.content.trim()) continue
      out.push({ role: "user", content: m.content, timestamp: ts })
    } else if (m.role === "assistant") {
      const text =
        m.content && m.content.trim() ? m.content : summarizeAssistantFallbackText(m.parts)
      if (!text) continue
      out.push({
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: m.provider || "openrouter",
        model: m.model || "unknown",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: ts,
      })
    }
  }
  return out
}

/**
 * Parse <think>...</think> blocks emitted inline by Ollama/Groq reasoning models
 * that don't expose a separate reasoning_content field.
 */
class ThinkTagSplitter {
  private inThink = false
  private pending = ""

  push(chunk: string): { text: string; thinking: string } {
    this.pending += chunk
    let text = ""
    let thinking = ""

    while (this.pending.length > 0) {
      if (!this.inThink) {
        const idx = this.pending.indexOf("<think>")
        if (idx !== -1) {
          text += this.pending.slice(0, idx)
          this.pending = this.pending.slice(idx + 7)
          this.inThink = true
        } else {
          // Keep tail in case "<think>" is split across chunks
          const keep = Math.min(6, this.pending.length)
          if (this.pending.includes("<") && this.pending.length - this.pending.lastIndexOf("<") <= 6) {
            const cut = this.pending.lastIndexOf("<")
            text += this.pending.slice(0, cut)
            this.pending = this.pending.slice(cut)
            break
          }
          text += this.pending
          this.pending = ""
          void keep
        }
      } else {
        const idx = this.pending.indexOf("</think>")
        if (idx !== -1) {
          thinking += this.pending.slice(0, idx)
          this.pending = this.pending.slice(idx + 8)
          this.inThink = false
        } else {
          if (this.pending.includes("<") && this.pending.length - this.pending.lastIndexOf("<") <= 7) {
            const cut = this.pending.lastIndexOf("<")
            thinking += this.pending.slice(0, cut)
            this.pending = this.pending.slice(cut)
            break
          }
          thinking += this.pending
          this.pending = ""
        }
      }
    }

    return { text, thinking }
  }

  flush(): { text: string; thinking: string } {
    const rest = this.pending
    this.pending = ""
    return this.inThink ? { text: "", thinking: rest } : { text: rest, thinking: "" }
  }

  reset(): void {
    this.inThink = false
    this.pending = ""
  }
}

function estimateMessageChars(msg: PiAgentMessage): number {
  const m = msg as PiMessage
  if (!m || typeof m !== "object") return 0
  if (m.role === "system") {
    return typeof m.content === "string"
      ? m.content.length
      : Array.isArray(m.content)
        ? m.content.reduce((acc, b) => acc + (b.type === "text" ? b.text.length : 0), 0)
        : 0
  }
  if (m.role === "user") {
    return typeof m.content === "string"
      ? m.content.length
      : m.content.reduce((acc, b) => acc + (b.type === "text" ? b.text.length : 256), 0)
  }
  if (m.role === "assistant") {
    return m.content.reduce((acc, b) => {
      if (b.type === "text") return acc + b.text.length
      if (b.type === "thinking") return acc + b.thinking.length
      if (b.type === "toolCall") return acc + b.name.length + JSON.stringify(b.arguments || {}).length
      return acc
    }, 0)
  }
  if (m.role === "toolResult") {
    return m.content.reduce((acc, b) => acc + (b.type === "text" ? b.text.length : 256), 0)
  }
  return 0
}

function truncateKeepEnds(text: string, maxChars: number, note: string): string {
  if (text.length <= maxChars) return text
  const headChars = Math.max(200, Math.floor(maxChars * 0.7))
  const tailChars = Math.max(100, maxChars - headChars)
  return `${text.slice(0, headChars)}\n\n...[${note}; omitted ${text.length - headChars - tailChars} chars]...\n\n${text.slice(-tailChars)}`
}

/**
 * Emergency-only overflow guard (>95% of context window inside a single giant tool loop).
 * Normal multi-turn compaction is handled via prefix-stable epoch compaction in `runEpochCompaction`
 * so provider prompt caches are never busted mid-run.
 */
function compactTranscriptForContextWindow(
  messages: PiAgentMessage[],
  contextWindowTokens: number
): PiAgentMessage[] {
  const effectiveCtx = Math.max(4096, contextWindowTokens || 32_768)
  const charBudget = Math.floor(effectiveCtx * EMERGENCY_COMPACTION_THRESHOLD * 3.5)
  const totalChars = () => messages.reduce((sum, m) => sum + estimateMessageChars(m), 0)

  if (totalChars() <= charBudget) {
    return messages
  }

  let compacted = messages.slice()

  // Find indices of toolResult messages so we keep the 2 most recent intact
  const toolResultIndices: number[] = []
  for (let i = 0; i < compacted.length; i++) {
    if ((compacted[i] as PiMessage).role === "toolResult") {
      toolResultIndices.push(i)
    }
  }
  const protectedToolIndices = new Set(toolResultIndices.slice(-2))

  // Pass 1: compact older tool results to 1200 chars
  let currentTotal = compacted.reduce((sum, m) => sum + estimateMessageChars(m), 0)
  for (const idx of toolResultIndices) {
    if (currentTotal <= charBudget) break
    if (protectedToolIndices.has(idx)) continue
    const msg = compacted[idx] as Extract<PiMessage, { role: "toolResult" }>
    const before = estimateMessageChars(msg)
    if (before <= 1200) continue
    const nextContent = msg.content.map((b) =>
      b.type === "text"
        ? { ...b, text: truncateKeepEnds(b.text, 1200, "older tool output compacted") }
        : b
    )
    const nextMsg = { ...msg, content: nextContent }
    compacted[idx] = nextMsg
    currentTotal -= before - estimateMessageChars(nextMsg)
  }

  // Pass 2: if still over budget, strip thinking blocks from older assistant messages
  if (currentTotal > charBudget) {
    let lastAssistantIdx = -1
    for (let i = compacted.length - 1; i >= 0; i--) {
      if ((compacted[i] as PiMessage).role === "assistant") {
        lastAssistantIdx = i
        break
      }
    }
    for (let i = 0; i < compacted.length && currentTotal > charBudget; i++) {
      if (i === lastAssistantIdx) continue
      const msg = compacted[i] as PiMessage
      if (msg.role !== "assistant") continue
      const hasThinking = msg.content.some((b) => b.type === "thinking")
      if (!hasThinking) continue
      const before = estimateMessageChars(msg)
      const filtered = msg.content.filter((b) => b.type !== "thinking")
      if (filtered.length === 0) continue
      const nextMsg = { ...msg, content: filtered }
      compacted[i] = nextMsg
      currentTotal -= before - estimateMessageChars(nextMsg)
    }
  }

  // Pass 3: if still over budget, compact older tool results more aggressively (400 chars)
  if (currentTotal > charBudget) {
    for (const idx of toolResultIndices) {
      if (currentTotal <= charBudget) break
      if (protectedToolIndices.has(idx)) continue
      const msg = compacted[idx] as Extract<PiMessage, { role: "toolResult" }>
      const before = estimateMessageChars(msg)
      if (before <= 450) continue
      const nextContent = msg.content.map((b) =>
        b.type === "text"
          ? { ...b, text: truncateKeepEnds(b.text, 400, "older tool output compacted") }
          : b
      )
      const nextMsg = { ...msg, content: nextContent }
      compacted[idx] = nextMsg
      currentTotal -= before - estimateMessageChars(nextMsg)
    }
  }

  return compacted
}

function extractVisibleAssistantText(message: PiMessage): string {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return ""
  const raw = message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("")
  return raw.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*$/g, "").trim()
}

export async function runAgentTurn(params: RunAgentParams): Promise<TurnExecutionResult> {
  const {
    threadId,
    runId: precreatedRunId,
    runOrdinal = 1,
    userMessageId: precreatedUserMsgId,
    assistantMessageId: precreatedAssistantMsgId,
    handoffDivider,
    promptText: externalPromptText,
    forceCompact = false,
    cacheRetention,
    ephemeral = false,
    ephemeralHistory,
    userContent,
    modelId,
    provider,
    space,
    deepResearch,
    thinkingLevel: requestedThinkingLevel,
    webSearch,
    enabledToolGroups,
    approvalPolicy,
    workspacePath,
    selectedDocumentBanks,
    attachedFiles,
    emit,
    onPromptAccepted,
    signal,
  } = params

  const thread = ephemeral ? null : getThreadWithMessages(threadId)
  if (!ephemeral && !thread) {
    emit({ type: "run_error", error: "Thread not found" })
    return { status: "failed", errorMessage: "Thread not found", refusedBeforePrompt: true }
  }

  const { model, apiKey } = await buildPiModelAsync(provider, modelId)
  const effectiveThinkingLevel = resolveThinkingLevelForModel(
    model,
    requestedThinkingLevel || "medium"
  )
  if (provider !== "ollama" && !apiKey) {
    const msg = `Missing API key for provider "${provider}". Please configure it in Settings.`
    emit({ type: "run_error", error: msg })
    return { status: "failed", errorMessage: msg, refusedBeforePrompt: true }
  }

  const runId = precreatedRunId || uuidv4()
  const runAbort = new AbortController()
  const onParentAbort = () => runAbort.abort()
  signal.addEventListener("abort", onParentAbort, { once: true })
  registerRun(runId, threadId, runAbort)

  const startTime = Date.now()
  const citations = new CitationRegistry()
  const tavilyKey = getProviderApiKey("tavily")

  // Load or initialize builtin session for wire-transcript & frozen date epoch
  const todayIso = new Date().toISOString().slice(0, 10)
  const builtinSession = !ephemeral
    ? getOrCreateAgentSession({
        threadId,
        agentId: BUILTIN_AGENT_ID,
        driverKind: "builtin",
        workspacePath: space === "code" ? workspacePath : null,
      })
    : null
  const frozenSystemDate = builtinSession?.builtinSystemDate || todayIso
  if (builtinSession && !builtinSession.builtinSystemDate) {
    updateAgentSession(builtinSession.id, { builtinSystemDate: frozenSystemDate })
  }

  // Filter out the just-created placeholder messages if RunManager pre-persisted them
  const rawPrior = ephemeral ? ephemeralHistory || [] : thread?.messages || []
  const clearedOrdinal = thread?.contextClearedAfterOrdinal || 0
  const priorMessages = rawPrior.filter((m) => {
    if (precreatedUserMsgId && m.id === precreatedUserMsgId) return false
    if (precreatedAssistantMsgId && m.id === precreatedAssistantMsgId) return false
    if (clearedOrdinal > 0 && m.runOrdinal !== undefined && m.runOrdinal <= clearedOrdinal) {
      return false
    }
    return true
  })

  const assistantMsgId = precreatedAssistantMsgId || uuidv4()
  if (!ephemeral && !precreatedUserMsgId) {
    addMessage(threadId, {
      role: "user",
      content: userContent,
      parts: [{ type: "text", text: userContent }],
      runId,
      agentId: BUILTIN_AGENT_ID,
    })
  }
  if (!ephemeral && !precreatedAssistantMsgId) {
    addMessage(threadId, {
      id: assistantMsgId,
      role: "assistant",
      content: "",
      parts: [],
      model: modelId,
      provider,
      runId,
      agentId: BUILTIN_AGENT_ID,
    })
  }

  const isSteerableRun = !(deepResearch && space === "chat")

  interface QueuedSteerRecord {
    id: string
    displayContent: string
    createdAt: string
    piMessage: PiMessage
  }
  const queuedSteers: QueuedSteerRecord[] = []
  const steerByPiMessage = new WeakMap<object, QueuedSteerRecord>()
  let activeAgent: Agent | null = null
  let acceptingSteers = isSteerableRun

  if (isSteerableRun) {
    registerRunSteerHandlers(runId, {
      steer: async (input) => {
        if (!acceptingSteers || runAbort.signal.aborted) {
          throw new Error("Run is no longer accepting steer messages")
        }
        const displayContent = input.content.trim()
        let llmContent = displayContent

        // If newly attached files came with the steer message, pre-retrieve relevant chunks
        if (Array.isArray(input.files) && input.files.length > 0) {
          const steerFileIds = input.files.map((f) => f.id).filter(Boolean)
          const steerFilenames = input.files.map((f) => f.name).filter(Boolean)
          if (steerFileIds.length > 0 || steerFilenames.length > 0) {
            const steerChunks = await queryDocuments({
              query: displayContent,
              bankIds: [],
              fileIds: steerFileIds,
              filenames: steerFilenames,
              topK: 6,
            })
            if (steerChunks.length > 0) {
              const formatted = formatRagContext(
                steerChunks,
                Object.keys(citations.getAll()).length + 1
              )
              for (const src of Object.values(formatted.sources)) {
                citations.add(src)
              }
              emit({ type: "sources", sources: citations.getAll() })
              llmContent = `### Attached Document Context\n${formatted.context}\n---\nUser steering message:\n${displayContent}`
            }
          }
        }

        const steerId = input.steerId?.trim() || uuidv4()
        const createdAt = new Date().toISOString()
        const piMessage: PiMessage = {
          role: "user",
          content: llmContent,
          timestamp: Date.now(),
        }
        const record: QueuedSteerRecord = {
          id: steerId,
          displayContent,
          createdAt,
          piMessage,
        }
        queuedSteers.push(record)
        steerByPiMessage.set(piMessage, record)
        activeAgent?.steer(piMessage)

        emit({
          type: "steer_queued",
          steerId,
          content: displayContent,
          createdAt,
        })

        return { steerId, createdAt }
      },
      removeSteer: (steerId) => {
        const idx = queuedSteers.findIndex((item) => item.id === steerId)
        if (idx === -1) return false
        const [removed] = queuedSteers.splice(idx, 1)
        if (removed) {
          steerByPiMessage.delete(removed.piMessage)
        }
        if (activeAgent) {
          activeAgent.clearSteeringQueue()
          for (const remaining of queuedSteers) {
            activeAgent.steer(remaining.piMessage)
          }
        }
        emit({ type: "steer_removed", steerId })
        return true
      },
      clearSteers: () => {
        acceptingSteers = false
        for (const item of queuedSteers) {
          steerByPiMessage.delete(item.piMessage)
        }
        queuedSteers.length = 0
        activeAgent?.clearSteeringQueue()
      },
    })
  }

  emit({
    type: "run_started",
    runId,
    messageId: assistantMsgId,
    model: modelId,
    provider,
    agentId: BUILTIN_AGENT_ID,
    runOrdinal,
    steerable: isSteerableRun,
  })

  let currentAssistantMsgId: string | null = assistantMsgId
  let segmentStartTime = startTime
  let messageParts: MessagePart[] = handoffDivider
    ? [{ type: "handoff_divider", ...handoffDivider }]
    : []
  let finalText = ""
  const toolStartTimes = new Map<string, number>()
  let turnStartMs = Date.now()
  let thinkingStartMs: number | null = null
  let currentThinkingPartIdx: number | null = null
  let streamedThinkingInTurn = false
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCacheReadTokens = 0
  let totalCacheWriteTokens = 0
  let lastTurnContextTokens = 0

  const ensureActiveAssistantMessage = (): string => {
    if (currentAssistantMsgId) return currentAssistantMsgId
    const nextId = uuidv4()
    currentAssistantMsgId = nextId
    segmentStartTime = Date.now()
    messageParts = []
    finalText = ""
    thinkingStartMs = null
    currentThinkingPartIdx = null
    streamedThinkingInTurn = false
    if (!ephemeral) {
      addMessage(threadId, {
        id: nextId,
        role: "assistant",
        content: "",
        parts: [],
        model: modelId,
        provider,
        runId,
        agentId: BUILTIN_AGENT_ID,
      })
    }
    emit({
      type: "assistant_turn_started",
      messageId: nextId,
      model: modelId,
      provider,
    })
    if (citations.hasAny()) {
      emit({ type: "sources", sources: citations.getAll() })
    }
    return nextId
  }

  const appendThinking = (delta: string) => {
    if (!delta) return
    ensureActiveAssistantMessage()
    if (thinkingStartMs === null) {
      thinkingStartMs = streamedThinkingInTurn ? Date.now() : turnStartMs
    }
    streamedThinkingInTurn = true
    const elapsed = Math.max(100, Date.now() - thinkingStartMs)
    const last = messageParts[messageParts.length - 1]
    if (last && last.type === "thinking") {
      last.text += delta
      last.durationMs = elapsed
      currentThinkingPartIdx = messageParts.length - 1
    } else {
      messageParts.push({ type: "thinking", text: delta, durationMs: elapsed })
      currentThinkingPartIdx = messageParts.length - 1
    }
    emit({ type: "thinking_delta", delta })
  }

  const finalizeThinking = (fallbackContent?: string) => {
    // Only synthesize from fallbackContent if NO thinking_delta was streamed in this turn
    if (!streamedThinkingInTurn && fallbackContent && fallbackContent.trim()) {
      appendThinking(fallbackContent)
    }
    if (thinkingStartMs !== null && currentThinkingPartIdx !== null) {
      const target = messageParts[currentThinkingPartIdx]
      if (target && target.type === "thinking") {
        const elapsed = Math.max(100, Date.now() - thinkingStartMs)
        target.durationMs = elapsed
        emit({ type: "thinking_done", durationMs: elapsed })
      }
    }
    thinkingStartMs = null
    currentThinkingPartIdx = null
  }

  const appendText = (delta: string) => {
    if (!delta) return
    ensureActiveAssistantMessage()
    finalText += delta
    const last = messageParts[messageParts.length - 1]
    if (last && last.type === "text") {
      last.text += delta
    } else {
      messageParts.push({ type: "text", text: delta })
    }
    emit({ type: "text_delta", delta })
  }

  const upsertToolPart = (
    callId: string,
    updater: (existing?: Extract<MessagePart, { type: "tool_call" }>) => Extract<
      MessagePart,
      { type: "tool_call" }
    >
  ) => {
    ensureActiveAssistantMessage()
    const idx = messageParts.findIndex((p) => p.type === "tool_call" && p.callId === callId)
    if (idx >= 0) {
      messageParts[idx] = updater(messageParts[idx] as Extract<MessagePart, { type: "tool_call" }>)
    } else {
      messageParts.push(updater(undefined))
    }
  }

  const finalizeOpenWork = (fallbackToolStatus: "done" | "error") => {
    if (thinkingStartMs !== null) {
      finalizeThinking()
    }
    const now = Date.now()
    for (let i = 0; i < messageParts.length; i++) {
      const part = messageParts[i]
      if (
        part.type === "tool_call" &&
        (part.status === "running" || part.status === "awaiting_approval")
      ) {
        const started = toolStartTimes.get(part.callId)
        const durationMs =
          part.durationMs ?? (started !== undefined ? Math.max(0, now - started) : 0)
        const settledPart: Extract<MessagePart, { type: "tool_call" }> = {
          ...part,
          status: fallbackToolStatus,
          approvalId: undefined,
          durationMs,
        }
        messageParts[i] = settledPart
        emit({
          type: "tool_end",
          callId: part.callId,
          status: fallbackToolStatus,
          output: settledPart.output || "",
          diff: settledPart.diff,
          durationMs,
        })
      }
    }
  }

  try {
    // ── Deep Research Toggle Pipeline (Chat space only) ───────────────────
    if (deepResearch && space === "chat") {
      await runDeepResearchFlow({
        runId,
        userContent,
        model,
        apiKey,
        tavilyKey,
        selectedDocumentBanks,
        attachedFiles,
        citations,
        messageParts,
        appendText,
        emit,
        signal: runAbort.signal,
      })

      const savedSources = citations.hasAny() ? citations.getAll() : undefined
      const durationMs = Date.now() - startTime
      if (!ephemeral) {
        updateMessage(assistantMsgId, {
          content: finalText,
          parts: messageParts,
          sources: savedSources,
          durationMs,
        })
      }

      const finalMsg: AgentMessage = {
        id: assistantMsgId,
        threadId,
        role: "assistant",
        content: finalText,
        parts: messageParts,
        sources: savedSources,
        model: modelId,
        provider,
        runId,
        agentId: BUILTIN_AGENT_ID,
        runOrdinal,
        durationMs,
        createdAt: new Date().toISOString(),
      }
      emit({ type: "run_complete", message: finalMsg })
      return {
        status: "completed",
        assistantMessage: finalMsg,
      }
    }

    // ── Handle Explicit /compact Epoch Compaction ─────────────────────────
    if (forceCompact && !ephemeral && builtinSession) {
      const compacted = await runEpochCompaction({
        threadId,
        provider,
        modelId,
        signal: runAbort.signal,
      })
      const summaryMsg = compacted
        ? `Compacted conversation history through turn ${compacted.compactedThroughOrdinal} (~${compacted.estimatedTokens} tokens). Future turns start from a fresh cached prefix.`
        : "Conversation is already concise — no compaction needed."
      appendText(summaryMsg)
      const durationMs = Date.now() - segmentStartTime
      updateMessage(assistantMsgId, {
        content: finalText,
        parts: messageParts,
        durationMs,
      })
      const finalMsg: AgentMessage = {
        id: assistantMsgId,
        threadId,
        role: "assistant",
        content: finalText,
        parts: messageParts,
        model: modelId,
        provider,
        runId,
        agentId: BUILTIN_AGENT_ID,
        runOrdinal,
        durationMs,
        createdAt: new Date(segmentStartTime).toISOString(),
      }
      emit({ type: "run_complete", message: finalMsg })
      return { status: "completed", assistantMessage: finalMsg }
    }

    // ── Dedicated RAG Pre-Retrieval (Preserved for both Chat & Agent modes) ──
    let ragContextBlock = ""
    const selectedBankIds = selectedDocumentBanks.map((b) => b.id)
    const fileIds = attachedFiles.map((f) => f.id).filter(Boolean)
    const filenames = attachedFiles.map((f) => f.name).filter(Boolean)

    if (selectedBankIds.length > 0 || fileIds.length > 0 || filenames.length > 0) {
      const ragChunks = await queryDocuments({
        query: userContent,
        bankIds: selectedBankIds,
        fileIds,
        filenames,
        topK: 6,
      })
      if (ragChunks.length > 0) {
        const formatted = formatRagContext(ragChunks, 1)
        for (const src of Object.values(formatted.sources)) {
          citations.add(src)
        }
        ragContextBlock += `### Indexed Document Context (RAG)\n${formatted.context}\n`
      }
    }

    // Optional explicit Web Search pre-retrieval in Chat space when toggled ON
    if (webSearch && space === "chat") {
      const { pages, searchResults } = await searchAndScrapePages({
        query: userContent,
        targetCount: 5,
        maxAttempts: 5,
        tavilyApiKey: tavilyKey,
        maxCharsPerPage: 3500,
        signal: runAbort.signal,
      })
      const webBlocks: string[] = []
      if (pages.length > 0) {
        for (const p of pages) {
          const id = citations.add({
            url: p.url,
            title: p.title,
            snippet: p.markdown.replace(/\s+/g, " ").slice(0, 180),
          })
          webBlocks.push(`[${id}] ${p.title} (${p.url})\n${p.markdown}`)
        }
      } else if (searchResults.length > 0) {
        for (const r of searchResults.slice(0, 5)) {
          const id = citations.add({
            url: r.url,
            title: r.title,
            snippet: r.snippet,
          })
          webBlocks.push(`[${id}] ${r.title} (${r.url})\n${r.snippet}`)
        }
      }
      if (webBlocks.length > 0) {
        ragContextBlock += `\n### Web Search Context\n${webBlocks.join("\n\n---\n\n")}\n`
      }
    }

    if (citations.hasAny()) {
      emit({ type: "sources", sources: citations.getAll() })
    }

    // ── Assemble Tools for Pi Agent ───────────────────────────────────────
    const tools: AgentTool<any>[] = []
    const onSourcesUpdated = (sources: Record<string, SourceItem>) => {
      emit({ type: "sources", sources })
    }

    if (space === "code") {
      // In Code space, all tools (web search/fetch, document search, coding, git, meta) are always available.
      tools.push(...createWebTools({ tavilyApiKey: tavilyKey, citations, onSourcesUpdated }))
      tools.push(
        ...createDocumentTools({
          selectedBankIds,
          attachedFiles,
          citations,
          onSourcesUpdated,
        })
      )
      if (workspacePath) {
        try {
          tools.push(...createCodingTools(workspacePath))
          tools.push(...createGitReadTools(workspacePath))
        } catch (err) {
          console.warn("[In-Flo] Coding tools skipped due to invalid workspace:", err)
        }
      }
      tools.push(
        ...createMetaTools({
          runId,
          onPlanUpdate: (steps) => {
            const idx = messageParts.findIndex((p) => p.type === "plan")
            if (idx >= 0) messageParts[idx] = { type: "plan", steps }
            else messageParts.push({ type: "plan", steps })
            emit({ type: "plan_update", steps })
          },
          onAskUser: (requestId, questions) => {
            messageParts.push({
              type: "ask_user",
              requestId,
              questions,
              status: "pending",
            })
            emit({ type: "ask_user", requestId, questions })
          },
          onAskUserAnswered: (requestId, answers) => {
            const idx = messageParts.findIndex(
              (p) => p.type === "ask_user" && p.requestId === requestId
            )
            if (idx >= 0) {
              const prev = messageParts[idx] as Extract<MessagePart, { type: "ask_user" }>
              messageParts[idx] = { ...prev, answers, status: "answered" }
            }
            emit({ type: "ask_user_answered", requestId, answers })
          },
        })
      )
    } else {
      // Chat space: always declare the stable tool superset so toggling webSearch or
      // attaching files/banks mid-thread never mutates token-0 tool schemas.
      // Runtime availability is enforced via [Turn Context] and beforeToolCall gating.
      tools.push(...createWebTools({ tavilyApiKey: tavilyKey, citations, onSourcesUpdated }))
      tools.push(
        ...createDocumentTools({
          selectedBankIds,
          attachedFiles,
          citations,
          onSourcesUpdated,
        })
      )
      tools.push(
        ...createMetaTools({
          runId,
          includePlan: false,
          onPlanUpdate: () => {},
          onAskUser: (requestId, questions) => {
            messageParts.push({
              type: "ask_user",
              requestId,
              questions,
              status: "pending",
            })
            emit({ type: "ask_user", requestId, questions })
          },
          onAskUserAnswered: (requestId, answers) => {
            const idx = messageParts.findIndex(
              (p) => p.type === "ask_user" && p.requestId === requestId
            )
            if (idx >= 0) {
              const prev = messageParts[idx] as Extract<MessagePart, { type: "ask_user" }>
              messageParts[idx] = { ...prev, answers, status: "answered" }
            }
            emit({ type: "ask_user_answered", requestId, answers })
          },
        })
      )
    }

    // Tools shared across both Chat & Code spaces: html_render + thread search/org
    tools.push(
      createHtmlRenderTool({
        onHtmlRender: (payload) => {
          messageParts.push({ type: "html_render", ...payload })
          emit({ type: "html_render", ...payload })
        },
      }),
      ...createThreadTools()
    )

    // Deterministic tool ordering keeps token-0 tool schemas byte-identical across turns
    tools.sort((a, b) => a.name.localeCompare(b.name))

    // Load append-only canonical wire transcript for prompt-cache stability
    let initialPiMessages: PiMessage[] = loadBuiltinTranscriptMessages(
      builtinSession?.builtinTranscriptJson ?? null,
      priorMessages,
      !ephemeral ? getLatestCompaction(threadId, BUILTIN_AGENT_ID)?.summaryText ?? null : null
    )

    // Pre-turn epoch compaction check (keeps prefix stable during multi-turn tool loops)
    if (!ephemeral && builtinSession && shouldCompactTranscript(initialPiMessages, model.contextWindow, EPOCH_COMPACTION_THRESHOLD)) {
      const compacted = await runEpochCompaction({
        threadId,
        provider,
        modelId,
        existingMessages: initialPiMessages,
        signal: runAbort.signal,
      })
      if (compacted) {
        const refreshed = getAgentSession(threadId, BUILTIN_AGENT_ID)
        initialPiMessages = loadBuiltinTranscriptMessages(
          refreshed?.builtinTranscriptJson ?? null,
          priorMessages,
          compacted.summaryText
        )
      }
    }

    const activeSystemDate =
      (!ephemeral ? getAgentSession(threadId, BUILTIN_AGENT_ID)?.builtinSystemDate : null) ||
      frozenSystemDate

    const systemPrompt = buildSystemPrompt({
      space,
      workspacePath: space === "code" ? workspacePath : null,
      systemDate: activeSystemDate,
      enabledToolGroups,
    })

    // Inject volatile per-turn context at the tail of the current user message (never in systemPrompt!)
    const dynamicTurnMeta: string[] = []
    if (todayIso !== activeSystemDate) {
      dynamicTurnMeta.push(`Current date: ${todayIso}`)
    }
    if (selectedDocumentBanks.length > 0) {
      dynamicTurnMeta.push(
        `Active Document Banks: ${selectedDocumentBanks.map((b) => `${b.name} (id: ${b.id})`).join(", ")}`
      )
    }
    if (attachedFiles.length > 0) {
      dynamicTurnMeta.push(`Attached files: ${attachedFiles.map((f) => f.name).join(", ")}`)
    }
    if (space !== "code") {
      if (!webSearch) {
        dynamicTurnMeta.push("Web search is disabled for this turn (do not call web_search or web_fetch).")
      }
      if (selectedBankIds.length === 0 && attachedFiles.length === 0) {
        dynamicTurnMeta.push("No Document Banks or files are attached for this turn (do not call document tools).")
      }
    }

    const baseUserPrompt = externalPromptText || userContent
    const turnBlocks: string[] = []
    if (dynamicTurnMeta.length > 0) {
      turnBlocks.push(`[Turn Context]\n${dynamicTurnMeta.join("\n")}`)
    }
    if (ragContextBlock) {
      turnBlocks.push(ragContextBlock.trim())
    }
    const promptMessage =
      turnBlocks.length > 0
        ? `${turnBlocks.join("\n\n")}\n---\nUser request:\n${baseUserPrompt}`
        : baseUserPrompt

    const thinkSplitter = new ThinkTagSplitter()
    let turnCount = 0
    const MAX_AGENT_TURNS = 30
    let continuationRetries = 0
    const MAX_CONTINUATION_RETRIES = 3
    let wrapUpRequested = false
    let pendingContinuationPrompt: string | null = null

    const agent = new Agent({
      sessionId: threadId,
      cacheRetention,
      streamFn: piStreamFn,
      getApiKey: () => apiKey,
      toolExecution: "sequential",
      steeringMode: "all",
      transformContext: async (messages) =>
        compactTranscriptForContextWindow(messages, model.contextWindow),
      initialState: {
        systemPrompt,
        model,
        thinkingLevel: effectiveThinkingLevel,
        tools,
        messages: initialPiMessages,
      },
      afterToolCall: async ({ result }) => {
        // Hard single-tool-output cap at capture time so wire transcript stays append-only
        if (!result || !Array.isArray(result.content)) return undefined
        let changed = false
        const capped = result.content.map((block) => {
          if (block.type === "text" && block.text.length > MAX_SINGLE_TOOL_OUTPUT_CHARS) {
            changed = true
            return {
              ...block,
              text: truncateKeepEnds(
                block.text,
                MAX_SINGLE_TOOL_OUTPUT_CHARS,
                "tool output capped at capture time"
              ),
            }
          }
          return block
        })
        return changed ? { content: capped } : undefined
      },
      beforeToolCall: async ({ toolCall, args }, toolSignal) => {
        const name = toolCall.name
        if (wrapUpRequested) {
          return {
            block: true,
            reason:
              "Tool step limit reached for this turn. Do not call any more tools — synthesize your findings and write your final response now.",
          }
        }
        if (space !== "code") {
          if (!webSearch && WEB_TOOL_NAMES.has(name)) {
            return {
              block: true,
              reason: "Web search is disabled for this turn. Answer using existing context.",
            }
          }
          if (
            selectedBankIds.length === 0 &&
            attachedFiles.length === 0 &&
            DOCUMENT_TOOL_NAMES.has(name)
          ) {
            return {
              block: true,
              reason: "No Document Banks or files are attached for this turn.",
            }
          }
        }
        const typedArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>
        const summary = summarizeToolArgs(name, typedArgs)

        if (!APPROVAL_REQUIRED_TOOLS.has(name)) {
          return undefined
        }

        const autoAllowed =
          approvalPolicy === "auto-all" ||
          (approvalPolicy === "auto-edits" && EDIT_TOOLS.has(name)) ||
          isThreadAutoApproved(threadId)

        if (autoAllowed) {
          return undefined
        }

        if (thinkingStartMs !== null) finalizeThinking()
        if (!toolStartTimes.has(toolCall.id)) {
          toolStartTimes.set(toolCall.id, Date.now())
        }
        const approvalId = uuidv4()
        const diff =
          workspacePath && (name === "write_file" || name === "edit_file")
            ? await computeCodingDiffPreview(workspacePath, name, typedArgs)
            : undefined

        upsertToolPart(toolCall.id, () => ({
          type: "tool_call",
          callId: toolCall.id,
          name,
          args: typedArgs,
          status: "awaiting_approval",
          diff,
          summary,
          approvalId,
        }))

        emit({
          type: "tool_approval_required",
          callId: toolCall.id,
          approvalId,
          name,
          args: typedArgs,
          diff,
          summary,
        })

        const decision = await waitForApproval(approvalId, runId, toolSignal)
        emit({
          type: "tool_approval_resolved",
          callId: toolCall.id,
          approvalId,
          decision,
        })

        if (decision === "allow-thread") {
          setThreadAutoApproved(threadId)
        }

        if (decision === "deny") {
          upsertToolPart(toolCall.id, (prev) => ({
            type: "tool_call",
            callId: toolCall.id,
            name,
            args: typedArgs,
            status: "denied",
            output: "Action denied by user.",
            diff: prev?.diff ?? diff,
            summary,
          }))
          emit({
            type: "tool_end",
            callId: toolCall.id,
            status: "denied",
            output: "Action denied by user.",
            diff,
            durationMs: 0,
          })
          return {
            block: true,
            reason: "The user denied permission to run this tool. Acknowledge and continue without performing this action.",
          }
        }

        return undefined
      },
      finishTurn: (turn) => {
        turnCount += 1
        if (turn.message.stopReason === "aborted" || turn.message.stopReason === "error") {
          return undefined
        }

        // If user steering messages are queued, let Pi drain them on the next turn instead of
        // terminating on MAX_AGENT_TURNS or injecting synthetic continuation prompts.
        if (agent.hasQueuedMessages() || queuedSteers.length > 0) {
          pendingContinuationPrompt = null
          wrapUpRequested = false
          return undefined
        }

        const hasToolCalls = turn.toolResults.length > 0
        const turnVisibleText = extractVisibleAssistantText(turn.message)

        // If approaching the step budget after executing tools, force one clean tool-free wrap-up turn
        // instead of silently cutting off right after a tool result with no final answer.
        if (turnCount >= MAX_AGENT_TURNS - 1 && hasToolCalls && !wrapUpRequested) {
          wrapUpRequested = true
          pendingContinuationPrompt =
            "You have reached the tool step limit for this turn. Do not call any more tools. Synthesize everything you discovered and write a clear, complete final response to the user now."
          return { action: "continue" }
        }

        if (turnCount >= MAX_AGENT_TURNS) {
          return { action: "end" }
        }

        // Auto-continue if the model hit the output token limit before finishing
        if (
          !hasToolCalls &&
          turn.message.stopReason === "length" &&
          continuationRetries < MAX_CONTINUATION_RETRIES
        ) {
          continuationRetries += 1
          pendingContinuationPrompt =
            "Your previous response was cut off by the output length limit before finishing. Continue directly from where you stopped and complete the task."
          return { action: "continue" }
        }

        // Auto-continue if a reasoning/local model stopped after thinking with no visible text and no tool calls
        if (
          !hasToolCalls &&
          !turnVisibleText &&
          continuationRetries < MAX_CONTINUATION_RETRIES
        ) {
          continuationRetries += 1
          pendingContinuationPrompt =
            "You paused without outputting a final answer or calling a tool. Please either call the next needed tool or write your complete final response to the user now."
          return { action: "continue" }
        }

        if (hasToolCalls || turnVisibleText) {
          continuationRetries = 0
        }

        return undefined
      },
      prepareNextTurnWithContext: (lastTurn) => {
        if (agent.hasQueuedMessages() || queuedSteers.length > 0) {
          pendingContinuationPrompt = null
          wrapUpRequested = false
          return undefined
        }
        if (!pendingContinuationPrompt) return undefined
        const promptText = pendingContinuationPrompt
        pendingContinuationPrompt = null
        return {
          // Keep `tools` intact even when wrapUpRequested is true so the final wrap-up turn
          // gets a full prompt-cache hit; further tool calls are blocked in beforeToolCall.
          messages: [
            {
              role: "user",
              content: promptText,
              timestamp: Date.now(),
            },
          ],
        }
      },
    })

    // Attach live Pi Agent and flush any steering messages that arrived during pre-retrieval
    activeAgent = agent
    for (const buffered of queuedSteers) {
      agent.steer(buffered.piMessage)
    }

    // Wire abort signal directly to Pi Agent
    const onRunAbort = () => agent.abort()
    runAbort.signal.addEventListener("abort", onRunAbort, { once: true })

    let editedWorkspaceInTurn = false

    agent.subscribe((event) => {
      if (event.type === "turn_start") {
        if (thinkingStartMs !== null) finalizeThinking()
        turnStartMs = Date.now()
        thinkingStartMs = null
        currentThinkingPartIdx = null
        streamedThinkingInTurn = false
        thinkSplitter.reset()
      } else if (event.type === "message_start" && event.message.role === "user") {
        const steerRecord = steerByPiMessage.get(event.message as object)
        if (steerRecord) {
          steerByPiMessage.delete(event.message as object)
          const qIdx = queuedSteers.findIndex((item) => item.id === steerRecord.id)
          if (qIdx >= 0) queuedSteers.splice(qIdx, 1)

          // Flush any pending text/thinking on the preceding assistant segment
          const tail = thinkSplitter.flush()
          if (tail.thinking) appendThinking(tail.thinking)
          if (tail.text) {
            if (thinkingStartMs !== null) finalizeThinking()
            appendText(tail.text)
          }
          finalizeOpenWork("done")
          thinkSplitter.reset()

          let previousAssistantMessage: AgentMessage | undefined
          let discardEmptyAssistantId: string | undefined

          if (currentAssistantMsgId) {
            const hasAssistantOutput = messageParts.length > 0 || finalText.length > 0
            if (hasAssistantOutput) {
              const savedSources = citations.hasAny() ? citations.getAll() : undefined
              const segDurationMs = Date.now() - segmentStartTime
              if (!ephemeral) {
                updateMessage(currentAssistantMsgId, {
                  content: finalText,
                  parts: messageParts,
                  sources: savedSources,
                  durationMs: segDurationMs,
                })
              }
              previousAssistantMessage = {
                id: currentAssistantMsgId,
                threadId,
                role: "assistant",
                content: finalText,
                parts: messageParts,
                sources: savedSources,
                model: modelId,
                provider,
                runId,
                agentId: BUILTIN_AGENT_ID,
                runOrdinal,
                durationMs: segDurationMs,
                createdAt: new Date(segmentStartTime).toISOString(),
              }
            } else {
              if (!ephemeral) {
                deleteMessageById(currentAssistantMsgId)
              }
              discardEmptyAssistantId = currentAssistantMsgId
            }

            currentAssistantMsgId = null
            messageParts = []
            finalText = ""
            thinkingStartMs = null
            currentThinkingPartIdx = null
            streamedThinkingInTurn = false
          }

          const deliveredAt = new Date().toISOString()
          const persistedUserMsg: AgentMessage = !ephemeral
            ? addMessage(threadId, {
                id: steerRecord.id,
                role: "user",
                content: steerRecord.displayContent,
                parts: [{ type: "text", text: steerRecord.displayContent }],
                runId,
                agentId: BUILTIN_AGENT_ID,
                createdAt: deliveredAt,
              })
            : {
                id: steerRecord.id,
                threadId,
                role: "user",
                content: steerRecord.displayContent,
                parts: [{ type: "text", text: steerRecord.displayContent }],
                runId,
                agentId: BUILTIN_AGENT_ID,
                createdAt: deliveredAt,
              }

          // Give the steered instruction a fresh turn budget
          turnCount = 0
          continuationRetries = 0
          wrapUpRequested = false
          pendingContinuationPrompt = null

          emit({
            type: "steer_delivered",
            steerId: steerRecord.id,
            message: persistedUserMsg,
            previousAssistantMessage,
            discardEmptyAssistantId,
          })
        }
      } else if (event.type === "message_start" && event.message.role === "assistant") {
        ensureActiveAssistantMessage()
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        const tail = thinkSplitter.flush()
        if (tail.thinking) appendThinking(tail.thinking)
        if (tail.text) {
          if (thinkingStartMs !== null) finalizeThinking()
          appendText(tail.text)
        }
        if (thinkingStartMs !== null) finalizeThinking()
        const u = (event.message as PiMessage & {
          usage?: {
            input?: number
            output?: number
            cacheRead?: number
            cacheWrite?: number
          }
        }).usage
        if (u) {
          const inp = Number(u.input || 0)
          const out = Number(u.output || 0)
          const cr = Number(u.cacheRead || 0)
          const cw = Number(u.cacheWrite || 0)
          totalInputTokens += inp
          totalOutputTokens += out
          totalCacheReadTokens += cr
          totalCacheWriteTokens += cw
          const stepCtx = inp + cr + cw + out
          if (stepCtx > 0) lastTurnContextTokens = stepCtx
        }
      } else if (event.type === "message_update") {
        const ae = event.assistantMessageEvent
        if (ae.type === "thinking_start") {
          if (thinkingStartMs === null) {
            thinkingStartMs = streamedThinkingInTurn ? Date.now() : turnStartMs
          }
        } else if (ae.type === "thinking_delta") {
          appendThinking(ae.delta)
        } else if (ae.type === "thinking_end") {
          finalizeThinking(ae.content)
        } else if (ae.type === "text_delta") {
          const split = thinkSplitter.push(ae.delta)
          if (split.thinking) appendThinking(split.thinking)
          if (split.text) {
            if (thinkingStartMs !== null) finalizeThinking()
            appendText(split.text)
          }
        }
      } else if (event.type === "tool_execution_start") {
        if (thinkingStartMs !== null) finalizeThinking()
        if (!toolStartTimes.has(event.toolCallId)) {
          toolStartTimes.set(event.toolCallId, Date.now())
        }
        const args = (event.args && typeof event.args === "object" ? event.args : {}) as Record<
          string,
          unknown
        >
        const summary = summarizeToolArgs(event.toolName, args)
        upsertToolPart(event.toolCallId, (prev) => ({
          type: "tool_call",
          callId: event.toolCallId,
          name: event.toolName,
          args,
          status:
            prev?.status === "denied" || prev?.status === "awaiting_approval"
              ? prev.status
              : "running",
          approvalId: prev?.status === "awaiting_approval" ? prev.approvalId : undefined,
          diff: prev?.diff,
          summary,
        }))
        emit({
          type: "tool_start",
          callId: event.toolCallId,
          name: event.toolName,
          args,
          summary,
        })
      } else if (event.type === "tool_execution_update") {
        const partialText = extractToolText(event.partialResult)
        if (partialText) {
          upsertToolPart(event.toolCallId, (prev) => ({
            type: "tool_call",
            callId: event.toolCallId,
            name: prev?.name || event.toolName,
            args: prev?.args || {},
            status: "running",
            output: partialText,
            diff: prev?.diff,
            summary: prev?.summary,
          }))
          emit({
            type: "tool_update",
            callId: event.toolCallId,
            output: partialText,
          })
        }
      } else if (event.type === "tool_execution_end") {
        const output = extractToolText(event.result)
        const details = event.result?.details as
          | { diff?: string; sources?: Record<string, SourceItem> }
          | undefined
        const durationMs = Math.round(event.durationMs || 0)

        // Skip overwriting already-denied parts
        const existing = messageParts.find(
          (p) => p.type === "tool_call" && p.callId === event.toolCallId
        ) as Extract<MessagePart, { type: "tool_call" }> | undefined

        if (existing?.status !== "denied") {
          const status = event.isError ? "error" : "done"
          if (
            status === "done" &&
            (event.toolName === "write_file" ||
              event.toolName === "edit_file" ||
              event.toolName === "run_command")
          ) {
            editedWorkspaceInTurn = true
          }
          upsertToolPart(event.toolCallId, (prev) => ({
            type: "tool_call",
            callId: event.toolCallId,
            name: prev?.name || event.toolName,
            args: prev?.args || {},
            status,
            output,
            diff: details?.diff ?? prev?.diff,
            summary: prev?.summary,
            durationMs,
            approvalId: undefined,
          }))
          emit({
            type: "tool_end",
            callId: event.toolCallId,
            status,
            output,
            diff: details?.diff ?? existing?.diff,
            durationMs,
            sources: details?.sources,
          })
        }
      }
    })

    await onPromptAccepted?.()
    await agent.prompt(promptMessage)
    await agent.waitForIdle()

    // Drain any steering message that landed right as the loop was settling
    while (agent.hasQueuedMessages() && !runAbort.signal.aborted && !agent.state.errorMessage) {
      await agent.continue()
      await agent.waitForIdle()
    }
    acceptingSteers = false

    // Flush any remaining buffered <think> tail & settle any open thinking/tool parts
    const tail = thinkSplitter.flush()
    if (tail.thinking) appendThinking(tail.thinking)
    if (tail.text) {
      if (thinkingStartMs !== null) finalizeThinking()
      appendText(tail.text)
    }

    if (agent.state.errorMessage && !runAbort.signal.aborted) {
      throw new Error(agent.state.errorMessage)
    }

    finalizeOpenWork(runAbort.signal.aborted ? "error" : "done")

    const savedSources = citations.hasAny() ? citations.getAll() : undefined
    const durationMs = Date.now() - segmentStartTime
    const activeMsgId = ensureActiveAssistantMessage()

    const totalPromptDenom = totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens
    const cacheHitRatio = totalPromptDenom > 0 ? totalCacheReadTokens / totalPromptDenom : undefined
    const estimatedUsedTokens =
      lastTurnContextTokens > 0
        ? lastTurnContextTokens
        : Math.ceil(
            agent.state.messages.reduce((s, m) => s + estimateMessageChars(m), 0) / 3.5
          )

    if (!ephemeral) {
      updateMessage(activeMsgId, {
        content: finalText,
        parts: messageParts,
        sources: savedSources,
        durationMs,
      })

      // Persist append-only canonical wire transcript (strip leading system message)
      if (builtinSession) {
        const persistable = agent.state.messages.filter((m) => m.role !== "system")
        updateAgentSession(builtinSession.id, {
          builtinTranscriptJson: JSON.stringify(persistable),
          contextUsage: {
            usedTokens: estimatedUsedTokens,
            maxTokens: model.contextWindow,
            cacheHitRatio,
          },
        })
      }

      // Record the last git branch edited inside this thread (or initialize it if unset)
      if (space === "code" && workspacePath && (editedWorkspaceInTurn || !thread?.lastEditedBranch)) {
        const branchRes = await runGitCommand(
          workspacePath,
          ["rev-parse", "--abbrev-ref", "HEAD"],
          2500
        )
        const branchName = branchRes.ok ? branchRes.stdout.trim() : ""
        if (branchName) {
          updateThread(threadId, { lastEditedBranch: branchName })
        }
      }
    }

    const finalMsg: AgentMessage = {
      id: activeMsgId,
      threadId,
      role: "assistant",
      content: finalText,
      parts: messageParts,
      sources: savedSources,
      model: modelId,
      provider,
      runId,
      agentId: BUILTIN_AGENT_ID,
      runOrdinal,
      durationMs,
      createdAt: new Date(segmentStartTime).toISOString(),
    }

    emit({ type: "run_complete", message: finalMsg })
    return {
      status: "completed",
      assistantMessage: finalMsg,
      usage: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cacheReadTokens: totalCacheReadTokens,
        cacheWriteTokens: totalCacheWriteTokens,
      },
      contextUsage: {
        usedTokens: estimatedUsedTokens,
        maxTokens: model.contextWindow,
        cacheHitRatio,
      },
    }
  } catch (err) {
    finalizeOpenWork("error")
    const rawErrorMsg = err instanceof Error ? err.message : String(err)
    const errorMsg = formatCleanError(rawErrorMsg)
    if (runAbort.signal.aborted) {
      const savedSources = citations.hasAny() ? citations.getAll() : undefined
      const durationMs = Date.now() - segmentStartTime
      let partialMsg: AgentMessage | undefined
      if (currentAssistantMsgId) {
        if (!ephemeral) {
          updateMessage(currentAssistantMsgId, {
            content: finalText,
            parts: messageParts,
            sources: savedSources,
            durationMs,
          })
        }
        partialMsg = {
          id: currentAssistantMsgId,
          threadId,
          role: "assistant",
          content: finalText,
          parts: messageParts,
          sources: savedSources,
          model: modelId,
          provider,
          runId,
          agentId: BUILTIN_AGENT_ID,
          runOrdinal,
          durationMs,
          createdAt: new Date(segmentStartTime).toISOString(),
        }
        emit({ type: "run_complete", message: partialMsg })
      }
      return {
        status: "cancelled",
        assistantMessage: partialMsg,
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cacheReadTokens: totalCacheReadTokens,
          cacheWriteTokens: totalCacheWriteTokens,
        },
      }
    } else {
      console.error("[In-Flo Agent Error]", err)
      const errMsgId = currentAssistantMsgId || ensureActiveAssistantMessage()
      if (!ephemeral) {
        updateMessage(errMsgId, {
          content: finalText || `Error: ${errorMsg}`,
          parts:
            messageParts.length > 0
              ? messageParts
              : [{ type: "text", text: `Error: ${errorMsg}` }],
          durationMs: Date.now() - segmentStartTime,
        })
      }
      emit({ type: "run_error", error: errorMsg })
      return {
        status: "failed",
        errorMessage: errorMsg,
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          cacheReadTokens: totalCacheReadTokens,
          cacheWriteTokens: totalCacheWriteTokens,
        },
      }
    }
  } finally {
    signal.removeEventListener("abort", onParentAbort)
    unregisterRun(runId)
  }
}

function formatCleanError(raw: string): string {
  let msg = raw
  for (let depth = 0; depth < 3; depth++) {
    try {
      const parsed = JSON.parse(msg) as {
        error?: { code?: number; status?: string; message?: string } | string
        message?: string
      }
      if (parsed?.error && typeof parsed.error === "object") {
        const inner = parsed.error.message || ""
        if (inner.trim().startsWith("{")) {
          msg = inner
          continue
        }
        const prefix = parsed.error.code ? `Error ${parsed.error.code}` : "Provider error"
        return inner ? `${prefix}: ${inner}` : raw
      }
      if (typeof parsed?.error === "string") {
        msg = parsed.error
        continue
      }
      if (typeof parsed?.message === "string") {
        msg = parsed.message
        continue
      }
      break
    } catch {
      break
    }
  }
  return msg
}

function extractToolText(result: any): string {
  if (!result) return ""
  if (typeof result === "string") return result
  if (Array.isArray(result.content)) {
    return result.content
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text)
      .join("\n")
  }
  return ""
}

// ── Deep Research Pipeline (built on trimmed Pi, works with ALL providers incl. Ollama) ──

function extractJsonLoose(raw: string): unknown {
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
  const text = (fence ? fence[1] : raw).trim()
  try {
    return JSON.parse(text)
  } catch {
    // Try extracting array or object substring
    for (const re of [/\[[\s\S]*\]/, /\{[\s\S]*\}/]) {
      const m = text.match(re)
      if (m) {
        try {
          return JSON.parse(m[0])
        } catch {
          // continue
        }
      }
    }
  }
  return null
}

async function runDeepResearchFlow(opts: {
  runId: string
  userContent: string
  model: ReturnType<typeof buildPiModel>["model"]
  apiKey: string
  tavilyKey: string
  selectedDocumentBanks: SelectedDocumentBank[]
  attachedFiles: UploadedFileContext[]
  citations: CitationRegistry
  messageParts: MessagePart[]
  appendText: (delta: string) => void
  emit: (event: RunEvent) => void
  signal: AbortSignal
}) {
  const {
    runId,
    userContent,
    model,
    apiKey,
    tavilyKey,
    selectedDocumentBanks,
    attachedFiles,
    citations,
    messageParts,
    appendText,
    emit,
    signal,
  } = opts

  const updateResearchPart = (
    patch: Partial<Omit<Extract<MessagePart, { type: "research" }>, "type">> & {
      phase: Extract<MessagePart, { type: "research" }>["phase"]
    }
  ) => {
    const idx = messageParts.findIndex((p) => p.type === "research")
    if (idx >= 0) {
      const prev = messageParts[idx] as Extract<MessagePart, { type: "research" }>
      messageParts[idx] = { ...prev, ...patch }
    } else {
      messageParts.push({ type: "research", ...patch })
    }
    emit({ type: "research_update", ...patch })
  }

  // Phase A: Clarify
  updateResearchPart({
    phase: "clarifying",
    statusMessage: "Generating clarifying questions...",
  })

  const clarifyRaw = await piCompleteText({
    model,
    apiKey,
    signal,
    systemPrompt: `You are a research coordinator. Generate 2 to 3 concise clarifying questions with multiple-choice options to narrow the scope of the user's research request.
Return ONLY a JSON array of objects with this shape:
[
  {
    "id": "scope",
    "header": "Scope",
    "question": "Which angle should this research focus on?",
    "options": [
      { "label": "(Recommended) Comprehensive overview", "description": "Balanced breadth and depth across key areas" },
      { "label": "Technical deep dive", "description": "Implementation details, benchmarks, and trade-offs" },
      { "label": "Practical comparison", "description": "Side-by-side pros, cons, and recommendations" }
    ]
  }
]`,
    userPrompt: `Research topic: ${userContent}`,
  })

  const parsedQ = extractJsonLoose(clarifyRaw)
  let questions = Array.isArray(parsedQ)
    ? normalizeClarificationQuestions(parsedQ).slice(0, 3)
    : []
  if (questions.length === 0) {
    questions = [
      {
        id: "focus",
        header: "Focus",
        question: "What specific angle of this topic matters most to you?",
        options: [
          {
            label: "(Recommended) Comprehensive overview",
            value: "Comprehensive overview",
            description: "Balanced coverage of key concepts, trends, and trade-offs",
          },
          {
            label: "Technical deep dive",
            value: "Technical deep dive",
            description: "Architecture, implementation details, and benchmarks",
          },
          {
            label: "Practical comparison",
            value: "Practical comparison",
            description: "Actionable pros, cons, and decision matrix",
          },
        ],
        allowCustom: true,
      },
      {
        id: "depth",
        header: "Depth",
        question: "What depth and format should the final report target?",
        options: [
          {
            label: "(Recommended) Executive + detailed sections",
            value: "Executive summary with detailed sections",
            description: "Quick takeaways up front, thorough evidence below",
          },
          {
            label: "Concise briefing",
            value: "Concise briefing",
            description: "Short, high-signal bullets and summary tables",
          },
        ],
        allowCustom: true,
      },
    ]
  }

  const requestId = uuidv4()
  messageParts.push({ type: "ask_user", requestId, questions, status: "pending" })
  emit({ type: "ask_user", requestId, questions })

  const answers = await waitForUserAnswers(requestId, runId, signal)
  if (signal.aborted) return

  const askIdx = messageParts.findIndex((p) => p.type === "ask_user" && p.requestId === requestId)
  if (askIdx >= 0) {
    const prev = messageParts[askIdx] as Extract<MessagePart, { type: "ask_user" }>
    messageParts[askIdx] = { ...prev, answers, status: "answered" }
  }
  emit({ type: "ask_user_answered", requestId, answers })

  // Phase B: Plan
  updateResearchPart({
    phase: "planning",
    statusMessage: "Creating structured research plan...",
  })

  const hasDocs =
    selectedDocumentBanks.length > 0 || attachedFiles.length > 0 || listDocumentBanks().length > 0
  const qaText = questions
    .map((q, i) => `Q: ${q.question}\nA: ${answers[i] || "No preference"}`)
    .join("\n")

  const planRaw = await piCompleteText({
    model,
    apiKey,
    signal,
    systemPrompt: `You are a senior research planner. Break the topic into 3 to 5 focused sub-questions.
Return ONLY valid JSON:
{
  "title": "Concise title",
  "sub_questions": [
    { "question": "Sub-question text", "source": "web" | "kb" | "both" }
  ]
}
${hasDocs ? 'Use "kb" or "both" when internal documents may be relevant.' : 'Use "web" for all sub-questions.'}`,
    userPrompt: `Topic: ${userContent}\n\nUser clarifications:\n${qaText}`,
  })

  const parsedPlan = extractJsonLoose(planRaw) as {
    title?: string
    sub_questions?: Array<{ question: string; source?: string }>
  } | null

  const subQuestions =
    parsedPlan?.sub_questions && parsedPlan.sub_questions.length > 0
      ? parsedPlan.sub_questions.slice(0, 5)
      : [{ question: userContent, source: hasDocs ? "both" : "web" }]

  const planTitle = parsedPlan?.title || userContent.slice(0, 80)
  const planMd =
    `# Research Plan: ${planTitle}\n\n` +
    subQuestions
      .map((sq, i) => {
        const badge =
          sq.source === "kb" ? "Knowledge Base" : sq.source === "both" ? "Web + Knowledge Base" : "Web Search"
        return `${i + 1}. **${sq.question}**  \n   _Source: ${badge}_`
      })
      .join("\n\n")

  updateResearchPart({
    phase: "researching",
    planMd,
    statusMessage: `Investigating 0/${subQuestions.length} sub-questions...`,
  })

  // Phase C: Iterative Sub-Agent Research
  const onSourcesUpdated = (sources: Record<string, SourceItem>) => {
    emit({ type: "sources", sources })
  }
  const webTools = createWebTools({ tavilyApiKey: tavilyKey, citations, onSourcesUpdated })
  const docTools = createDocumentTools({
    selectedBankIds: selectedDocumentBanks.map((b) => b.id),
    attachedFiles,
    citations,
    onSourcesUpdated,
  })

  const noteBlocks: string[] = []
  for (let i = 0; i < subQuestions.length; i++) {
    if (signal.aborted) return
    const sq = subQuestions[i]
    updateResearchPart({
      phase: "researching",
      planMd,
      statusMessage: `Investigating (${i + 1}/${subQuestions.length}): ${sq.question.slice(0, 80)}`,
    })

    const subTools =
      sq.source === "kb" && hasDocs
        ? docTools
        : sq.source === "both" && hasDocs
          ? [...webTools, ...docTools]
          : webTools

    let subTurns = 0
    const MAX_TOOL_TURNS = 3
    const collectedEvidence: string[] = []
    let finding = ""

    const researcher = new Agent({
      sessionId: `${runId}:research:${i}`,
      streamFn: piStreamFn,
      getApiKey: () => apiKey,
      toolExecution: "sequential",
      transformContext: async (messages) =>
        compactTranscriptForContextWindow(messages, model.contextWindow),
      initialState: {
        systemPrompt:
          "You are a thorough research analyst. Run 1-2 targeted tool calls (`web_search` / `web_fetch` / `search_documents`) to gather evidence for the assigned sub-question, then STOP calling tools and write a thorough, evidence-backed summary with **Sources consulted** and **Findings**, preserving exact numbered citation IDs [N] from the tool results.",
        model,
        thinkingLevel: resolveThinkingLevelForModel(model, "off"),
        tools: subTools,
      },
      finishTurn: (turn) => {
        subTurns += 1
        // Once we hit the tool-call budget, end the tool loop so we can run a guaranteed synthesis turn
        if (subTurns >= MAX_TOOL_TURNS && turn.toolResults.length > 0) {
          return { action: "end" }
        }
        return undefined
      },
    })

    const onSubAbort = () => researcher.abort()
    signal.addEventListener("abort", onSubAbort, { once: true })

    researcher.subscribe((ev) => {
      if (ev.type === "turn_start") {
        // Keep the latest assistant turn's text as the distilled finding
        finding = ""
      } else if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_delta") {
        finding += ev.assistantMessageEvent.delta
      } else if (ev.type === "tool_execution_end" && !ev.isError) {
        const text = extractToolText(ev.result)
        if (text && text.trim()) {
          collectedEvidence.push(`--- Tool: ${ev.toolName} ---\n${text.slice(0, 6000)}`)
        }
      }
    })

    try {
      await researcher.prompt(`Investigate this sub-question thoroughly:\n\n${sq.question}`)
      await researcher.waitForIdle()

      // Also check the final assistant message in state in case text wasn't streamed as deltas
      if (!finding.trim()) {
        for (let mIdx = researcher.state.messages.length - 1; mIdx >= 0; mIdx--) {
          const msg = researcher.state.messages[mIdx]
          if (msg.role === "assistant" && Array.isArray(msg.content)) {
            const txt = msg.content
              .filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n")
              .trim()
            if (txt) {
              finding = txt
              break
            }
          }
        }
      }

      // Guaranteed tool-free synthesis turn if the researcher spent its budget on tool calls
      if (!finding.trim() && collectedEvidence.length > 0 && !signal.aborted) {
        updateResearchPart({
          phase: "researching",
          planMd,
          statusMessage: `Distilling findings (${i + 1}/${subQuestions.length}): ${sq.question.slice(0, 70)}`,
        })
        try {
          finding = await piCompleteText({
            model,
            apiKey,
            signal,
            thinkingLevel: "off",
            systemPrompt:
              "You are a research analyst. Distill the provided search results into a concise, thorough finding answering the sub-question. Preserve ALL relevant inline bracketed citations like [1], [2] exactly as numbered in the evidence.",
            userPrompt: `Sub-question: ${sq.question}\n\nCollected evidence:\n\n${collectedEvidence
              .join("\n\n")
              .slice(0, 18_000)}`,
          })
        } catch (synthErr) {
          console.warn("[In-Flo Research] Sub-question synthesis fallback error:", synthErr)
          // Fall back directly to condensed collected evidence so sources are never lost
          finding = collectedEvidence.join("\n\n").slice(0, 4000)
        }
      }
    } catch (err) {
      if (collectedEvidence.length > 0) {
        finding = collectedEvidence.join("\n\n").slice(0, 4000)
      } else {
        finding = `Investigation encountered an error: ${err instanceof Error ? err.message : String(err)}`
      }
    } finally {
      signal.removeEventListener("abort", onSubAbort)
    }

    noteBlocks.push(`### ${i + 1}. ${sq.question}\n\n${finding.trim() || "No findings retrieved."}`)
  }

  const notesMd = noteBlocks.join("\n\n---\n\n")
  updateResearchPart({
    phase: "writing",
    planMd,
    notesMd,
    statusMessage: "Synthesizing final report...",
  })

  // Phase D: Report Synthesis (streamed directly to chat)
  await piCompleteText({
    model,
    apiKey,
    signal,
    systemPrompt: `You are an expert technical report writer. Synthesize the research plan and investigation notes into a well-structured Markdown report with:
- **Executive Summary**
- **Detailed Findings** (organized by sub-topic)
- **Caveats & Open Questions**

CRITICAL: Preserve all inline bracketed citations like [1], [2] from the investigation notes accurately so the user's UI renders interactive source cards.`,
    userPrompt: `Original query: ${userContent}\n\n## Research Plan\n${planMd}\n\n## Investigation Notes\n${notesMd}`,
    onTextDelta: (delta) => appendText(delta),
  })

  updateResearchPart({
    phase: "complete",
    planMd,
    notesMd,
    statusMessage: "Research complete",
  })
}


// ── Prefix-Stable Wire Transcript, Epoch Compaction & BuiltinPiBackend ────

function loadBuiltinTranscriptMessages(
  transcriptJson: string | null,
  priorMessages: AgentMessage[],
  latestCompactionSummary: string | null
): PiMessage[] {
  if (transcriptJson) {
    try {
      const parsed = JSON.parse(transcriptJson)
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((m: PiMessage) => m && typeof m === "object" && m.role !== "system")
      }
    } catch {
      // fall back to rebuilding from SQLite messages
    }
  }
  const rebuilt = convertHistoryToPiMessages(priorMessages)
  if (latestCompactionSummary && latestCompactionSummary.trim()) {
    const summaryMsg: PiMessage = {
      role: "user",
      content: `[Compacted Conversation Summary]\n${latestCompactionSummary.trim()}`,
      timestamp: Date.now(),
    }
    return [summaryMsg, ...rebuilt.slice(-KEEP_RECENT_TURNS_ON_COMPACT * 2)]
  }
  return rebuilt
}

function estimateTranscriptTokens(messages: PiAgentMessage[]): number {
  const chars = messages.reduce((sum, m) => sum + estimateMessageChars(m), 0)
  return Math.ceil(chars / 3.5)
}

function shouldCompactTranscript(
  messages: PiAgentMessage[],
  contextWindowTokens: number,
  thresholdRatio: number
): boolean {
  if (messages.length < KEEP_RECENT_TURNS_ON_COMPACT * 2 + 2) return false
  const effectiveCtx = Math.max(4096, contextWindowTokens || 32_768)
  return estimateTranscriptTokens(messages) >= Math.floor(effectiveCtx * thresholdRatio)
}

function renderPiMessageForCompaction(m: PiMessage): string {
  if (m.role === "user") {
    const txt =
      typeof m.content === "string"
        ? m.content
        : m.content
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("\n")
    return `USER:\n${txt.slice(0, 3000)}`
  }
  if (m.role === "assistant") {
    const text = m.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n")
    const calls = m.content
      .filter((b): b is Extract<(typeof m.content)[number], { type: "toolCall" }> => b.type === "toolCall")
      .map((tc) => `${tc.name}(${summarizeToolArgs(tc.name, (tc.arguments || {}) as Record<string, unknown>)})`)
    const callLine = calls.length > 0 ? `\n[Tools: ${calls.join(", ")}]` : ""
    return `ASSISTANT:\n${text.slice(0, 3000)}${callLine}`
  }
  if (m.role === "toolResult") {
    const txt = m.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n")
    return `TOOL_RESULT (${m.toolName || "tool"}):\n${txt.slice(-800)}`
  }
  return ""
}

export async function runEpochCompaction(opts: {
  threadId: string
  provider: string
  modelId: string
  existingMessages?: PiMessage[]
  signal?: AbortSignal
}): Promise<{ summaryText: string; compactedThroughOrdinal: number; estimatedTokens: number } | null> {
  const session = getAgentSession(opts.threadId, BUILTIN_AGENT_ID)
  const thread = getThreadWithMessages(opts.threadId)
  if (!session || !thread) return null

  const allPi =
    opts.existingMessages ??
    loadBuiltinTranscriptMessages(session.builtinTranscriptJson, thread.messages || [], null)

  // Find user message boundaries so we keep the last KEEP_RECENT_TURNS_ON_COMPACT turns intact
  const userIndices: number[] = []
  for (let i = 0; i < allPi.length; i++) {
    if (allPi[i].role === "user") userIndices.push(i)
  }
  if (userIndices.length <= KEEP_RECENT_TURNS_ON_COMPACT) {
    return null
  }

  const splitIdx = userIndices[userIndices.length - KEEP_RECENT_TURNS_ON_COMPACT]
  const olderMessages = allPi.slice(0, splitIdx)
  const recentMessages = allPi.slice(splitIdx)
  if (olderMessages.length === 0) return null

  const { model, apiKey } = await buildPiModelAsync(opts.provider, opts.modelId)
  if (opts.provider !== "ollama" && !apiKey) return null

  const transcriptChunk = olderMessages
    .map(renderPiMessageForCompaction)
    .filter(Boolean)
    .join("\n\n---\n\n")
    .slice(0, 48_000)

  const summaryText = await piCompleteText({
    model,
    apiKey,
    signal: opts.signal,
    thinkingLevel: "off",
    systemPrompt:
      "You are compacting an ongoing engineering/research conversation into a concise, high-signal working memory summary. Preserve: (1) original user goals & constraints, (2) files created/modified & key architectural decisions, (3) commands/tests run and their outcomes, (4) unresolved issues or next steps. Use crisp bullet points.",
    userPrompt: `Summarize the following earlier conversation turns:\n\n${transcriptChunk}`,
  })

  if (!summaryText.trim()) return null

  const summaryUserMsg: PiMessage = {
    role: "user",
    content: `[Compacted Conversation Summary]\n${summaryText.trim()}`,
    timestamp: Date.now(),
  }

  const nextTranscript = [summaryUserMsg, ...recentMessages]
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
    summaryText: summaryText.trim(),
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

  return {
    summaryText: summaryText.trim(),
    compactedThroughOrdinal: compactedOrdinal,
    estimatedTokens,
  }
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

  const delayMs = settings.cacheRetention === "long" ? 55 * 60_000 : 4 * 60_000
  const timer = setTimeout(() => {
    timers.delete(threadId)
    void (async () => {
      const rm = getRunManager()
      if (rm.hasActiveRun(threadId) || countQueuedMessages(threadId) > 0) return
      const thread = getThreadWithMessages(threadId)
      if (!thread || thread.space !== "code") return
      if ((thread.activeAgentId || BUILTIN_AGENT_ID) !== BUILTIN_AGENT_ID) return
      const session = getAgentSession(threadId, BUILTIN_AGENT_ID)
      if (!session?.builtinTranscriptJson) return
      const provider = thread.provider || settings.activeProvider
      const modelId = thread.model || settings.activeModel
      if (!provider || !modelId) return
      const { model } = await buildPiModelAsync(provider, modelId)
      const piMsgs = loadBuiltinTranscriptMessages(session.builtinTranscriptJson, [], null)
      if (!shouldCompactTranscript(piMsgs, model.contextWindow, IDLE_COMPACTION_THRESHOLD)) return
      await rm.withThreadLock(threadId, async () => {
        if (rm.hasActiveRun(threadId) || countQueuedMessages(threadId) > 0) return
        await runEpochCompaction({ threadId, provider, modelId, existingMessages: piMsgs })
      })
    })().catch((err) => {
      console.warn("[In-Flo] Idle pre-expiry compaction skipped:", err)
    })
  }, delayMs)
  timer.unref?.()
  timers.set(threadId, timer)
}

export function clearAllIdleCompactionTimers(): void {
  const timers = globalForIdleCompact.__infloIdleCompactionTimers
  if (!timers) return
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
}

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
      emit: input.emit,
      onPromptAccepted: input.onPromptAccepted ? () => input.onPromptAccepted!(null) : undefined,
      signal: input.signal,
    })
  }

  async cancelTurn(_runId: string): Promise<void> {
    // Cancellation is handled via AbortController + runtime-store.cancelRun
  }

  async rollbackSession(threadId: string, _targetRunOrdinal: number): Promise<boolean> {
    const session = getAgentSession(threadId, BUILTIN_AGENT_ID)
    if (session) {
      updateAgentSession(session.id, {
        builtinTranscriptJson: null,
        builtinSystemDate: null,
      })
    }
    resetSessionPrefixTracker(threadId)
    return true
  }
}

const globalForBuiltin = globalThis as unknown as {
  __infloBuiltinBackend?: BuiltinPiBackend
}

export function getBuiltinPiBackend(): BuiltinPiBackend {
  if (!globalForBuiltin.__infloBuiltinBackend) {
    globalForBuiltin.__infloBuiltinBackend = new BuiltinPiBackend()
  }
  return globalForBuiltin.__infloBuiltinBackend
}
