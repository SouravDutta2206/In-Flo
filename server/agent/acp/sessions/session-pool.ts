import path from "node:path"
import type { ClientConnection } from "@agentclientprotocol/sdk"
import type { AcpClientCallbackManager } from "@/server/agent/acp/connection/client-callbacks"
import type { ManagedAcpProcess } from "@/server/agent/acp/processes/process-manager"
import type {
  AcpConfigOption,
  AgentCapabilities,
  AgentSlashCommand,
} from "@/shared/contracts/agents/configuration"

export const IDLE_TIMEOUT_RESUMABLE_MS = 2 * 60_000
export const IDLE_TIMEOUT_NON_RESUMABLE_MS = 30 * 60_000
export const MAX_IDLE_PIN_MS = 4 * 60 * 60_000

export function normalizeWorkspacePath(workspacePath: string): string {
  const resolved = path.resolve(workspacePath)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export interface PooledAcpSession {
  key: string
  threadId: string
  agentId: string
  workspacePath: string
  normalizedWorkspacePath: string
  process: ManagedAcpProcess
  connection: ClientConnection
  callbacks: AcpClientCallbackManager
  nativeSessionId: string | null
  capabilities: AgentCapabilities
  initResponse: Record<string, unknown>
  nativeInstructionsDelivered: boolean
  lastDeliveredInstructions: string | null
  deliveredAttachmentIds: Set<string>
  knownActiveAttachmentIds: Set<string>
  knownActiveAttachmentNames: Map<string, string>
  trackedNativeSessionId: string | null
  advertisedAuthMethods: Set<string>
  configOptions: AcpConfigOption[]
  availableCommands: AgentSlashCommand[]
  usesLegacyModeMethod: boolean
  configOptionUpdates: number
  activeTurn: boolean
  suppressingLoadReplay: boolean
  onSessionUpdate: ((notification: unknown, normalizedCommands?: AgentSlashCommand[]) => void) | null
  idleGeneration: number
  idleTimer: ReturnType<typeof setTimeout> | null
  pinnedSinceMs: number | null
  lastActivityAt: number
  closed: boolean
}

export function isPooledSessionAlive(session: PooledAcpSession): boolean {
  if (session.closed) return false
  const { child } = session.process
  return child.exitCode === null && child.signalCode === null && !child.killed
}

class AcpSessionPool {
  private sessions = new Map<string, PooledAcpSession>()

  static makeKey(threadId: string, agentId: string): string {
    return `${threadId}:${agentId}`
  }

  getIdleTimeoutMs(session: PooledAcpSession): number {
    return session.capabilities.supportsNativeResume || session.capabilities.supportsSessionLoad
      ? IDLE_TIMEOUT_RESUMABLE_MS
      : IDLE_TIMEOUT_NON_RESUMABLE_MS
  }

  get(threadId: string, agentId: string): PooledAcpSession | null {
    const key = AcpSessionPool.makeKey(threadId, agentId)
    const entry = this.sessions.get(key)
    if (!entry) return null
    if (!isPooledSessionAlive(entry)) {
      this.sessions.delete(key)
      void this.disposeEntry(entry)
      return null
    }
    return entry
  }

  hasLiveSession(threadId: string, agentId: string): boolean {
    return this.get(threadId, agentId) !== null
  }

  set(session: PooledAcpSession): void {
    const existing = this.sessions.get(session.key)
    if (existing && existing !== session) void this.disposeEntry(existing)
    this.sessions.set(session.key, session)
    this.touch(session, { providerActivity: true })
  }

  touch(session: PooledAcpSession, opts?: { providerActivity?: boolean }): void {
    session.lastActivityAt = Date.now()
    if (opts?.providerActivity) session.pinnedSinceMs = null
    session.idleGeneration += 1
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (session.closed || session.activeTurn) return

    const expectedGen = session.idleGeneration
    session.idleTimer = setTimeout(() => {
      if (
        this.sessions.get(session.key) !== session ||
        session.closed ||
        session.activeTurn ||
        session.idleGeneration !== expectedGen
      )
        return
      if (session.callbacks.hasActiveTerminals()) {
        const now = Date.now()
        session.pinnedSinceMs ??= now
        if (now - session.pinnedSinceMs < MAX_IDLE_PIN_MS) {
          this.touch(session)
          return
        }
        console.warn(
          `[In-Flo ACP Pool] Idle pin cap (${Math.round(MAX_IDLE_PIN_MS / 60_000)}m) expired for ${session.key}; closing session.`
        )
      }
      void this.closeSession(session.threadId, session.agentId, session)
    }, this.getIdleTimeoutMs(session))
    session.idleTimer.unref?.()
  }

  pinActiveTurn(session: PooledAcpSession, active: boolean): void {
    session.activeTurn = active
    session.idleGeneration += 1
    session.lastActivityAt = Date.now()
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (active) session.pinnedSinceMs = null
    else if (!session.closed) this.touch(session, { providerActivity: true })
  }

  async closeSession(threadId: string, agentId: string, expectedSession?: PooledAcpSession): Promise<void> {
    const key = AcpSessionPool.makeKey(threadId, agentId)
    const entry = this.sessions.get(key)
    if (!entry || (expectedSession && entry !== expectedSession)) return
    this.sessions.delete(key)
    await this.disposeEntry(entry)
  }

  private async closeMatching(predicate: (entry: PooledAcpSession) => boolean): Promise<void> {
    const targets: PooledAcpSession[] = []
    for (const [key, entry] of this.sessions.entries()) {
      if (predicate(entry)) {
        targets.push(entry)
        this.sessions.delete(key)
      }
    }
    await Promise.all(targets.map((e) => this.disposeEntry(e)))
  }

  closeForThread(threadId: string): Promise<void> {
    return this.closeMatching((e) => e.threadId === threadId)
  }

  closeForAgentIds(agentIds: Set<string>): Promise<void> {
    return this.closeMatching((e) => agentIds.has(e.agentId))
  }

  closeAll(): Promise<void> {
    return this.closeMatching(() => true)
  }

  private async disposeEntry(entry: PooledAcpSession): Promise<void> {
    if (entry.closed) return
    entry.closed = true
    entry.idleGeneration += 1
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    entry.onSessionUpdate = null
    entry.callbacks.setActiveTurn(null)
    await entry.callbacks.killAllTerminals().catch(() => {})
    try {
      entry.connection.close()
    } catch {
      /* ignore */
    }
    await entry.process.close(2500).catch(() => {})
  }
}

const globalForPool = globalThis as unknown as { __infloAcpSessionPool?: AcpSessionPool }

export function getAcpSessionPool(): AcpSessionPool {
  return (globalForPool.__infloAcpSessionPool ??= new AcpSessionPool())
}
