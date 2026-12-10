import { client as acpClient, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import { v4 as uuidv4 } from "uuid"
import {
  addMessage,
  deleteMessageById,
  getAgentSession,
  getExternalAgent,
  getOrCreateAgentSession,
  updateAgentSession,
  updateExternalAgent,
  updateMessage,
} from "@/server/db"
import {
  registerRun,
  registerRunSteerHandlers,
  unregisterRun,
} from "@/server/agent/runtime-store"
import {
  ANTIGRAVITY_STDOUT_AUTH_PREFIX,
  getAdvertisedAuthMethodIds,
  isAcpAuthRequiredError,
  sendAcpAuthenticate,
  withTimeout,
} from "@/server/agent/acp/acp-connection"
import { AcpClientCallbackManager } from "@/server/agent/acp/client-callbacks"
import {
  buildInfloAcpMcpServers,
  registerAcpMcpTurnSink,
  unregisterAcpMcpTurnSink,
  type AcpMcpStdioServerConfig,
} from "@/server/agent/acp/inflo-mcp-bridge"
import {
  filterAcpModeOption,
  mapApprovalPolicyToAcpMode,
} from "@/lib/acp-mode-mapping"
import {
  buildDriverLaunchSpec,
  spawnManagedAcpProcess,
} from "@/server/agent/acp/process-manager"
import {
  childStdioToWebStreams,
  raceWithChildError,
} from "@/server/agent/acp/process-utils"
import {
  getAcpSessionPool,
  isPooledSessionAlive,
  normalizeWorkspacePath,
  type PooledAcpSession,
} from "@/server/agent/acp/session-pool"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import {
  buildAcpAgentInstructions,
  buildAcpSessionNewInstructionFields,
  getAcpHarnessLabel,
  wrapAcpPromptWithInstructions,
} from "@/server/agent/instructions"
import type {
  AgentBackend,
  TurnExecutionResult,
  TurnStartInput,
} from "@/server/agent/backend"
import type {
  AcpConfigOption,
  AgentCapabilities,
  AgentMessage,
  AgentStartupPhase,
  ExternalAgentConfig,
  MessagePart,
  PlanStep,
} from "@/types/agent"

const SESSION_OP_TIMEOUT_MS = 45_000
const CANCEL_ESCALATE_MS = 10_000
const LOAD_REPLAY_GRACE_MS = 5_000

function parseAcpCapabilities(initResponse: Record<string, unknown>): AgentCapabilities {
  const caps = (initResponse.agentCapabilities || {}) as Record<string, unknown>
  const sessionCaps = (caps.sessionCapabilities || {}) as Record<string, unknown>
  return {
    supportsPersistentSession: true,
    supportsNativeResume: Boolean(sessionCaps.resume),
    supportsSessionLoad: Boolean(caps.loadSession),
    supportsMidTurnSteer: true,
    supportsModelSwitchInSession: true,
    supportsModeSwitchInSession: true,
    supportsNativeHistoryInjection: false,
    supportsNativeRollback: false,
    supportedPermissionModes: [],
  }
}

export function normalizeConfigOptions(rawResponse: Record<string, unknown>): AcpConfigOption[] {
  const out: AcpConfigOption[] = []

  if (Array.isArray(rawResponse.configOptions)) {
    for (const opt of rawResponse.configOptions as Array<Record<string, unknown>>) {
      if (!opt || typeof opt.id !== "string") continue
      const optionsArr: AcpConfigOption["options"] = []
      if (Array.isArray(opt.options)) {
        for (const item of opt.options as Array<Record<string, unknown>>) {
          if (item && typeof item.value === "string") {
            optionsArr.push({
              value: item.value,
              name: typeof item.name === "string" ? item.name : item.value,
              description: typeof item.description === "string" ? item.description : undefined,
            })
          } else if (item && Array.isArray(item.options)) {
            for (const nested of item.options as Array<Record<string, unknown>>) {
              if (nested && typeof nested.value === "string") {
                optionsArr.push({
                  value: nested.value,
                  name: typeof nested.name === "string" ? nested.name : nested.value,
                  description:
                    typeof nested.description === "string" ? nested.description : undefined,
                })
              }
            }
          }
        }
      }
      out.push({
        id: opt.id,
        name: typeof opt.name === "string" ? opt.name : opt.id,
        category: typeof opt.category === "string" ? opt.category : undefined,
        currentValue: typeof opt.currentValue === "string" ? opt.currentValue : "",
        options: optionsArr,
      })
    }
  }

  // Synthesize mode configOption if agent returned legacy `modes` object without `configOptions`
  const modes = rawResponse.modes as
    | {
        currentModeId?: string
        availableModes?: Array<{ id: string; name?: string; description?: string }>
      }
    | undefined
  if (
    modes &&
    Array.isArray(modes.availableModes) &&
    modes.availableModes.length > 0 &&
    !out.some((o) => o.category === "mode" || o.id === "mode")
  ) {
    out.push({
      id: "mode",
      name: "Mode",
      category: "mode",
      currentValue: modes.currentModeId || modes.availableModes[0].id,
      options: modes.availableModes.map((m) => ({
        value: m.id,
        name: m.name || m.id,
        description: m.description,
      })),
    })
  }

  // Synthesize model configOption if agent returned `models` object without `configOptions`
  const models = rawResponse.models as
    | {
        currentModelId?: string
        availableModels?: Array<{ modelId?: string; id?: string; name?: string; description?: string }>
      }
    | undefined
  if (
    models &&
    Array.isArray(models.availableModels) &&
    models.availableModels.length > 0 &&
    !out.some((o) => o.category === "model" || o.id === "model")
  ) {
    out.push({
      id: "model",
      name: "Model",
      category: "model",
      currentValue: models.currentModelId || "",
      options: models.availableModels
        .filter((m) => Boolean(m.modelId || m.id))
        .map((m) => ({
          value: String(m.modelId || m.id),
          name: m.name || String(m.modelId || m.id),
          description: m.description,
        })),
    })
  }

  return out.map(filterAcpModeOption)
}

function hasLegacyModesWithoutConfigOption(rawResponse: Record<string, unknown>): boolean {
  const hasNativeModeOption =
    Array.isArray(rawResponse.configOptions) &&
    (rawResponse.configOptions as Array<Record<string, unknown>>).some(
      (opt) => opt && (opt.category === "mode" || opt.id === "mode")
    )
  if (hasNativeModeOption) return false
  const modes = rawResponse.modes as { availableModes?: unknown[] } | undefined
  return Boolean(modes && Array.isArray(modes.availableModes) && modes.availableModes.length > 0)
}

function extractTextFromContentBlock(block: unknown): string {
  if (!block || typeof block !== "object") return ""
  const rec = block as Record<string, unknown>
  if (typeof rec.text === "string") return rec.text
  if (rec.content && typeof rec.content === "object") {
    return extractTextFromContentBlock(rec.content)
  }
  return ""
}

export function resolveAcpTerminalToolStatus(
  statusRaw: string
): "done" | "error" | "denied" | null {
  const normalized = statusRaw.trim().toLowerCase()
  if (
    normalized === "completed" ||
    normalized === "done" ||
    normalized === "succeeded" ||
    normalized === "success" ||
    normalized === "finished" ||
    normalized === "ok"
  ) {
    return "done"
  }
  if (normalized === "denied" || normalized === "rejected" || normalized === "declined") {
    return "denied"
  }
  if (
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "aborted" ||
    normalized === "timed_out" ||
    normalized === "timeout"
  ) {
    return "error"
  }
  return null
}

function isSettledToolStatus(status?: string): boolean {
  return status === "done" || status === "error" || status === "denied"
}

function extractToolOutputText(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === "string") return item
        if (item && typeof item === "object") {
          const r = item as Record<string, unknown>
          if (r.type === "content" && r.content) return extractTextFromContentBlock(r.content)
          if (r.type === "diff" && typeof r.path === "string") return `Edited ${r.path}`
          if (typeof r.text === "string") return r.text
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>
    if (typeof r.text === "string") return r.text
    if (typeof r.output === "string") return r.output
    try {
      return JSON.stringify(r, null, 2).slice(0, 4000)
    } catch {
      return ""
    }
  }
  return ""
}

export class AcpBackend implements AgentBackend {
  readonly id: string
  readonly kind = "acp" as const
  private activeCancels = new Map<string, () => Promise<void>>()

  constructor(agentId: string) {
    this.id = agentId
  }

  private getAgentConfig(): ExternalAgentConfig {
    const agent = getExternalAgent(this.id)
    if (!agent) {
      throw new Error(`External ACP agent "${this.id}" not found.`)
    }
    return agent
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    const agent = getExternalAgent(this.id)
    if (agent?.capabilities) {
      return {
        ...agent.capabilities,
        supportsMidTurnSteer: true,
      }
    }
    return {
      supportsPersistentSession: true,
      supportsNativeResume: false,
      supportsSessionLoad: false,
      supportsMidTurnSteer: true,
      supportsModelSwitchInSession: true,
      supportsModeSwitchInSession: true,
      supportsNativeHistoryInjection: false,
      supportsNativeRollback: false,
      supportedPermissionModes: [],
    }
  }

  private async openOrReusePooledSession(
    threadId: string,
    workspacePath: string,
    agent: ExternalAgentConfig,
    onColdLaunch?: () => void
  ): Promise<{ pooled: PooledAcpSession; spawnedNew: boolean }> {
    const pool = getAcpSessionPool()
    const normalizedWorkspace = normalizeWorkspacePath(workspacePath)
    const existing = pool.get(threadId, this.id)
    if (existing) {
      if (
        existing.normalizedWorkspacePath === normalizedWorkspace &&
        isPooledSessionAlive(existing)
      ) {
        return { pooled: existing, spawnedNew: false }
      }
      await pool.closeSession(threadId, this.id, existing)
    }

    onColdLaunch?.()

    const launchSpec = buildDriverLaunchSpec(agent, { workspacePath, injectInstructions: true })
    const managedProc = spawnManagedAcpProcess(agent, workspacePath)
    const callbacks = new AcpClientCallbackManager(workspacePath)

    const sessionRef: { current: PooledAcpSession | null } = { current: null }

    const app = acpClient({ name: `In-Flo-${agent.id}` })
      .onRequest("session/request_permission", async ({ params }) =>
        callbacks.requestPermission(params as never) as never
      )
      .onRequest("fs/read_text_file", async ({ params }) =>
        callbacks.readTextFile(params as never)
      )
      .onRequest("fs/write_text_file", async ({ params }) => {
        await callbacks.writeTextFile(params as never)
        return {}
      })
      .onRequest("terminal/create", async ({ params }) =>
        callbacks.createTerminal(params as never)
      )
      .onRequest("terminal/output", async ({ params }) =>
        callbacks.terminalOutput((params as { terminalId: string }).terminalId) as never
      )
      .onRequest("terminal/wait_for_exit", async ({ params }) =>
        callbacks.waitForTerminalExit((params as { terminalId: string }).terminalId) as never
      )
      .onRequest("terminal/kill", async ({ params }) => {
        await callbacks.killTerminal((params as { terminalId: string }).terminalId)
        return {}
      })
      .onRequest("terminal/release", async ({ params }) => {
        await callbacks.releaseTerminal((params as { terminalId: string }).terminalId)
        return {}
      })
      .onNotification("session/update", ({ params }) => {
        const s = sessionRef.current
        if (!s || s.closed) return
        pool.touch(s, { providerActivity: true })
        if (s.suppressingLoadReplay) return
        s.onSessionUpdate?.(params)
      })

    const { output, input } = childStdioToWebStreams(managedProc.child, {
      dropStdoutPrefix:
        agent.authDriver === "antigravity" ? ANTIGRAVITY_STDOUT_AUTH_PREFIX : undefined,
    })
    const connection = app.connect(ndJsonStream(output, input))

    let initRes: Record<string, unknown>
    try {
      initRes = (await raceWithChildError(
        managedProc.child,
        withTimeout(
          connection.agent.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {
              fs: { readTextFile: true, writeTextFile: true },
              terminal: true,
            },
            clientInfo: { name: "In-Flo", version: "1.0.0" },
          }),
          launchSpec.initTimeoutMs,
          `${agent.name} did not respond to ACP initialize within ${Math.round(launchSpec.initTimeoutMs / 1000)}s.`
        ),
        agent.name
      )) as unknown as Record<string, unknown>

      // Antigravity requires eager ACP `authenticate` before session/new to select its credential source.
      if (agent.authDriver === "antigravity") {
        await sendAcpAuthenticate({
          connection,
          child: managedProc.child,
          agentName: agent.name,
          methodId: agent.authMethodId === "gemini-api-key" ? "gemini-api-key" : "oauth-personal",
          timeoutMs: SESSION_OP_TIMEOUT_MS,
        })
      }
    } catch (err) {
      connection.close()
      await managedProc.close(1500)
      if (isAcpAuthRequiredError(err)) throw err
      const tail = managedProc.getStderrTail()
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}${tail ? `\n\nAgent stderr:\n${tail}` : ""}`
      )
    }

    const capabilities = parseAcpCapabilities(initRes)
    const advertisedAuthMethods = getAdvertisedAuthMethodIds(initRes)

    const pooled: PooledAcpSession = {
      key: `${threadId}:${this.id}`,
      threadId,
      agentId: this.id,
      workspacePath,
      normalizedWorkspacePath: normalizedWorkspace,
      process: managedProc,
      connection,
      callbacks,
      nativeSessionId: null,
      capabilities,
      initResponse: initRes,
      nativeInstructionsDelivered: launchSpec.nativeInstructionsInjected,
      lastDeliveredInstructions: null,
      advertisedAuthMethods,
      configOptions: [],
      usesLegacyModeMethod: false,
      configOptionUpdates: 0,
      activeTurn: false,
      suppressingLoadReplay: false,
      onSessionUpdate: null,
      idleGeneration: 0,
      idleTimer: null,
      pinnedSinceMs: null,
      lastActivityAt: Date.now(),
      closed: false,
    }
    sessionRef.current = pooled
    pool.set(pooled)

    // Evict from pool automatically if the child process exits unexpectedly
    managedProc.child.once("exit", () => {
      if (!pooled.closed) {
        void pool.closeSession(threadId, this.id, pooled)
      }
    })

    const dbSession = getOrCreateAgentSession({
      threadId,
      agentId: this.id,
      driverKind: "acp",
      workspacePath,
    })
    updateAgentSession(dbSession.id, {
      negotiatedCapabilities: capabilities,
      workspacePath,
    })
    updateExternalAgent(agent.id, { capabilities })

    return { pooled, spawnedNew: true }
  }

  private async openNewNativeSession(
    pooled: PooledAcpSession,
    agent: ExternalAgentConfig,
    workspacePath: string,
    mcpServers: AcpMcpStdioServerConfig[]
  ): Promise<Record<string, unknown>> {
    const sessionInstructions = pooled.nativeInstructionsDelivered
      ? { extraParams: {}, deliveredNatively: false }
      : buildAcpSessionNewInstructionFields({
          driver: agent.authDriver,
          agentName: agent.name,
          initRes: pooled.initResponse,
          workspacePath,
        })

    const requestNew = async () =>
      (await raceWithChildError(
        pooled.process.child,
        withTimeout(
          pooled.connection.agent.request("session/new", {
            cwd: workspacePath,
            mcpServers,
            ...sessionInstructions.extraParams,
          }),
          SESSION_OP_TIMEOUT_MS,
          "session/new timed out"
        ),
        agent.name
      )) as unknown as Record<string, unknown>

    const finish = (res: Record<string, unknown>) => {
      if (sessionInstructions.deliveredNatively) {
        pooled.nativeInstructionsDelivered = true
      }
      pooled.lastDeliveredInstructions = null
      return res
    }

    try {
      return finish(await requestNew())
    } catch (err) {
      if (
        agent.authDriver !== "antigravity" &&
        isAcpAuthRequiredError(err) &&
        agent.authMethodId &&
        pooled.advertisedAuthMethods.has(agent.authMethodId)
      ) {
        await sendAcpAuthenticate({
          connection: pooled.connection,
          child: pooled.process.child,
          agentName: agent.name,
          methodId: agent.authMethodId,
          timeoutMs: SESSION_OP_TIMEOUT_MS,
        })
        return finish(await requestNew())
      }
      throw err
    }
  }

  /**
   * Apply a single ACP config option cleanly, matching T3 Code's AcpSessionRuntime.setConfigOption:
   * - No-ops without an RPC when the live session's `currentValue` already matches.
   * - Guards against overwriting newer agent-pushed `config_option_update` notifications.
   * - Optimistically updates `currentValue` when the agent's RPC response omits `configOptions`.
   */
  private async applySessionConfigOption(
    pooled: PooledAcpSession,
    configId: string,
    value: string
  ): Promise<boolean> {
    if (!value || !pooled.nativeSessionId) return false
    const existing = pooled.configOptions.find((o) => o.id === configId)
    const isModelOption = existing?.category === "model" || configId === "model"
    if (isModelOption && value === "default") return false
    if (existing && existing.options.length > 0 && !existing.options.some((x) => x.value === value)) {
      return false
    }
    if (existing && existing.currentValue === value) {
      return false
    }

    const updatesBefore = pooled.configOptionUpdates
    let setRes: Record<string, unknown> | null = null

    try {
      if (configId === "mode" && pooled.usesLegacyModeMethod) {
        await pooled.connection.agent.request("session/set_mode", {
          sessionId: pooled.nativeSessionId,
          modeId: value,
        })
      } else {
        try {
          setRes = (await pooled.connection.agent.request("session/set_config_option", {
            sessionId: pooled.nativeSessionId,
            configId,
            value,
          })) as unknown as Record<string, unknown>
        } catch (err) {
          if (configId === "mode") {
            await pooled.connection.agent.request("session/set_mode", {
              sessionId: pooled.nativeSessionId,
              modeId: value,
            })
            pooled.usesLegacyModeMethod = true
          } else {
            throw err
          }
        }
      }
    } catch (err) {
      console.warn(`[In-Flo ACP] Skipping unsupported config option ${configId}=${value}:`, err)
      return false
    }

    // Do not overwrite fresher agent-pushed updates received while the write was in flight
    if (pooled.configOptionUpdates !== updatesBefore) {
      return false
    }

    const refreshed = setRes ? normalizeConfigOptions(setRes) : []
    if (refreshed.length > 0) {
      pooled.configOptions = refreshed
      return true
    }

    if (existing) {
      pooled.configOptions = pooled.configOptions.map((o) =>
        o.id === configId ? { ...o, currentValue: value } : o
      )
      return true
    }

    return false
  }

  async startTurn(input: TurnStartInput): Promise<TurnExecutionResult> {
    const agent = this.getAgentConfig()
    const workspacePath = input.workspacePath
    if (!workspacePath) {
      const msg = `${agent.name} requires an active Code workspace folder.`
      input.emit({ type: "run_error", error: msg })
      return { status: "failed", errorMessage: msg, refusedBeforePrompt: true }
    }

    const startTime = Date.now()
    const assistantMsgId = input.assistantMessageId || uuidv4()
    const pool = getAcpSessionPool()
    const dbSession = getOrCreateAgentSession({
      threadId: input.threadId,
      agentId: this.id,
      driverKind: "acp",
      workspacePath,
    })

    const runAbort = new AbortController()
    registerRun(input.runId, input.threadId, runAbort)

    interface QueuedAcpSteer {
      id: string
      displayContent: string
      promptContent: string
      createdAt: string
    }
    const queuedSteers: QueuedAcpSteer[] = []
    let acceptingSteers = true
    let steerCancelPending = false

    let turnState: "before_prompt" | "prompt_sent" | "streaming" | "settled" = "before_prompt"
    let cancelRequested = input.signal.aborted
    let pooled: PooledAcpSession | null = null
    let fallbackHandoffId: string | null = null

    let currentAssistantMsgId = assistantMsgId
    let segmentStartTime = startTime
    let messageParts: MessagePart[] = input.handoffDivider
      ? [{ type: "handoff_divider", ...input.handoffDivider }]
      : []
    let finalText = ""
    const toolStartTimes = new Map<string, number>()
    let thinkingStartMs: number | null = null
    let currentThinkingPartIdx: number | null = null
    let contextUsage: { usedTokens?: number; maxTokens?: number } | undefined

    registerRunSteerHandlers(input.runId, {
      steer: async (steerInput) => {
        if (!acceptingSteers || cancelRequested || runAbort.signal.aborted) {
          throw new Error("Run is no longer accepting steer messages")
        }
        const displayContent = steerInput.content.trim()
        const fileNames = Array.isArray(steerInput.files)
          ? steerInput.files.map((f) => f.name).filter(Boolean)
          : []
        const promptContent =
          fileNames.length > 0
            ? `[Attached files: ${fileNames.join(", ")}]\n\n${displayContent}`
            : displayContent

        const steerId = steerInput.steerId?.trim() || uuidv4()
        const createdAt = new Date().toISOString()
        queuedSteers.push({
          id: steerId,
          displayContent,
          promptContent,
          createdAt,
        })

        input.emit({
          type: "steer_queued",
          steerId,
          content: displayContent,
          createdAt,
        })

        // If an ACP session/prompt is currently in flight, cooperatively cancel it so
        // the live session stops its current step and immediately processes the steer.
        if (
          (turnState === "prompt_sent" || turnState === "streaming") &&
          pooled &&
          !pooled.closed &&
          pooled.nativeSessionId &&
          !steerCancelPending
        ) {
          steerCancelPending = true
          pooled.callbacks.cancelPendingApprovalsForSteer()
          void pooled.connection.agent
            .notify("session/cancel", { sessionId: pooled.nativeSessionId })
            .catch(() => {})
        }

        return { steerId, createdAt }
      },
      removeSteer: (steerId) => {
        const idx = queuedSteers.findIndex((item) => item.id === steerId)
        if (idx === -1) return false
        queuedSteers.splice(idx, 1)
        input.emit({ type: "steer_removed", steerId })
        return true
      },
      clearSteers: () => {
        acceptingSteers = false
        queuedSteers.length = 0
      },
    })

    const finalizeThinking = () => {
      if (thinkingStartMs !== null && currentThinkingPartIdx !== null) {
        const target = messageParts[currentThinkingPartIdx]
        if (target && target.type === "thinking") {
          const durationMs = Math.max(100, Date.now() - thinkingStartMs)
          target.durationMs = durationMs
          input.emit({ type: "thinking_done", durationMs })
        }
      }
      thinkingStartMs = null
      currentThinkingPartIdx = null
    }

    const upsertToolPart = (
      callId: string,
      updater: (
        prev?: Extract<MessagePart, { type: "tool_call" }>
      ) => Extract<MessagePart, { type: "tool_call" }>
    ) => {
      const idx = messageParts.findIndex((p) => p.type === "tool_call" && p.callId === callId)
      if (idx >= 0) {
        messageParts[idx] = updater(messageParts[idx] as Extract<MessagePart, { type: "tool_call" }>)
      } else {
        messageParts.push(updater(undefined))
      }
    }

    const finalizeOpenToolCalls = (fallbackStatus: "done" | "error") => {
      finalizeThinking()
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
            status: fallbackStatus,
            approvalId: undefined,
            durationMs,
          }
          messageParts[i] = settledPart
          input.emit({
            type: "tool_end",
            callId: part.callId,
            status: fallbackStatus,
            output: settledPart.output || "",
            durationMs,
          })
        }
      }
    }

    const registerCancel = () => {
      this.activeCancels.set(input.runId, async () => {
        cancelRequested = true
        if (!pooled || pooled.closed) return
        if (turnState === "prompt_sent" || turnState === "streaming") {
          if (pooled.nativeSessionId) {
            try {
              await pooled.connection.agent.notify("session/cancel", {
                sessionId: pooled.nativeSessionId,
              })
            } catch {
              // ignore notify error
            }
          }
        }
      })
    }
    registerCancel()

    const onAbort = () => {
      cancelRequested = true
      acceptingSteers = false
      runAbort.abort()
      void this.activeCancels.get(input.runId)?.()
    }
    input.signal.addEventListener("abort", onAbort, { once: true })

    const resolvedModelName = input.modelId || agent.defaultModel || agent.name

    const deliverSteersAndRotateSegment = (
      drained: QueuedAcpSteer[],
      opts: { isBeforeFirstPrompt: boolean; wasInterruptedForSteer: boolean }
    ) => {
      if (!opts.isBeforeFirstPrompt) {
        finalizeOpenToolCalls(opts.wasInterruptedForSteer ? "error" : "done")
      }

      let previousAssistantMessage: AgentMessage | undefined
      let discardEmptyAssistantId: string | undefined

      const hasAssistantOutput = messageParts.length > 0 || finalText.length > 0
      if (hasAssistantOutput) {
        const segDurationMs = Date.now() - segmentStartTime
        updateMessage(currentAssistantMsgId, {
          content: finalText,
          parts: messageParts,
          durationMs: segDurationMs,
        })
        previousAssistantMessage = {
          id: currentAssistantMsgId,
          threadId: input.threadId,
          role: "assistant",
          content: finalText,
          parts: messageParts,
          model: resolvedModelName,
          provider: "acp",
          runId: input.runId,
          agentId: this.id,
          runOrdinal: input.runOrdinal,
          durationMs: segDurationMs,
          createdAt: new Date(segmentStartTime).toISOString(),
        }
      } else {
        deleteMessageById(currentAssistantMsgId)
        discardEmptyAssistantId = currentAssistantMsgId
      }

      for (let i = 0; i < drained.length; i++) {
        const steerItem = drained[i]
        const deliveredAt = new Date().toISOString()
        const persistedUserMsg = addMessage(input.threadId, {
          id: steerItem.id,
          role: "user",
          content: steerItem.displayContent,
          parts: [{ type: "text", text: steerItem.displayContent }],
          runId: input.runId,
          agentId: this.id,
          createdAt: deliveredAt,
        })
        input.emit({
          type: "steer_delivered",
          steerId: steerItem.id,
          message: persistedUserMsg,
          previousAssistantMessage: i === 0 ? previousAssistantMessage : undefined,
          discardEmptyAssistantId: i === 0 ? discardEmptyAssistantId : undefined,
        })
      }

      const nextAssistantId = uuidv4()
      currentAssistantMsgId = nextAssistantId
      segmentStartTime = Date.now()
      messageParts = []
      finalText = ""
      toolStartTimes.clear()
      thinkingStartMs = null
      currentThinkingPartIdx = null

      addMessage(input.threadId, {
        id: nextAssistantId,
        role: "assistant",
        content: "",
        parts: [],
        model: resolvedModelName,
        provider: "acp",
        runId: input.runId,
        agentId: this.id,
      })

      input.emit({
        type: "assistant_turn_started",
        messageId: nextAssistantId,
        model: resolvedModelName,
        provider: "acp",
      })
    }

    let activeStartupPhase: AgentStartupPhase | null = null
    const reportStartupPhase = (phase: AgentStartupPhase | null) => {
      if (activeStartupPhase === phase) return
      activeStartupPhase = phase
      input.emit({
        type: "session_phase",
        phase,
        agentId: this.id,
        agentName: agent.name,
      })
    }

    try {
      // Emit run_started immediately so the UI binds runId + messageId and can render
      // cold-launch / resume phase indicators before the first model token arrives.
      input.emit({
        type: "run_started",
        runId: input.runId,
        messageId: assistantMsgId,
        model: resolvedModelName,
        provider: "acp",
        agentId: this.id,
        runOrdinal: input.runOrdinal,
        steerable: true,
      })

      const opened = await this.openOrReusePooledSession(
        input.threadId,
        workspacePath,
        agent,
        () => reportStartupPhase("launch")
      )
      pooled = opened.pooled
      pool.pinActiveTurn(pooled, true)
      pooled.callbacks.setActiveTurn({
        threadId: input.threadId,
        runId: input.runId,
        approvalPolicy: input.approvalPolicy,
        signal: input.signal,
        emit: (event) => {
          if (event.type === "tool_approval_required") {
            finalizeThinking()
            if (!toolStartTimes.has(event.callId)) {
              toolStartTimes.set(event.callId, Date.now())
            }
            upsertToolPart(event.callId, (prev) => ({
              type: "tool_call",
              callId: event.callId,
              name: prev?.name || event.name,
              args: Object.keys(event.args).length > 0 ? event.args : prev?.args || {},
              status: "awaiting_approval",
              approvalId: event.approvalId,
              diff: event.diff ?? prev?.diff,
              summary: event.summary ?? prev?.summary,
              output: prev?.output,
            }))
          } else if (event.type === "tool_approval_resolved") {
            upsertToolPart(event.callId, (prev) => {
              const base: Extract<MessagePart, { type: "tool_call" }> = prev || {
                type: "tool_call",
                callId: event.callId,
                name: "tool",
                args: {},
                status: "running",
              }
              if (event.decision === "deny") {
                const started = toolStartTimes.get(event.callId)
                return {
                  ...base,
                  status: "denied",
                  approvalId: undefined,
                  output: base.output || "Action denied by user.",
                  durationMs:
                    base.durationMs ?? (started !== undefined ? Math.max(0, Date.now() - started) : 0),
                }
              }
              return {
                ...base,
                status: isSettledToolStatus(base.status) ? base.status : "running",
                approvalId: undefined,
              }
            })
          }
          input.emit(event)
        },
        onWaitingForUser: input.onWaitingForUser,
      })

      if (cancelRequested) {
        return { status: "cancelled", refusedBeforePrompt: true }
      }

      // Register active turn sink & build In-Flo stdio MCP server (html_render + thread_* tools)
      await registerAcpMcpTurnSink(input.threadId, this.id, {
        onHtmlRender: (payload) => {
          finalizeThinking()
          messageParts.push({ type: "html_render", ...payload })
          input.emit({ type: "html_render", ...payload })
        },
      })
      const mcpServers = await buildInfloAcpMcpServers(input.threadId, this.id)

      // Open, resume, or load native ACP session
      let promptTextToSend = input.promptText
      let openedNewAfterFailedResume = false
      let sessionMetaResponse: Record<string, unknown> = {}

      if (pooled.nativeSessionId && pooled.nativeSessionId === dbSession.nativeSessionId) {
        // Already live & attached — warm reuse, no session/new or startup phase needed!
      } else if (dbSession.nativeSessionId && dbSession.status !== "broken") {
        let resumed = false
        reportStartupPhase("resume")
        // Prefer session/resume over session/load to avoid replay storms
        if (pooled.capabilities.supportsNativeResume) {
          try {
            sessionMetaResponse = (await raceWithChildError(
              pooled.process.child,
              Promise.race([
                pooled.connection.agent.request("session/resume", {
                  sessionId: dbSession.nativeSessionId,
                  cwd: workspacePath,
                  mcpServers,
                }),
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error("session/resume timed out")), SESSION_OP_TIMEOUT_MS)
                ),
              ]),
              agent.name
            )) as unknown as Record<string, unknown>
            pooled.nativeSessionId = dbSession.nativeSessionId
            resumed = true
          } catch (err) {
            if (isAcpAuthRequiredError(err)) throw err
            // Fall through to session/load or fresh session/new
          }
        }

        if (!resumed && pooled.capabilities.supportsSessionLoad) {
          pooled.suppressingLoadReplay = true
          const replayGraceTimer = setTimeout(() => {
            if (pooled) pooled.suppressingLoadReplay = false
          }, LOAD_REPLAY_GRACE_MS)
          try {
            sessionMetaResponse = (await raceWithChildError(
              pooled.process.child,
              Promise.race([
                pooled.connection.agent.request("session/load", {
                  sessionId: dbSession.nativeSessionId,
                  cwd: workspacePath,
                  mcpServers,
                }),
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error("session/load timed out")), SESSION_OP_TIMEOUT_MS)
                ),
              ]),
              agent.name
            )) as unknown as Record<string, unknown>
            pooled.nativeSessionId = dbSession.nativeSessionId
            resumed = true
          } catch (err) {
            if (isAcpAuthRequiredError(err)) throw err
          } finally {
            clearTimeout(replayGraceTimer)
            pooled.suppressingLoadReplay = false
          }
        }

        if (!resumed) {
          openedNewAfterFailedResume = true
          const created = await this.openNewNativeSession(pooled, agent, workspacePath, mcpServers)
          pooled.nativeSessionId = String(created.sessionId || "")
          sessionMetaResponse = created
        }
      } else {
        if (!opened.spawnedNew) {
          reportStartupPhase("launch")
        }
        const created = await this.openNewNativeSession(pooled, agent, workspacePath, mcpServers)
        pooled.nativeSessionId = String(created.sessionId || "")
        sessionMetaResponse = created
      }

      if (!pooled.nativeSessionId) {
        throw new Error(`${agent.name} returned an empty ACP session ID.`)
      }

      const discoveredOptions = normalizeConfigOptions(sessionMetaResponse)
      if (discoveredOptions.length > 0) {
        pooled.configOptions = discoveredOptions
        pooled.usesLegacyModeMethod = hasLegacyModesWithoutConfigOption(sessionMetaResponse)
        updateAgentSession(dbSession.id, {
          nativeSessionId: pooled.nativeSessionId,
          configOptions: discoveredOptions,
          status: "active",
        })
        updateExternalAgent(agent.id, { advertisedConfigOptions: discoveredOptions })
        input.emit({ type: "config_options_updated", configOptions: discoveredOptions })
      } else {
        updateAgentSession(dbSession.id, {
          nativeSessionId: pooled.nativeSessionId,
          status: "active",
        })
      }

      // If native resume failed, transparently build a resume_fallback handoff!
      if (openedNewAfterFailedResume && input.buildResumeFallbackPrompt) {
        const fallback = await input.buildResumeFallbackPrompt(pooled.nativeSessionId)
        if (fallback) {
          promptTextToSend = fallback.promptText
          fallbackHandoffId = fallback.handoffId
          messageParts.unshift({ type: "handoff_divider", ...fallback.divider })
          input.emit({ type: "handoff_applied", ...fallback.divider })
        }
      }

      // Apply requested model / mode / config overrides (no-op when live session already matches)
      const overrides: Record<string, string> = { ...(input.configOverrides || {}) }

      // Map In-Flo's unified restriction selector (`approvalPolicy`) to the ACP agent's permission mode
      const modeOpt = pooled.configOptions.find(
        (o) => o.category === "mode" || o.id === "mode"
      )
      if (modeOpt) {
        delete overrides[modeOpt.id]
        const mappedMode = mapApprovalPolicyToAcpMode(input.approvalPolicy, modeOpt)
        if (mappedMode && modeOpt.currentValue !== mappedMode) {
          overrides[modeOpt.id] = mappedMode
        }
      }

      if (input.modelId && input.modelId !== "default") {
        const modelOpt = pooled.configOptions.find(
          (o) => o.category === "model" || o.id === "model"
        )
        const modelKey = modelOpt?.id || "model"
        if (!overrides[modelKey] && modelOpt && modelOpt.currentValue !== input.modelId) {
          overrides[modelKey] = input.modelId
        }
      }

      let configChanged = false
      for (const [configId, value] of Object.entries(overrides)) {
        const changed = await this.applySessionConfigOption(pooled, configId, value)
        if (changed) configChanged = true
      }
      if (configChanged && pooled.configOptions.length > 0) {
        updateAgentSession(dbSession.id, { configOptions: pooled.configOptions })
        input.emit({ type: "config_options_updated", configOptions: pooled.configOptions })
      }

      if (cancelRequested) {
        return { status: "cancelled", refusedBeforePrompt: true }
      }

      // Session is live, attached, and configured — clear any startup phase before prompting.
      reportStartupPhase(null)

      // Attach live session/update mapper
      pooled.onSessionUpdate = (notification: unknown) => {
        if (turnState === "prompt_sent") turnState = "streaming"
        const notif = notification as { update?: Record<string, unknown> }
        const update = notif?.update
        if (!update || typeof update !== "object") return
        const kind = String(update.sessionUpdate || "")

        if (kind === "agent_message_chunk") {
          const text = extractTextFromContentBlock(update.content)
          if (text) {
            finalizeThinking()
            const last = messageParts[messageParts.length - 1]
            if (last && last.type === "text") {
              last.text += text
              finalText += text
            } else {
              if (
                finalText.trim().length > 0 &&
                !finalText.endsWith("\n") &&
                !text.startsWith("\n")
              ) {
                finalText += "\n\n"
              }
              finalText += text
              messageParts.push({ type: "text", text })
            }
            input.emit({ type: "text_delta", delta: text })
          }
        } else if (kind === "agent_thought_chunk") {
          const text = extractTextFromContentBlock(update.content)
          if (text) {
            if (thinkingStartMs === null) thinkingStartMs = Date.now()
            const elapsed = Math.max(100, Date.now() - thinkingStartMs)
            const last = messageParts[messageParts.length - 1]
            if (last && last.type === "thinking") {
              last.text += text
              last.durationMs = elapsed
              currentThinkingPartIdx = messageParts.length - 1
            } else {
              messageParts.push({ type: "thinking", text, durationMs: elapsed })
              currentThinkingPartIdx = messageParts.length - 1
            }
            input.emit({ type: "thinking_delta", delta: text })
          }
        } else if (kind === "tool_call") {
          finalizeThinking()
          const callId = String(update.toolCallId || uuidv4())
          const existing = messageParts.find(
            (p): p is Extract<MessagePart, { type: "tool_call" }> =>
              p.type === "tool_call" && p.callId === callId
          )
          const name = existing?.name || String(update.title || update.kind || "tool")
          const incomingArgs =
            update.rawInput && typeof update.rawInput === "object"
              ? (update.rawInput as Record<string, unknown>)
              : undefined
          const args = incomingArgs || existing?.args || {}
          const summary =
            typeof update.title === "string" ? update.title : existing?.summary
          const terminalStatus = resolveAcpTerminalToolStatus(String(update.status || ""))
          const outputText = extractToolOutputText(update.rawOutput ?? update.content)

          if (!toolStartTimes.has(callId)) {
            toolStartTimes.set(callId, Date.now())
          }

          if (terminalStatus) {
            const started = toolStartTimes.get(callId) ?? Date.now()
            const durationMs = existing?.durationMs ?? Math.max(0, Date.now() - started)
            const finalOutput = outputText || existing?.output || ""
            const finalStatus = existing?.status === "denied" ? "denied" : terminalStatus
            upsertToolPart(callId, (prev) => ({
              type: "tool_call",
              callId,
              name: prev?.name || name,
              args: incomingArgs || prev?.args || {},
              status: finalStatus,
              approvalId: undefined,
              output: finalOutput,
              summary: summary ?? prev?.summary,
              durationMs,
            }))
            if (!existing) {
              input.emit({ type: "tool_start", callId, name, args, summary })
            }
            input.emit({
              type: "tool_end",
              callId,
              status: finalStatus,
              output: finalOutput,
              durationMs,
            })
          } else if (
            (existing && (isSettledToolStatus(existing.status) || existing.status === "awaiting_approval")) ||
            pooled?.callbacks.isAwaitingApproval(callId)
          ) {
            // Do not regress a completed or approval-blocked tool call back to "running"
            upsertToolPart(callId, (prev) => ({
              type: "tool_call",
              callId,
              name: prev?.name || name,
              args: incomingArgs || prev?.args || {},
              status: prev?.status ?? "awaiting_approval",
              approvalId: prev?.approvalId,
              summary: summary ?? prev?.summary,
              output: outputText || prev?.output,
              durationMs: prev?.durationMs,
            }))
          } else {
            upsertToolPart(callId, (prev) => ({
              type: "tool_call",
              callId,
              name: prev?.name || name,
              args: incomingArgs || prev?.args || {},
              status: "running",
              output: outputText || prev?.output,
              summary: summary ?? prev?.summary,
            }))
            input.emit({ type: "tool_start", callId, name, args, summary })
            if (outputText) {
              input.emit({ type: "tool_update", callId, output: outputText })
            }
          }
        } else if (kind === "tool_call_update") {
          finalizeThinking()
          const callId = String(update.toolCallId || "")
          if (!callId) return
          if (!toolStartTimes.has(callId)) {
            toolStartTimes.set(callId, Date.now())
          }
          const existing = messageParts.find(
            (p): p is Extract<MessagePart, { type: "tool_call" }> =>
              p.type === "tool_call" && p.callId === callId
          )
          const terminalStatus = resolveAcpTerminalToolStatus(String(update.status || ""))
          const outputText = extractToolOutputText(update.rawOutput ?? update.content)
          const incomingArgs =
            update.rawInput && typeof update.rawInput === "object"
              ? (update.rawInput as Record<string, unknown>)
              : undefined
          const fallbackName = existing?.name || String(update.title || update.kind || "tool")
          const summary =
            typeof update.title === "string" ? update.title : existing?.summary

          if (terminalStatus) {
            const started = toolStartTimes.get(callId) ?? Date.now()
            const durationMs = Math.max(0, Date.now() - started)
            const finalOutput = outputText || existing?.output || ""
            const finalStatus = existing?.status === "denied" ? "denied" : terminalStatus
            upsertToolPart(callId, (prev) => ({
              type: "tool_call",
              callId,
              name: prev?.name || fallbackName,
              args: incomingArgs || prev?.args || {},
              status: finalStatus,
              approvalId: undefined,
              output: finalOutput,
              summary: summary ?? prev?.summary,
              durationMs,
            }))
            if (!existing) {
              input.emit({
                type: "tool_start",
                callId,
                name: fallbackName,
                args: incomingArgs || {},
                summary,
              })
            }
            input.emit({
              type: "tool_end",
              callId,
              status: finalStatus,
              output: finalOutput,
              durationMs,
            })
          } else if (outputText || incomingArgs || typeof update.title === "string") {
            const awaitingApproval =
              existing?.status === "awaiting_approval" ||
              Boolean(pooled?.callbacks.isAwaitingApproval(callId))
            const nextStatus =
              existing && isSettledToolStatus(existing.status)
                ? existing.status
                : awaitingApproval
                  ? "awaiting_approval"
                  : "running"
            upsertToolPart(callId, (prev) => ({
              type: "tool_call",
              callId,
              name: prev?.name || fallbackName,
              args: incomingArgs || prev?.args || {},
              status: nextStatus,
              approvalId: nextStatus === "awaiting_approval" ? prev?.approvalId : undefined,
              output: outputText || prev?.output,
              summary: summary ?? prev?.summary,
              durationMs: prev?.durationMs,
            }))
            if (!existing && !awaitingApproval) {
              input.emit({
                type: "tool_start",
                callId,
                name: fallbackName,
                args: incomingArgs || {},
                summary,
              })
            }
            if (outputText) {
              input.emit({ type: "tool_update", callId, output: outputText })
            }
          }
        } else if (kind === "plan") {
          finalizeThinking()
          const entries = Array.isArray(update.entries)
            ? (update.entries as Array<Record<string, unknown>>)
            : []
          const steps: PlanStep[] = entries.map((e, i) => ({
            id: String(i + 1),
            title: String(e.content || e.title || ""),
            status:
              e.status === "completed"
                ? "done"
                : e.status === "in_progress"
                  ? "in_progress"
                  : e.status === "failed"
                    ? "failed"
                    : "pending",
          }))
          const idx = messageParts.findIndex((p) => p.type === "plan")
          if (idx >= 0) messageParts[idx] = { type: "plan", steps }
          else messageParts.push({ type: "plan", steps })
          input.emit({ type: "plan_update", steps })
        } else if (kind === "config_option_update" || kind === "current_mode_update") {
          if (pooled) {
            pooled.configOptionUpdates += 1
            const nextOpts = normalizeConfigOptions(update)
            if (nextOpts.length > 0) {
              pooled.configOptions = nextOpts
              updateAgentSession(dbSession.id, { configOptions: nextOpts })
              updateExternalAgent(agent.id, { advertisedConfigOptions: nextOpts })
              input.emit({ type: "config_options_updated", configOptions: nextOpts })
            } else if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
              const modeId = update.currentModeId
              const updated = pooled.configOptions.map((o) =>
                o.category === "mode" || o.id === "mode" ? { ...o, currentValue: modeId } : o
              )
              pooled.configOptions = updated
              updateAgentSession(dbSession.id, { configOptions: updated })
              input.emit({ type: "config_options_updated", configOptions: updated })
            }
          }
        } else if (kind === "usage_update") {
          const used = Number(update.used ?? update.usedTokens ?? 0)
          const size = Number(update.size ?? update.maxTokens ?? 0)
          if (used > 0 || size > 0) {
            contextUsage = {
              ...(used > 0 ? { usedTokens: used } : {}),
              ...(size > 0 ? { maxTokens: size } : {}),
            }
          }
        }
      }

      // Send session/prompt loop (supports mid-turn steering via cooperative session/cancel + follow-up prompt)
      await input.onPromptAccepted?.(pooled.nativeSessionId, fallbackHandoffId)

      // For ACP CLIs without a native CLI/session system-prompt channel (e.g. Claude Code ACP,
      // OpenCode ACP, or older Antigravity binaries), prepend concise In-Flo instructions on the
      // first turn or when workspace/model/policy changes (never wrapping leading `/` commands).
      if (!pooled.nativeInstructionsDelivered) {
        const acpInstructions = buildAcpAgentInstructions({
          harness: getAcpHarnessLabel(agent.authDriver, agent.name),
          workspacePath,
          model: resolvedModelName,
          approvalPolicy: input.approvalPolicy,
        })
        const wrapped = wrapAcpPromptWithInstructions({
          prompt: promptTextToSend,
          instructions: acpInstructions,
          previousInstructions: pooled.lastDeliveredInstructions,
        })
        promptTextToSend = wrapped.text
        if (wrapped.delivered !== null) {
          pooled.lastDeliveredInstructions = wrapped.delivered
        }
      }

      // If steering messages arrived while the session was launching/resuming, deliver them now
      // and combine them with the initial prompt so we don't waste a round-trip.
      let nextPromptText: string | null = promptTextToSend
      if (queuedSteers.length > 0 && !cancelRequested) {
        const earlyDrained = queuedSteers.splice(0, queuedSteers.length)
        deliverSteersAndRotateSegment(earlyDrained, {
          isBeforeFirstPrompt: true,
          wasInterruptedForSteer: false,
        })
        const earlySteerText = earlyDrained.map((s) => s.promptContent).join("\n\n")
        nextPromptText = `${promptTextToSend}\n\n[User follow-up]:\n${earlySteerText}`
      }

      let lastPromptRes: { stopReason?: string; escalated?: boolean } = {}

      while (nextPromptText !== null && !cancelRequested) {
        steerCancelPending = false
        turnState = "prompt_sent"

        const promptPromise = raceWithChildError(
          pooled.process.child,
          pooled.connection.agent.request("session/prompt", {
            sessionId: pooled.nativeSessionId,
            prompt: [{ type: "text", text: nextPromptText }],
          }),
          agent.name
        )

        let cancelTimeout: ReturnType<typeof setTimeout> | null = null
        let onAbortForEscalate: (() => void) | null = null
        const cancelEscalatePromise = new Promise<{ stopReason: "cancelled"; escalated: true }>(
          (resolve) => {
            const startCancelTimer = () => {
              if (cancelTimeout) return
              cancelTimeout = setTimeout(() => {
                resolve({ stopReason: "cancelled", escalated: true })
              }, CANCEL_ESCALATE_MS)
            }
            onAbortForEscalate = startCancelTimer
            if (cancelRequested) startCancelTimer()
            input.signal.addEventListener("abort", startCancelTimer, { once: true })
          }
        )

        try {
          lastPromptRes = (await Promise.race([
            promptPromise,
            cancelEscalatePromise,
          ])) as { stopReason?: string; escalated?: boolean }
        } catch (promptErr) {
          if (cancelTimeout) clearTimeout(cancelTimeout)
          if (onAbortForEscalate) {
            input.signal.removeEventListener("abort", onAbortForEscalate)
          }
          const errRec = promptErr as { code?: number; message?: string } | null
          const errMsg = String(errRec?.message || promptErr || "").toLowerCase()
          const isCancelErr =
            errRec?.code === -32800 ||
            errMsg.includes("cancel") ||
            errMsg.includes("abort")
          if (
            steerCancelPending &&
            !cancelRequested &&
            isCancelErr &&
            isPooledSessionAlive(pooled)
          ) {
            lastPromptRes = { stopReason: "cancelled" }
          } else {
            throw promptErr
          }
        }

        if (cancelTimeout) clearTimeout(cancelTimeout)
        if (onAbortForEscalate) {
          input.signal.removeEventListener("abort", onAbortForEscalate)
        }

        if (lastPromptRes?.escalated) {
          turnState = "settled"
          acceptingSteers = false
          // Agent ignored session/cancel past 10s — force-kill & mark broken
          finalizeOpenToolCalls("error")
          await pool.closeSession(input.threadId, this.id, pooled)
          updateAgentSession(dbSession.id, { status: "broken" })
          const durationMs = Date.now() - segmentStartTime
          updateMessage(currentAssistantMsgId, {
            content: finalText,
            parts: messageParts,
            durationMs,
          })
          const partialMsg: AgentMessage = {
            id: currentAssistantMsgId,
            threadId: input.threadId,
            role: "assistant",
            content: finalText,
            parts: messageParts,
            model: resolvedModelName,
            provider: "acp",
            runId: input.runId,
            agentId: this.id,
            runOrdinal: input.runOrdinal,
            durationMs,
            createdAt: new Date(segmentStartTime).toISOString(),
          }
          input.emit({ type: "run_interrupted", message: partialMsg })
          return {
            status: "interrupted",
            assistantMessage: partialMsg,
            nativeSessionId: null,
            contextUsage,
          }
        }

        if (cancelRequested) {
          break
        }

        if (queuedSteers.length > 0) {
          const drained = queuedSteers.splice(0, queuedSteers.length)
          deliverSteersAndRotateSegment(drained, {
            isBeforeFirstPrompt: false,
            wasInterruptedForSteer: steerCancelPending,
          })
          nextPromptText = drained.map((s) => s.promptContent).join("\n\n")
        } else {
          nextPromptText = null
        }
      }

      acceptingSteers = false
      turnState = "settled"

      const isCancelled =
        cancelRequested || (lastPromptRes?.stopReason === "cancelled" && !steerCancelPending)
      finalizeOpenToolCalls(isCancelled ? "error" : "done")
      const durationMs = Date.now() - segmentStartTime
      updateMessage(currentAssistantMsgId, {
        content: finalText,
        parts: messageParts,
        durationMs,
      })

      const finalMsg: AgentMessage = {
        id: currentAssistantMsgId,
        threadId: input.threadId,
        role: "assistant",
        content: finalText,
        parts: messageParts,
        model: resolvedModelName,
        provider: "acp",
        runId: input.runId,
        agentId: this.id,
        runOrdinal: input.runOrdinal,
        durationMs,
        createdAt: new Date(segmentStartTime).toISOString(),
      }

      input.emit({ type: "run_complete", message: finalMsg })
      return {
        status: isCancelled ? "cancelled" : "completed",
        assistantMessage: finalMsg,
        nativeSessionId: pooled.nativeSessionId,
        contextUsage,
        fallbackHandoffId,
      }
    } catch (err) {
      acceptingSteers = false
      finalizeOpenToolCalls("error")
      const rawMessage = err instanceof Error ? err.message : String(err)
      if (isAcpAuthRequiredError(err)) {
        const authMsg = `${agent.name} requires sign-in. Open Settings → Providers to authenticate.`
        if (pooled) {
          await pool.closeSession(input.threadId, this.id, pooled)
        }
        await getAgentAuthService().markUnauthenticated(this.id, "Sign-in required")
        updateMessage(currentAssistantMsgId, {
          content: finalText || authMsg,
          parts: messageParts.length > 0 ? messageParts : [{ type: "text", text: authMsg }],
          durationMs: Date.now() - segmentStartTime,
        })
        input.emit({ type: "auth_required", agentId: this.id, message: authMsg })
        input.emit({ type: "run_error", error: authMsg })
        return {
          status: "failed",
          errorMessage: authMsg,
          refusedBeforePrompt: turnState === "before_prompt",
          authRequired: true,
        }
      }

      if (pooled && !isPooledSessionAlive(pooled)) {
        updateAgentSession(dbSession.id, { status: "broken" })
        await pool.closeSession(input.threadId, this.id, pooled)
      }

      const stderrTail = pooled?.process.getStderrTail()
      const cleanErr = stderrTail && !rawMessage.includes(stderrTail)
        ? `${rawMessage}\n\nAgent stderr:\n${stderrTail}`
        : rawMessage
      updateMessage(currentAssistantMsgId, {
        content: finalText || `Error: ${cleanErr}`,
        parts:
          messageParts.length > 0 ? messageParts : [{ type: "text", text: `Error: ${cleanErr}` }],
        durationMs: Date.now() - segmentStartTime,
      })
      input.emit({ type: "run_error", error: cleanErr })
      return {
        status: cancelRequested ? "cancelled" : "failed",
        errorMessage: cleanErr,
        refusedBeforePrompt: turnState === "before_prompt",
        promptDropped: turnState === "prompt_sent",
        fallbackHandoffId,
      }
    } finally {
      acceptingSteers = false
      reportStartupPhase(null)
      input.signal.removeEventListener("abort", onAbort)
      this.activeCancels.delete(input.runId)
      unregisterRun(input.runId)
      unregisterAcpMcpTurnSink(input.threadId, this.id)
      if (pooled) {
        pooled.onSessionUpdate = null
        pooled.callbacks.setActiveTurn(null)
        pool.pinActiveTurn(pooled, false)
      }
    }
  }

  async cancelTurn(runId: string): Promise<void> {
    const fn = this.activeCancels.get(runId)
    if (fn) {
      await fn()
    }
  }

  async rollbackSession(threadId: string, _targetRunOrdinal: number): Promise<boolean> {
    // ACP v1 does not provide in-place conversation rollback; invalidate native session cleanly
    await this.closeSession(threadId)
    const dbSession = getAgentSession(threadId, this.id)
    if (dbSession) {
      updateAgentSession(dbSession.id, {
        nativeSessionId: null,
        status: "idle",
        lastSyncedMessageId: null,
        lastSyncedRunOrdinal: 0,
      })
    }
    return false
  }

  async closeSession(threadId: string): Promise<void> {
    await getAcpSessionPool().closeSession(threadId, this.id)
  }
}

const globalForAcpBackends = globalThis as unknown as {
  __infloAcpBackends?: Map<string, AcpBackend>
}

export function getAcpBackend(agentId: string): AcpBackend {
  const map = (globalForAcpBackends.__infloAcpBackends ??= new Map())
  let backend = map.get(agentId)
  if (!backend) {
    backend = new AcpBackend(agentId)
    map.set(agentId, backend)
  }
  return backend
}
