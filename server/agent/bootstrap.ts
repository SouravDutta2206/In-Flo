import { getExternalAgent } from "@/server/db"
import { getAcpBackend } from "@/server/agent/acp/acp-backend"
import { getAcpSessionPool } from "@/server/agent/acp/sessions/session-pool"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import { BUILTIN_AGENT_ID, registerBackendResolver } from "@/server/agent/backend"
import { createCheckpointHooks } from "@/server/agent/recovery/checkpoints"
import { createContextHandoffHooks } from "@/server/agent/recovery/handoff"
import { getRunManager } from "@/server/agent/runs/run-manager"
import {
  clearAllIdleCompactionTimers,
  runEpochCompaction,
  scheduleIdleCompaction,
} from "@/server/agent/builtin/compaction/compaction"
import { getBuiltinPiBackend } from "@/server/agent/builtin/builtin-backend"

const globalForBootstrap = globalThis as unknown as {
  __infloRuntimeBootstrapped?: boolean
}

export function ensureAgentRuntimeInitialized(): void {
  if (globalForBootstrap.__infloRuntimeBootstrapped) return
  globalForBootstrap.__infloRuntimeBootstrapped = true

  // 1. Register built-in and external ACP agent backends
  registerBackendResolver((agentId) => {
    if (agentId === BUILTIN_AGENT_ID) {
      return getBuiltinPiBackend()
    }
    const ext = getExternalAgent(agentId)
    if (ext && ext.kind === "acp") {
      return getAcpBackend(ext.id)
    }
    return null
  })

  const runManager = getRunManager()
  const authService = getAgentAuthService()
  const sessionPool = getAcpSessionPool()

  // 2. Wire cross-agent handoff engine & Git checkpoints into RunManager
  runManager.registerHandoffHooks(createContextHandoffHooks())
  runManager.registerCheckpointHooks(createCheckpointHooks())
  runManager.registerIdleCompactionCallback((threadId) => scheduleIdleCompaction(threadId))
  runManager.registerCompactCommandHook((opts) => runEpochCompaction(opts))

  // 3. Wire AgentAuthService <-> RunManager + AcpSessionPool atomic credential teardown
  authService.registerStopSessionsHook(async (agentIds) => {
    await runManager.cancelRunsForAgentIds(agentIds)
    await sessionPool.closeForAgentIds(agentIds)
  })

  runManager.registerAuthHooks({
    tryHandleLogoutCommand: (agentId, text, hasAttachments, sentByPerson) =>
      authService.tryHandlePromptCommand(agentId, text, hasAttachments, sentByPerson),
    isAgentChangingCredentials: (agentId) => authService.isAgentChangingCredentials(agentId),
    withAgentAccess: (agentId, fn) => authService.withAgentAccess(agentId, fn),
  })

  // 4. Register clean app-quit teardown hooks
  runManager.registerShutdownHook(() => clearAllIdleCompactionTimers())
  runManager.registerShutdownHook(() => sessionPool.closeAll())
  runManager.registerShutdownHook(() => authService.shutdownAll())
}
