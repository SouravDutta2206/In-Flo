import { setTimeout as delay } from "node:timers/promises"
import { v4 as uuidv4 } from "uuid"
import { Agent } from "@/server/agent/engine"
import type {
  AssistantMessage,
  Message as PiMessage,
  StopReason,
  ToolResultMessage,
  Usage,
} from "@/server/llm/types"
import { estimateContextTokens } from "@/server/llm/context-estimate"
import { isContextOverflow, isRetryableAssistantError, retryDelayMs } from "@/server/llm/error-classification"
import {
  getCurrentSystemMessage,
  getCurrentTools,
  getToolStateChanges,
  toToolDeclaration,
} from "@/server/llm/transcript-utils"
import { citationsForPreview, expandComposerCitations } from "@/shared/chat/composer-citation"
import {
  addMessage,
  buildAttachmentMessageParts,
  chatDocumentMetaToAttachment,
  appendTranscriptEntry,
  getRun,
  getClientSettings,
  listTranscriptEntries,
  recordRequestUsage,
  runInTransaction,
  getDb,
  getOrCreateAgentSession,
  getProviderApiKey,
  getThreadWithMessages,
  listActiveThreadAttachments,
  promoteChatAttachments,
  updateAgentSession,
  updateThread,
  type TranscriptEntryRecord,
} from "@/server/db"
import { BUILTIN_AGENT_ID, type TurnExecutionResult, type TurnStartInput } from "@/server/agent/backend"
import {
  buildBuiltinImageBlocks,
  formatAttachedImagesXml,
  formatImageOmittedPlaceholder,
  omittedToolImage,
  validateBuiltinImageAttachments,
} from "@/server/agent/builtin/builtin-attachments"
import {
  EPOCH_COMPACTION_THRESHOLD,
  compactTranscriptForContextWindow,
  runEpochCompaction,
  runEpochCompactionDetailed,
  shouldCompactTranscript,
} from "@/server/agent/builtin/compaction/compaction"
import {
  projectEphemeralHistory,
  projectTranscriptEntries,
  TEXT_ONLY_PROJECTION,
} from "@/server/agent/builtin/transcript/projection"
import { runDeepResearchFlow } from "@/server/agent/builtin/research/deep-research"
import {
  assembleBuiltinTools,
  createAfterToolCallCap,
  createBeforeToolCallGate,
  summarizeToolArgs,
} from "@/server/agent/builtin/tool-assembly"
import { buildBuiltinSystemPromptSections } from "@/server/agent/builtin/instructions"
import { CitationRegistry } from "@/server/agent/turns/citation-registry"
import { registerRun, unregisterRun } from "@/server/agent/runs/run-state"
import { registerRunSteerHandlers } from "@/server/agent/interactions/run-interactions"
import {
  extractToolText,
  extractVisibleAssistantText,
  formatCleanError,
  ThinkTagSplitter,
} from "@/server/agent/turns/turn-formatting"
import { TurnMessageAccumulator } from "@/server/agent/turns/turn-accumulator"
import { runGitCommand } from "@/server/workspace/git/git-client"
import {
  buildPiModelAsync,
  completeTextWithMetadata,
  createTrackedStream,
  resetProviderSessionResources,
  resolveThinkingLevelForModel,
} from "@/server/llm/adapters/pi-adapter"
import { retrieveDirectAttachmentContext } from "@/server/documents/retrieval/direct-retrieval"
import { formatRagContext, queryDocuments, registerPdfSources } from "@/server/rag/documents"
import { searchAndScrapePages } from "@/server/web/search"
import { resolveAttachmentReadMode } from "@/shared/documents/attachment-mode"
import { isImageAttachment } from "@/shared/documents/chat-attachment-policy"
import type { CacheRetention, ApprovalPolicy } from "@/shared/contracts/agents/configuration"
import type { AgentMessage, MessagePart, SourceItem } from "@/shared/contracts/chat/messages"
import type { RunEvent } from "@/shared/contracts/runs/events"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { AttachmentReadMode, ToolGroup } from "@/shared/contracts/settings"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

function formatAttachedDocumentTag(doc: UploadedFileContext): string {
  const pages = doc.pageCount ?? 0
  const outlinePreview = (doc.outline ?? [])
    .slice(0, 8)
    .map((entry) => entry.title.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" | ")
  const escapedName = doc.name.replace(/"/g, "&quot;")
  const attrs = `id="${doc.id}" name="${escapedName}" pages="${pages}" tokens="~${doc.tokens}"`
  return outlinePreview
    ? `<attached_document ${attrs}>\n  Outline: ${outlinePreview}\n</attached_document>`
    : `<attached_document ${attrs} />`
}

const TOOLS_ATTACHMENT_GUIDANCE =
  "For short documents (<=8 pages) or summaries, read pages sequentially with read_document. For targeted questions on larger documents, use grep_document (try OR/synonym patterns) or get_document_outline, then read_document. Always cite pages using [N]."

export interface RunAgentParams {
  threadId: string
  runId?: string
  runOrdinal?: number
  userMessageId?: string
  assistantMessageId?: string
  handoffDivider?: TurnStartInput["handoffDivider"]
  promptText?: string
  inlineContextLength?: number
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
  attachmentReadMode?: AttachmentReadMode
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

  const currentTurnImages = attachedFiles.filter(isImageAttachment)
  let builtImages: ReturnType<typeof buildBuiltinImageBlocks>
  try {
    await validateBuiltinImageAttachments({
      provider,
      modelId,
      space,
      deepResearch: !forceCompact && deepResearch,
      images: currentTurnImages,
    })
    builtImages = buildBuiltinImageBlocks(currentTurnImages)
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Failed to load image attachments."
    emit({ type: "run_error", error: errorMessage })
    return { status: "failed", errorMessage, refusedBeforePrompt: true }
  }
  if (signal.aborted) return { status: "cancelled", refusedBeforePrompt: true }
  const {
    imageBlocks: currentTurnImageBlocks,
    imageRefs: currentTurnImageRefs,
    totalBytes: currentTurnImageBytes,
  } = builtImages

  // Promote directly-passed attachments if runAgentTurn was invoked outside RunManager.
  if (!ephemeral && !precreatedUserMsgId && attachedFiles.length > 0) {
    const promoted = promoteChatAttachments({
      threadId,
      fileIds: attachedFiles.map((f) => f.id),
    })
    if (promoted.length > 0) {
      const byId = new Map(promoted.map((rec) => [rec.id, chatDocumentMetaToAttachment(rec)]))
      for (let i = 0; i < attachedFiles.length; i++) {
        const updated = byId.get(attachedFiles[i]!.id)
        if (updated) attachedFiles[i] = updated
      }
    }
  }

  const documentFiles = attachedFiles.filter((file) => !isImageAttachment(file))
  const getActiveDocs = (): UploadedFileContext[] => {
    if (ephemeral) return documentFiles
    const activeFromDb = listActiveThreadAttachments(threadId)
      .map(chatDocumentMetaToAttachment)
      .filter((file) => !isImageAttachment(file))
    if (activeFromDb.length > 0) return activeFromDb
    return documentFiles.filter((f) => f.storageExt === undefined)
  }

  const setting = params.attachmentReadMode ?? getClientSettings().attachmentReadMode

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
  const providerSessionId = ephemeral ? `ephemeral:${runId}` : threadId
  const ledgerRunId = builtinSession && precreatedRunId && getRun(precreatedRunId) ? precreatedRunId : null
  type EntryInput = Parameters<typeof appendTranscriptEntry>[0]
  type TurnEntry = {
    [K in EntryInput["entryType"]]: Omit<
      Extract<EntryInput, { entryType: K }>,
      "threadId" | "sessionId" | "runId" | "runOrdinal"
    >
  }[EntryInput["entryType"]]
  const appendEntry = (entry: TurnEntry) =>
    builtinSession
      ? appendTranscriptEntry({ ...entry, threadId, sessionId: builtinSession.id, runId, runOrdinal })
      : undefined
  let initialUserEntry: TranscriptEntryRecord | undefined

  const clearedOrdinal = thread?.contextClearedAfterOrdinal || 0
  const priorMessages = (ephemeral ? ephemeralHistory || [] : thread?.messages || []).filter(
    (m) =>
      !m.runFailedBeforeOutput &&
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
    selectedBankIds.length > 0
      ? queryDocuments({
          query,
          previous: context,
          priorFileIds,
          bankIds: selectedBankIds,
          fileIds: [],
          tokenBudget: Math.min(2500, Math.floor((model.contextWindow || 32768) / 5)),
        })
      : Promise.resolve([])

  const assistantMsgId = precreatedAssistantMsgId || uuidv4()
  let userMsgId = precreatedUserMsgId
  if (!ephemeral && !userMsgId) {
    userMsgId = addMessage(threadId, {
      role: "user",
      content: userContent,
      parts: [{ type: "text", text: userContent }, ...buildAttachmentMessageParts(attachedFiles)],
      runId,
      agentId: BUILTIN_AGENT_ID,
    }).id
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
    draftId?: string | null
    files: UploadedFileContext[]
  }
  const queuedSteers: QueuedSteerRecord[] = []
  let activeRequestImageCount = currentTurnImageBlocks.length
  let activeRequestImageBytes = currentTurnImageBytes
  const pendingImageBudget = (incoming: UploadedFileContext[] = []) => {
    const images = queuedSteers.flatMap((item) => item.files.filter(isImageAttachment)).concat(incoming)
    return {
      count: images.length,
      bytes: images.reduce((sum, image) => sum + (image.sizeBytes ?? 0), 0),
    }
  }
  const steerByPiMessage = new WeakMap<object, QueuedSteerRecord>()
  let activeAgent: Agent | null = null
  let acceptingSteers = isSteerableRun

  if (isSteerableRun) {
    registerRunSteerHandlers(runId, {
      steer: async (input) => {
        if (!acceptingSteers || runAbort.signal.aborted)
          throw new Error("Run is no longer accepting steer messages")
        const steerImages = (input.files ?? []).filter(isImageAttachment)
        if (steerImages.length > 0) {
          await validateBuiltinImageAttachments({
            provider,
            modelId,
            space,
            deepResearch: false,
            images: steerImages,
          })
          if (!acceptingSteers || runAbort.signal.aborted)
            throw new Error("Run is no longer accepting steer messages")
          const pending = pendingImageBudget()
          buildBuiltinImageBlocks(steerImages, {
            existingCount: activeRequestImageCount + pending.count,
            existingBytes: activeRequestImageBytes + pending.bytes,
          })
        }
        const displayContent = input.content.trim()
        // Enqueue synchronously. The agent awaits retrieval when it consumes this message.
        const steerId = input.steerId?.trim() || uuidv4()
        const createdAt = new Date().toISOString()
        const piMessage: PiMessage = {
          role: "user",
          content: expandComposerCitations(displayContent),
          timestamp: Date.now(),
        }
        const record: QueuedSteerRecord = {
          id: steerId,
          displayContent,
          piMessage,
          draftId: input.draftId,
          files: input.files ?? [],
        }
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
      getPendingFileIds: () => queuedSteers.flatMap((item) => item.files.map((f) => f.id)),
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

  let anySegmentProducedOutput = false
  let completedToolStep = false
  const nonVisibleEntries: TranscriptEntryRecord[] = []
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

  const recordUsage = (
    purpose: "main" | "research" | "retrieval",
    response: { usage?: Usage; stopReason: StopReason; model: string; provider: string; prefixHash?: string }
  ) => {
    const usage = response.usage
    const inputTokens = usage?.input ?? 0
    const outputTokens = usage?.output ?? 0
    const cacheReadTokens = usage?.cacheRead ?? 0
    const cacheWriteTokens = usage?.cacheWrite ?? 0
    if (purpose !== "retrieval") {
      totalInputTokens += inputTokens
      totalOutputTokens += outputTokens
      totalCacheReadTokens += cacheReadTokens
      totalCacheWriteTokens += cacheWriteTokens
    }
    const stepContext = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    if (stepContext > 0 && purpose === "main") lastTurnContextTokens = stepContext
    if (builtinSession) {
      recordRequestUsage({
        threadId,
        sessionId: builtinSession.id,
        runId: ledgerRunId,
        runOrdinal,
        purpose,
        provider: response.provider || provider,
        prefixHash: response.prefixHash,
        requestedModel: modelId,
        servedModel: response.model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        costUsd: usage?.cost?.total ?? 0,
        // A total bill alone cannot distinguish prompt, cached reads and output.
        cacheMissRateUsd:
          usage && inputTokens + cacheWriteTokens > 0
            ? Math.max(
                0,
                (usage.cost.input + usage.cost.cacheWrite) / (inputTokens + cacheWriteTokens) -
                  (cacheReadTokens > 0
                    ? usage.cost.cacheRead / cacheReadTokens
                    : model.cost.cacheRead / 1_000_000)
              )
            : undefined,
        stopReason: response.stopReason,
      })
    }
  }

  const completeRetrievalPicker: NonNullable<
    Parameters<typeof retrieveDirectAttachmentContext>[0]["completePickerFn"]
  > = async (options) => {
    const response = await completeTextWithMetadata({
      ...options,
      model,
      apiKey,
      thinkingLevel: "off",
      maxTokens: 32,
      temperature: 0,
    })
    recordUsage("retrieval", response)
    if (response.stopReason === "error" || response.stopReason === "aborted")
      throw new Error(response.errorMessage || "Document page selection failed")
    return response.text
  }

  let currentStepVisibleText = ""
  let failedWithOutput = false
  let trackMainOutput = false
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
    if (trackMainOutput) currentStepVisibleText += delta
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

  const persistPartialAssistant = (text: string, partial?: AssistantMessage) => {
    const stopReason = partial?.stopReason === "aborted" ? "aborted" : "error"
    const message: AssistantMessage = {
      api: model.api,
      provider,
      model: modelId,
      timestamp: Date.now(),
      ...partial,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason,
      errorMessage:
        partial?.errorMessage ||
        (stopReason === "aborted" ? "Request aborted" : "Interrupted before completion"),
    }
    appendEntry({ entryType: "assistant_message", messageId: acc.messageId, content: { message } })
    anySegmentProducedOutput = true
  }
  const loadProjection = (imageBudget: typeof TEXT_ONLY_PROJECTION) =>
    builtinSession
      ? projectTranscriptEntries(listTranscriptEntries(threadId, builtinSession.id), {
          ...imageBudget,
          contextClearedAfterOrdinal: clearedOrdinal,
        })
      : projectEphemeralHistory(ephemeralHistory ?? [], imageBudget)
  const buildSections = (systemDate: string) =>
    buildBuiltinSystemPromptSections({
      space,
      workspacePath: space === "code" ? workspacePath : null,
      systemDate,
      enabledToolGroups,
      model: modelId,
      reasoningEffort: effectiveThinkingLevel,
      modelSupportsImages: Boolean(model.input?.includes("image")),
    })
  const syncSystem = (
    projected: ReturnType<typeof loadProjection>,
    tools: Parameters<typeof toToolDeclaration>[0][],
    sections: Record<string, string>
  ) => {
    if (!builtinSession) return false
    const declaredTools = tools.map(toToolDeclaration)
    if (!projected.systemDate) {
      appendEntry({
        entryType: "system_baseline",
        content: { content: "", sections, toolsAdded: declaredTools, systemDate: todayIso },
      })
      return true
    }
    const previous = getCurrentSystemMessage(projected.canonicalMessages)?.sections ?? {}
    const patch: Record<string, string | null> = {}
    for (const key of new Set([...Object.keys(sections), ...Object.keys(previous)])) {
      if (previous[key] !== sections[key]) patch[key] = sections[key] ?? null
    }
    const toolChanges = getToolStateChanges(getCurrentTools(projected.canonicalMessages), declaredTools)
    const hasSections = Object.keys(patch).length > 0
    const hasTools = toolChanges.toolsAdded.length > 0 || toolChanges.toolsRemoved.length > 0
    if (!hasSections && !hasTools) return false
    appendEntry({
      entryType: "system_patch",
      content: {
        ...(hasSections ? { sections: patch } : {}),
        ...(toolChanges.toolsAdded.length > 0 ? { toolsAdded: toolChanges.toolsAdded } : {}),
        ...(toolChanges.toolsRemoved.length > 0 ? { toolsRemoved: toolChanges.toolsRemoved } : {}),
      },
    })
    return true
  }
  try {
    const userPrompt = externalPromptText || expandComposerCitations(userContent)
    const handoffContext = userPrompt.slice(0, params.inlineContextLength ?? 0) || undefined
    const userText = userPrompt.slice(params.inlineContextLength ?? 0)
    const pdfSources = registerPdfSources(userContent, citations)
    // Deep Research Pipeline (Chat space)
    if (!forceCompact && deepResearch && space === "chat") {
      const research = await runDeepResearchFlow({
        runId,
        userContent: pdfSources + userPrompt,
        model,
        apiKey,
        tavilyKey,
        selectedDocumentBanks,
        attachedFiles: getActiveDocs(),
        getAttachedFiles: getActiveDocs,
        citations,
        messageParts: acc.parts,
        onRequest: (response) => recordUsage("research", response),
        appendText,
        emit,
        signal: runAbort.signal,
      })
      runAbort.signal.throwIfAborted()
      const researchPrompt = userText
      if (builtinSession)
        runInTransaction(getDb(), () => {
          const projected = loadProjection(TEXT_ONLY_PROJECTION)
          syncSystem(projected, [], buildSections(projected.systemDate ?? todayIso))
          appendEntry({
            entryType: "user_input",
            messageId: userMsgId,
            content: {
              userText: researchPrompt,
              handoffContext,
              renderedText: pdfSources + userPrompt,
              retrievedEvidence: pdfSources.trim() || undefined,
            },
          })
          appendEntry({
            entryType: "research_result",
            messageId: assistantMsgId,
            content: {
              query: researchPrompt,
              reportText: research.reportText,
              planTitle: research.planTitle,
              clarifications: research.clarifications,
              model: modelId,
              provider,
            },
          })
        })
      const researchContext = loadProjection(TEXT_ONLY_PROJECTION)
      const contextUsage = {
        usedTokens: estimateContextTokens(researchContext.canonicalMessages, {
          minUsageIndex: researchContext.minUsageIndex,
        }).tokens,
        maxTokens: model.contextWindow,
      }
      if (builtinSession) updateAgentSession(builtinSession.id, { contextUsage })
      return {
        status: "completed",
        assistantMessage: finalizeAndEmitComplete(true),
        usage: research.usage,
        contextUsage,
      }
    }

    // Explicit /compact Epoch Compaction
    if (forceCompact && !ephemeral && builtinSession) {
      const outcome = await runEpochCompactionDetailed({
        threadId,
        provider,
        modelId,
        instructions: compactInstructions,
        signal: runAbort.signal,
        runId: ledgerRunId,
        runOrdinal,
      })
      runAbort.signal.throwIfAborted()
      const message =
        outcome.status === "compacted"
          ? `Compacted conversation history through turn ${outcome.compactedThroughOrdinal} (~${outcome.estimatedTokens} tokens). Future turns start from a fresh cached prefix.`
          : outcome.status === "unnecessary"
            ? "Conversation is already concise — no compaction needed."
            : outcome.status === "stale"
              ? "Compaction was skipped because the conversation changed while summarizing. Please try /compact again."
              : `Compaction failed: ${outcome.reason}`
      appendText(message)
      return { status: "completed", assistantMessage: finalizeAndEmitComplete(false) }
    }

    // Pre-retrieval: Document Bank RAG, Direct-mode active attachments & optional Chat web search
    let ragContextBlock = pdfSources
    const ragCtx = formatRagContext(await retrieve(userContent), citations)
    runAbort.signal.throwIfAborted()
    if (ragCtx) ragContextBlock += `### Indexed Document Context (RAG)\n${ragCtx}\n`

    const initialActiveDocs = getActiveDocs()
    const attachmentMode = resolveAttachmentReadMode(setting, provider)
    if (attachmentMode === "direct" && initialActiveDocs.length > 0) {
      const directRes = await retrieveDirectAttachmentContext({
        docs: initialActiveDocs,
        query: userContent,
        previousQuery: previous,
        completePickerFn: completeRetrievalPicker,
        model,
        apiKey,
        citations,
        signal: runAbort.signal,
      })
      runAbort.signal.throwIfAborted()
      if (directRes.text) {
        ragContextBlock += `\n### Attached Document Excerpts\n${directRes.text}\n`
      }
    }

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
      threadId,
      ephemeral,
      ephemeralDraftId: ephemeral ? threadId : undefined,
      modelSupportsImages: Boolean(model.input?.includes("image")),
      space,
      runId,
      workspacePath,
      tavilyKey,
      selectedBankIds,
      getAttachedFiles: getActiveDocs,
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

    const compact = (keepRecentTokens?: number) =>
      runEpochCompaction({
        threadId,
        provider,
        modelId,
        instructions: compactInstructions,
        signal: runAbort.signal,
        runId: ledgerRunId,
        runOrdinal,
        keepRecentTokens,
        preserveEntryId: keepRecentTokens !== undefined ? initialUserEntry?.id : undefined,
      })
    const pending = pendingImageBudget()
    const imageBudget = {
      modelSupportsImages: Boolean(model.input?.includes("image")),
      currentTurnImageCount: currentTurnImageBlocks.length + pending.count,
      currentTurnImageBytes: currentTurnImageBytes + pending.bytes,
    }
    let projected = loadProjection(imageBudget)
    const activeSystemDate = projected.systemDate ?? todayIso
    const sections = buildSections(activeSystemDate)
    const systemPrompt = Object.values(sections).join("\n\n")
    if (syncSystem(projected, tools, sections)) projected = loadProjection(imageBudget)

    // Volatile per-turn context at tail of current user message (never in systemPrompt!)
    const dynamicTurnMeta: string[] = []
    if (todayIso !== activeSystemDate) dynamicTurnMeta.push(`Current date: ${todayIso}`)
    if (selectedDocumentBanks.length > 0) {
      dynamicTurnMeta.push(
        `Active Document Banks: ${selectedDocumentBanks.map((b) => `${b.name} (id: ${b.id})`).join(", ")}`
      )
    }
    if (currentTurnImages.length > 0) dynamicTurnMeta.push(formatAttachedImagesXml(currentTurnImages))
    if (initialActiveDocs.length > 0) {
      if (attachmentMode === "tools") {
        dynamicTurnMeta.push(...initialActiveDocs.map(formatAttachedDocumentTag), TOOLS_ATTACHMENT_GUIDANCE)
      } else {
        dynamicTurnMeta.push(
          `Active attached documents: ${initialActiveDocs.map((f) => `${f.name} (id: ${f.id})`).join(", ")}`
        )
      }
    }
    if (space !== "code") {
      if (!webSearch)
        dynamicTurnMeta.push("Web search is disabled for this turn (do not call web_search or web_fetch).")
      if (selectedBankIds.length === 0 && initialActiveDocs.length === 0) {
        dynamicTurnMeta.push(
          "No Document Banks or documents are attached for this turn (do not call document tools)."
        )
      }
    }

    if (planMode) {
      dynamicTurnMeta.push(
        "Read-only mode is active: do not modify files, run mutating shell commands, or call update_plan."
      )
    }
    const turnBlocks = [
      ...(dynamicTurnMeta.length ? [`[Turn Context]\n${dynamicTurnMeta.join("\n")}`] : []),
      ...(ragContextBlock ? [ragContextBlock.trim()] : []),
    ]
    const promptMessage = turnBlocks.length
      ? `${turnBlocks.join("\n\n")}\n---\nUser request:\n${userPrompt}`
      : userPrompt

    const initialUserPiMessage: PiMessage = {
      role: "user",
      content: currentTurnImageBlocks.length
        ? [{ type: "text", text: promptMessage }, ...currentTurnImageBlocks]
        : promptMessage,
      timestamp: Date.now(),
    }

    if (!ephemeral && builtinSession) {
      const preview = projected.providerMessages.slice()
      const changes = getToolStateChanges(getCurrentTools(preview), tools.map(toToolDeclaration))
      if (!preview.some((m) => m.role === "system"))
        preview.unshift({
          role: "system",
          content: systemPrompt,
          toolsAdded: tools.map(toToolDeclaration),
          timestamp: 0,
        })
      else if (changes.toolsAdded.length || changes.toolsRemoved.length)
        preview.push({ role: "system", content: "", timestamp: Date.now(), ...changes })
      preview.push(initialUserPiMessage)
      if (
        shouldCompactTranscript(
          preview,
          model.contextWindow,
          EPOCH_COMPACTION_THRESHOLD,
          projected.minUsageIndex
        ) &&
        (await compact())
      )
        projected = loadProjection(imageBudget)
    }
    activeRequestImageCount += projected.hydratedImageCount
    activeRequestImageBytes += projected.hydratedImageBytes
    // The current request is now in the transcript and participates in hydration.
    const reloadMessages = () => {
      const pending = pendingImageBudget()
      const reloaded = loadProjection({
        ...imageBudget,
        currentTurnImageCount: pending.count,
        currentTurnImageBytes: pending.bytes,
      })
      activeRequestImageCount = reloaded.hydratedImageCount
      activeRequestImageBytes = reloaded.hydratedImageBytes
      return reloaded.providerMessages
    }
    const thinkSplitter = new ThinkTagSplitter()
    let turnCount = 0,
      continuationRetries = 0,
      wrapUpRequested = false
    let pendingContinuationPrompt: string | null = null

    const tracked = createTrackedStream()
    const agent = new Agent({
      sessionId: providerSessionId,
      cacheRetention,
      streamFn: tracked.streamFn,
      getApiKey: () => apiKey,
      toolExecution: "parallel",
      steeringMode: "all",
      transformContext: async (messages) => compactTranscriptForContextWindow(messages, model.contextWindow),
      initialState: {
        systemPrompt,
        model,
        thinkingLevel: effectiveThinkingLevel,
        tools,
        messages: projected.providerMessages,
      },
      afterToolCall: createAfterToolCallCap(),
      beforeToolCall: createBeforeToolCallGate({
        threadId,
        runId,
        space,
        planMode,
        webSearch,
        selectedBankIds,
        getAttachedFiles: getActiveDocs,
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
        if (!hasToolCalls && turn.message.stopReason === "length") {
          // Near-full-window zero-output length stops need compaction recovery, not continuation.
          if (isContextOverflow(turn.message, model.contextWindow)) return { action: "end" }
          if (continuationRetries < MAX_CONTINUATION_RETRIES) {
            continuationRetries += 1
            pendingContinuationPrompt =
              "Your previous response was cut off by the output length limit before finishing. Continue directly from where you stopped and complete the task."
            return { action: "continue" }
          }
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
      prepareNextTurnWithContext: async (turn) => {
        const context =
          (turn.toolResults.length || pendingContinuationPrompt) &&
          !ephemeral &&
          builtinSession &&
          shouldCompactTranscript(turn.context.messages, model.contextWindow) &&
          (await compact())
            ? { ...turn.context, messages: reloadMessages() }
            : undefined
        if (agent.hasQueuedMessages() || queuedSteers.length > 0) {
          pendingContinuationPrompt = null
          wrapUpRequested = false
          return { context }
        }
        if (!pendingContinuationPrompt) return { context }
        const promptText = pendingContinuationPrompt
        pendingContinuationPrompt = null
        const entry = appendEntry({
          entryType: "synthetic_continuation",
          messageId: acc.messageId,
          content: { text: promptText },
        })
        if (entry) nonVisibleEntries.push(entry)
        // Keep `tools` intact on wrap-up turn for prompt-cache hit; tools are blocked in beforeToolCall.
        return { context, messages: [{ role: "user", content: promptText, timestamp: Date.now() }] }
      },
    })

    activeAgent = agent
    for (const buffered of queuedSteers) agent.steer(buffered.piMessage)
    runAbort.signal.addEventListener("abort", () => agent.abort(), { once: true })

    let editedWorkspaceInTurn = false

    agent.subscribe((event) => {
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

        return (async () => {
          runAbort.signal.throwIfAborted()
          const prevSources = citations.hasAny() ? citations.getAll() : undefined
          const steerDocs = steerRecord.files.filter((file) => !isImageAttachment(file))
          const docsForRetrieval = [
            ...getActiveDocs(),
            ...steerDocs.filter((doc) => !getActiveDocs().some((existing) => existing.id === doc.id)),
          ]
          let chunks: Awaited<ReturnType<typeof retrieve>> = []
          let directRes: { text: string; selectedPages: unknown[] } = { text: "", selectedPages: [] }
          try {
            ;[chunks, directRes] = await Promise.all([
              retrieve(steerRecord.displayContent, userContent),
              attachmentMode === "direct" && docsForRetrieval.length > 0
                ? retrieveDirectAttachmentContext({
                    docs: docsForRetrieval,
                    query: steerRecord.displayContent,
                    previousQuery: userContent,
                    completePickerFn: completeRetrievalPicker,
                    model,
                    apiKey,
                    citations,
                    signal: runAbort.signal,
                  })
                : Promise.resolve({ text: "", selectedPages: [] }),
            ])
          } catch (err) {
            if (runAbort.signal.aborted) throw err
          }
          runAbort.signal.throwIfAborted()

          emitSplit(thinkSplitter.flush())
          acc.finalizeOpenWork("done")
          thinkSplitter.reset()
          anySegmentProducedOutput ||= Boolean(acc.content.trim())
          streamedThinkingInTurn = false

          const selected = registerPdfSources(steerRecord.displayContent, citations)
          const rag = formatRagContext(chunks, citations)
          const directBlock = directRes.text ? `### Attached Document Excerpts\n${directRes.text}\n` : ""

          let promotedSteerFiles = steerRecord.files
          let built: ReturnType<typeof buildBuiltinImageBlocks> = {
            imageBlocks: [],
            imageRefs: [],
            totalBytes: 0,
          }
          let omittedSteerImageNotes: string[] = []
          const addedDocs: UploadedFileContext[] = []
          const deliveredAt = new Date().toISOString()

          let previousAssistantMessage: AgentMessage | undefined
          let discardEmptyAssistantId: string | undefined
          let persistedUserMsg!: AgentMessage
          let steerEntry: TranscriptEntryRecord | undefined

          const commitSteer = () => {
            if (!ephemeral && steerRecord.files.length > 0) {
              const promoted = promoteChatAttachments({
                threadId,
                draftId: steerRecord.draftId,
                fileIds: steerRecord.files.map((f) => f.id),
              })
              if (promoted.length > 0) {
                promotedSteerFiles = promoted.map(chatDocumentMetaToAttachment)
              }
            }
            const promotedSteerDocs = promotedSteerFiles.filter((file) => !isImageAttachment(file))
            const promotedSteerImages = promotedSteerFiles.filter(isImageAttachment)
            if (promotedSteerImages.length > 0) {
              try {
                built = buildBuiltinImageBlocks(promotedSteerImages, {
                  existingCount: activeRequestImageCount,
                  existingBytes: activeRequestImageBytes,
                })
                activeRequestImageCount += built.imageBlocks.length
                activeRequestImageBytes += built.totalBytes
              } catch {
                omittedSteerImageNotes = promotedSteerImages.map((img) =>
                  formatImageOmittedPlaceholder(img, {
                    canViewImage: Boolean(model.input?.includes("image")),
                  })
                )
              }
            }
            for (const file of promotedSteerDocs) {
              if (!file.id) continue
              if (!documentFiles.some((existing) => existing.id === file.id)) {
                documentFiles.push(file)
                addedDocs.push(file)
              }
            }

            const closed = acc.closeSegmentForSteer(prevSources)
            previousAssistantMessage = closed.previousAssistantMessage
            discardEmptyAssistantId = closed.discardEmptyAssistantId

            const userBase = {
              id: steerRecord.id,
              role: "user" as const,
              content: steerRecord.displayContent,
              parts: [
                { type: "text" as const, text: steerRecord.displayContent },
                ...buildAttachmentMessageParts(promotedSteerFiles),
              ],
              runId,
              agentId: BUILTIN_AGENT_ID,
              createdAt: deliveredAt,
            }
            persistedUserMsg = !ephemeral ? addMessage(threadId, userBase) : { ...userBase, threadId }

            const toolDelta =
              attachmentMode === "tools" && addedDocs.length > 0
                ? `${addedDocs.map(formatAttachedDocumentTag).join("\n")}\n${TOOLS_ATTACHMENT_GUIDANCE}\n`
                : ""
            const imageLine = built.imageBlocks.length
              ? formatAttachedImagesXml(promotedSteerImages)
              : omittedSteerImageNotes.join("\n")
            const prefix = [imageLine, toolDelta, selected, rag, directBlock].filter(Boolean).join("\n")
            const finalSteerText = prefix
              ? `${prefix}\n---\nUser steering message:\n${event.message.content}`
              : String(event.message.content)
            if (built.imageBlocks.length) {
              event.message.content = [{ type: "text", text: finalSteerText }, ...built.imageBlocks]
            } else {
              event.message.content = finalSteerText
            }
            steerEntry = appendEntry({
              entryType: "user_input",
              messageId: steerRecord.id,
              content: {
                userText: expandComposerCitations(steerRecord.displayContent),
                isSteer: true,
                retrievedEvidence:
                  [selected, rag, directBlock].filter(Boolean).join("\n").trim() || undefined,
                renderedText: finalSteerText,
                imageRefs: built.imageRefs,
              },
            })
          }

          if (!ephemeral) runInTransaction(getDb(), commitSteer)
          else commitSteer()

          if (steerEntry) nonVisibleEntries.push(steerEntry)
          turnCount = continuationRetries = 0
          wrapUpRequested = false
          pendingContinuationPrompt = null
          if (citations.hasAny()) emit({ type: "sources", sources: citations.getAll() })
          emit({
            type: "steer_delivered",
            steerId: steerRecord.id,
            message: persistedUserMsg,
            previousAssistantMessage,
            discardEmptyAssistantId,
          })
        })()
      } else if (event.type === "message_start" && event.message.role === "assistant") {
        acc.ensureAssistantMessage()
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        emitSplit(thinkSplitter.flush())
        if (acc.isThinkingOpen) finalizeThinking()
        const msg = event.message
        recordUsage("main", {
          ...msg,
          prefixHash: tracked.getPrefixHash(),
          model: msg.responseModel ?? msg.model,
        })
        const visibleText = currentStepVisibleText || extractVisibleAssistantText(msg)
        if (!currentStepVisibleText && visibleText) appendText(visibleText)
        if (msg.stopReason === "stop" || msg.stopReason === "length" || msg.stopReason === "toolUse") {
          const entry = appendEntry({
            entryType: "assistant_message",
            messageId: acc.messageId,
            content: { message: msg },
          })
          if (entry && !visibleText.trim()) nonVisibleEntries.push(entry)
        } else if (msg.stopReason === "error" || msg.stopReason === "aborted") {
          failedWithOutput ||= Boolean(visibleText.trim())
          if (visibleText.trim()) persistPartialAssistant(visibleText, msg)
        }
        currentStepVisibleText = ""
      } else if (event.type === "message_end" && event.message.role === "toolResult") {
        // Persist canonical tool results in original tool-call request order (matches live loop order).
        const sanitized: ToolResultMessage = {
          ...event.message,
          content: (event.message.content ?? []).map((block) =>
            block.type === "image" ? omittedToolImage : block
          ),
        }
        appendEntry({ entryType: "tool_result", messageId: acc.messageId, content: { message: sanitized } })
      } else if (event.type === "message_end" && event.message.role === "system") {
        const { content, sections, toolsAdded, toolsRemoved } = event.message
        appendEntry({
          entryType: "system_patch",
          content: {
            content: typeof content === "string" ? content : content.map((block) => block.text).join("\n"),
            sections,
            toolsAdded,
            toolsRemoved,
          },
        })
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
        completedToolStep = true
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
    initialUserEntry = appendEntry({
      entryType: "user_input",
      messageId: userMsgId,
      content: {
        userText,
        handoffContext,
        turnMeta: dynamicTurnMeta,
        retrievedEvidence: ragContextBlock.trim() || undefined,
        imageRefs: currentTurnImageRefs,
        renderedText: promptMessage,
      },
    })
    trackMainOutput = true
    let transientRetries = 0
    let overflowRetried = false
    let firstAttempt = true
    do {
      try {
        if (firstAttempt) await agent.prompt(initialUserPiMessage)
        else await agent.continue()
        await agent.waitForIdle()
        const terminal = agent.state.messages.at(-1)
        if (
          terminal?.role === "assistant" &&
          (terminal.stopReason === "error" || terminal.stopReason === "aborted")
        ) {
          throw Object.assign(
            new Error(
              terminal.errorMessage ||
                agent.state.errorMessage ||
                (terminal.stopReason === "aborted" ? "Request aborted" : "Model request failed")
            ),
            { stopReason: terminal.stopReason, usage: terminal.usage }
          )
        }
        if (agent.state.errorMessage) throw new Error(agent.state.errorMessage)
        if (terminal?.role === "assistant" && isContextOverflow(terminal, model.contextWindow)) {
          const terminalText = extractVisibleAssistantText(terminal)
          if (
            terminal.stopReason === "length" &&
            !terminalText.trim() &&
            !overflowRetried &&
            !ephemeral &&
            builtinSession &&
            !failedWithOutput
          ) {
            overflowRetried = true
            const committed = await compact(Math.max(2000, Math.floor(model.contextWindow * 0.15)))
            if (committed) {
              runAbort.signal.throwIfAborted()
              const nextMessages = reloadMessages()
              if (nextMessages.at(-1)?.role !== "assistant") {
                agent.replaceMessages(nextMessages)
                firstAttempt = false
                continue
              }
            }
          } else if (!ephemeral && builtinSession && !overflowRetried) {
            // Silent overflow on a completed response: compact for subsequent turns without replaying it.
            overflowRetried = true
            await compact().catch(() => null)
          }
        }
      } catch (error) {
        runAbort.signal.throwIfAborted()
        const last = agent.state.messages.at(-1)
        if (last?.role === "assistant" && last.stopReason === "aborted") throw error
        const retryCandidate = last?.role === "assistant" && last.stopReason === "error" ? last : error
        if (isContextOverflow(error, model.contextWindow) || isContextOverflow(last, model.contextWindow)) {
          if (
            overflowRetried ||
            ephemeral ||
            !builtinSession ||
            failedWithOutput ||
            currentStepVisibleText.trim()
          )
            throw error
          overflowRetried = true
          const committed = await compact(Math.max(2000, Math.floor(model.contextWindow * 0.15)))
          if (!committed) throw error
        } else {
          if (
            transientRetries >= 2 ||
            completedToolStep ||
            failedWithOutput ||
            currentStepVisibleText.trim() ||
            (!isRetryableAssistantError(error) && !isRetryableAssistantError(retryCandidate))
          )
            throw error
          await delay(retryDelayMs(transientRetries++, error), undefined, { signal: runAbort.signal })
        }
        runAbort.signal.throwIfAborted()
        const nextMessages = builtinSession
          ? reloadMessages()
          : agent.state.messages.at(-1)?.role === "assistant"
            ? agent.state.messages.slice(0, -1)
            : agent.state.messages
        if (nextMessages.at(-1)?.role === "assistant") throw error
        agent.replaceMessages(nextMessages)
        firstAttempt = false
        continue
      }
      firstAttempt = false
      if (!agent.hasQueuedMessages()) break
    } while (!runAbort.signal.aborted)
    acceptingSteers = false
    emitSplit(thinkSplitter.flush())

    runAbort.signal.throwIfAborted()
    if (agent.state.errorMessage) throw new Error(agent.state.errorMessage)
    acc.finalizeOpenWork("done")

    const totalPromptDenom = totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens
    const cacheHitRatio = totalPromptDenom > 0 ? totalCacheReadTokens / totalPromptDenom : undefined
    const estimatedUsedTokens =
      lastTurnContextTokens > 0 ? lastTurnContextTokens : estimateContextTokens(agent.state.messages).tokens
    const contextUsage = { usedTokens: estimatedUsedTokens, maxTokens: model.contextWindow, cacheHitRatio }

    if (!ephemeral) {
      if (space === "code" && workspacePath && (editedWorkspaceInTurn || !thread?.lastEditedBranch)) {
        const branchRes = await runGitCommand(workspacePath, ["rev-parse", "--abbrev-ref", "HEAD"], 2500)
        runAbort.signal.throwIfAborted()
        const branchName = branchRes.ok ? branchRes.stdout.trim() : ""
        if (branchName) updateThread(threadId, { lastEditedBranch: branchName })
      }
      if (builtinSession) {
        updateAgentSession(builtinSession.id, { contextUsage })
      }
    }

    return {
      status: "completed",
      assistantMessage: finalizeAndEmitComplete(true),
      usage: buildUsage(),
      contextUsage,
    }
  } catch (err) {
    const unfinishedText = currentStepVisibleText
    if (unfinishedText.trim()) persistPartialAssistant(unfinishedText)
    const hasAssistantOutput = anySegmentProducedOutput || completedToolStep || Boolean(acc.content.trim())
    if (!hasAssistantOutput && initialUserEntry) {
      for (const entry of [initialUserEntry, ...nonVisibleEntries]) {
        appendEntry({
          entryType: "context_edit",
          messageId: entry.messageId,
          content: { action: "omit", targetEntryId: entry.id },
        })
      }
    }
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
      return {
        status: "cancelled",
        assistantMessage: partialMsg,
        promptDropped: !hasAssistantOutput,
        usage: buildUsage(),
      }
    }
    console.error("[In-Flo Agent Error]", err)
    acc.ensureAssistantMessage()
    acc.persist({
      content: acc.content || `Error: ${errorMsg}`,
      parts:
        hasAssistantOutput && acc.parts.length > 0
          ? acc.parts
          : [{ type: "text", text: `Error: ${errorMsg}` }],
    })
    emit({ type: "run_error", error: errorMsg })
    return {
      status: "failed",
      errorMessage: errorMsg,
      ...(!hasAssistantOutput ? { promptDropped: true } : {}),
      usage: buildUsage(),
    }
  } finally {
    signal.removeEventListener("abort", onParentAbort)
    unregisterRun(runId)
    if (ephemeral) resetProviderSessionResources(providerSessionId)
  }
}
