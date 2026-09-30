import fs from "node:fs"
import { v4 as uuidv4 } from "uuid"
import {
  addMessage,
  countQueuedMessages,
  createRun,
  deleteMessageById,
  enqueueMessage,
  getAgentSession,
  getClientSettings,
  getCurrentActiveMaxOrdinal,
  getExternalAgent,
  getNextRunOrdinal,
  getOrCreateAgentSession,
  getThreadWithMessages,
  isThreadQueueHeld,
  listAgentSessionsForThread,
  listQueuedMessages,
  listThreadsWithQueuedMessages,
  markQueuedMessageDispatched,
  popNextQueuedMessage,
  requeueDispatchingMessage,
  resetAgentSessionsForThread,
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
  type AgentBackend,
  type TurnExecutionResult,
  type TurnStartInput,
} from "@/server/agent/backend"
import {
  cancelRun as cancelRuntimeRun,
  steerRun,
  unregisterRun,
} from "@/server/agent/runtime-store"
import type {
  AgentMessage,
  AgentStartupPhase,
  ApprovalPolicy,
  CacheRetention,
  CheckpointSummary,
  QueuedTurn,
  RunEvent,
  RunStatus,
  SelectedDocumentBank,
  ThinkingLevel,
  ThreadRunStatusSummary,
  ToolGroup,
  UploadedFileContext,
  WorkspaceSpace,
} from "@/types/agent"

export interface BufferedRunEvent {
  seq: number
  event: RunEvent
}

export interface LiveRun {
  runId: string
  threadId: string
  agentId: string
  status: RunStatus
  abortController: AbortController
  backend: AgentBackend
  waitingForUser: boolean
  startupPhase: AgentStartupPhase | null
  startupAgentName: string | null
  events: BufferedRunEvent[]
  nextSeq: number
  settled: boolean
  settledAt: number | null
  subscribers: Set<(entry: BufferedRunEvent) => void>
  done: Promise<void>
  cleanupTimer?: ReturnType<typeof setTimeout>
}

export interface DispatchTurnParams {
  threadId: string
  ephemeral?: boolean
  ephemeralHistory?: AgentMessage[]
  userContent: string
  agentId?: string
  modelId?: string
  provider?: string
  space: WorkspaceSpace
  deepResearch?: boolean
  thinkingLevel?: ThinkingLevel
  cacheRetention?: CacheRetention
  webSearch?: boolean
  enabledToolGroups: ToolGroup[]
  approvalPolicy: ApprovalPolicy
  workspacePath: string | null
  selectedDocumentBanks: SelectedDocumentBank[]
  attachedFiles: UploadedFileContext[]
  configOverrides?: Record<string, string>
  forceQueue?: boolean
  fromQueue?: boolean
  sentByPerson?: boolean
}

export type DispatchTurnResult =
  | { status: "started"; runId: string; liveRun: LiveRun }
  | { status: "steered"; runId: string; steerId: string; createdAt: string }
  | { status: "queued"; queuedTurn: QueuedTurn; queuedCount: number }
  | { status: "command_handled"; message: string; command: string }

export interface HandoffPrepareResult {
  handoffId: string | null
  promptText: string
  inlineContextLength: number
  injectedNatively: boolean
  /** True when a leading slash command deferred handoff delivery to the next turn. */
  deferred?: boolean
  divider?: {
    fromAgentName: string
    toAgentName: string
    strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
    coveredTurns: number
    omittedItems: number
  }
}

export interface RunManagerHandoffHooks {
  prepareForTurn: (opts: {
    threadId: string
    runId: string
    runOrdinal: number
    targetAgentId: string
    targetBackend: AgentBackend
    targetModelId: string
    userContent: string
    attachedFiles: UploadedFileContext[]
    workspacePath: string | null
  }) => Promise<HandoffPrepareResult>
  buildResumeFallback: (opts: {
    threadId: string
    runId: string
    runOrdinal: number
    targetAgentId: string
    targetModelId: string
    newNativeSessionId: string
    userContent: string
    attachedFiles: UploadedFileContext[]
  }) => Promise<{
    promptText: string
    inlineContextLength: number
    handoffId: string
    divider: {
      fromAgentName: string
      toAgentName: string
      strategy: "resume_fallback"
      coveredTurns: number
      omittedItems: number
    }
  } | null>
  markAccepted: (handoffId: string, nativeSessionId?: string | null) => void
  markDropped: (handoffId: string) => void
}

export interface RunManagerCheckpointHooks {
  captureBeforeTurn: (opts: {
    threadId: string
    runId: string
    runOrdinal: number
    workspacePath: string
  }) => Promise<string | null>
  captureAfterTurn: (opts: {
    checkpointId: string
    threadId: string
    runId: string
    runOrdinal: number
    workspacePath: string
  }) => Promise<CheckpointSummary | null>
}

export interface RunManagerAuthHooks {
  tryHandleLogoutCommand: (
    agentId: string,
    text: string,
    hasAttachments: boolean,
    sentByPerson: boolean
  ) => Promise<{ handled: boolean; message?: string }>
  isAgentChangingCredentials: (agentId: string) => boolean
  withAgentAccess: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>
}

const MAX_BUFFERED_EVENTS = 2_000
const FINISHED_RUN_TTL_MS = 60_000
const SLASH_COMMAND_RE = /^\s*\/([^\s/]+)(?:\s|$)/u

class RunManager {
  private liveRunsByThread = new Map<string, LiveRun>()
  private liveRunsById = new Map<string, LiveRun>()
  private threadLocks = new Map<string, Promise<void>>()
  private workspaceGitLocks = new Map<string, Promise<void>>()
  private globalStatusSubscribers = new Set<(summary: ThreadRunStatusSummary) => void>()

  private handoffHooks: RunManagerHandoffHooks | null = null
  private checkpointHooks: RunManagerCheckpointHooks | null = null
  private authHooks: RunManagerAuthHooks | null = null
  private shutdownHooks: Array<() => Promise<void> | void> = []
  private idleCompactionCallback: ((threadId: string) => void) | null = null

  registerHandoffHooks(hooks: RunManagerHandoffHooks): void {
    this.handoffHooks = hooks
  }

  registerCheckpointHooks(hooks: RunManagerCheckpointHooks): void {
    this.checkpointHooks = hooks
  }

  registerAuthHooks(hooks: RunManagerAuthHooks): void {
    this.authHooks = hooks
  }

  registerShutdownHook(fn: () => Promise<void> | void): void {
    if (!this.shutdownHooks.includes(fn)) {
      this.shutdownHooks.push(fn)
    }
  }

  registerIdleCompactionCallback(fn: (threadId: string) => void): void {
    this.idleCompactionCallback = fn
  }

  async withThreadLock<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.threadLocks.get(threadId) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((r) => {
      release = r
    })
    const chained = prev.then(() => next)
    this.threadLocks.set(threadId, chained)

    await prev
    try {
      return await task()
    } finally {
      release()
      if (this.threadLocks.get(threadId) === chained) {
        this.threadLocks.delete(threadId)
      }
    }
  }

  async withWorkspaceGitLock<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
    const normalized = process.platform === "win32" ? repoKey.toLowerCase() : repoKey
    const prev = this.workspaceGitLocks.get(normalized) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((r) => {
      release = r
    })
    const chained = prev.then(() => next)
    this.workspaceGitLocks.set(normalized, chained)

    await prev
    try {
      return await task()
    } finally {
      release()
      if (this.workspaceGitLocks.get(normalized) === chained) {
        this.workspaceGitLocks.delete(normalized)
      }
    }
  }

  hasActiveRun(threadId: string): boolean {
    const run = this.liveRunsByThread.get(threadId)
    return Boolean(run && !run.settled)
  }

  getActiveRunForThread(threadId: string): LiveRun | null {
    const run = this.liveRunsByThread.get(threadId)
    if (!run || run.settled) return null
    return run
  }

  getLiveRun(threadId: string, runId?: string | null): LiveRun | null {
    if (runId) {
      const byId = this.liveRunsById.get(runId)
      if (byId && byId.threadId === threadId) return byId
    }
    return this.liveRunsByThread.get(threadId) ?? null
  }

  getGlobalStatusSnapshot(): ThreadRunStatusSummary[] {
    const map = new Map<string, ThreadRunStatusSummary>()

    for (const q of listThreadsWithQueuedMessages()) {
      map.set(q.threadId, {
        threadId: q.threadId,
        runId: null,
        status: "idle",
        agentId: q.activeAgentId,
        waitingForUser: false,
        queuedCount: q.queuedCount,
        queueHeld: q.queueHeld,
      })
    }

    for (const run of this.liveRunsByThread.values()) {
      if (run.settled) continue
      const queuedCount = countQueuedMessages(run.threadId)
      const queueHeld = isThreadQueueHeld(run.threadId)
      map.set(run.threadId, {
        threadId: run.threadId,
        runId: run.runId,
        status: run.waitingForUser ? "waiting_input" : run.status,
        agentId: run.agentId,
        waitingForUser: run.waitingForUser,
        queuedCount,
        queueHeld,
        startupPhase: run.startupPhase,
        startupAgentName: run.startupAgentName,
      })
    }

    return Array.from(map.values())
  }

  subscribeGlobalStatus(listener: (summary: ThreadRunStatusSummary) => void): () => void {
    this.globalStatusSubscribers.add(listener)
    return () => {
      this.globalStatusSubscribers.delete(listener)
    }
  }

  broadcastThreadStatus(threadId: string): void {
    if (this.globalStatusSubscribers.size === 0) return
    const run = this.liveRunsByThread.get(threadId)
    const active = run && !run.settled ? run : null
    const queuedCount = countQueuedMessages(threadId)
    const queueHeld = isThreadQueueHeld(threadId)
    const summary: ThreadRunStatusSummary = {
      threadId,
      runId: active ? active.runId : null,
      status: active ? (active.waitingForUser ? "waiting_input" : active.status) : "idle",
      agentId: active?.agentId ?? "builtin",
      waitingForUser: active?.waitingForUser ?? false,
      queuedCount,
      queueHeld,
      startupPhase: active?.startupPhase ?? null,
      startupAgentName: active?.startupAgentName ?? null,
    }
    for (const sub of this.globalStatusSubscribers) {
      try {
        sub(summary)
      } catch {
        // ignore subscriber errors
      }
    }
  }

  notifyWaitingForUser(runId: string, waiting: boolean): void {
    const run = this.liveRunsById.get(runId)
    if (!run || run.settled) return
    run.waitingForUser = waiting
    run.status = waiting ? "waiting_input" : "running"
    if (run.threadId !== "ephemeral") {
      updateRun(runId, { status: run.status })
    }
    this.broadcastThreadStatus(run.threadId)
  }

  notifyQueueChanged(threadId: string): void {
    const queued = listQueuedMessages(threadId)
    const queueHeld = isThreadQueueHeld(threadId)
    const run = this.liveRunsByThread.get(threadId)
    if (run && !run.settled) {
      this.pushEvent(run, {
        type: "queue_updated",
        queued,
        queueHeld,
      })
    }
    this.broadcastThreadStatus(threadId)
  }

  subscribeRunEvents(
    liveRun: LiveRun,
    afterSeq: number,
    listener: (entry: BufferedRunEvent) => void
  ): () => void {
    for (const entry of liveRun.events) {
      if (entry.seq > afterSeq) {
        try {
          listener(entry)
        } catch {
          // ignore
        }
      }
    }
    if (liveRun.settled) {
      return () => {}
    }
    liveRun.subscribers.add(listener)
    return () => {
      liveRun.subscribers.delete(listener)
    }
  }

  private pushEvent(liveRun: LiveRun, event: RunEvent): void {
    const seq = liveRun.nextSeq++
    const liveEntry: BufferedRunEvent = { seq, event }

    // Coalesce adjacent text_delta / thinking_delta in replay buffer while preserving seq monotonicity
    const last = liveRun.events[liveRun.events.length - 1]
    if (
      last &&
      ((last.event.type === "text_delta" && event.type === "text_delta") ||
        (last.event.type === "thinking_delta" && event.type === "thinking_delta"))
    ) {
      last.seq = seq
      last.event = {
        type: event.type,
        delta: last.event.delta + event.delta,
      } as RunEvent
    } else {
      liveRun.events.push(liveEntry)
      if (liveRun.events.length > MAX_BUFFERED_EVENTS) {
        liveRun.events.splice(0, liveRun.events.length - MAX_BUFFERED_EVENTS)
      }
    }

    if (event.type === "session_phase") {
      liveRun.startupPhase = event.phase
      liveRun.startupAgentName = event.phase ? event.agentName : null
      this.broadcastThreadStatus(liveRun.threadId)
    } else if (
      liveRun.startupPhase !== null &&
      (event.type === "text_delta" ||
        event.type === "thinking_delta" ||
        event.type === "tool_start" ||
        event.type === "plan_update" ||
        event.type === "ask_user" ||
        event.type === "run_complete" ||
        event.type === "run_error" ||
        event.type === "run_interrupted")
    ) {
      liveRun.startupPhase = null
      liveRun.startupAgentName = null
      this.broadcastThreadStatus(liveRun.threadId)
    }

    if (event.type === "tool_approval_required" || event.type === "ask_user") {
      this.notifyWaitingForUser(liveRun.runId, true)
    } else if (event.type === "tool_approval_resolved" || event.type === "ask_user_answered") {
      this.notifyWaitingForUser(liveRun.runId, false)
    }

    for (const sub of liveRun.subscribers) {
      try {
        sub(liveEntry)
      } catch {
        // ignore closed subscriber
      }
    }
  }

  async dispatchTurn(params: DispatchTurnParams): Promise<DispatchTurnResult> {
    const { threadId, ephemeral = false } = params
    const trimmedContent = params.userContent.trim()
    const targetAgentId =
      params.space === "code" ? params.agentId?.trim() || BUILTIN_AGENT_ID : BUILTIN_AGENT_ID

    // 1. Human-only /logout interception (never from queued/agent messages)
    if (
      !ephemeral &&
      !params.fromQueue &&
      params.sentByPerson !== false &&
      targetAgentId !== BUILTIN_AGENT_ID &&
      this.authHooks
    ) {
      const logoutRes = await this.authHooks.tryHandleLogoutCommand(
        targetAgentId,
        trimmedContent,
        params.attachedFiles.length > 0,
        true
      )
      if (logoutRes.handled) {
        return {
          status: "command_handled",
          command: "/logout",
          message: logoutRes.message || "Signed out.",
        }
      }
    }

    // 2. Built-in /clear command (works for any agent on the thread)
    const slashMatch = trimmedContent.match(SLASH_COMMAND_RE)
    const slashName = slashMatch?.[1]?.toLowerCase()
    if (!ephemeral && slashName === "clear" && trimmedContent.split(/\s+/).length === 1) {
      return this.withThreadLock(threadId, async () => {
        const active = this.getActiveRunForThread(threadId)
        if (active) {
          const queuedTurn = enqueueMessage({
            threadId,
            content: trimmedContent,
            files: params.attachedFiles,
            targetAgentId,
            targetProvider: params.provider,
            targetModel: params.modelId,
            configOverrides: params.configOverrides,
          })
          this.notifyQueueChanged(threadId)
          return {
            status: "queued" as const,
            queuedTurn,
            queuedCount: countQueuedMessages(threadId),
          }
        }
        await this.handleClearCommand(threadId)
        return {
          status: "command_handled" as const,
          command: "/clear",
          message: "Conversation context cleared. Future turns start fresh.",
        }
      })
    }

    // 3. Serialize per-thread state transitions (does not block other threads)
    return this.withThreadLock(threadId, async () => {
      const existingActive = !ephemeral ? this.getActiveRunForThread(threadId) : null

      if (existingActive) {
        const activeCaps = await existingActive.backend.getCapabilities()
        const isSwitchingAgent = targetAgentId !== existingActive.agentId
        const isSlash = Boolean(slashMatch)
        const shouldSteer =
          !params.forceQueue &&
          !isSwitchingAgent &&
          !isSlash &&
          activeCaps.supportsMidTurnSteer

        if (shouldSteer) {
          try {
            const steerRes = await steerRun(existingActive.runId, {
              content: trimmedContent,
              files: params.attachedFiles,
            })
            if (steerRes.status === "queued") {
              return {
                status: "steered" as const,
                runId: existingActive.runId,
                steerId: steerRes.steerId,
                createdAt: steerRes.createdAt,
              }
            }
          } catch {
            // Fall through to check if run settled or enqueue
          }
          // Re-check if the run is still active after steer failure
          if (this.hasActiveRun(threadId)) {
            const queuedTurn = enqueueMessage({
              threadId,
              content: trimmedContent,
              files: params.attachedFiles,
              targetAgentId,
              targetProvider: params.provider,
              targetModel: params.modelId,
              configOverrides: params.configOverrides,
            })
            this.notifyQueueChanged(threadId)
            return {
              status: "queued" as const,
              queuedTurn,
              queuedCount: countQueuedMessages(threadId),
            }
          }
        } else {
          const queuedTurn = enqueueMessage({
            threadId,
            content: trimmedContent,
            files: params.attachedFiles,
            targetAgentId,
            targetProvider: params.provider,
            targetModel: params.modelId,
            configOverrides: params.configOverrides,
          })
          this.notifyQueueChanged(threadId)
          return {
            status: "queued" as const,
            queuedTurn,
            queuedCount: countQueuedMessages(threadId),
          }
        }
      }

      // Thread is idle — prepare and launch background run
      if (!ephemeral && !params.fromQueue) {
        setThreadQueueHeld(threadId, false)
      }

      if (targetAgentId !== BUILTIN_AGENT_ID && this.authHooks?.isAgentChangingCredentials(targetAgentId)) {
        throw new Error("This agent is currently updating its sign-in credentials. Please wait a moment and try again.")
      }

      if (params.space === "code" && targetAgentId !== BUILTIN_AGENT_ID) {
        if (!params.workspacePath || !fs.existsSync(params.workspacePath)) {
          throw new Error(
            `Workspace folder does not exist: ${params.workspacePath || "(none)"}. Please select a valid project folder.`
          )
        }
      }

      const extAgent = targetAgentId !== BUILTIN_AGENT_ID ? getExternalAgent(targetAgentId) : null
      if (targetAgentId !== BUILTIN_AGENT_ID && (!extAgent || !extAgent.enabled)) {
        throw new Error(
          `${extAgent?.name || targetAgentId} is disabled. Enable it in Settings → Providers or select another model.`
        )
      }

      const backend = resolveBackendForAgent(targetAgentId)
      if (!backend) {
        throw new Error(`Agent backend "${targetAgentId}" is not available.`)
      }
      const resolvedProvider =
        targetAgentId === BUILTIN_AGENT_ID
          ? params.provider || ""
          : extAgent?.kind || "acp"
      const resolvedModel =
        targetAgentId === BUILTIN_AGENT_ID
          ? params.modelId || ""
          : params.modelId || extAgent?.defaultModel || ""

      const runId = uuidv4()
      const runOrdinal = ephemeral ? 1 : getNextRunOrdinal(threadId)
      const userMessageId = uuidv4()
      const assistantMessageId = uuidv4()

      if (!ephemeral) {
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
          parts: [{ type: "text", text: trimmedContent }],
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
      }

      const abortController = new AbortController()
      let resolveDone!: () => void
      const done = new Promise<void>((r) => {
        resolveDone = r
      })

      const liveRun: LiveRun = {
        runId,
        threadId,
        agentId: targetAgentId,
        status: "starting",
        abortController,
        backend,
        waitingForUser: false,
        startupPhase: null,
        startupAgentName: null,
        events: [],
        nextSeq: 1,
        settled: false,
        settledAt: null,
        subscribers: new Set(),
        done,
      }

      const prevFinished = this.liveRunsByThread.get(threadId)
      if (prevFinished?.cleanupTimer) {
        clearTimeout(prevFinished.cleanupTimer)
      }
      this.liveRunsByThread.set(threadId, liveRun)
      this.liveRunsById.set(runId, liveRun)
      this.broadcastThreadStatus(threadId)

      const forceCompact =
        targetAgentId === BUILTIN_AGENT_ID &&
        slashName === "compact" &&
        trimmedContent.split(/\s+/).length === 1

      void this.executeLiveRun({
        liveRun,
        params: {
          ...params,
          userContent: trimmedContent,
          agentId: targetAgentId,
          provider: resolvedProvider,
          modelId: resolvedModel,
        },
        runOrdinal,
        userMessageId,
        assistantMessageId,
        forceCompact,
        resolveDone,
      })

      return { status: "started" as const, runId, liveRun }
    })
  }

  private async handleClearCommand(threadId: string): Promise<void> {
    const maxOrd = getCurrentActiveMaxOrdinal(threadId)
    const sessions = listAgentSessionsForThread(threadId)
    for (const s of sessions) {
      if (s.agentId !== BUILTIN_AGENT_ID) {
        const backend = resolveBackendForAgent(s.agentId)
        await backend?.closeSession?.(threadId).catch(() => {})
      }
    }
    resetAgentSessionsForThread(threadId)
    supersedePendingHandoffs(threadId)
    updateThread(threadId, { contextClearedAfterOrdinal: maxOrd })
  }

  private async executeLiveRun(opts: {
    liveRun: LiveRun
    params: DispatchTurnParams & { agentId: string; provider: string; modelId: string }
    runOrdinal: number
    userMessageId: string
    assistantMessageId: string
    forceCompact: boolean
    resolveDone: () => void
  }): Promise<void> {
    const { liveRun, params, runOrdinal, userMessageId, assistantMessageId, forceCompact, resolveDone } =
      opts
    const { threadId, ephemeral = false, agentId } = params
    let checkpointId: string | null = null
    let preparedHandoff: HandoffPrepareResult | null = null
    let result: TurnExecutionResult | null = null

    try {
      liveRun.status = "running"
      if (!ephemeral) {
        updateRun(liveRun.runId, { status: "running" })
      }
      this.broadcastThreadStatus(threadId)

      // 1. Start pre-turn Git hidden-ref checkpoint concurrently with session startup (Code space only).
      //    It is awaited inside `onPromptAccepted` so the snapshot always finishes before any agent
      //    receives the prompt or edits workspace files, without delaying `run_started` / cold launch.
      const checkpointPromise: Promise<string | null> =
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

      // 2. Prepare cross-agent context handoff if needed
      let promptText = params.userContent
      let inlineContextLength = 0
      if (!ephemeral && this.handoffHooks) {
        preparedHandoff = await this.handoffHooks.prepareForTurn({
          threadId,
          runId: liveRun.runId,
          runOrdinal,
          targetAgentId: agentId,
          targetBackend: liveRun.backend,
          targetModelId: params.modelId,
          userContent: params.userContent,
          attachedFiles: params.attachedFiles,
          workspacePath: params.workspacePath,
        })
        promptText = preparedHandoff.promptText
        inlineContextLength = preparedHandoff.inlineContextLength
        if (preparedHandoff.divider) {
          this.pushEvent(liveRun, {
            type: "handoff_applied",
            ...preparedHandoff.divider,
          })
        }
      }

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
            ? async (newNativeSessionId: string) =>
                this.handoffHooks!.buildResumeFallback({
                  threadId,
                  runId: liveRun.runId,
                  runOrdinal,
                  targetAgentId: agentId,
                  targetModelId: params.modelId,
                  newNativeSessionId,
                  userContent: params.userContent,
                  attachedFiles: params.attachedFiles,
                })
            : undefined,
        userMessageId,
        assistantMessageId,
        builtinOptions: {
          ephemeral,
          ephemeralHistory: params.ephemeralHistory,
          deepResearch: params.deepResearch,
          webSearch: params.webSearch,
          enabledToolGroups: params.enabledToolGroups,
          selectedDocumentBanks: params.selectedDocumentBanks,
          attachedFiles: params.attachedFiles,
          forceCompact,
        },
        signal: liveRun.abortController.signal,
        emit: (ev) => this.pushEvent(liveRun, ev),
        onPromptAccepted: async (nativeSessionId, extraHandoffId) => {
          checkpointId = await checkpointPromise
          if (this.handoffHooks) {
            if (preparedHandoff?.handoffId) {
              this.handoffHooks.markAccepted(preparedHandoff.handoffId, nativeSessionId)
            }
            if (extraHandoffId) {
              this.handoffHooks.markAccepted(extraHandoffId, nativeSessionId)
            }
          }
        },
        onWaitingForUser: (waiting) => this.notifyWaitingForUser(liveRun.runId, waiting),
      }

      // 3. Execute backend turn (wrapped in credential access guard for external agents)
      const executeTurn = () => liveRun.backend.startTurn(startInput)
      result =
        agentId !== BUILTIN_AGENT_ID && this.authHooks
          ? await this.authHooks.withAgentAccess(agentId, executeTurn)
          : await executeTurn()

      // Ensure checkpointPromise is resolved even if turn failed/cancelled before onPromptAccepted
      if (checkpointId === null) {
        checkpointId = await checkpointPromise
      }

      // 4. Reconcile handoff delivery state
      if (this.handoffHooks) {
        const handoffIds = [preparedHandoff?.handoffId, result.fallbackHandoffId].filter(
          (id): id is string => Boolean(id)
        )
        for (const hId of handoffIds) {
          if (result.refusedBeforePrompt || result.promptDropped) {
            this.handoffHooks.markDropped(hId)
          } else if (result.status === "completed") {
            this.handoffHooks.markAccepted(hId, result.nativeSessionId)
          }
        }
      }

      // 5. Persist run & session completion metadata
      const finalStatus: RunStatus = result.status
      liveRun.status = finalStatus

      if (!ephemeral) {
        updateRun(liveRun.runId, {
          status: finalStatus,
          assistantMessageId: result.assistantMessage?.id ?? assistantMessageId,
          inputTokens: result.usage?.inputTokens ?? 0,
          outputTokens: result.usage?.outputTokens ?? 0,
          cacheReadTokens: result.usage?.cacheReadTokens ?? 0,
          cacheWriteTokens: result.usage?.cacheWriteTokens ?? 0,
          errorMessage: result.errorMessage ?? null,
          completedAt: new Date().toISOString(),
        })

        const session = getAgentSession(threadId, agentId)
        if (session) {
          const advanceSyncCursor = finalStatus === "completed" && !preparedHandoff?.deferred
          const syncedMessageId = advanceSyncCursor
            ? result.assistantMessage?.id ?? assistantMessageId
            : session.lastSyncedMessageId
          const syncedOrdinal = advanceSyncCursor ? runOrdinal : session.lastSyncedRunOrdinal
          updateAgentSession(session.id, {
            nativeSessionId:
              result.nativeSessionId !== undefined
                ? result.nativeSessionId
                : session.nativeSessionId,
            status: finalStatus === "failed" && result.promptDropped ? "broken" : "idle",
            lastSyncedMessageId: syncedMessageId,
            lastSyncedRunOrdinal: syncedOrdinal,
            contextUsage: result.contextUsage ?? session.contextUsage,
          })
        }

        // If cancelled/failed before anything happened, clean up empty assistant placeholder if unused
        if (
          finalStatus === "cancelled" &&
          result.refusedBeforePrompt &&
          !result.assistantMessage
        ) {
          deleteMessageById(assistantMessageId)
        }
      }

      // 6. Post-turn Git checkpoint (BEFORE draining queued messages!)
      if (
        !ephemeral &&
        checkpointId &&
        params.space === "code" &&
        params.workspacePath &&
        this.checkpointHooks
      ) {
        try {
          const cp = await this.checkpointHooks.captureAfterTurn({
            checkpointId,
            threadId,
            runId: liveRun.runId,
            runOrdinal,
            workspacePath: params.workspacePath,
          })
          if (cp && cp.status === "ready") {
            this.pushEvent(liveRun, { type: "checkpoint_ready", checkpoint: cp })
          }
        } catch (err) {
          console.warn("[In-Flo RunManager] Post-turn checkpoint warning:", err)
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      liveRun.status = liveRun.abortController.signal.aborted ? "cancelled" : "failed"
      if (preparedHandoff?.handoffId && this.handoffHooks) {
        this.handoffHooks.markDropped(preparedHandoff.handoffId)
      }
      if (!ephemeral) {
        updateRun(liveRun.runId, {
          status: liveRun.status,
          errorMessage: errorMsg,
          completedAt: new Date().toISOString(),
        })
        updateMessage(assistantMessageId, {
          content: `Error: ${errorMsg}`,
          parts: [{ type: "text", text: `Error: ${errorMsg}` }],
        })
        if (liveRun.status === "failed") {
          setThreadQueueHeld(threadId, true)
        }
      }
      this.pushEvent(liveRun, { type: "run_error", error: errorMsg })
    } finally {
      liveRun.settled = true
      liveRun.waitingForUser = false
      liveRun.startupPhase = null
      liveRun.startupAgentName = null
      liveRun.settledAt = Date.now()
      unregisterRun(liveRun.runId)
      this.broadcastThreadStatus(threadId)

      liveRun.cleanupTimer = setTimeout(() => {
        if (this.liveRunsById.get(liveRun.runId) === liveRun) {
          this.liveRunsById.delete(liveRun.runId)
        }
        if (this.liveRunsByThread.get(threadId) === liveRun) {
          this.liveRunsByThread.delete(threadId)
        }
      }, FINISHED_RUN_TTL_MS)
      liveRun.cleanupTimer.unref?.()

      resolveDone()

      // 7. Auto-drain next queued message if not held and turn completed cleanly
      if (!ephemeral && liveRun.status === "completed" && !isThreadQueueHeld(threadId)) {
        void this.drainNextQueued(threadId)
      } else if (!ephemeral && liveRun.status === "completed" && agentId === BUILTIN_AGENT_ID) {
        this.idleCompactionCallback?.(threadId)
      }
    }
  }

  async drainNextQueued(threadId: string): Promise<boolean> {
    if (this.hasActiveRun(threadId) || isThreadQueueHeld(threadId)) return false
    const next = popNextQueuedMessage(threadId)
    if (!next) return false

    try {
      const thread = getThreadWithMessages(threadId)
      if (!thread) {
        markQueuedMessageDispatched(next.id)
        return false
      }
      const settings = getClientSettings()
      const agentId = next.targetAgentId || thread.activeAgentId || BUILTIN_AGENT_ID
      const provider = next.targetProvider || thread.provider || settings.activeProvider || ""
      const modelId = next.targetModel || thread.model || settings.activeModel || ""

      markQueuedMessageDispatched(next.id)
      this.notifyQueueChanged(threadId)

      await this.dispatchTurn({
        threadId,
        userContent: next.content,
        agentId,
        provider,
        modelId,
        space: thread.space,
        thinkingLevel: settings.thinkingLevel,
        cacheRetention: settings.cacheRetention,
        enabledToolGroups: settings.enabledToolGroups,
        approvalPolicy: settings.approvalPolicy,
        workspacePath: thread.workspacePath,
        selectedDocumentBanks: [],
        attachedFiles: next.files,
        configOverrides: next.configOverrides,
        fromQueue: true,
        sentByPerson: false,
      })
      return true
    } catch (err) {
      console.error("[In-Flo RunManager] Failed draining queued message:", err)
      requeueDispatchingMessage(next.id)
      setThreadQueueHeld(threadId, true)
      this.notifyQueueChanged(threadId)
      return false
    }
  }

  async resumeQueue(threadId: string): Promise<boolean> {
    setThreadQueueHeld(threadId, false)
    this.notifyQueueChanged(threadId)
    return this.drainNextQueued(threadId)
  }

  async cancelRun(runId: string): Promise<boolean> {
    const liveRun = this.liveRunsById.get(runId)
    if (!liveRun) {
      return cancelRuntimeRun(runId)
    }
    if (liveRun.threadId !== "ephemeral") {
      setThreadQueueHeld(liveRun.threadId, true)
    }
    liveRun.status = "cancelled"
    liveRun.abortController.abort()
    cancelRuntimeRun(runId)
    try {
      await liveRun.backend.cancelTurn(runId)
    } catch {
      // ignore backend cancel errors
    }
    this.notifyQueueChanged(liveRun.threadId)
    this.broadcastThreadStatus(liveRun.threadId)
    return true
  }

  async cancelRunForThread(threadId: string): Promise<void> {
    const liveRun = this.getActiveRunForThread(threadId)
    if (!liveRun) return
    await this.cancelRun(liveRun.runId)
    await Promise.race([
      liveRun.done,
      new Promise<void>((r) => setTimeout(r, 4_000)),
    ])
  }

  async cancelRunsForAgentIds(agentIds: Set<string>): Promise<void> {
    const targets: LiveRun[] = []
    for (const run of this.liveRunsByThread.values()) {
      if (!run.settled && agentIds.has(run.agentId)) {
        targets.push(run)
      }
    }
    await Promise.all(
      targets.map(async (run) => {
        await this.cancelRun(run.runId)
        await Promise.race([
          run.done,
          new Promise<void>((r) => setTimeout(r, 4_000)),
        ])
      })
    )
  }

  async shutdownAll(): Promise<void> {
    const activeRuns = Array.from(this.liveRunsByThread.values()).filter((r) => !r.settled)
    await Promise.all(activeRuns.map((r) => this.cancelRun(r.runId).catch(() => {})))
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
  if (!globalForRunManager.__infloRunManager) {
    globalForRunManager.__infloRunManager = new RunManager()
  }
  if (!globalForRunManager.__infloSignalsRegistered) {
    globalForRunManager.__infloSignalsRegistered = true
    const onSignal = () => {
      void globalForRunManager.__infloRunManager?.shutdownAll()
    }
    process.once("SIGTERM", onSignal)
    process.once("SIGINT", onSignal)
  }
  return globalForRunManager.__infloRunManager
}

export function withWorkspaceGitLock<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
  return getRunManager().withWorkspaceGitLock(repoKey, task)
}
