import { client as acpClient } from "@agentclientprotocol/sdk"
import { hydrateAcpAttachmentSessionState } from "@/server/agent/acp/attachments/acp-document-delivery"
import {
  type PersistedSessionAttachments,
  getOrCreateAgentSession,
  updateAgentSession,
  updateExternalAgent,
} from "@/server/db"
import {
  enrichAcpErrorWithStderr,
  getAdvertisedAuthMethodIds,
  initializeAcpConnection,
  isAcpAuthRequiredError,
  openAcpSessionWithAuthRetry,
  withTimeout,
} from "@/server/agent/acp/connection/acp-connection"
import { AcpClientCallbackManager } from "@/server/agent/acp/connection/client-callbacks"
import {
  enrichAcpConfigOptionsVision,
  hasLegacyModesWithoutConfigOption,
  normalizeAcpAvailableCommands,
  normalizeConfigOptions,
  parseAcpCapabilities,
} from "@/server/agent/acp/configuration/config-options"
import { enrichCodexSlashCommands } from "@/server/agent/acp/configuration/codex-skills"
import { isCodexAgent } from "@/shared/chat/slash-commands"
import type { AcpMcpStdioServerConfig } from "@/server/agent/acp/mcp/inflo-mcp-bridge"
import { buildDriverLaunchSpec, spawnManagedAcpProcess } from "@/server/agent/acp/processes/process-manager"
import { raceWithChildError } from "@/server/agent/acp/processes/process-utils"
import {
  getAcpSessionPool,
  isPooledSessionAlive,
  normalizeWorkspacePath,
  type PooledAcpSession,
} from "@/server/agent/acp/sessions/session-pool"
import { buildAcpSessionNewInstructionFields } from "@/server/agent/builtin/instructions"
import type { AcpConfigOption, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { AgentStartupPhase } from "@/shared/contracts/runs/status"

export const SESSION_OP_TIMEOUT_MS = 45_000
const LOAD_REPLAY_GRACE_MS = 5_000

export async function openOrReusePooledSession(opts: {
  threadId: string
  agentId: string
  workspacePath: string
  agent: ExternalAgentConfig
  onColdLaunch?: () => void
}): Promise<{ pooled: PooledAcpSession; spawnedNew: boolean }> {
  const { threadId, agentId, workspacePath, agent, onColdLaunch } = opts
  const pool = getAcpSessionPool()
  const normalizedWorkspace = normalizeWorkspacePath(workspacePath)
  const existing = pool.get(threadId, agentId)
  if (existing) {
    if (existing.normalizedWorkspacePath === normalizedWorkspace && isPooledSessionAlive(existing)) {
      return { pooled: existing, spawnedNew: false }
    }
    await pool.closeSession(threadId, agentId, existing)
  }

  onColdLaunch?.()
  const launchSpec = buildDriverLaunchSpec(agent)
  const managedProc = spawnManagedAcpProcess(agent, workspacePath, launchSpec)
  const callbacks = new AcpClientCallbackManager(workspacePath)
  const sessionRef: { current: PooledAcpSession | null } = { current: null }

  const app = acpClient({ name: `In-Flo-${agent.id}` })
    .onRequest(
      "session/request_permission",
      async ({ params }) => callbacks.requestPermission(params as never) as never
    )
    .onRequest("fs/read_text_file", async ({ params }) => callbacks.readTextFile(params as never))
    .onRequest("fs/write_text_file", async ({ params }) => {
      await callbacks.writeTextFile(params as never)
      return {}
    })
    .onRequest("terminal/create", async ({ params }) => callbacks.createTerminal(params as never))
    .onRequest(
      "terminal/output",
      async ({ params }) => callbacks.terminalOutput((params as { terminalId: string }).terminalId) as never
    )
    .onRequest(
      "terminal/wait_for_exit",
      async ({ params }) =>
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
      const update = (params as { update?: Record<string, unknown> } | undefined)?.update
      let normalizedCommands: ReturnType<typeof normalizeAcpAvailableCommands> | undefined
      if (update?.sessionUpdate === "available_commands_update") {
        const normalized = normalizeAcpAvailableCommands(update)
        normalizedCommands = isCodexAgent({ agentId, authDriver: agent.authDriver })
          ? enrichCodexSlashCommands(normalized, { workspacePath: s.workspacePath })
          : normalized
        s.availableCommands = normalizedCommands
        updateExternalAgent(agentId, { advertisedSlashCommands: normalizedCommands })
      }
      if (!s.suppressingLoadReplay) s.onSessionUpdate?.(params, normalizedCommands)
    })

  let connection: PooledAcpSession["connection"]
  let initRes: Record<string, unknown>
  try {
    const initialized = await initializeAcpConnection({
      agent,
      child: managedProc.child,
      app,
      initTimeoutMs: launchSpec.initTimeoutMs,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      eagerAuthenticate: true,
      authMethodId: agent.authMethodId,
      authTimeoutMs: SESSION_OP_TIMEOUT_MS,
    })
    connection = initialized.connection
    initRes = initialized.initRes
  } catch (err) {
    await managedProc.close(1500)
    throw enrichAcpErrorWithStderr(err, managedProc.getStderrTail())
  }

  const capabilities = parseAcpCapabilities(initRes)
  const pooled: PooledAcpSession = {
    key: `${threadId}:${agentId}`,
    threadId,
    agentId,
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
    deliveredAttachmentIds: new Set<string>(),
    knownActiveAttachmentIds: new Set<string>(),
    knownActiveAttachmentNames: new Map<string, string>(),
    trackedNativeSessionId: null,
    advertisedAuthMethods: getAdvertisedAuthMethodIds(initRes),
    configOptions: [],
    availableCommands: agent.advertisedSlashCommands ?? [],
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
  managedProc.child.once("exit", () => {
    if (!pooled.closed) void pool.closeSession(threadId, agentId, pooled)
  })

  const dbSession = getOrCreateAgentSession({ threadId, agentId, driverKind: "acp", workspacePath })
  updateAgentSession(dbSession.id, { negotiatedCapabilities: capabilities, workspacePath })
  updateExternalAgent(agent.id, { capabilities })
  return { pooled, spawnedNew: true }
}

export async function openNewNativeSession(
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

  const res = await openAcpSessionWithAuthRetry({
    agent,
    connection: pooled.connection,
    child: pooled.process.child,
    advertisedAuthMethods: pooled.advertisedAuthMethods,
    params: { cwd: workspacePath, mcpServers, ...sessionInstructions.extraParams },
    methodId: agent.authMethodId,
    timeoutMs: SESSION_OP_TIMEOUT_MS,
  })
  if (sessionInstructions.deliveredNatively) pooled.nativeInstructionsDelivered = true
  pooled.lastDeliveredInstructions = null
  return res
}

export async function attachNativeAcpSession(opts: {
  pooled: PooledAcpSession
  dbSession: {
    id: string
    nativeSessionId?: string | null
    deliveredAttachments?: PersistedSessionAttachments | null
    status: string
  }
  agent: ExternalAgentConfig
  workspacePath: string
  mcpServers: AcpMcpStdioServerConfig[]
  spawnedNew: boolean
  reportStartupPhase: (phase: AgentStartupPhase | null) => void
}): Promise<{ discoveredOptions: AcpConfigOption[]; openedNewAfterFailedResume: boolean }> {
  const { pooled, dbSession, agent, workspacePath, mcpServers, spawnedNew, reportStartupPhase } = opts
  let openedNewAfterFailedResume = false
  let sessionMetaResponse: Record<string, unknown> = {}

  const requestAttach = (method: "session/resume" | "session/load") =>
    raceWithChildError(
      pooled.process.child,
      withTimeout(
        pooled.connection.agent.request(method, {
          sessionId: dbSession.nativeSessionId!,
          cwd: workspacePath,
          mcpServers,
        }),
        SESSION_OP_TIMEOUT_MS,
        `${method} timed out`
      ),
      agent.name
    ) as unknown as Promise<Record<string, unknown>>

  let openedNew = false
  if (pooled.nativeSessionId && pooled.nativeSessionId === dbSession.nativeSessionId) {
    // Warm reuse
  } else if (dbSession.nativeSessionId && dbSession.status !== "broken") {
    let resumed = false
    reportStartupPhase("resume")
    if (pooled.capabilities.supportsNativeResume) {
      try {
        sessionMetaResponse = await requestAttach("session/resume")
        pooled.nativeSessionId = dbSession.nativeSessionId
        resumed = true
      } catch (err) {
        if (isAcpAuthRequiredError(err)) throw err
      }
    }
    if (!resumed && pooled.capabilities.supportsSessionLoad) {
      pooled.suppressingLoadReplay = true
      const replayGraceTimer = setTimeout(() => {
        pooled.suppressingLoadReplay = false
      }, LOAD_REPLAY_GRACE_MS)
      try {
        sessionMetaResponse = await requestAttach("session/load")
        pooled.nativeSessionId = dbSession.nativeSessionId
        resumed = true
      } catch (err) {
        if (isAcpAuthRequiredError(err)) throw err
      } finally {
        clearTimeout(replayGraceTimer)
        pooled.suppressingLoadReplay = false
      }
    }
    if (resumed) {
      hydrateAcpAttachmentSessionState(pooled, dbSession.deliveredAttachments)
    } else {
      openedNew = true
      openedNewAfterFailedResume = true
      sessionMetaResponse = await openNewNativeSession(pooled, agent, workspacePath, mcpServers)
      pooled.nativeSessionId = String(sessionMetaResponse.sessionId || "")
    }
  } else {
    openedNew = true
    if (!spawnedNew) reportStartupPhase("launch")
    sessionMetaResponse = await openNewNativeSession(pooled, agent, workspacePath, mcpServers)
    pooled.nativeSessionId = String(sessionMetaResponse.sessionId || "")
  }

  if (!pooled.nativeSessionId) throw new Error(`${agent.name} returned an empty ACP session ID.`)

  const sessionUpdate = {
    nativeSessionId: pooled.nativeSessionId,
    status: "active" as const,
    ...(openedNew ? { deliveredAttachments: null } : {}),
  }
  const discoveredOptions = await enrichAcpConfigOptionsVision(
    agent.authDriver,
    normalizeConfigOptions(sessionMetaResponse)
  )
  if (discoveredOptions.length > 0) {
    pooled.configOptions = discoveredOptions
    pooled.usesLegacyModeMethod = hasLegacyModesWithoutConfigOption(sessionMetaResponse)
    updateAgentSession(dbSession.id, {
      ...sessionUpdate,
      configOptions: discoveredOptions,
    })
    updateExternalAgent(agent.id, { advertisedConfigOptions: discoveredOptions })
  } else {
    updateAgentSession(dbSession.id, sessionUpdate)
  }
  return { discoveredOptions, openedNewAfterFailedResume }
}
