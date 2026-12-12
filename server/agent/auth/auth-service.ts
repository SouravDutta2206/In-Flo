import { getExternalAgent, listExternalAgents, updateExternalAgent } from "@/server/db"
import { createGenericAcpAuthController, writeAcpAuthConfirmation } from "@/server/agent/auth/flow/acp-auth"
import { createAntigravityAuthController } from "@/server/agent/auth/providers/antigravity-auth"
import { AgentAuthError, type AgentAuthController } from "@/server/agent/auth/flow/auth-flow"
import { makeUnauthenticatedStatus } from "@/server/agent/auth/flow/auth-helpers"
import { createClaudeAuthController } from "@/server/agent/auth/providers/claude-auth"
import { createCodexAuthController } from "@/server/agent/auth/providers/codex/codex-auth"
import { createOpenCodeAuthController } from "@/server/agent/auth/providers/opencode/opencode-auth"
import { KeyedMutex } from "@/server/infrastructure/async-lock"
import type {
  AgentAuthResponse,
  AgentAuthState,
  AgentAuthStatus,
} from "@/shared/contracts/agents/authentication"

type StopSessionsForAgentsHook = (agentIds: Set<string>) => Promise<void>

class AgentAuthService {
  private controllers = new Map<string, AgentAuthController>()
  private readonly credentialChangeMutex = new KeyedMutex()
  private stopSessionsHooks: StopSessionsForAgentsHook[] = []

  registerStopSessionsHook(hook: StopSessionsForAgentsHook): void {
    if (!this.stopSessionsHooks.includes(hook)) this.stopSessionsHooks.push(hook)
  }

  getController(agentId: string): AgentAuthController {
    const existing = this.controllers.get(agentId)
    if (existing) return existing
    const agent = getExternalAgent(agentId)
    if (!agent) throw new AgentAuthError(`External agent "${agentId}" not found.`)

    const controller =
      agent.authDriver === "antigravity"
        ? createAntigravityAuthController(agentId)
        : agent.authDriver === "claude"
          ? createClaudeAuthController(agentId)
          : agent.authDriver === "codex_cli" || agent.authDriver === "codex_chatgpt"
            ? createCodexAuthController(agentId)
            : agent.authDriver === "opencode"
              ? createOpenCodeAuthController(agentId)
              : createGenericAcpAuthController(agentId)
    this.controllers.set(agentId, controller)
    return controller
  }

  getAgentIdsSharingBinding(agentId: string): Set<string> {
    const target = this.getController(agentId).credentialBinding
    const matching = new Set<string>([agentId])
    for (const ext of listExternalAgents()) {
      try {
        const b = this.getController(ext.id).credentialBinding
        if (b.owner === target.owner && b.key === target.key) matching.add(ext.id)
      } catch {
        /* ignore */
      }
    }
    return matching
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

  isAgentChangingCredentials(agentId: string): boolean {
    if (!Array.from(this.controllers.values()).some((c) => c.isChangingCredentials())) return false
    for (const id of this.getAgentIdsSharingBinding(agentId)) {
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
    return this.getController(agentId).withAccess(task)
  }

  getState(agentId: string): AgentAuthState {
    return this.getController(agentId).getState()
  }
  subscribe(agentId: string, listener: (state: AgentAuthState) => void): () => void {
    return this.getController(agentId).subscribe(listener)
  }

  async probePassiveStatus(agentId: string): Promise<AgentAuthStatus> {
    const status = await this.getController(agentId).probePassiveStatus()
    updateExternalAgent(agentId, { authStatus: status })
    return status
  }

  async markUnauthenticated(agentId: string, message?: string): Promise<void> {
    const agent = getExternalAgent(agentId)
    if (agent) writeAcpAuthConfirmation(agent, false)
    updateExternalAgent(agentId, { authStatus: makeUnauthenticatedStatus(message || "Sign-in required") })
  }

  start(
    agentId: string,
    opts?: { methodId?: string; callbackMode?: "server" | "client" }
  ): Promise<AgentAuthState> {
    return this.credentialChangeMutex.run("global", () =>
      this.getController(agentId).start({
        methodId: opts?.methodId,
        callbackMode: opts?.callbackMode,
        stopSessions: () => this.stopSessionsForAgents(this.getAgentIdsSharingBinding(agentId)),
      })
    )
  }

  respond(
    agentId: string,
    input: { flowId: string; interactionId: string; response: AgentAuthResponse }
  ): Promise<AgentAuthState> {
    return this.getController(agentId).respond(input)
  }
  complete(agentId: string, input: { flowId: string; callbackUrl: string }): Promise<AgentAuthState> {
    return this.getController(agentId).complete(input)
  }
  cancel(agentId: string, flowId: string): Promise<AgentAuthState> {
    return this.getController(agentId).cancel(flowId)
  }

  async removeMethod(agentId: string, methodId: string): Promise<AgentAuthState> {
    const ctrl = this.getController(agentId)
    if (!ctrl.removeMethod) throw new AgentAuthError("This agent does not support removing methods.")
    return ctrl.removeMethod(methodId)
  }

  logout(agentId: string): Promise<AgentAuthState> {
    return this.credentialChangeMutex.run("global", () =>
      this.getController(agentId).logout(() =>
        this.stopSessionsForAgents(this.getAgentIdsSharingBinding(agentId))
      )
    )
  }

  async invalidateController(agentId: string): Promise<void> {
    const ctrl = this.controllers.get(agentId)
    if (!ctrl) return
    await ctrl.invalidate()
    this.controllers.delete(agentId)
  }

  async tryHandlePromptCommand(
    agentId: string,
    text: string,
    hasAttachments: boolean,
    sentByPerson: boolean
  ): Promise<{ handled: boolean; message?: string }> {
    if (!sentByPerson) return { handled: false }
    try {
      if (!this.getController(agentId).isLogoutPrompt?.(text, hasAttachments)) return { handled: false }
      const state = await this.logout(agentId)
      return { handled: true, message: state.message || "Signed out." }
    } catch (err) {
      return { handled: true, message: err instanceof AgentAuthError ? err.message : "Failed to sign out." }
    }
  }

  async shutdownAll(): Promise<void> {
    await Promise.all(Array.from(this.controllers.values()).map((ctrl) => ctrl.invalidate().catch(() => {})))
  }
}

const globalForAuthService = globalThis as unknown as { __infloAuthService?: AgentAuthService }

export function getAgentAuthService(): AgentAuthService {
  return (globalForAuthService.__infloAuthService ??= new AgentAuthService())
}
