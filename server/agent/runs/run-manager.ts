import { resetProviderSessionResources } from "@/server/llm/adapters/pi-adapter"
import fs from "node:fs"
import { v4 as uuidv4 } from "uuid"
import {
  addMessage,
  bindDraftAttachmentsToThread,
  buildAttachmentMessageParts,
  chatDocumentMetaToAttachment,
  countQueuedMessages,
  createRun,
  deleteMessageById,
  enqueueMessage,
  getAgentSession,
  getClientSettings,
  getCurrentActiveMaxOrdinal,
  getDb,
  getDocumentBank,
  getExternalAgent,
  getNextRunOrdinal,
  getOrCreateAgentSession,
  getThreadById,
  isThreadQueueHeld,
  listAgentSessionsForThread,
  markQueuedMessageDispatched,
  popNextQueuedMessage,
  promoteChatAttachments,
  releaseAllThreadAttachments,
  requeueDispatchingMessage,
  resetAgentSessionsForThread,
  resolveThreadAttachments,
  runInTransaction,
  setThreadQueueHeld,
  supersedePendingHandoffs,
  updateAgentSession,
  updateMessage,
  updateRun,
  updateThread,
} from "@/server/db"
import {
  BUILTIN_AGENT_ID,
  resolveBackendForAgent,
  type TurnExecutionResult,
  type TurnStartInput,
} from "@/server/agent/backend"
import { RunEventBus, type BufferedRunEvent, type LiveRun } from "@/server/agent/runs/run-event-bus"
import { cancelRun as cancelRuntimeRun, unregisterRun } from "@/server/agent/runs/run-state"
import { steerRun } from "@/server/agent/interactions/run-interactions"
import {
  isBuiltinAttachmentValidationError,
  validateBuiltinImageAttachments,
} from "@/server/agent/builtin/builtin-attachments"
import { isImageAttachment } from "@/shared/documents/chat-attachment-policy"
import { resolveBuiltinSlashCommand } from "@/server/agent/builtin/slash-commands"
import { getAcpSessionPool } from "@/server/agent/acp/sessions/session-pool"
import { expandComposerCitations } from "@/shared/chat/composer-citation"
import {
  advertisesGoal,
  isAcpMaintenanceCommand,
  parseGoalSlashCommand,
  parseSlashCommand,
  type GoalCommand,
} from "@/shared/chat/slash-commands"
import { KeyedMutex } from "@/server/infrastructure/async-lock"
import type { RunStatus, ThreadRunStatusSummary } from "@/shared/contracts/runs/status"
import {
  type DispatchTurnParams,
  type DispatchTurnResult,
  type HandoffPrepareResult,
  type RunManagerHandoffHooks,
  type CapturedBeforeTurnCheckpoint,
  type RunManagerCheckpointHooks,
  type RunManagerAuthHooks,
} from "@/server/agent/runs/run-contracts"

export type { LiveRun }

type CompactCommandResult =
  | { status: "compacted"; summaryText: string; compactedThroughOrdinal: number; estimatedTokens: number }
  | { status: "unnecessary" }
  | { status: "stale" }
  | { status: "failed"; reason: string }
  | { summaryText: string; compactedThroughOrdinal: number; estimatedTokens: number }
  | null

type CompactCommandHook = (opts: {
  threadId: string
  provider: string
  modelId: string
  instructions?: string
}) => Promise<CompactCommandResult>

class RunManager {
  private readonly eventBus = new RunEventBus()
  private readonly threadMutex = new KeyedMutex()
  private readonly workspaceGitMutex = new KeyedMutex()

  private handoffHooks: RunManagerHandoffHooks | null = null
  private checkpointHooks: RunManagerCheckpointHooks | null = null
  private authHooks: RunManagerAuthHooks | null = null
  private compactCommandHook: CompactCommandHook | null = null
  private shutdownHooks: Array<() => Promise<void> | void> = []

  registerHandoffHooks(hooks: RunManagerHandoffHooks): void {
    this.handoffHooks = hooks
  }
  registerCheckpointHooks(hooks: RunManagerCheckpointHooks): void {
    this.checkpointHooks = hooks
  }
  registerAuthHooks(hooks: RunManagerAuthHooks): void {
    this.authHooks = hooks
  }
  registerCompactCommandHook(fn: CompactCommandHook): void {
    this.compactCommandHook = fn
  }
  registerShutdownHook(fn: () => Promise<void> | void): void {
    if (!this.shutdownHooks.includes(fn)) this.shutdownHooks.push(fn)
  }

  withThreadLock<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    return this.threadMutex.run(threadId, task)
  }
  withWorkspaceGitLock<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
    return this.workspaceGitMutex.run(process.platform === "win32" ? repoKey.toLowerCase() : repoKey, task)
  }

  hasActiveRun(threadId: string) {
    return this.eventBus.hasActiveRun(threadId)
  }
  getActiveRunForThread(threadId: string) {
    return this.eventBus.getActiveRunForThread(threadId)
  }
  getLiveRun(threadId: string, runId?: string | null) {
    return this.eventBus.getLiveRun(threadId, runId)
  }
  getLiveRunById(runId: string) {
    return this.eventBus.getLiveRunById(runId)
  }
  getGlobalStatusSnapshot() {
    return this.eventBus.getGlobalStatusSnapshot()
  }
  subscribeGlobalStatus(listener: (summary: ThreadRunStatusSummary) => void) {
    return this.eventBus.subscribeGlobalStatus(listener)
  }
  broadcastThreadStatus(threadId: string) {
    this.eventBus.broadcastThreadStatus(threadId)
  }
  notifyWaitingForUser(runId: string, waiting: boolean) {
    this.eventBus.notifyWaitingForUser(runId, waiting)
  }
  notifyQueueChanged(threadId: string) {
    this.eventBus.notifyQueueChanged(threadId)
  }
  subscribeRunEvents(liveRun: LiveRun, afterSeq: number, listener: (entry: BufferedRunEvent) => void) {
    return this.eventBus.subscribeRunEvents(liveRun, afterSeq, listener)
  }

  private enqueueAndNotify(
    params: DispatchTurnParams,
    targetAgentId: string,
    trimmedContent: string
  ): Extract<DispatchTurnResult, { status: "queued" }> {
    const queuedTurn = runInTransaction(getDb(), () => {
      if (params.draftId && params.attachedFiles.length) {
        bindDraftAttachmentsToThread({
          threadId: params.threadId,
          draftId: params.draftId,
          fileIds: params.attachedFiles.map((file) => file.id),
        })
      }
      return enqueueMessage({
        threadId: params.threadId,
        content: trimmedContent,
        files: params.attachedFiles,
        deepResearch: params.deepResearch,
        webSearch: params.webSearch,
        targetAgentId,
        targetProvider: params.provider,
        targetModel: params.modelId,
        configOverrides: params.configOverrides,
        submissionOptions: {
          approvalPolicy: params.approvalPolicy,
          thinkingLevel: params.thinkingLevel,
          cacheRetention: params.cacheRetention,
          enabledToolGroups: params.enabledToolGroups,
          selectedDocumentBanks: params.selectedDocumentBanks,
          attachmentReadMode: params.attachmentReadMode ?? getClientSettings().attachmentReadMode,
        },
      })
    })
    this.notifyQueueChanged(params.threadId)
    return { status: "queued", queuedTurn, queuedCount: countQueuedMessages(params.threadId) }
  }

  async dispatchTurn(params: DispatchTurnParams): Promise<DispatchTurnResult> {
    const { threadId, ephemeral = false } = params
    const trimmedContent = params.userContent.trim()
    const targetAgentId =
      params.space === "code" ? params.agentId?.trim() || BUILTIN_AGENT_ID : BUILTIN_AGENT_ID

    // Human-only /logout interception
    if (!ephemeral && params.sentByPerson !== false && targetAgentId !== BUILTIN_AGENT_ID && this.authHooks) {
      const logoutRes = await this.authHooks.tryHandleLogoutCommand(
        targetAgentId,
        trimmedContent,
        params.attachedFiles.length > 0,
        true
      )
      if (logoutRes.handled)
        return { status: "command_handled", command: "/logout", message: logoutRes.message || "Signed out." }
    }

    return this.withThreadLock(threadId, () => this.dispatchLocked(params, targetAgentId, trimmedContent))
  }

  private async dispatchLocked(
    params: DispatchTurnParams,
    targetAgentId: string,
    trimmedContent: string,
    queuedId?: string
  ): Promise<DispatchTurnResult> {
    const { threadId, ephemeral = false } = params
    const parsedSlash = parseSlashCommand(trimmedContent)
    const slashName = parsedSlash?.name
    const hasAttachments = params.attachedFiles.length > 0
    const isSingleWordSlash = Boolean(parsedSlash && !parsedSlash.args)

    if (!ephemeral && !hasAttachments && slashName === "clear" && isSingleWordSlash) {
      if (this.getActiveRunForThread(threadId))
        return this.enqueueAndNotify(params, targetAgentId, trimmedContent)
      await this.handleClearCommand(threadId, queuedId)
      return {
        status: "command_handled",
        command: "/clear",
        message: "Conversation context cleared. Future turns start fresh.",
      }
    }

    const extAgent = targetAgentId !== BUILTIN_AGENT_ID ? getExternalAgent(targetAgentId) : null
    const pooledSession =
      !ephemeral && targetAgentId !== BUILTIN_AGENT_ID
        ? getAcpSessionPool().get(threadId, targetAgentId)
        : null
    const supportsGoal =
      targetAgentId !== BUILTIN_AGENT_ID &&
      advertisesGoal(
        pooledSession?.availableCommands.length
          ? pooledSession.availableCommands
          : extAgent?.advertisedSlashCommands
      )
    const goalCommand =
      !ephemeral && !hasAttachments && targetAgentId !== BUILTIN_AGENT_ID
        ? parseGoalSlashCommand(trimmedContent)
        : null

    const validateExternalTarget = () => {
      if (targetAgentId === BUILTIN_AGENT_ID) return
      if (this.authHooks?.isAgentChangingCredentials(targetAgentId)) {
        throw new Error(
          "This agent is currently updating its sign-in credentials. Please wait a moment and try again."
        )
      }
      if (params.space === "code" && (!params.workspacePath || !fs.existsSync(params.workspacePath))) {
        throw new Error(
          `Workspace folder does not exist: ${params.workspacePath || "(none)"}. Please select a valid project folder.`
        )
      }
      if (!extAgent || !extAgent.enabled) {
        throw new Error(
          `${extAgent?.name || targetAgentId} is disabled. Enable it in Settings → Providers or select another model.`
        )
      }
      if (!resolveBackendForAgent(targetAgentId)) {
        throw new Error(`Agent backend "${targetAgentId}" is not available.`)
      }
    }

    let existingActive = !ephemeral ? this.getActiveRunForThread(threadId) : null
    if (existingActive && goalCommand && goalCommand.action !== "show" && !params.forceQueue) {
      const currentGoal = this.eventBus.getGoal(threadId)
      const canHandleGoal =
        supportsGoal || Boolean(existingActive.supportsGoal && existingActive.agentId === targetAgentId)
      const shouldInterruptForGoal =
        canHandleGoal &&
        (goalCommand.action === "set" ||
          goalCommand.action === "resume" ||
          ((goalCommand.action === "pause" || goalCommand.action === "clear") &&
            (currentGoal?.status === "active" || existingActive.agentId === targetAgentId)))
      if (shouldInterruptForGoal) {
        validateExternalTarget()
        await this.cancelAndAwait(existingActive)
        existingActive = this.getActiveRunForThread(threadId)
      }
    }

    if (existingActive) {
      const activeCaps = await existingActive.backend.getCapabilities()
      const shouldSteer =
        !params.forceQueue &&
        !params.deepResearch &&
        !existingActive.maintenance &&
        targetAgentId === existingActive.agentId &&
        !parsedSlash &&
        activeCaps.supportsMidTurnSteer
      if (shouldSteer) {
        if (existingActive.agentId === BUILTIN_AGENT_ID) {
          const steerImages = params.attachedFiles.filter(isImageAttachment)
          if (steerImages.length > 0) {
            await validateBuiltinImageAttachments({
              provider: existingActive.provider || params.provider || "",
              modelId: existingActive.modelId || params.modelId || "",
              space: existingActive.space || params.space,
              deepResearch: false,
              images: steerImages,
            })
          }
        }
        try {
          const steerRes = await steerRun(existingActive.runId, {
            content: trimmedContent,
            files: params.attachedFiles,
            draftId: params.draftId,
          })
          if (steerRes.status === "queued") {
            return {
              status: "steered" as const,
              runId: existingActive.runId,
              steerId: steerRes.steerId,
              createdAt: steerRes.createdAt,
            }
          }
        } catch (err) {
          if (isBuiltinAttachmentValidationError(err)) throw err
          // A run that stopped accepting steers can still queue the turn.
        }
      }
      if (this.hasActiveRun(threadId)) return this.enqueueAndNotify(params, targetAgentId, trimmedContent)
    }

    const resolvedProvider =
      targetAgentId === BUILTIN_AGENT_ID ? params.provider || "" : extAgent?.kind || "acp"
    const resolvedModel =
      targetAgentId === BUILTIN_AGENT_ID
        ? params.modelId || ""
        : params.modelId || extAgent?.defaultModel || ""

    const forceCompact = targetAgentId === BUILTIN_AGENT_ID && !hasAttachments && slashName === "compact"
    if (targetAgentId === BUILTIN_AGENT_ID) {
      await validateBuiltinImageAttachments({
        provider: resolvedProvider,
        modelId: resolvedModel,
        space: params.space,
        deepResearch: !forceCompact && params.deepResearch,
        images: params.attachedFiles.filter(isImageAttachment),
      })
    }

    // Built-in silent /compact command (runs compaction without inserting messages)
    if (
      !ephemeral &&
      !hasAttachments &&
      targetAgentId === BUILTIN_AGENT_ID &&
      slashName === "compact" &&
      this.compactCommandHook
    ) {
      const outcome = await this.compactCommandHook({
        threadId,
        provider: params.provider || "",
        modelId: params.modelId || "",
        instructions: parsedSlash?.args || undefined,
      })
      if (queuedId) markQueuedMessageDispatched(queuedId)
      const message = !outcome
        ? "Not enough conversation history to compact yet."
        : "status" in outcome
          ? outcome.status === "compacted"
            ? `Compacted conversation through turn ${outcome.compactedThroughOrdinal} (~${outcome.estimatedTokens.toLocaleString("en-US")} tokens).`
            : outcome.status === "unnecessary"
              ? "Not enough conversation history to compact yet."
              : outcome.status === "stale"
                ? "Compaction was skipped because the conversation changed while summarizing. Please try /compact again."
                : `Compaction failed: ${outcome.reason}`
          : `Compacted conversation through turn ${outcome.compactedThroughOrdinal} (~${outcome.estimatedTokens.toLocaleString("en-US")} tokens).`
      return {
        status: "command_handled",
        command: "/compact",
        message,
      }
    }

    // Built-in /context, /usage, /plan, /review resolution
    let promptOverride: string | undefined
    let planMode = false
    if (targetAgentId === BUILTIN_AGENT_ID && parsedSlash) {
      const resolved = await resolveBuiltinSlashCommand({
        parsed: parsedSlash,
        threadId,
        ephemeral,
        space: params.space,
        provider: params.provider || "",
        modelId: params.modelId || "",
        attachedFiles: params.attachedFiles,
        selectedDocumentBanks: params.selectedDocumentBanks,
      })
      if (resolved?.kind === "command_handled") {
        if (queuedId) markQueuedMessageDispatched(queuedId)
        return { status: "command_handled", command: resolved.command, message: resolved.message }
      }
      if (resolved?.kind === "turn_override") {
        promptOverride = resolved.promptText
        planMode = Boolean(resolved.planMode)
      }
    }

    validateExternalTarget()

    const backend = resolveBackendForAgent(targetAgentId)
    if (!backend) throw new Error(`Agent backend "${targetAgentId}" is not available.`)
    const runId = uuidv4()
    const runOrdinal = ephemeral ? 1 : getNextRunOrdinal(threadId)
    const userMessageId = uuidv4()
    const assistantMessageId = uuidv4()

    let resolvedAttachedFiles = params.attachedFiles
    if (!ephemeral)
      runInTransaction(getDb(), () => {
        const promoted = promoteChatAttachments({
          threadId,
          draftId: params.draftId,
          fileIds: params.attachedFiles.map((f) => f.id),
        })
        if (promoted.length > 0) {
          resolvedAttachedFiles = promoted.map(chatDocumentMetaToAttachment)
        }
        const session = getOrCreateAgentSession({
          threadId,
          agentId: targetAgentId,
          driverKind: backend.kind,
          workspacePath: params.workspacePath,
        })
        createRun({
          id: runId,
          threadId,
          ordinal: runOrdinal,
          agentId: targetAgentId,
          provider: resolvedProvider,
          model: resolvedModel,
          status: "starting",
          userMessageId,
          assistantMessageId,
          agentSessionId: session.id,
        })
        addMessage(threadId, {
          id: userMessageId,
          role: "user",
          content: trimmedContent,
          parts: [
            { type: "text", text: trimmedContent },
            ...buildAttachmentMessageParts(resolvedAttachedFiles),
          ],
          runId,
          agentId: targetAgentId,
        })
        addMessage(threadId, {
          id: assistantMessageId,
          role: "assistant",
          content: "",
          parts: [],
          model: resolvedModel || undefined,
          provider: resolvedProvider || undefined,
          runId,
          agentId: targetAgentId,
        })
        updateThread(threadId, { activeAgentId: targetAgentId })
        if (queuedId) markQueuedMessageDispatched(queuedId)
        else setThreadQueueHeld(threadId, false)
      })

    const isMaintenance =
      forceCompact ||
      (targetAgentId !== BUILTIN_AGENT_ID &&
        isAcpMaintenanceCommand(trimmedContent, params.attachedFiles.length))

    let resolveDone!: () => void
    const liveRun: LiveRun = {
      runId,
      threadId,
      agentId: targetAgentId,
      provider: resolvedProvider,
      modelId: resolvedModel,
      space: params.space,
      status: "starting",
      abortController: new AbortController(),
      backend,
      waitingForUser: false,
      startupPhase: null,
      startupAgentName: null,
      events: [],
      nextSeq: 1,
      maintenance: isMaintenance,
      settled: false,
      subscribers: new Set(),
      done: new Promise<void>((r) => {
        resolveDone = r
      }),
    }
    this.eventBus.registerRun(liveRun)

    void this.executeLiveRun({
      liveRun,
      params: {
        ...params,
        attachedFiles: resolvedAttachedFiles,
        userContent: trimmedContent,
        agentId: targetAgentId,
        provider: resolvedProvider,
        modelId: resolvedModel,
      },
      runOrdinal,
      userMessageId,
      assistantMessageId,
      forceCompact,
      compactInstructions: forceCompact ? parsedSlash?.args || undefined : undefined,
      planMode,
      promptOverride,
      goal: goalCommand,
      supportsGoal,
      resolveDone,
    })

    return { status: "started" as const, runId, liveRun }
  }

  private async handleClearCommand(threadId: string, queuedId?: string): Promise<void> {
    const maxOrd = getCurrentActiveMaxOrdinal(threadId)
    for (const s of listAgentSessionsForThread(threadId)) {
      if (s.agentId !== BUILTIN_AGENT_ID) {
        await resolveBackendForAgent(s.agentId)
          ?.closeSession?.(threadId)
          .catch(() => {})
      }
    }
    runInTransaction(getDb(), () => {
      resetAgentSessionsForThread(threadId, { preserveTranscript: true })
      supersedePendingHandoffs(threadId)
      releaseAllThreadAttachments(threadId)
      updateThread(threadId, { contextClearedAfterOrdinal: maxOrd })
      if (queuedId) markQueuedMessageDispatched(queuedId)
    })
    resetProviderSessionResources(threadId)
    this.clearThreadGoal(threadId)
  }

  private async executeLiveRun(opts: {
    liveRun: LiveRun
    params: DispatchTurnParams & { agentId: string; provider: string; modelId: string }
    runOrdinal: number
    userMessageId: string
    assistantMessageId: string
    forceCompact: boolean
    compactInstructions?: string
    planMode?: boolean
    promptOverride?: string
    goal: GoalCommand | null
    supportsGoal: boolean
    resolveDone: () => void
  }): Promise<void> {
    const {
      liveRun,
      params,
      runOrdinal,
      userMessageId,
      assistantMessageId,
      forceCompact,
      compactInstructions,
      planMode,
      promptOverride,
      goal,
      resolveDone,
    } = opts
    const { threadId, ephemeral = false, agentId } = params
    let beforeCheckpoint: CapturedBeforeTurnCheckpoint | null = null
    let preparedHandoff: HandoffPrepareResult | null = null
    let result: TurnExecutionResult | null = null

    const previousGoal = this.eventBus.getGoal(threadId)
    const applyGoalSupport = (supported: boolean) => {
      if (liveRun.supportsGoal === supported) return
      const wasSupported = liveRun.supportsGoal
      liveRun.supportsGoal = supported
      if (!goal || goal.action === "show") return
      if (!supported) {
        if (wasSupported) this.eventBus.setGoal(threadId, previousGoal)
        return
      }
      const objective =
        goal.action === "set"
          ? goal.objective
          : previousGoal?.agentId === agentId
            ? previousGoal.objective
            : undefined
      this.eventBus.setGoal(
        threadId,
        goal.action === "clear"
          ? undefined
          : { agentId, objective, status: goal.action === "pause" ? "paused" : "active" }
      )
    }

    try {
      applyGoalSupport(opts.supportsGoal)
      liveRun.status = "running"
      if (!ephemeral) updateRun(liveRun.runId, { status: "running" })
      this.broadcastThreadStatus(threadId)

      const checkpointPromise: Promise<CapturedBeforeTurnCheckpoint | null> =
        !ephemeral && params.space === "code" && params.workspacePath && this.checkpointHooks
          ? this.checkpointHooks
              .captureBeforeTurn({
                threadId,
                runId: liveRun.runId,
                runOrdinal,
                workspacePath: params.workspacePath,
              })
              .catch((err) => {
                console.warn("[In-Flo RunManager] Pre-turn checkpoint skipped:", err)
                return null
              })
          : Promise.resolve(null)

      const userPrompt = expandComposerCitations(promptOverride ?? params.userContent)
      let promptText = userPrompt
      let inlineContextLength = 0
      if (!ephemeral && this.handoffHooks) {
        preparedHandoff = await this.handoffHooks.prepareForTurn({
          threadId,
          runId: liveRun.runId,
          runOrdinal,
          targetAgentId: agentId,
          targetBackend: liveRun.backend,
          targetModelId: params.modelId,
          userContent: userPrompt,
          attachedFiles: params.attachedFiles,
          workspacePath: params.workspacePath,
        })
        promptText = preparedHandoff.promptText
        inlineContextLength = preparedHandoff.inlineContextLength
      }
      let pendingHandoffDivider = preparedHandoff?.divider ?? null

      const startInput: TurnStartInput = {
        threadId,
        runId: liveRun.runId,
        runOrdinal,
        agentId,
        provider: params.provider,
        modelId: params.modelId,
        thinkingLevel: params.thinkingLevel,
        cacheRetention: params.cacheRetention,
        space: params.space,
        workspacePath: params.workspacePath,
        approvalPolicy: params.approvalPolicy,
        userContent: params.userContent,
        inlineContextLength,
        promptText,
        configOverrides: params.configOverrides,
        handoffDivider: preparedHandoff?.divider,
        buildResumeFallbackPrompt:
          !ephemeral && this.handoffHooks
            ? (newNativeSessionId: string) =>
                this.handoffHooks!.buildResumeFallback({
                  threadId,
                  runId: liveRun.runId,
                  runOrdinal,
                  targetAgentId: agentId,
                  targetModelId: params.modelId,
                  newNativeSessionId,
                  userContent: userPrompt,
                  attachedFiles: params.attachedFiles,
                })
            : undefined,
        userMessageId,
        assistantMessageId,
        builtinOptions: {
          ephemeral,
          ephemeralHistory: params.ephemeralHistory,
          deepResearch: !forceCompact && params.deepResearch,
          webSearch: params.webSearch,
          enabledToolGroups: params.enabledToolGroups,
          selectedDocumentBanks: params.selectedDocumentBanks,
          attachedFiles: params.attachedFiles,
          attachmentReadMode: params.attachmentReadMode,
          forceCompact,
          compactInstructions,
          planMode,
        },
        signal: liveRun.abortController.signal,
        emit: (ev) => {
          if (ev.type === "available_commands_updated" && !liveRun.settled) {
            applyGoalSupport(advertisesGoal(ev.commands))
          }
          this.eventBus.pushEvent(liveRun, ev)
          if (ev.type === "run_started" && pendingHandoffDivider) {
            const divider = pendingHandoffDivider
            pendingHandoffDivider = null
            this.eventBus.pushEvent(liveRun, { type: "handoff_applied", ...divider })
          }
        },
        onPromptAccepted: async (nativeSessionId, extraHandoffId) => {
          beforeCheckpoint = await checkpointPromise
          if (this.handoffHooks) {
            if (preparedHandoff?.handoffId)
              this.handoffHooks.markAccepted(preparedHandoff.handoffId, nativeSessionId)
            if (extraHandoffId) this.handoffHooks.markAccepted(extraHandoffId, nativeSessionId)
          }
        },
        onWaitingForUser: (waiting) => this.notifyWaitingForUser(liveRun.runId, waiting),
      }

      const executeTurn = () => liveRun.backend.startTurn(startInput)
      result =
        agentId !== BUILTIN_AGENT_ID && this.authHooks
          ? await this.authHooks.withAgentAccess(agentId, executeTurn)
          : await executeTurn()

      if (beforeCheckpoint === null) beforeCheckpoint = await checkpointPromise
      if (liveRun.abortController.signal.aborted && result.status === "completed")
        result = { ...result, status: "cancelled" }

      if (this.handoffHooks) {
        for (const hId of [preparedHandoff?.handoffId, result.fallbackHandoffId].filter((id): id is string =>
          Boolean(id)
        )) {
          if (result.refusedBeforePrompt || result.promptDropped) this.handoffHooks.markDropped(hId)
          else if (result.status === "completed") this.handoffHooks.markAccepted(hId, result.nativeSessionId)
        }
      }

      const finalStatus: RunStatus = result.status
      liveRun.status = finalStatus

      if (!ephemeral) {
        const finalResult = result
        const failedBeforeOutput =
          (finalStatus === "failed" && Boolean(finalResult.refusedBeforePrompt)) ||
          Boolean(finalResult.promptDropped)
        runInTransaction(getDb(), () => {
          updateRun(liveRun.runId, {
            status: finalStatus,
            failedBeforeOutput,
            assistantMessageId: finalResult.assistantMessage?.id ?? assistantMessageId,
            inputTokens: finalResult.usage?.inputTokens ?? 0,
            outputTokens: finalResult.usage?.outputTokens ?? 0,
            cacheReadTokens: finalResult.usage?.cacheReadTokens ?? 0,
            cacheWriteTokens: finalResult.usage?.cacheWriteTokens ?? 0,
            errorMessage: finalResult.errorMessage ?? null,
            completedAt: new Date().toISOString(),
          })
          const session = getAgentSession(threadId, agentId)
          if (session) {
            // Built-in persists partial replies and completed tool steps even on failure.
            const retainedPartial =
              agentId === BUILTIN_AGENT_ID &&
              finalStatus === "failed" &&
              !failedBeforeOutput &&
              !preparedHandoff?.handoffId
            const advanceSync = (finalStatus === "completed" || retainedPartial) && !preparedHandoff?.deferred
            updateAgentSession(session.id, {
              nativeSessionId:
                finalResult.nativeSessionId !== undefined
                  ? finalResult.nativeSessionId
                  : session.nativeSessionId,
              status:
                finalStatus === "failed" && agentId !== BUILTIN_AGENT_ID && finalResult.promptDropped
                  ? "broken"
                  : "idle",
              lastSyncedMessageId: advanceSync
                ? (finalResult.assistantMessage?.id ?? assistantMessageId)
                : session.lastSyncedMessageId,
              lastSyncedRunOrdinal: advanceSync ? runOrdinal : session.lastSyncedRunOrdinal,
              contextUsage: finalResult.contextUsage ?? session.contextUsage,
            })
          }
          if (finalStatus !== "completed") setThreadQueueHeld(threadId, true)
          if (
            finalStatus === "cancelled" &&
            finalResult.refusedBeforePrompt &&
            !finalResult.assistantMessage
          ) {
            deleteMessageById(assistantMessageId)
          }
        })
      }

      // Post-turn Git checkpoint BEFORE draining queued messages
      if (
        !ephemeral &&
        beforeCheckpoint &&
        params.space === "code" &&
        params.workspacePath &&
        this.checkpointHooks
      ) {
        try {
          const cp = await this.checkpointHooks.captureAfterTurn({
            ...beforeCheckpoint,
            threadId,
            runId: liveRun.runId,
            runOrdinal,
            workspacePath: params.workspacePath,
          })
          if (cp?.status === "ready")
            this.eventBus.pushEvent(liveRun, { type: "checkpoint_ready", checkpoint: cp })
        } catch (err) {
          console.warn("[In-Flo RunManager] Post-turn checkpoint warning:", err)
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      liveRun.status = liveRun.abortController.signal.aborted ? "cancelled" : "failed"
      if (preparedHandoff?.handoffId && this.handoffHooks)
        this.handoffHooks.markDropped(preparedHandoff.handoffId)
      if (!ephemeral) {
        updateRun(liveRun.runId, {
          status: liveRun.status,
          failedBeforeOutput: liveRun.status === "failed",
          errorMessage: errorMsg,
          completedAt: new Date().toISOString(),
        })
        updateMessage(assistantMessageId, {
          content: `Error: ${errorMsg}`,
          parts: [{ type: "text", text: `Error: ${errorMsg}` }],
        })
        if (liveRun.status === "failed") setThreadQueueHeld(threadId, true)
      }
      this.eventBus.pushEvent(liveRun, { type: "run_error", error: errorMsg })
    } finally {
      if (liveRun.status === "failed" || result?.refusedBeforePrompt) applyGoalSupport(false)
      liveRun.settled = true
      liveRun.waitingForUser = false
      liveRun.startupPhase = liveRun.startupAgentName = null
      unregisterRun(liveRun.runId)
      this.broadcastThreadStatus(threadId)
      this.eventBus.scheduleCleanup(liveRun)
      resolveDone()

      if (!ephemeral && liveRun.status === "completed") {
        if (!isThreadQueueHeld(threadId) && countQueuedMessages(threadId) > 0) {
          void this.drainNextQueued(threadId)
        }
      }
    }
  }

  async drainNextQueued(threadId: string): Promise<boolean> {
    return this.withThreadLock(threadId, async () => {
      let dispatched = false
      while (!this.hasActiveRun(threadId) && !isThreadQueueHeld(threadId)) {
        const next = popNextQueuedMessage(threadId)
        if (!next) break
        try {
          const thread = getThreadById(threadId)
          if (!thread) return dispatched
          const settings = getClientSettings()
          const savedOpts = next.submissionOptions
          const selectedDocumentBanks =
            thread.space === "chat"
              ? (savedOpts?.selectedDocumentBanks !== undefined
                  ? savedOpts.selectedDocumentBanks.map((b) => b.id)
                  : thread.selectedBankIds
                ).flatMap((id) => {
                  const bank = getDocumentBank(id)
                  return bank ? [{ id: bank.id, name: bank.name }] : []
                })
              : []
          const agentId =
            thread.space === "code"
              ? next.targetAgentId || thread.activeAgentId || BUILTIN_AGENT_ID
              : BUILTIN_AGENT_ID
          // Consume the queue row in the same transaction as the new run or /clear.
          const result = await this.dispatchLocked(
            {
              threadId,
              userContent: next.content,
              agentId,
              provider: next.targetProvider || thread.provider || settings.activeProvider || "",
              modelId: next.targetModel || thread.model || settings.activeModel || "",
              space: thread.space,
              thinkingLevel: savedOpts?.thinkingLevel ?? settings.thinkingLevel,
              cacheRetention: savedOpts?.cacheRetention ?? settings.cacheRetention,
              attachmentReadMode: savedOpts?.attachmentReadMode ?? settings.attachmentReadMode,
              enabledToolGroups: savedOpts?.enabledToolGroups ?? settings.enabledToolGroups,
              approvalPolicy: savedOpts?.approvalPolicy ?? settings.approvalPolicy,
              workspacePath: thread.workspacePath,
              selectedDocumentBanks,
              attachedFiles:
                next.files.length > 0
                  ? (() => {
                      const resolved = resolveThreadAttachments({
                        threadId,
                        fileIds: next.files.map((f) => f.id),
                      })
                      return resolved.length > 0 ? resolved.map(chatDocumentMetaToAttachment) : next.files
                    })()
                  : [],
              deepResearch: next.deepResearch,
              webSearch: next.webSearch,
              configOverrides: next.configOverrides,
              sentByPerson: false,
            },
            agentId,
            next.content.trim(),
            next.id
          )
          dispatched = true
          this.notifyQueueChanged(threadId)
          // Commands have no live run to trigger the next drain.
          if (result.status !== "command_handled") break
        } catch (err) {
          console.error("[In-Flo RunManager] Failed draining queued message:", err)
          requeueDispatchingMessage(next.id)
          setThreadQueueHeld(threadId, true)
          this.notifyQueueChanged(threadId)
          return false
        }
      }
      return dispatched
    })
  }

  async resumeQueue(threadId: string): Promise<boolean> {
    setThreadQueueHeld(threadId, false)
    this.notifyQueueChanged(threadId)
    return this.drainNextQueued(threadId)
  }

  async cancelRunByRequest(runId: string, threadId?: string): Promise<boolean> {
    if (runId !== "starting") return this.cancelRun(runId)
    const tid = threadId?.trim() || ""
    if (!tid) return false
    const active = this.getActiveRunForThread(tid)
    return active ? this.cancelRun(active.runId) : false
  }

  async cancelRun(runId: string): Promise<boolean> {
    const liveRun = this.eventBus.getLiveRunById(runId)
    if (!liveRun) return cancelRuntimeRun(runId)
    if (
      liveRun.settled ||
      liveRun.status === "completed" ||
      liveRun.status === "failed" ||
      liveRun.status === "interrupted"
    )
      return false
    if (liveRun.threadId !== "ephemeral") setThreadQueueHeld(liveRun.threadId, true)
    liveRun.status = "cancelled"
    liveRun.abortController.abort()
    cancelRuntimeRun(runId)
    await liveRun.backend.cancelTurn(runId).catch(() => {})
    this.notifyQueueChanged(liveRun.threadId)
    return true
  }

  clearThreadGoal(threadId: string): void {
    this.eventBus.setGoal(threadId)
  }

  private async cancelAndAwait(run: LiveRun, timeoutMs = 4_000): Promise<void> {
    await this.cancelRun(run.runId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        run.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async cancelRunForThread(threadId: string): Promise<void> {
    const liveRun = this.getActiveRunForThread(threadId)
    if (liveRun) await this.cancelAndAwait(liveRun)
  }

  async cancelRunsForAgentIds(agentIds: Set<string>): Promise<void> {
    await Promise.all(this.eventBus.listActiveRuns(agentIds).map((r) => this.cancelAndAwait(r)))
  }

  async shutdownAll(): Promise<void> {
    await Promise.all(this.eventBus.listActiveRuns().map((r) => this.cancelRun(r.runId).catch(() => {})))
    for (const hook of this.shutdownHooks) {
      try {
        await hook()
      } catch (err) {
        console.warn("[In-Flo RunManager] Shutdown hook error:", err)
      }
    }
  }
}

const globalForRunManager = globalThis as unknown as {
  __infloRunManager?: RunManager
  __infloSignalsRegistered?: boolean
}

export function getRunManager(): RunManager {
  const manager = (globalForRunManager.__infloRunManager ??= new RunManager())
  if (!globalForRunManager.__infloSignalsRegistered) {
    globalForRunManager.__infloSignalsRegistered = true
    const onSignal = () => {
      void globalForRunManager.__infloRunManager?.shutdownAll()
    }
    process.once("SIGTERM", onSignal)
    process.once("SIGINT", onSignal)
  }
  return manager
}

export function withWorkspaceGitLock<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
  return getRunManager().withWorkspaceGitLock(repoKey, task)
}
