import fs from "node:fs"
import { getExternalAgent, updateExternalAgent, updateProviderSettings } from "@/server/db"
import { withDisposableAcpConnection, withTimeout } from "@/server/agent/acp/connection/acp-connection"
import { raceWithChildError } from "@/server/agent/acp/processes/process-utils"
import { AgentAuthError, type AgentAuthFlowContext } from "@/server/agent/auth/flow/auth-flow"
import { resolveExecutablePath } from "@/server/agent/auth/credentials/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import { resolveSharedProviderApiKey } from "@/server/agent/auth/credentials/shared-api-keys"
import type { AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

export function makeAuthStatus(
  status: AgentAuthStatus["status"],
  fields?: Omit<AgentAuthStatus, "status" | "checkedAt">
): AgentAuthStatus {
  return { status, ...fields, checkedAt: new Date().toISOString() }
}

export const makeCliNotInstalledStatus = (type?: string): AgentAuthStatus =>
  makeAuthStatus("unknown", {
    ...(type ? { type } : {}),
    label: "CLI not installed",
    canAuthenticate: false,
    canLogout: false,
  })

export const makeUnauthenticatedStatus = (label = "Not signed in", type?: string): AgentAuthStatus =>
  makeAuthStatus("unauthenticated", {
    ...(type ? { type } : {}),
    label,
    canAuthenticate: true,
    canLogout: false,
  })

export function isAnyExecutableInstalled(
  commands: Array<string | false | null | undefined>,
  env: NodeJS.ProcessEnv
): boolean {
  return commands.some((cmd) => Boolean(cmd && resolveExecutablePath(cmd, env)))
}

export function unlinkFilesQuietly(paths: string[]): void {
  for (const file of paths) {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file)
    } catch {
      /* ignore */
    }
  }
}

export function getAgentOrThrow(agentId: string, label = "External"): ExternalAgentConfig {
  const agent = getExternalAgent(agentId)
  if (!agent) throw new AgentAuthError(`${label} agent configuration not found.`)
  return agent
}

export async function tryDisposableAcpLogout(opts: {
  agent: ExternalAgentConfig
  args?: string[]
  env: NodeJS.ProcessEnv
  clientName: string
  logoutTimeoutMs?: number
}): Promise<void> {
  if (!resolveExecutablePath(opts.agent.command, opts.env)) return
  try {
    await withDisposableAcpConnection(
      {
        agent: opts.agent,
        args: opts.args ?? opts.agent.args,
        env: opts.env,
        clientName: opts.clientName,
        initTimeoutMs: 30_000,
      },
      async ({ child, connection, initRes }) => {
        const authCaps = ((initRes.agentCapabilities as Record<string, unknown> | undefined)?.auth ||
          {}) as Record<string, unknown>
        if (authCaps.logout) {
          await raceWithChildError(
            child,
            withTimeout(
              connection.agent.request("logout", {}),
              opts.logoutTimeoutMs ?? 60_000,
              "Logout timed out"
            ),
            opts.agent.name
          )
        }
      }
    )
  } catch {
    /* fall through to local cleanup */
  }
}

export interface HybridApiKeyConfig {
  methodId: string
  fallbackMethodId: string
  providerKey: string
  apiKeyEnvVar: string
  interactionId: string
  fieldName: string
  providerDisplayName: string
  providerArticle: "a" | "an"
  agentDisplayName: string
  verify?: (agent: ExternalAgentConfig, apiKey: string, ctx: AgentAuthFlowContext) => Promise<void>
  beforeDisconnectProbe?: (agent: ExternalAgentConfig) => void
  resolvePreservedStatus: (
    updatedAgent: ExternalAgentConfig
  ) => Promise<AgentAuthStatus | null> | AgentAuthStatus | null
}

export function buildHybridApiKeyHandlers(cfg: HybridApiKeyConfig) {
  return {
    probeStatus(agent: ExternalAgentConfig): AgentAuthStatus {
      const hasKey = Boolean(resolveSharedProviderApiKey(agent))
      return makeAuthStatus(hasKey ? "authenticated" : "unauthenticated", {
        type: cfg.methodId,
        label: hasKey
          ? `Using shared ${cfg.providerDisplayName} API key`
          : `Save ${cfg.providerArticle} ${cfg.providerDisplayName} API key above`,
        canAuthenticate: true,
        canLogout: hasKey,
      })
    },

    async connect(agent: ExternalAgentConfig, ctx: AgentAuthFlowContext): Promise<string> {
      let apiKey = resolveSharedProviderApiKey(agent) || ""
      let enteredNewKey = false
      if (!apiKey) {
        const values = await ctx.promptCredentials(cfg.interactionId, [
          { name: cfg.fieldName, label: `${cfg.providerDisplayName} API key`, secret: true },
        ])
        apiKey = (values[cfg.fieldName] || "").trim()
        if (!apiKey) throw new AgentAuthError(`${cfg.providerDisplayName} API key is required.`)
        enteredNewKey = true
      }
      if (cfg.verify) await cfg.verify(agent, apiKey, ctx)
      if (enteredNewKey) updateProviderSettings({ provider: cfg.providerKey, apiKey })
      updateExternalAgent(agent.id, {
        authMethodId: cfg.methodId,
        authStatus: makeAuthStatus("authenticated", {
          type: cfg.methodId,
          label: `Using shared ${cfg.providerDisplayName} API key`,
          canAuthenticate: true,
          canLogout: true,
        }),
      })
      return `Connected to ${cfg.agentDisplayName} using shared ${cfg.providerDisplayName} API key.`
    },

    async disconnect(agent: ExternalAgentConfig): Promise<string> {
      setAgentSecretEnvValue(agent.id, cfg.apiKeyEnvVar, null)
      cfg.beforeDisconnectProbe?.(agent)
      const updated = updateExternalAgent(agent.id, { authMethodId: cfg.fallbackMethodId }) ?? agent
      const preserved = await cfg.resolvePreservedStatus(updated)
      updateExternalAgent(agent.id, {
        authMethodId: cfg.fallbackMethodId,
        authStatus:
          preserved ?? makeUnauthenticatedStatus("Disconnected shared API key", cfg.fallbackMethodId),
      })
      return `Disconnected ${cfg.agentDisplayName} from shared ${cfg.providerDisplayName} API key.`
    },
  }
}
