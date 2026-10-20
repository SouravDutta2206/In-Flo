import { getExternalAgent, listExternalAgents, updateExternalAgent } from "@/server/db"
import {
  createGenericAcpAuthController,
  writeAcpAuthConfirmation,
} from "@/server/agent/auth/acp-auth"
import { createAntigravityAuthController } from "@/server/agent/auth/antigravity-auth"
import {
  AgentAuthError,
  type AgentAuthController,
} from "@/server/agent/auth/auth-flow"
import { createClaudeAuthController } from "@/server/agent/auth/claude-auth"
import { createCodexAuthController } from "@/server/agent/auth/codex-auth"
import { createOpenCodeAuthController } from "@/server/agent/auth/opencode-auth"
import type {
  AgentAuthResponse,
  AgentAuthState,
  AgentAuthStatus,
} from "@/types/agent"

type StopSessionsForAgentsHook = (agentIds: Set<string>) => Promise<void>

class AgentAuthService {
  private controllers = new Map<string, AgentAuthController>()
  private credentialChangeLock: Promise<void> = Promise.resolve()
  private stopSessionsHooks: StopSessionsForAgentsHook[] = []

  registerStopSessionsHook(hook: StopSessionsForAgentsHook): void {
    if (!this.stopSessionsHooks.includes(hook)) {
      this.stopSessionsHooks.push(hook)
    }
  }

  getController(agentId: string): AgentAuthController {
    const existing = this.controllers.get(agentId)
    if (existing) return existing

    const agent = getExternalAgent(agentId)
    if (!agent) {
      throw new AgentAuthError(`External agent "${agentId}" not found.`)
    }

    let controller: AgentAuthController
    switch (agent.authDriver) {
      case "antigravity":
        controller = createAntigravityAuthController(agentId)
        break
      case "claude":
        controller = createClaudeAuthController(agentId)
        break
      case "codex_cli":
      case "codex_chatgpt":
        controller = createCodexAuthController(agentId)
        break
      case "opencode":
        controller = createOpenCodeAuthController(agentId)
        break
      default:
        controller = createGenericAcpAuthController(agentId)
        break
    }

    this.controllers.set(agentId, controller)
    return controller
  }

  /** Find every agentId that shares the same underlying CredentialBinding. */
  getAgentIdsSharingBinding(agentId: string): Set<string> {
    const target = this.getController(agentId).credentialBinding
    const matching = new Set<string>([agentId])
    for (const ext of listExternalAgents()) {
      try {
        const ctrl = this.getController(ext.id)
        if (
          ctrl.credentialBinding.owner === target.owner &&
          ctrl.credentialBinding.key === target.key
        ) {
          matching.add(ext.id)
        }
      } catch {
        // ignore
      }
    }
    return matching
  }

  private async withCredentialChangeLock<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.credentialChangeLock
    let release!: () => void
    const next = new Promise<void>((r) => {
      release = r
    })
    this.credentialChangeLock = prev.then(() => next)
    await prev
    try {
      return await task()
    } finally {
      release()
    }
  }

  async stopSessionsForAgents(agentIds: Set<string>): Promise<void> {
    if (agentIds.size === 0) return
    for (const hook of this.stopSessionsHooks) {
      try {
        await hook(agentIds)
      } catch (err) {
        console.warn("[In-Flo Auth] Session teardown hook warning:", err)
      }
    }
  }

  private async stopAllSessionsForBinding(agentId: string): Promise<void> {
    const sharedIds = this.getAgentIdsSharingBinding(agentId)
    await this.stopSessionsForAgents(sharedIds)
  }

  isAgentChangingCredentials(agentId: string): boolean {
    const anyChanging = Array.from(this.controllers.values()).some((c) =>
      c.isChangingCredentials()
    )
    if (!anyChanging) return false
    const sharedIds = this.getAgentIdsSharingBinding(agentId)
    for (const id of sharedIds) {
      if (this.controllers.get(id)?.isChangingCredentials()) return true
    }
    return false
  }

  async withAgentAccess<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    if (this.isAgentChangingCredentials(agentId)) {
      throw new AgentAuthError(
        "Credentials are currently being updated for this agent. Please wait until sign-in finishes."
      )
    }
    const ctrl = this.getController(agentId)
    return ctrl.withAccess(task)
  }

  getState(agentId: string): AgentAuthState {
    return this.getController(agentId).getState()
  }

  subscribe(agentId: string, listener: (state: AgentAuthState) => void): () => void {
    return this.getController(agentId).subscribe(listener)
  }

  async probePassiveStatus(agentId: string): Promise<AgentAuthStatus> {
    const ctrl = this.getController(agentId)
    const status = await ctrl.probePassiveStatus()
    updateExternalAgent(agentId, { authStatus: status })
    return status
  }

  async markUnauthenticated(agentId: string, message?: string): Promise<void> {
    const agent = getExternalAgent(agentId)
    if (agent) {
      writeAcpAuthConfirmation(agent, false)
    }
    updateExternalAgent(agentId, {
      authStatus: {
        status: "unauthenticated",
        label: message || "Sign-in required",
        canAuthenticate: true,
        canLogout: false,
        checkedAt: new Date().toISOString(),
      },
    })
  }

  async start(
    agentId: string,
    opts?: { methodId?: string; callbackMode?: "server" | "client" }
  ): Promise<AgentAuthState> {
    return this.withCredentialChangeLock(async () => {
      const ctrl = this.getController(agentId)
      return ctrl.start({
        methodId: opts?.methodId,
        callbackMode: opts?.callbackMode,
        stopSessions: () => this.stopAllSessionsForBinding(agentId),
      })
    })
  }

  async respond(
    agentId: string,
    input: { flowId: string; interactionId: string; response: AgentAuthResponse }
  ): Promise<AgentAuthState> {
    const ctrl = this.getController(agentId)
    return ctrl.respond(input)
  }

  async complete(
    agentId: string,
    input: { flowId: string; callbackUrl: string }
  ): Promise<AgentAuthState> {
    const ctrl = this.getController(agentId)
    return ctrl.complete(input)
  }

  async cancel(agentId: string, flowId: string): Promise<AgentAuthState> {
    const ctrl = this.getController(agentId)
    return ctrl.cancel(flowId)
  }

  async removeMethod(agentId: string, methodId: string): Promise<AgentAuthState> {
    const ctrl = this.getController(agentId)
    if (!ctrl.removeMethod) {
      throw new AgentAuthError("This agent does not support removing methods.")
    }
    return ctrl.removeMethod(methodId)
  }

  async logout(agentId: string): Promise<AgentAuthState> {
    return this.withCredentialChangeLock(async () => {
      const ctrl = this.getController(agentId)
      return ctrl.logout(() => this.stopAllSessionsForBinding(agentId))
    })
  }

  async invalidateController(agentId: string): Promise<void> {
    const ctrl = this.controllers.get(agentId)
    if (ctrl) {
      await ctrl.invalidate()
      this.controllers.delete(agentId)
    }
  }

  async tryHandlePromptCommand(
    agentId: string,
    text: string,
    hasAttachments: boolean,
    sentByPerson: boolean
  ): Promise<{ handled: boolean; message?: string }> {
    if (!sentByPerson) return { handled: false }
    try {
      const ctrl = this.getController(agentId)
      if (!ctrl.isLogoutPrompt?.(text, hasAttachments)) {
        return { handled: false }
      }
      const state = await this.logout(agentId)
      return {
        handled: true,
        message: state.message || "Signed out.",
      }
    } catch (err) {
      return {
        handled: true,
        message: err instanceof AgentAuthError ? err.message : "Failed to sign out.",
      }
    }
  }

  async shutdownAll(): Promise<void> {
    const all = Array.from(this.controllers.values())
    await Promise.all(all.map((ctrl) => ctrl.invalidate().catch(() => {})))
  }
}

const globalForAuthService = globalThis as unknown as {
  __infloAuthService?: AgentAuthService
}

export function getAgentAuthService(): AgentAuthService {
  if (!globalForAuthService.__infloAuthService) {
    globalForAuthService.__infloAuthService = new AgentAuthService()
  }
  return globalForAuthService.__infloAuthService
}
