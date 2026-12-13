import { v4 as uuidv4 } from "uuid"
import { Agent } from "@/server/agent/engine"
import type { Message as PiMessage } from "@earendil-works/pi-ai"
import { citationsForPreview, expandComposerCitations } from "@/shared/chat/composer-citation"
import {
  addMessage,
  deleteMessageById,
  getAgentSession,
  getLatestCompaction,
  getOrCreateAgentSession,
  getProviderApiKey,
  getThreadWithMessages,
  updateAgentSession,
  updateThread,
} from "@/server/db"
import { BUILTIN_AGENT_ID, type TurnExecutionResult, type TurnStartInput } from "@/server/agent/backend"
import {
  EPOCH_COMPACTION_THRESHOLD,
  compactTranscriptForContextWindow,
  estimateMessageChars,
  loadBuiltinTranscriptMessages,
  runEpochCompaction,
  shouldCompactTranscript,
} from "@/server/agent/builtin/compaction/compaction"
import { runDeepResearchFlow } from "@/server/agent/builtin/research/deep-research"
import {
  assembleBuiltinTools,
  createAfterToolCallCap,
  createBeforeToolCallGate,
  summarizeToolArgs,
} from "@/server/agent/builtin/tool-assembly"
import { buildBuiltinSystemPrompt } from "@/server/agent/builtin/instructions"
import { CitationRegistry } from "@/server/agent/turns/citation-registry"
import { registerRun, unregisterRun } from "@/server/agent/runs/run-state"
import { registerRunSteerHandlers } from "@/server/agent/interactions/steering"
import { ThinkTagSplitter } from "@/server/agent/turns/thinking-parser"
import { TurnMessageAccumulator } from "@/server/agent/turns/turn-accumulator"
import { extractToolText, extractVisibleAssistantText } from "@/server/agent/turns/output-formatting"
import { formatCleanError } from "@/server/agent/turns/error-formatting"
import { runGitCommand } from "@/server/workspace/git/git-client"
import { buildPiModelAsync, piStreamFn, resolveThinkingLevelForModel } from "@/server/llm/adapters/pi-adapter"
import { formatRagContext, queryDocuments, registerPdfSources } from "@/server/rag/documents"
import { searchAndScrapePages } from "@/server/web/search"
import type { CacheRetention } from "@/shared/contracts/agents/configuration"
import type { AgentMessage, MessagePart, SourceItem } from "@/shared/contracts/chat/messages"
import type { ApprovalPolicy } from "@/shared/contracts/agents/permissions"
import type { RunEvent } from "@/shared/contracts/runs/events"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { ToolGroup } from "@/shared/contracts/settings"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export interface RunAgentParams {
  threadId: string
  runId?: string
  runOrdinal?: number
  userMessageId?: string
  assistantMessageId?: string
  handoffDivider?: TurnStartInput["handoffDivider"]
  promptText?: string
  forceCompact?: boolean
  compactInstructions?: string
  planMode?: boolean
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

const MAX_AGENT_TURNS = 30
const MAX_CONTINUATION_RETRIES = 3
const WORKSPACE_EDIT_TOOLS = new Set(["write_file", "edit_file", "run_command"])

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
    compactInstructions,
    planMode = false,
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
    emit,
    onPromptAccepted,
    signal,
  } = params

  if (signal.aborted) return { status: "cancelled", refusedBeforePrompt: true }
  const attachedFiles = [...params.attachedFiles]
  const thread = ephemeral ? null : getThreadWithMessages(threadId)
  if (!ephemeral && !thread) {
    emit({ type: "run_error", error: "Thread not found" })
    return { status: "failed", errorMessage: "Thread not found", refusedBeforePrompt: true }
  }

  const { model, apiKey } = await buildPiModelAsync(provider, modelId)
  if (signal.aborted) return { status: "cancelled", refusedBeforePrompt: true }
  const effectiveThinkingLevel = resolveThinkingLevelForModel(model, requestedThinkingLevel || "medium")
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

  const citations = new CitationRegistry()
  const tavilyKey = getProviderApiKey("tavily")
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

  const clearedOrdinal = thread?.contextClearedAfterOrdinal || 0
  const priorMessages = (ephemeral ? ephemeralHistory || [] : thread?.messages || []).filter(
    (m) =>
      m.id !== precreatedUserMsgId &&
      m.id !== precreatedAssistantMsgId &&
      !(clearedOrdinal > 0 && (m.runOrdinal ?? 0) <= clearedOrdinal)
  )

  const selectedBankIds = selectedDocumentBanks.map((b) => b.id)
  const previous = priorMessages.findLast((m) => m.role === "user")?.content
  const lastAnswer = priorMessages.findLast((m) => m.role === "assistant")
  const priorFileIds = Object.entries(lastAnswer?.sources ?? {}).flatMap(([id, source]) =>
    source.fileId && (source.selected || lastAnswer?.content.includes(`[${id}]`)) ? [source.fileId] : []
  )
  const retrieve = (query: string, context = previous) =>
    queryDocuments({
      query,
      previous: context,
      priorFileIds,
      bankIds: selectedBankIds,
      fileIds: attachedFiles.map((file) => file.id),
      tokenBudget: Math.min(2500, Math.floor((model.contextWindow || 32768) / 5)),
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

  const isSteerableRun = !(deepResearch && space === "chat") && !forceCompact
  interface QueuedSteerRecord {
    id: string
    displayContent: string
    piMessage: PiMessage
    files: UploadedFileContext[]
  }
  const queuedSteers: QueuedSteerRecord[] = []
  const steerByPiMessage = new WeakMap<object, QueuedSteerRecord>()
  let activeAgent: Agent | null = null
  let acceptingSteers = isSteerableRun

  if (isSteerableRun) {
    registerRunSteerHandlers(runId, {
      steer: async (input) => {
        if (!acceptingSteers || runAbort.signal.aborted)
          throw new Error("Run is no longer accepting steer messages")
        const displayContent = input.content.trim()
        // Enqueue synchronously. The agent awaits retrieval when it consumes this message.
        const steerId = input.steerId?.trim() || uuidv4()
        const createdAt = new Date().toISOString()
        const piMessage: PiMessage = {
          role: "user",
          content: expandComposerCitations(displayContent),
          timestamp: Date.now(),
        }
        const record: QueuedSteerRecord = { id: steerId, displayContent, piMessage, files: input.files ?? [] }
        queuedSteers.push(record)
        steerByPiMessage.set(piMessage, record)
        activeAgent?.steer(piMessage)
        emit({ type: "steer_queued", steerId, content: displayContent, createdAt })
        return { steerId, createdAt }
      },
      removeSteer: (steerId) => {
        const idx = queuedSteers.findIndex((item) => item.id === steerId)
        if (idx === -1) return false
        // A batch already drained by the engine may still be retrieving its first message.
        if (activeAgent && !activeAgent.removeSteer(queuedSteers[idx].piMessage)) return false
        const [removed] = queuedSteers.splice(idx, 1)
        steerByPiMessage.delete(removed.piMessage)
        emit({ type: "steer_removed", steerId })
        return true
      },
      clearSteers: () => {
        acceptingSteers = false
        for (const item of queuedSteers) steerByPiMessage.delete(item.piMessage)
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

  const acc = new TurnMessageAccumulator({
    threadId,
    runId,
    agentId: BUILTIN_AGENT_ID,
    modelId,
    provider,
    runOrdinal,
    ephemeral,
    initialMessageId: assistantMsgId,
    initialParts: handoffDivider ? [{ type: "handoff_divider", ...handoffDivider }] : undefined,
    onAssistantMessageCreated: ({ id }) => {
      emit({ type: "assistant_turn_started", messageId: id, model: modelId, provider })
      if (citations.hasAny()) emit({ type: "sources", sources: citations.getAll() })
    },
    onThinkingDone: (durationMs) => emit({ type: "thinking_done", durationMs }),
    onToolSettled: (part) =>
      emit({
        type: "tool_end",
        callId: part.callId,
        status: part.status as "done" | "error",
        output: part.output || "",
        diff: part.diff,
        durationMs: part.durationMs ?? 0,
      }),
  })

  let turnStartMs = Date.now(),
    streamedThinkingInTurn = false
  let totalInputTokens = 0,
    totalOutputTokens = 0,
    totalCacheReadTokens = 0,
    totalCacheWriteTokens = 0,
    lastTurnContextTokens = 0

  const appendThinking = (delta: string) => {
    if (!delta) return
    if (!acc.isThinkingOpen) acc.markThinkingStart(streamedThinkingInTurn ? Date.now() : turnStartMs)
    streamedThinkingInTurn = true
    acc.appendThinking(delta)
    emit({ type: "thinking_delta", delta })
  }
  const finalizeThinking = (fallbackContent?: string) => {
    if (!streamedThinkingInTurn && fallbackContent?.trim()) appendThinking(fallbackContent)
    acc.finalizeThinking()
  }
  const appendText = (delta: string) => {
    if (!delta) return
    acc.appendText(delta)
    emit({ type: "text_delta", delta })
  }
  const emitSplit = (split: { text: string; thinking: string }) => {
    if (split.thinking) appendThinking(split.thinking)
    if (split.text) {
      if (acc.isThinkingOpen) finalizeThinking()
      appendText(split.text)
    }
  }
  const finalizeAndEmitComplete = (includeSources = true): AgentMessage => {
    runAbort.signal.throwIfAborted()
    acc.ensureAssistantMessage()
    const finalMsg = acc.persist({
      sources: includeSources && citations.hasAny() ? citations.getAll() : undefined,
    })!
    emit({ type: "run_complete", message: finalMsg })
    return finalMsg
  }
  const buildUsage = () => ({
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    cacheReadTokens: totalCacheReadTokens,
    cacheWriteTokens: totalCacheWriteTokens,
  })

  try {
    const pdfSources = registerPdfSources(userContent, citations)
    // Deep Research Pipeline (Chat space)
    if (deepResearch && space === "chat") {
      await runDeepResearchFlow({
        runId,
        userContent: pdfSources + expandComposerCitations(userContent),
        model,
        apiKey,
        tavilyKey,
        selectedDocumentBanks,
        attachedFiles,
        citations,
        messageParts: acc.parts,
        appendText,
        emit,
        signal: runAbort.signal,
      })
      return { status: "completed", assistantMessage: finalizeAndEmitComplete(true) }
    }

    // Explicit /compact Epoch Compaction
    if (forceCompact && !ephemeral && builtinSession) {
      const compacted = await runEpochCompaction({
        threadId,
        provider,
        modelId,
        signal: runAbort.signal,
        existingMessages: loadBuiltinTranscriptMessages(
          builtinSession.builtinTranscriptJson,
          priorMessages,
          null
        ),
      })
      runAbort.signal.throwIfAborted()
      appendText(
        compacted
          ? `Compacted conversation history through turn ${compacted.compactedThroughOrdinal} (~${compacted.estimatedTokens} tokens). Future turns start from a fresh cached prefix.`
          : "Conversation is already concise — no compaction needed."
      )
      return { status: "completed", assistantMessage: finalizeAndEmitComplete(false) }
    }

    // Pre-retrieval: RAG & optional Chat web search
    let ragContextBlock = pdfSources
    const ragCtx = formatRagContext(await retrieve(userContent), citations)
    runAbort.signal.throwIfAborted()
    if (ragCtx) ragContextBlock += `### Indexed Document Context (RAG)\n${ragCtx}\n`

    if (webSearch && space === "chat") {
      const { pages, searchResults } = await searchAndScrapePages({
        query: citationsForPreview(userContent),
        targetCount: 5,
        maxAttempts: 5,
        tavilyApiKey: tavilyKey,
        maxCharsPerPage: 3500,
        signal: runAbort.signal,
      })
      const webItems =
        pages.length > 0
          ? pages.map((p) => ({
              url: p.url,
              title: p.title,
              snippet: p.markdown.replace(/\s+/g, " ").slice(0, 180),
              body: p.markdown,
            }))
          : searchResults
              .slice(0, 5)
              .map((r) => ({ url: r.url, title: r.title, snippet: r.snippet, body: r.snippet }))
      if (webItems.length > 0) {
        const blocks = webItems.map((item) => {
          const id = citations.add({ url: item.url, title: item.title, snippet: item.snippet })
          return `[${id}] ${item.title} (${item.url})\n${item.body}`
        })
        ragContextBlock += `\n### Web Search Context\n${blocks.join("\n\n---\n\n")}\n`
      }
    }
    if (citations.hasAny()) emit({ type: "sources", sources: citations.getAll() })

    const tools = assembleBuiltinTools({
      space,
      runId,
      workspacePath,
      tavilyKey,
      selectedBankIds,
      attachedFiles,
      citations,
      onSourcesUpdated: (sources) => emit({ type: "sources", sources }),
      onPlanUpdate: (steps) => {
        acc.upsertPlan(steps)
        emit({ type: "plan_update", steps })
      },
      onAskUser: (requestId, questions) => {
        acc.appendPart({ type: "ask_user", requestId, questions, status: "pending" })
        emit({ type: "ask_user", requestId, questions })
      },
      onAskUserAnswered: (requestId, answers) => {
        const idx = acc.parts.findIndex((p) => p.type === "ask_user" && p.requestId === requestId)
        if (idx >= 0)
          acc.parts[idx] = {
            ...(acc.parts[idx] as Extract<MessagePart, { type: "ask_user" }>),
            answers,
            status: "answered",
          }
        emit({ type: "ask_user_answered", requestId, answers })
      },
      onHtmlRender: (payload) => {
        acc.appendPart({ type: "html_render", ...payload })
        emit({ type: "html_render", ...payload })
      },
    })

    // Append-only wire transcript + pre-turn epoch compaction
    let initialPiMessages = loadBuiltinTranscriptMessages(
      builtinSession?.builtinTranscriptJson ?? null,
      priorMessages,
      !ephemeral ? (getLatestCompaction(threadId, BUILTIN_AGENT_ID)?.summaryText ?? null) : null
    )
    if (
      !ephemeral &&
      builtinSession &&
      shouldCompactTranscript(initialPiMessages, model.contextWindow, EPOCH_COMPACTION_THRESHOLD)
    ) {
      const compacted = await runEpochCompaction({
        threadId,
        provider,
        modelId,
        instructions: compactInstructions,
        existingMessages: initialPiMessages,
        signal: runAbort.signal,
      })
      if (compacted) {
        initialPiMessages = loadBuiltinTranscriptMessages(
          getAgentSession(threadId, BUILTIN_AGENT_ID)?.builtinTranscriptJson ?? null,
          priorMessages,
          compacted.summaryText
        )
      }
    }

    const activeSystemDate =
      (!ephemeral ? getAgentSession(threadId, BUILTIN_AGENT_ID)?.builtinSystemDate : null) || frozenSystemDate
    const systemPrompt = buildBuiltinSystemPrompt({
      space,
      workspacePath: space === "code" ? workspacePath : null,
      systemDate: activeSystemDate,
      enabledToolGroups,
      model: modelId,
      reasoningEffort: effectiveThinkingLevel,
    })

    // Volatile per-turn context at tail of current user message (never in systemPrompt!)
    const dynamicTurnMeta: string[] = []
    if (todayIso !== activeSystemDate) dynamicTurnMeta.push(`Current date: ${todayIso}`)
    if (selectedDocumentBanks.length > 0) {
      dynamicTurnMeta.push(
        `Active Document Banks: ${selectedDocumentBanks.map((b) => `${b.name} (id: ${b.id})`).join(", ")}`
      )
    }
    if (attachedFiles.length > 0)
      dynamicTurnMeta.push(`Attached files: ${attachedFiles.map((f) => f.name).join(", ")}`)
    if (space !== "code") {
      if (!webSearch)
        dynamicTurnMeta.push("Web search is disabled for this turn (do not call web_search or web_fetch).")
      if (selectedBankIds.length === 0 && attachedFiles.length === 0) {
        dynamicTurnMeta.push(
          "No Document Banks or files are attached for this turn (do not call document tools)."
        )
      }
    }

    if (planMode) {
      dynamicTurnMeta.push(
        "Read-only mode is active: do not modify files, run mutating shell commands, or call update_plan."
      )
    }
    const userPrompt = externalPromptText || expandComposerCitations(userContent)
    const turnBlocks = [
      ...(dynamicTurnMeta.length ? [`[Turn Context]\n${dynamicTurnMeta.join("\n")}`] : []),
      ...(ragContextBlock ? [ragContextBlock.trim()] : []),
    ]
    const promptMessage = turnBlocks.length
      ? `${turnBlocks.join("\n\n")}\n---\nUser request:\n${userPrompt}`
      : userPrompt

    const thinkSplitter = new ThinkTagSplitter()
    let turnCount = 0,
      continuationRetries = 0,
      wrapUpRequested = false
    let pendingContinuationPrompt: string | null = null

    const agent = new Agent({
      sessionId: threadId,
      cacheRetention,
      streamFn: piStreamFn,
      getApiKey: () => apiKey,
      toolExecution: "sequential",
      steeringMode: "all",
      transformContext: async (messages) => compactTranscriptForContextWindow(messages, model.contextWindow),
      initialState: {
        systemPrompt,
        model,
        thinkingLevel: effectiveThinkingLevel,
        tools,
        messages: initialPiMessages,
      },
      afterToolCall: createAfterToolCallCap(),
      beforeToolCall: createBeforeToolCallGate({
        threadId,
        runId,
        space,
        planMode,
        webSearch,
        selectedBankIds,
        attachedFiles,
        approvalPolicy,
        workspacePath,
        isWrapUpRequested: () => wrapUpRequested,
        finalizeThinking: () => {
          if (acc.isThinkingOpen) finalizeThinking()
        },
        upsertToolPart: (part) => acc.upsertToolPart(part),
        getToolPart: (callId) => acc.getToolPart(callId),
        emit,
      }),
      finishTurn: (turn) => {
        turnCount += 1
        if (turn.message.stopReason === "aborted" || turn.message.stopReason === "error") return undefined
        if (agent.hasQueuedMessages() || queuedSteers.length > 0) {
          pendingContinuationPrompt = null
          wrapUpRequested = false
          return undefined
        }
        const hasToolCalls = turn.toolResults.length > 0
        const turnVisibleText = extractVisibleAssistantText(turn.message)
        if (turnCount >= MAX_AGENT_TURNS - 1 && hasToolCalls && !wrapUpRequested) {
          wrapUpRequested = true
          pendingContinuationPrompt =
            "You have reached the tool step limit for this turn. Do not call any more tools. Synthesize everything you discovered and write a clear, complete final response to the user now."
          return { action: "continue" }
        }
        if (turnCount >= MAX_AGENT_TURNS) return { action: "end" }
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
        if (!hasToolCalls && !turnVisibleText && continuationRetries < MAX_CONTINUATION_RETRIES) {
          continuationRetries += 1
          pendingContinuationPrompt =
            "You paused without outputting a final answer or calling a tool. Please either call the next needed tool or write your complete final response to the user now."
          return { action: "continue" }
        }
        if (hasToolCalls || turnVisibleText) continuationRetries = 0
        return undefined
      },
      prepareNextTurnWithContext: () => {
        if (agent.hasQueuedMessages() || queuedSteers.length > 0) {
          pendingContinuationPrompt = null
          wrapUpRequested = false
          return undefined
        }
        if (!pendingContinuationPrompt) return undefined
        const promptText = pendingContinuationPrompt
        pendingContinuationPrompt = null
        // Keep `tools` intact on wrap-up turn for prompt-cache hit; tools are blocked in beforeToolCall.
        return { messages: [{ role: "user", content: promptText, timestamp: Date.now() }] }
      },
    })

    activeAgent = agent
    for (const buffered of queuedSteers) agent.steer(buffered.piMessage)
    runAbort.signal.addEventListener("abort", () => agent.abort(), { once: true })

    let editedWorkspaceInTurn = false

    agent.subscribe(async (event) => {
      if (event.type === "turn_start") {
        if (acc.isThinkingOpen) finalizeThinking()
        turnStartMs = Date.now()
        streamedThinkingInTurn = false
        thinkSplitter.reset()
      } else if (event.type === "message_start" && event.message.role === "user") {
        const steerRecord = steerByPiMessage.get(event.message as object)
        if (!steerRecord) return
        steerByPiMessage.delete(event.message as object)
        const qIdx = queuedSteers.findIndex((item) => item.id === steerRecord.id)
        if (qIdx >= 0) queuedSteers.splice(qIdx, 1)

        emitSplit(thinkSplitter.flush())
        acc.finalizeOpenWork("done")
        thinkSplitter.reset()

        let previousAssistantMessage: AgentMessage | undefined
        let discardEmptyAssistantId: string | undefined
        if (acc.messageId) {
          if (acc.hasVisibleOutput) {
            previousAssistantMessage =
              acc.persist({ sources: citations.hasAny() ? citations.getAll() : undefined }) ?? undefined
          } else {
            if (!ephemeral) deleteMessageById(acc.messageId)
            discardEmptyAssistantId = acc.messageId
          }
          acc.resetSegment()
          streamedThinkingInTurn = false
        }

        const deliveredAt = new Date().toISOString()
        const userBase = {
          id: steerRecord.id,
          role: "user" as const,
          content: steerRecord.displayContent,
          parts: [{ type: "text" as const, text: steerRecord.displayContent }],
          runId,
          agentId: BUILTIN_AGENT_ID,
          createdAt: deliveredAt,
        }
        const persistedUserMsg: AgentMessage = !ephemeral
          ? addMessage(threadId, userBase)
          : { ...userBase, threadId }
        turnCount = continuationRetries = 0
        wrapUpRequested = false
        pendingContinuationPrompt = null
        emit({
          type: "steer_delivered",
          steerId: steerRecord.id,
          message: persistedUserMsg,
          previousAssistantMessage,
          discardEmptyAssistantId,
        })

        // Update the shared tool scope only on delivery, so removed steers cannot expose files.
        const added: string[] = []
        for (const file of steerRecord.files) {
          if (!file.id || attachedFiles.some((existing) => existing.id === file.id)) continue
          attachedFiles.push(file)
          added.push(file.name)
        }
        const selected = registerPdfSources(steerRecord.displayContent, citations)
        const chunks = await retrieve(steerRecord.displayContent, userContent)
        runAbort.signal.throwIfAborted()
        const rag = formatRagContext(chunks, citations)
        const files = added.length ? `New attachments available to document tools: ${added.join(", ")}\n` : ""
        if (files || selected || rag) {
          event.message.content = `${files}${selected}${rag}\n---\nUser steering message:\n${event.message.content}`
        }
      } else if (event.type === "message_start" && event.message.role === "assistant") {
        acc.ensureAssistantMessage()
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        emitSplit(thinkSplitter.flush())
        if (acc.isThinkingOpen) finalizeThinking()
        const u = (
          event.message as PiMessage & {
            usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
          }
        ).usage
        if (u) {
          const inp = Number(u.input || 0),
            out = Number(u.output || 0),
            cr = Number(u.cacheRead || 0),
            cw = Number(u.cacheWrite || 0)
          totalInputTokens += inp
          totalOutputTokens += out
          totalCacheReadTokens += cr
          totalCacheWriteTokens += cw
          const stepCtx = inp + cr + cw + out
          if (stepCtx > 0) lastTurnContextTokens = stepCtx
        }
      } else if (event.type === "message_update") {
        const ae = event.assistantMessageEvent
        if (ae.type === "thinking_start")
          acc.markThinkingStart(streamedThinkingInTurn ? Date.now() : turnStartMs)
        else if (ae.type === "thinking_delta") appendThinking(ae.delta)
        else if (ae.type === "thinking_end") finalizeThinking(ae.content)
        else if (ae.type === "text_delta") emitSplit(thinkSplitter.push(ae.delta))
      } else if (event.type === "tool_execution_start") {
        if (acc.isThinkingOpen) finalizeThinking()
        const args = (event.args && typeof event.args === "object" ? event.args : {}) as Record<
          string,
          unknown
        >
        const summary = summarizeToolArgs(event.toolName, args)
        const prev = acc.getToolPart(event.toolCallId)
        acc.upsertToolPart({
          type: "tool_call",
          callId: event.toolCallId,
          name: event.toolName,
          args,
          summary,
          diff: prev?.diff,
          status: prev?.status === "denied" || prev?.status === "awaiting_approval" ? prev.status : "running",
          approvalId: prev?.status === "awaiting_approval" ? prev.approvalId : undefined,
        })
        emit({ type: "tool_start", callId: event.toolCallId, name: event.toolName, args, summary })
      } else if (event.type === "tool_execution_update") {
        const partialText = extractToolText(event.partialResult)
        if (!partialText) return
        const prev = acc.getToolPart(event.toolCallId)
        acc.upsertToolPart({
          type: "tool_call",
          callId: event.toolCallId,
          name: prev?.name || event.toolName,
          args: prev?.args || {},
          status: "running",
          output: partialText,
          diff: prev?.diff,
          summary: prev?.summary,
        })
        emit({ type: "tool_update", callId: event.toolCallId, output: partialText })
      } else if (event.type === "tool_execution_end") {
        const existing = acc.getToolPart(event.toolCallId)
        if (existing?.status === "denied") return
        const output = extractToolText(event.result)
        const details = event.result?.details as
          { diff?: string; sources?: Record<string, SourceItem> } | undefined
        const durationMs = Math.round(event.durationMs || 0)
        const status = event.isError ? "error" : "done"
        if (status === "done" && WORKSPACE_EDIT_TOOLS.has(event.toolName)) editedWorkspaceInTurn = true
        const diff = details?.diff ?? existing?.diff
        acc.upsertToolPart({
          type: "tool_call",
          callId: event.toolCallId,
          name: existing?.name || event.toolName,
          args: existing?.args || {},
          status,
          output,
          diff,
          summary: existing?.summary,
          durationMs,
          approvalId: undefined,
        })
        emit({
          type: "tool_end",
          callId: event.toolCallId,
          status,
          output,
          diff,
          durationMs,
          sources: details?.sources,
        })
      }
    })

    runAbort.signal.throwIfAborted()
    await onPromptAccepted?.()
    runAbort.signal.throwIfAborted()
    await agent.prompt(promptMessage)
    await agent.waitForIdle()
    while (agent.hasQueuedMessages() && !runAbort.signal.aborted && !agent.state.errorMessage) {
      await agent.continue()
      await agent.waitForIdle()
    }
    acceptingSteers = false
    emitSplit(thinkSplitter.flush())

    runAbort.signal.throwIfAborted()
    if (agent.state.errorMessage) throw new Error(agent.state.errorMessage)
    acc.finalizeOpenWork("done")

    const totalPromptDenom = totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens
    const cacheHitRatio = totalPromptDenom > 0 ? totalCacheReadTokens / totalPromptDenom : undefined
    const estimatedUsedTokens =
      lastTurnContextTokens > 0
        ? lastTurnContextTokens
        : Math.ceil(agent.state.messages.reduce((s, m) => s + estimateMessageChars(m), 0) / 3.5)
    const contextUsage = { usedTokens: estimatedUsedTokens, maxTokens: model.contextWindow, cacheHitRatio }

    if (!ephemeral) {
      if (space === "code" && workspacePath && (editedWorkspaceInTurn || !thread?.lastEditedBranch)) {
        const branchRes = await runGitCommand(workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"], 2500)
        runAbort.signal.throwIfAborted()
        const branchName = branchRes.ok ? branchRes.stdout.trim() : ""
        if (branchName) updateThread(threadId, { lastEditedBranch: branchName })
      }
      if (builtinSession) {
        updateAgentSession(builtinSession.id, {
          builtinTranscriptJson: JSON.stringify(agent.state.messages.filter((m) => m.role !== "system")),
          contextUsage,
        })
      }
    }

    return {
      status: "completed",
      assistantMessage: finalizeAndEmitComplete(true),
      usage: buildUsage(),
      contextUsage,
    }
  } catch (err) {
    acc.finalizeOpenWork("error")
    const errorMsg = formatCleanError(err instanceof Error ? err.message : String(err))
    if (runAbort.signal.aborted) {
      for (const part of acc.parts) {
        if (part.type === "ask_user" && part.status === "pending") {
          part.status = "answered"
          part.answers = []
        } else if (part.type === "research" && part.phase !== "complete") {
          part.phase = "error"
          part.statusMessage = "Research cancelled"
        }
      }
      const partialMsg = acc.messageId
        ? (acc.persist({ sources: citations.hasAny() ? citations.getAll() : undefined }) ?? undefined)
        : undefined
      if (partialMsg) emit({ type: "run_complete", message: partialMsg })
      return { status: "cancelled", assistantMessage: partialMsg, usage: buildUsage() }
    }
    console.error("[In-Flo Agent Error]", err)
    acc.ensureAssistantMessage()
    acc.persist({
      content: acc.content || `Error: ${errorMsg}`,
      parts: acc.parts.length > 0 ? acc.parts : [{ type: "text", text: `Error: ${errorMsg}` }],
    })
    emit({ type: "run_error", error: errorMsg })
    return { status: "failed", errorMessage: errorMsg, usage: buildUsage() }
  } finally {
    signal.removeEventListener("abort", onParentAbort)
    unregisterRun(runId)
  }
}
