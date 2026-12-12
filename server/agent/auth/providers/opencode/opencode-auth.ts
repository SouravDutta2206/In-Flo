import {
  OPENCODE_SHARED_API_KEY_MAP,
  OPENCODE_SHARED_KEYS_METHOD_ID,
} from "@/shared/providers/provider-families"
import { getExternalAgent, updateExternalAgent } from "@/server/db"
import { execCrossPlatform } from "@/server/agent/acp/processes/process-utils"
import {
  readAcpAuthConfirmation,
  verifyAcpSessionCreation,
  writeAcpAuthConfirmation,
} from "@/server/agent/auth/flow/acp-auth"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/flow/auth-flow"
import {
  getAgentOrThrow,
  makeAuthStatus,
  makeCliNotInstalledStatus,
  makeUnauthenticatedStatus,
} from "@/server/agent/auth/flow/auth-helpers"
import { runAuthCliProcess } from "@/server/agent/auth/flow/cli-auth-runner"
import {
  buildAgentProcessEnv,
  deleteEnvKey,
  resolveExecutablePath,
  runtimeTmpdir,
  stripAnsiAndTail,
  stripAnsiCodes,
  validateSafeAuthUrl,
} from "@/server/agent/auth/credentials/env-hygiene"
import { getAgentSecretEnvValue, setAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import { getSharedOpenCodeApiKeyEnv } from "@/server/agent/auth/credentials/shared-api-keys"
import type { AgentAuthMethod, AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

export const OPENCODE_ACCOUNT_METHOD_ID = "opencode-login"
const OPENCODE_LEGACY_TERMINAL_METHOD_ID = "opencode-terminal-login"
const OPENCODE_AUTH_HOST_RE = /(?:^|\.)opencode\.ai$/i
const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  openrouter: "OpenRouter",
  groq: "Groq",
}

interface OpenCodeCliConnection {
  type?: string
  id?: string
  label?: string
  method?: string
}
interface OpenCodeCliIntegration {
  id: string
  name: string
  connections: OpenCodeCliConnection[]
}

const normalizeOpenCodeMethodId = (methodId?: string | null): string =>
  !methodId || methodId === OPENCODE_LEGACY_TERMINAL_METHOD_ID ? OPENCODE_ACCOUNT_METHOD_ID : methodId

export function buildOpenCodeEnv(agent: ExternalAgentConfig, overrideMethod?: string): NodeJS.ProcessEnv {
  if (normalizeOpenCodeMethodId(overrideMethod ?? agent.authMethodId) !== OPENCODE_SHARED_KEYS_METHOD_ID) {
    return buildAgentProcessEnv(agent)
  }
  const { env: sharedKeys } = getSharedOpenCodeApiKeyEnv()
  const norm = (k: string) => (process.platform === "win32" ? k.toUpperCase() : k)
  const explicitSecrets = new Set((agent.secretEnvKeys || []).map(norm))
  const overrides: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(sharedKeys)) {
    if (!explicitSecrets.has(norm(k))) overrides[k] = v
  }
  return buildAgentProcessEnv(agent, overrides)
}

const formatSharedProviderList = (providers: string[]): string =>
  providers.map((p) => PROVIDER_LABELS[p] || p).join(", ")

async function listOpenCodeCliIntegrations(
  agent: ExternalAgentConfig,
  prebuilt?: { env: NodeJS.ProcessEnv; bin: string | null }
): Promise<OpenCodeCliIntegration[] | null> {
  const env = prebuilt ? prebuilt.env : buildAgentProcessEnv(agent)
  const resolved = prebuilt ? prebuilt.bin : resolveExecutablePath(agent.command, env)
  if (!resolved) return null
  try {
    const { stdout } = await execCrossPlatform(resolved, ["auth", "list", "--format", "json"], {
      cwd: runtimeTmpdir(),
      env,
      timeoutMs: 5_000,
    })
    const parsed = JSON.parse(stdout.trim())
    if (!Array.isArray(parsed)) return null
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        id: typeof item.id === "string" ? item.id : "",
        name: typeof item.name === "string" ? item.name : String(item.id || ""),
        connections: Array.isArray(item.connections) ? (item.connections as OpenCodeCliConnection[]) : [],
      }))
      .filter((item) => item.id && item.connections.length > 0)
  } catch {
    return null
  }
}

function buildOpenCodeCliAuthStatus(integrations: OpenCodeCliIntegration[]): AgentAuthStatus {
  const hasAccount = integrations.some((i) => i.id === "opencode")
  const providerNames = integrations
    .filter((i) => i.id !== "opencode")
    .map((i) => i.name || i.id)
    .filter(Boolean)
  const fmt = (names: string[]) =>
    names.length > 3 ? `${names.slice(0, 3).join(", ")} +${names.length - 3}` : names.join(", ")
  if (hasAccount) {
    return makeAuthStatus("authenticated", {
      type: "opencode",
      label:
        providerNames.length > 0 ? `OpenCode account + ${fmt(providerNames)}` : "OpenCode account signed in",
      canAuthenticate: true,
      canLogout: true,
    })
  }
  if (providerNames.length > 0) {
    return makeAuthStatus("authenticated", {
      type: "opencode_provider_keys",
      label: `Using OpenCode provider keys (${fmt(providerNames)})`,
      canAuthenticate: true,
      canLogout: false,
    })
  }
  return makeUnauthenticatedStatus("Not signed in")
}

async function probeExternalOpenCodeServer(
  agent: ExternalAgentConfig,
  serverUrl: string,
  overridePassword?: string | null
): Promise<AgentAuthStatus> {
  const password =
    overridePassword !== undefined
      ? overridePassword
      : getAgentSecretEnvValue(agent.id, "OPENCODE_SERVER_PASSWORD")
  const canLogout = Boolean(password)
  try {
    const res = await fetch(`${serverUrl.replace(/\/+$/, "")}/health`, {
      headers: password ? { Authorization: `Bearer ${password}` } : {},
      signal: AbortSignal.timeout(4000),
    })
    if (res.status === 401 || res.status === 403) {
      return makeAuthStatus("unauthenticated", {
        type: "server_password",
        label: "Server password required",
        canAuthenticate: true,
        canLogout,
      })
    }
    if (res.ok) {
      return makeAuthStatus("authenticated", {
        type: "server_password",
        label: "Connected to OpenCode server",
        canAuthenticate: true,
        canLogout,
      })
    }
    return makeAuthStatus("unknown", {
      label: `OpenCode server returned HTTP ${res.status}`,
      canAuthenticate: true,
      canLogout,
    })
  } catch {
    return makeAuthStatus("unknown", {
      label: "OpenCode server unreachable",
      canAuthenticate: true,
      canLogout,
    })
  }
}

export function createOpenCodeAuthController(agentId: string): BaseAgentAuthController {
  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `acp:${agentId}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return makeAuthStatus("unknown")
      const serverUrl = agent.authConfig?.serverUrl?.trim()
      if (serverUrl) return probeExternalOpenCodeServer(agent, serverUrl)

      const env = buildAgentProcessEnv(agent)
      const bin = resolveExecutablePath(agent.command, env)
      if (!bin) return makeCliNotInstalledStatus()

      if (agent.authMethodId === OPENCODE_SHARED_KEYS_METHOD_ID) {
        const { providers } = getSharedOpenCodeApiKeyEnv()
        if (providers.length > 0) {
          return makeAuthStatus("authenticated", {
            type: "apiKey",
            label: `Using shared API keys (${formatSharedProviderList(providers)})`,
            canAuthenticate: true,
            canLogout: true,
          })
        }
        const cliIntegrations = await listOpenCodeCliIntegrations(agent, { env, bin })
        if (cliIntegrations && cliIntegrations.length > 0)
          return { ...buildOpenCodeCliAuthStatus(cliIntegrations), canLogout: true }
        return makeAuthStatus("unauthenticated", {
          type: "apiKey",
          label: "Save an API key in Providers or OpenCode catalog",
          canAuthenticate: true,
          canLogout: true,
        })
      }

      const cliIntegrations = await listOpenCodeCliIntegrations(agent, { env, bin })
      if (cliIntegrations !== null) return buildOpenCodeCliAuthStatus(cliIntegrations)

      const confirmed = readAcpAuthConfirmation(agent)
      if (confirmed === true)
        return makeAuthStatus("authenticated", {
          type: "opencode",
          label: "OpenCode signed in",
          canAuthenticate: true,
          canLogout: true,
        })
      if (confirmed === false) return makeUnauthenticatedStatus("Not signed in")
      return makeAuthStatus("unknown", {
        label: "Sign in with OpenCode or use saved API keys",
        canAuthenticate: true,
        canLogout: false,
      })
    },

    discoverMethods: async (): Promise<AgentAuthMethod[]> => {
      const agent = getExternalAgent(agentId)
      return [
        {
          id: OPENCODE_ACCOUNT_METHOD_ID,
          name: "OpenCode account",
          description: "Sign in to your OpenCode account via one-time browser device code.",
          type: "agent",
        },
        {
          id: OPENCODE_SHARED_KEYS_METHOD_ID,
          name: "Saved In-Flo API keys",
          description:
            "Forward your saved OpenAI, Anthropic, Gemini, OpenRouter, and Groq API keys into OpenCode.",
          type: "credentials",
          envVarNames: OPENCODE_SHARED_API_KEY_MAP.map((m) => m.envVar),
        },
        ...(agent?.authConfig?.serverUrl?.trim()
          ? [
              {
                id: "opencode-server-password",
                name: "OpenCode server password",
                description: "Authenticate against an external OpenCode server.",
                type: "credentials" as const,
                envVarNames: ["OPENCODE_SERVER_PASSWORD"],
              },
            ]
          : []),
      ]
    },

    authenticate: async (methodId, ctx: AgentAuthFlowContext) => {
      const agent = getAgentOrThrow(agentId, "OpenCode")
      const method = normalizeOpenCodeMethodId(methodId)

      if (method === OPENCODE_SHARED_KEYS_METHOD_ID) {
        const { env: sharedKeys, providers } = getSharedOpenCodeApiKeyEnv()
        if (providers.length === 0) {
          throw new AgentAuthError(
            "Save at least one API key (Gemini, OpenAI, Anthropic, OpenRouter, or Groq) in Providers first."
          )
        }
        ctx.setVerifying("Connecting OpenCode with saved API keys...")
        await verifyAcpSessionCreation(agent, sharedKeys).catch(() => {})
        const label = `Using shared API keys (${formatSharedProviderList(providers)})`
        updateExternalAgent(agent.id, {
          authMethodId: OPENCODE_SHARED_KEYS_METHOD_ID,
          authStatus: makeAuthStatus("authenticated", {
            type: "apiKey",
            label,
            canAuthenticate: true,
            canLogout: true,
          }),
        })
        return `Connected OpenCode (${label}).`
      }

      if (method === "opencode-server-password") {
        const values = await ctx.promptCredentials("opencode-server-password", [
          { name: "OPENCODE_SERVER_PASSWORD", label: "OpenCode server password", secret: true },
        ])
        const pw = (values.OPENCODE_SERVER_PASSWORD || "").trim()
        if (!pw) throw new AgentAuthError("Server password is required.")
        const serverUrl = agent.authConfig?.serverUrl?.trim()
        let verifiedStatus: AgentAuthStatus | undefined
        if (serverUrl) {
          ctx.setVerifying("Verifying server credentials...")
          const status = await probeExternalOpenCodeServer(agent, serverUrl, pw)
          if (status.status !== "authenticated")
            throw new AgentAuthError("OpenCode server rejected the provided password.")
          verifiedStatus = status
        }
        setAgentSecretEnvValue(agent.id, "OPENCODE_SERVER_PASSWORD", pw)
        updateExternalAgent(agent.id, {
          secretEnvKeys: Array.from(new Set([...(agent.secretEnvKeys || []), "OPENCODE_SERVER_PASSWORD"])),
          ...(verifiedStatus ? { authStatus: verifiedStatus } : {}),
        })
        return "OpenCode server credentials saved."
      }

      const env = buildAgentProcessEnv(agent, { BROWSER: "true" })
      deleteEnvKey(env, "DISPLAY")
      deleteEnvKey(env, "WAYLAND_DISPLAY")

      let rawOutput = "",
        publishedInteraction = false,
        discoveredUrl: string | null = null,
        discoveredCode = ""
      const { exitCode } = await runAuthCliProcess({
        command: agent.command,
        args: ["auth", "login", "opencode", "--method", "device"],
        env,
        signal: ctx.signal,
        notFoundMessage: `OpenCode CLI (\`${agent.command}\`) was not found on PATH. Install it first, then try again.`,
        onLine: (rawLine) => {
          rawOutput += `${rawLine}\n`
          if (publishedInteraction) return
          const clean = stripAnsiCodes(rawLine)
          if (!discoveredUrl) {
            for (const match of clean.matchAll(/https:\/\/[^\s"'<>]+/gi)) {
              const safe = validateSafeAuthUrl(match[0], OPENCODE_AUTH_HOST_RE)
              if (safe) {
                discoveredUrl = safe
                try {
                  discoveredCode ||= new URL(safe).searchParams.get("user_code")?.trim() || ""
                } catch {
                  /* ignore */
                }
                break
              }
            }
          }
          if (!discoveredCode) {
            const m = clean.match(/Enter code:\s*([A-Z0-9-]{4,32})/i)
            if (m) discoveredCode = m[1].trim()
          }
          if (discoveredUrl && discoveredCode) {
            publishedInteraction = true
            ctx.setInteraction({
              type: "deviceCode",
              id: "opencode-device-code",
              url: discoveredUrl,
              userCode: discoveredCode,
            })
          } else if (discoveredUrl && /Waiting for authorization/i.test(clean)) {
            publishedInteraction = true
            ctx.setInteraction({
              type: "browser",
              id: "opencode-browser",
              url: discoveredUrl,
              requiresConsent: false,
              acceptsCallback: false,
            })
          }
        },
      })

      if (exitCode !== 0) {
        const tail = stripAnsiAndTail(rawOutput, 4)
        throw new AgentAuthError(
          tail
            ? `OpenCode sign-in failed:\n${tail}`
            : `OpenCode sign-in exited with code ${exitCode ?? "unknown"}.`
        )
      }

      ctx.setVerifying("Verifying OpenCode session...")
      await verifyAcpSessionCreation(agent).catch(() => {})
      const cliIntegrations = await listOpenCodeCliIntegrations(agent)
      const nextStatus =
        cliIntegrations !== null
          ? buildOpenCodeCliAuthStatus(cliIntegrations)
          : makeAuthStatus("authenticated", {
              type: "opencode",
              label: "OpenCode account signed in",
              canAuthenticate: true,
              canLogout: true,
            })
      const updated = updateExternalAgent(agent.id, {
        authMethodId: OPENCODE_ACCOUNT_METHOD_ID,
        authStatus: nextStatus,
      })!
      writeAcpAuthConfirmation(updated, true)
      return "Signed in to OpenCode."
    },

    logout: async () => {
      const agent = getAgentOrThrow(agentId, "OpenCode")
      const serverUrl = agent.authConfig?.serverUrl?.trim()
      setAgentSecretEnvValue(agent.id, "OPENCODE_SERVER_PASSWORD", null)
      if (serverUrl) {
        updateExternalAgent(agent.id, {
          authStatus: await probeExternalOpenCodeServer(agent, serverUrl, null),
        })
        return "Cleared OpenCode server credentials."
      }

      const wasSharedKeys = agent.authMethodId === OPENCODE_SHARED_KEYS_METHOD_ID
      const env = buildAgentProcessEnv(agent)
      const bin = resolveExecutablePath(agent.command, env)
      if (!wasSharedKeys && bin) {
        const oc = (await listOpenCodeCliIntegrations(agent, { env, bin }))?.find((i) => i.id === "opencode")
        for (const conn of oc?.connections || []) {
          if (conn.id)
            await execCrossPlatform(bin, ["auth", "logout", "opencode", conn.id], {
              cwd: runtimeTmpdir(),
              env,
              timeoutMs: 10_000,
            }).catch(() => {})
        }
      }

      const remaining = await listOpenCodeCliIntegrations(agent, { env, bin })
      const updated = updateExternalAgent(agent.id, {
        authMethodId: OPENCODE_ACCOUNT_METHOD_ID,
        authStatus:
          remaining !== null
            ? buildOpenCodeCliAuthStatus(remaining)
            : makeUnauthenticatedStatus("Signed out"),
      })!
      writeAcpAuthConfirmation(updated, false)
      return wasSharedKeys
        ? "Disconnected OpenCode from saved In-Flo API keys."
        : "Signed out of OpenCode account."
    },
  })
}
