import path from "node:path"
import type { ClientConnection } from "@agentclientprotocol/sdk"
import type { AcpClientCallbackManager } from "@/server/agent/acp/client-callbacks"
import type { ManagedAcpProcess } from "@/server/agent/acp/process-manager"
import type { AcpConfigOption, AgentCapabilities } from "@/types/agent"

/** Match T3 Code's ProviderSessionManager defaults: 2 min when resumable, 30 min otherwise. */
export const IDLE_TIMEOUT_RESUMABLE_MS = 2 * 60_000
export const IDLE_TIMEOUT_NON_RESUMABLE_MS = 30 * 60_000
/** Upper bound on deferring idle release due to lingering background terminals (4 hours). */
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
  /** True when CLI launch args or `session/new` natively attached In-Flo system instructions. */
  nativeInstructionsDelivered: boolean
  /** Last prompt-wrapped instruction payload delivered for this live session (null if none yet). */
  lastDeliveredInstructions: string | null
  advertisedAuthMethods: Set<string>
  configOptions: AcpConfigOption[]
  /** True when the `mode` configOption was synthesized from a legacy ACP `modes` payload. */
  usesLegacyModeMethod: boolean
  /** Incremented on every agent-pushed `config_option_update` / `current_mode_update`. */
  configOptionUpdates: number
  activeTurn: boolean
  suppressingLoadReplay: boolean
  onSessionUpdate: ((notification: unknown) => void) | null
  idleGeneration: number
  idleTimer: ReturnType<typeof setTimeout> | null
  pinnedSinceMs: number | null
  lastActivityAt: number
  closed: boolean
}

export function isPooledSessionAlive(session: PooledAcpSession): boolean {
  if (session.closed) return false
  const child = session.process.child
  return child.exitCode === null && child.signalCode === null && !child.killed
}

class AcpSessionPool {
  private sessions = new Map<string, PooledAcpSession>()

  static makeKey(threadId: string, agentId: string): string {
    return `${threadId}:${agentId}`
  }

  getIdleTimeoutMs(session: PooledAcpSession): number {
    const canResume =
      session.capabilities.supportsNativeResume || session.capabilities.supportsSessionLoad
    return canResume ? IDLE_TIMEOUT_RESUMABLE_MS : IDLE_TIMEOUT_NON_RESUMABLE_MS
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
    if (existing && existing !== session) {
      void this.disposeEntry(existing)
    }
    this.sessions.set(session.key, session)
    this.touch(session, { providerActivity: true })
  }

  touch(session: PooledAcpSession, opts?: { providerActivity?: boolean }): void {
    session.lastActivityAt = Date.now()
    if (opts?.providerActivity) {
      session.pinnedSinceMs = null
    }
    session.idleGeneration += 1
    if (session.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    if (session.closed || session.activeTurn) return

    const expectedGen = session.idleGeneration
    const timeoutMs = this.getIdleTimeoutMs(session)

    session.idleTimer = setTimeout(() => {
      if (
        this.sessions.get(session.key) !== session ||
        session.closed ||
        session.activeTurn ||
        session.idleGeneration !== expectedGen
      ) {
        return
      }

      if (session.callbacks.hasActiveTerminals()) {
        const now = Date.now()
        if (session.pinnedSinceMs === null) {
          session.pinnedSinceMs = now
        }
        if (now - session.pinnedSinceMs < MAX_IDLE_PIN_MS) {
          this.touch(session)
          return
        }
        console.warn(
          `[In-Flo ACP Pool] Idle pin cap (${Math.round(MAX_IDLE_PIN_MS / 60_000)}m) expired for ${session.key}; closing session.`
        )
      }

      void this.closeSession(session.threadId, session.agentId, session)
    }, timeoutMs)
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
    if (active) {
      session.pinnedSinceMs = null
    } else if (!session.closed) {
      this.touch(session, { providerActivity: true })
    }
  }

  async closeSession(
    threadId: string,
    agentId: string,
    expectedSession?: PooledAcpSession
  ): Promise<void> {
    const key = AcpSessionPool.makeKey(threadId, agentId)
    const entry = this.sessions.get(key)
    if (!entry) return
    if (expectedSession && entry !== expectedSession) return
    this.sessions.delete(key)
    await this.disposeEntry(entry)
  }

  async closeForThread(threadId: string): Promise<void> {
    const prefix = `${threadId}:`
    const targets: PooledAcpSession[] = []
    for (const [key, entry] of this.sessions.entries()) {
      if (key.startsWith(prefix)) {
        targets.push(entry)
        this.sessions.delete(key)
      }
    }
    await Promise.all(targets.map((e) => this.disposeEntry(e)))
  }

  async closeForAgentIds(agentIds: Set<string>): Promise<void> {
    const targets: PooledAcpSession[] = []
    for (const [key, entry] of this.sessions.entries()) {
      if (agentIds.has(entry.agentId)) {
        targets.push(entry)
        this.sessions.delete(key)
      }
    }
    await Promise.all(targets.map((e) => this.disposeEntry(e)))
  }

  async closeAll(): Promise<void> {
    const targets = Array.from(this.sessions.values())
    this.sessions.clear()
    await Promise.all(targets.map((e) => this.disposeEntry(e)))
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
    try {
      await entry.callbacks.killAllTerminals()
    } catch {
      // ignore
    }
    try {
      entry.connection.close()
    } catch {
      // ignore
    }
    try {
      await entry.process.close(2500)
    } catch {
      // ignore
    }
  }
}

const globalForPool = globalThis as unknown as {
  __infloAcpSessionPool?: AcpSessionPool
}

export function getAcpSessionPool(): AcpSessionPool {
  if (!globalForPool.__infloAcpSessionPool) {
    globalForPool.__infloAcpSessionPool = new AcpSessionPool()
  }
  return globalForPool.__infloAcpSessionPool
}
