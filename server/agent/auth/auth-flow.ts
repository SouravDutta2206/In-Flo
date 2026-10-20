import { v4 as uuidv4 } from "uuid"
import type {
  AgentAuthInteraction,
  AgentAuthMethod,
  AgentAuthResponse,
  AgentAuthState,
  AgentAuthStatus,
  CredentialBinding,
} from "@/types/agent"

export const DEFAULT_AUTH_FLOW_TIMEOUT_MS = 300_000

/**
 * Static, user-safe authentication error. Never include raw OAuth tokens,
 * codes, redirect URLs, or API keys in `message`.
 */
export class AgentAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AgentAuthError"
  }
}

export interface AgentAuthFlowContext {
  flowId: string
  expiresAt: number
  callbackMode: "server" | "client"
  signal: AbortSignal
  setInteraction: (
    interaction: AgentAuthInteraction,
    respond?: (response: AgentAuthResponse) => Promise<void>,
    complete?: (callbackUrlOrCode: string) => Promise<void>
  ) => void
  setVerifying: (message?: string) => void
  setMessage: (message: string) => void
  clearInteraction: () => void
}

export interface AgentAuthController {
  readonly agentId: string
  readonly credentialBinding: CredentialBinding
  isChangingCredentials(): boolean
  withAccess<T>(task: () => Promise<T>): Promise<T>
  getState(): AgentAuthState
  probePassiveStatus(): Promise<AgentAuthStatus>
  refreshMethods(): Promise<AgentAuthMethod[]>
  start(options: {
    methodId?: string
    callbackMode?: "server" | "client"
    stopSessions: () => Promise<void>
  }): Promise<AgentAuthState>
  respond(input: {
    flowId: string
    interactionId: string
    response: AgentAuthResponse
  }): Promise<AgentAuthState>
  complete(input: { flowId: string; callbackUrl: string }): Promise<AgentAuthState>
  cancel(flowId: string): Promise<AgentAuthState>
  removeMethod?(methodId: string): Promise<AgentAuthState>
  logout(stopSessions: () => Promise<void>): Promise<AgentAuthState>
  subscribe(listener: (state: AgentAuthState) => void): () => void
  invalidate(): Promise<void>
  isLogoutPrompt?(text: string, hasAttachments: boolean): boolean
}

interface ActiveFlowHandle {
  flowId: string
  abortController: AbortController
  timeoutTimer: ReturnType<typeof setTimeout>
  interactionId: string | null
  interactionType: AgentAuthInteraction["type"] | null
  respondHandler: ((response: AgentAuthResponse) => Promise<void>) | null
  completeHandler: ((callbackUrlOrCode: string) => Promise<void>) | null
  responding: boolean
  donePromise: Promise<void> | null
}

export interface AuthDriverHooks {
  agentId: string
  credentialBinding: CredentialBinding
  credentialOwner: "provider" | "inflo"
  probePassiveStatus: () => Promise<AgentAuthStatus>
  discoverMethods: () => Promise<AgentAuthMethod[]>
  authenticate: (methodId: string | undefined, ctx: AgentAuthFlowContext) => Promise<string | void>
  logout: () => Promise<string | void>
  removeMethod?: (methodId: string) => Promise<void>
  isLogoutPrompt?: (text: string, hasAttachments: boolean) => boolean
}

const globalForAuthRev = globalThis as unknown as {
  __infloAuthRevision?: number
}

function nextAuthRevision(): number {
  globalForAuthRev.__infloAuthRevision = (globalForAuthRev.__infloAuthRevision ?? 0) + 1
  return globalForAuthRev.__infloAuthRevision
}

export class BaseAgentAuthController implements AgentAuthController {
  readonly agentId: string
  readonly credentialBinding: CredentialBinding

  private hooks: AuthDriverHooks
  private state: AgentAuthState
  private activeFlow: ActiveFlowHandle | null = null
  private changingCredentials = false
  private activeAccessCount = 0
  private accessDrainWaiters: Array<() => void> = []
  private listeners = new Set<(state: AgentAuthState) => void>()

  constructor(hooks: AuthDriverHooks) {
    this.agentId = hooks.agentId
    this.credentialBinding = hooks.credentialBinding
    this.hooks = hooks
    this.state = {
      agentId: hooks.agentId,
      revision: nextAuthRevision(),
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [],
      interaction: null,
      credentialOwner: hooks.credentialOwner,
    }
  }

  isChangingCredentials(): boolean {
    return this.changingCredentials
  }

  async withAccess<T>(task: () => Promise<T>): Promise<T> {
    if (this.changingCredentials) {
      throw new AgentAuthError(
        "Credentials are currently being updated for this agent. Please wait until sign-in finishes."
      )
    }
    this.activeAccessCount += 1
    try {
      return await task()
    } finally {
      this.activeAccessCount -= 1
      if (this.activeAccessCount === 0 && this.accessDrainWaiters.length > 0) {
        const waiters = this.accessDrainWaiters.splice(0)
        for (const w of waiters) w()
      }
    }
  }

  private async waitForAccessDrain(timeoutMs = 3_000): Promise<void> {
    if (this.activeAccessCount === 0) return
    await Promise.race([
      new Promise<void>((resolve) => this.accessDrainWaiters.push(resolve)),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ])
  }

  getState(): AgentAuthState {
    return { ...this.state }
  }

  private setState(patch: Partial<AgentAuthState>): void {
    this.state = { ...this.state, ...patch, revision: nextAuthRevision() }
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // ignore closed subscriber
      }
    }
  }

  subscribe(listener: (state: AgentAuthState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async probePassiveStatus(): Promise<AgentAuthStatus> {
    return this.hooks.probePassiveStatus()
  }

  async refreshMethods(): Promise<AgentAuthMethod[]> {
    try {
      const methods = await this.hooks.discoverMethods()
      this.setState({ methods })
      return methods
    } catch {
      return this.state.methods || []
    }
  }

  async start(options: {
    methodId?: string
    callbackMode?: "server" | "client"
    stopSessions: () => Promise<void>
  }): Promise<AgentAuthState> {
    // Cancel any existing flow and wait for its child teardown before launching a new one
    if (this.activeFlow) {
      await this.cancel(this.activeFlow.flowId)
    }

    const flowId = uuidv4()
    const expiresAtMs = Date.now() + DEFAULT_AUTH_FLOW_TIMEOUT_MS
    const abortController = new AbortController()
    const timeoutTimer = setTimeout(() => {
      abortController.abort()
      if (this.activeFlow?.flowId === flowId) {
        this.cleanupActiveFlow()
        this.changingCredentials = false
        this.setState({
          phase: "failed",
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          interaction: null,
          message: "Sign-in timed out after 5 minutes. Please try again.",
        })
      }
    }, DEFAULT_AUTH_FLOW_TIMEOUT_MS)
    timeoutTimer.unref?.()

    const handle: ActiveFlowHandle = {
      flowId,
      abortController,
      timeoutTimer,
      interactionId: null,
      interactionType: null,
      respondHandler: null,
      completeHandler: null,
      responding: false,
      donePromise: null,
    }
    this.activeFlow = handle
    this.changingCredentials = true

    // Publish "starting" immediately BEFORE awaiting session teardown so concurrent /auth/stream
    // subscribers never see the previous flow's terminal phase (failed/cancelled/succeeded).
    this.setState({
      phase: "starting",
      flowId,
      authorizationUrl: null,
      expiresAt: new Date(expiresAtMs).toISOString(),
      interaction: null,
      message: "Starting sign-in...",
    })

    const ctx: AgentAuthFlowContext = {
      flowId,
      expiresAt: expiresAtMs,
      callbackMode: options.callbackMode ?? "server",
      signal: abortController.signal,
      setInteraction: (interaction, respond, complete) => {
        if (this.activeFlow?.flowId !== flowId) return
        handle.interactionId = interaction.id
        handle.interactionType = interaction.type
        handle.respondHandler = respond ?? null
        handle.completeHandler = complete ?? null
        const authUrl =
          interaction.type === "browser" || interaction.type === "deviceCode"
            ? interaction.url
            : null
        this.setState({
          phase: "waiting",
          authorizationUrl: authUrl,
          interaction,
          message:
            interaction.type === "browser"
              ? "Complete sign-in in your browser."
              : interaction.type === "deviceCode"
                ? "Enter the code in your browser to finish sign-in."
                : interaction.type === "credentials"
                  ? "Enter credentials to continue."
                  : "Follow the prompts in the terminal below.",
        })
      },
      setVerifying: (message) => {
        if (this.activeFlow?.flowId !== flowId) return
        handle.interactionId = null
        handle.interactionType = null
        handle.respondHandler = null
        handle.completeHandler = null
        this.setState({
          phase: "verifying",
          authorizationUrl: null,
          interaction: null,
          message: message || "Verifying sign-in...",
        })
      },
      setMessage: (message) => {
        if (this.activeFlow?.flowId !== flowId) return
        this.setState({ message })
      },
      clearInteraction: () => {
        if (this.activeFlow?.flowId !== flowId) return
        handle.interactionId = null
        handle.interactionType = null
        handle.respondHandler = null
        handle.completeHandler = null
        this.setState({
          authorizationUrl: null,
          interaction: null,
        })
      },
    }

    // Run session teardown + authentication flow asynchronously so /start returns immediately
    handle.donePromise = (async () => {
      try {
        try {
          await options.stopSessions()
          await this.waitForAccessDrain()
        } catch {
          // proceed
        }
        if (abortController.signal.aborted || this.activeFlow?.flowId !== flowId) return

        const successMessage = await this.hooks.authenticate(options.methodId, ctx)
        if (this.activeFlow?.flowId !== flowId) return
        let refreshedMethods = this.state.methods
        try {
          refreshedMethods = await this.hooks.discoverMethods()
        } catch {
          // keep previous methods
        }
        if (this.activeFlow?.flowId !== flowId) return
        this.cleanupActiveFlow()
        this.changingCredentials = false
        this.setState({
          phase: "succeeded",
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          interaction: null,
          methods: refreshedMethods,
          message: successMessage || "Signed in successfully.",
        })
      } catch (err) {
        if (this.activeFlow?.flowId !== flowId) return
        const aborted = abortController.signal.aborted
        this.cleanupActiveFlow()
        this.changingCredentials = false
        const safeMessage =
          err instanceof AgentAuthError
            ? err.message
            : aborted
              ? "Sign-in was cancelled."
              : "Sign-in failed. Please verify the CLI is installed and try again."
        this.setState({
          phase: aborted ? "cancelled" : "failed",
          flowId: null,
          authorizationUrl: null,
          expiresAt: null,
          interaction: null,
          message: safeMessage,
        })
      }
    })()

    return this.getState()
  }

  async respond(input: {
    flowId: string
    interactionId: string
    response: AgentAuthResponse
  }): Promise<AgentAuthState> {
    const flow = this.activeFlow
    if (!flow || flow.flowId !== input.flowId) {
      throw new AgentAuthError("No active sign-in flow matches this request.")
    }
    if (flow.interactionId !== input.interactionId) {
      throw new AgentAuthError("This sign-in step is no longer active.")
    }
    if (flow.interactionType !== input.response.type) {
      throw new AgentAuthError("Response type does not match the active sign-in step.")
    }
    if (!flow.respondHandler) {
      throw new AgentAuthError("This sign-in step does not accept interactive responses.")
    }
    if (flow.responding && input.response.type !== "terminal") {
      throw new AgentAuthError("A response is already being processed.")
    }

    flow.responding = true
    try {
      await flow.respondHandler(input.response)
    } finally {
      flow.responding = false
    }
    return this.getState()
  }

  async complete(input: { flowId: string; callbackUrl: string }): Promise<AgentAuthState> {
    const flow = this.activeFlow
    if (!flow || flow.flowId !== input.flowId) {
      throw new AgentAuthError("No active sign-in flow matches this callback.")
    }
    if (!flow.completeHandler) {
      throw new AgentAuthError("This sign-in flow does not accept manual callback submission.")
    }
    await flow.completeHandler(input.callbackUrl)
    return this.getState()
  }

  async cancel(flowId: string): Promise<AgentAuthState> {
    const flow = this.activeFlow
    if (!flow || (flowId && flow.flowId !== flowId)) {
      return this.getState()
    }
    const pendingDone = flow.donePromise
    flow.abortController.abort()
    this.cleanupActiveFlow()
    if (pendingDone) {
      // Wait briefly for child process teardown & lock cleanup before releasing changingCredentials
      await Promise.race([
        pendingDone.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ])
    }
    this.changingCredentials = false
    this.setState({
      phase: "cancelled",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      interaction: null,
      message: "Sign-in cancelled.",
    })
    return this.getState()
  }

  async removeMethod(methodId: string): Promise<AgentAuthState> {
    if (!this.hooks.removeMethod) {
      throw new AgentAuthError("This agent does not support removing auth profiles.")
    }
    await this.hooks.removeMethod(methodId)
    await this.refreshMethods()
    return this.getState()
  }

  async logout(stopSessions: () => Promise<void>): Promise<AgentAuthState> {
    if (this.activeFlow) {
      await this.cancel(this.activeFlow.flowId)
    }
    this.changingCredentials = true
    try {
      await stopSessions()
      await this.waitForAccessDrain()
      const msg = await this.hooks.logout()
      this.setState({
        phase: "idle",
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        interaction: null,
        message: msg || "Signed out.",
      })
      await this.refreshMethods()
      return this.getState()
    } catch (err) {
      const safeMessage =
        err instanceof AgentAuthError ? err.message : "Failed to sign out cleanly."
      this.setState({
        phase: "failed",
        message: safeMessage,
      })
      throw new AgentAuthError(safeMessage)
    } finally {
      this.changingCredentials = false
    }
  }

  async invalidate(): Promise<void> {
    if (this.activeFlow) {
      this.activeFlow.abortController.abort()
      this.cleanupActiveFlow()
    }
    this.changingCredentials = false
    this.setState({
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      interaction: null,
      message: null,
    })
  }

  isLogoutPrompt(text: string, hasAttachments: boolean): boolean {
    if (this.hooks.isLogoutPrompt) {
      return this.hooks.isLogoutPrompt(text, hasAttachments)
    }
    return !hasAttachments && text.trim() === "/logout"
  }

  private cleanupActiveFlow(): void {
    if (!this.activeFlow) return
    clearTimeout(this.activeFlow.timeoutTimer)
    this.activeFlow = null
  }
}
