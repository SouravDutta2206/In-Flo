import os from "node:os"
import {
  OPENCODE_SHARED_API_KEY_MAP,
  OPENCODE_SHARED_KEYS_METHOD_ID,
} from "@/lib/provider-families"
import { getExternalAgent, updateExternalAgent } from "@/server/db"
import {
  createLineScanner,
  execCrossPlatform,
  killChildProcessTree,
  spawnCrossPlatform,
} from "@/server/agent/acp/process-utils"
import {
  readAcpAuthConfirmation,
  verifyAcpSessionCreation,
  writeAcpAuthConfirmation,
} from "@/server/agent/auth/acp-auth"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/auth-flow"
import {
  buildAgentProcessEnv,
  deleteEnvKey,
  resolveExecutablePath,
  stripAnsiAndTail,
  stripAnsiCodes,
  validateSafeAuthUrl,
} from "@/server/agent/auth/env-hygiene"
import {
  getAgentSecretEnvValue,
  setAgentSecretEnvValue,
} from "@/server/agent/auth/secret-store"
import { getSharedOpenCodeApiKeyEnv } from "@/server/agent/auth/shared-api-keys"
import type {
  AgentAuthMethod,
  AgentAuthStatus,
  ExternalAgentConfig,
} from "@/types/agent"

export const OPENCODE_ACCOUNT_METHOD_ID = "opencode-login"
const OPENCODE_LEGACY_TERMINAL_METHOD_ID = "opencode-terminal-login"
const OPENCODE_AUTH_HOST_RE = /(?:^|\.)opencode\.ai$/i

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

function normalizeOpenCodeMethodId(methodId?: string | null): string {
  if (!methodId || methodId === OPENCODE_LEGACY_TERMINAL_METHOD_ID) {
    return OPENCODE_ACCOUNT_METHOD_ID
  }
  return methodId
}

export function buildOpenCodeEnv(
  agent: ExternalAgentConfig,
  overrideMethod?: string
): NodeJS.ProcessEnv {
  const effectiveMethod = normalizeOpenCodeMethodId(overrideMethod ?? agent.authMethodId)
  if (effectiveMethod === OPENCODE_SHARED_KEYS_METHOD_ID) {
    const { env: sharedKeys } = getSharedOpenCodeApiKeyEnv()
    // Respect explicit per-agent overrides if the user set one in secretEnvKeys
    const explicitSecrets = new Set(
      (agent.secretEnvKeys || []).map((k) =>
        process.platform === "win32" ? k.toUpperCase() : k
      )
    )
    const overrides: Record<string, string | null> = {}
    for (const [k, v] of Object.entries(sharedKeys)) {
      const norm = process.platform === "win32" ? k.toUpperCase() : k
      if (!explicitSecrets.has(norm)) {
        overrides[k] = v
      }
    }
    return buildAgentProcessEnv(agent, overrides)
  }
  return buildAgentProcessEnv(agent)
}

function formatSharedProviderList(providers: string[]): string {
  const labels: Record<string, string> = {
    openai: "OpenAI",
    anthropic: "Anthropic",
    gemini: "Gemini",
    openrouter: "OpenRouter",
    groq: "Groq",
  }
  return providers.map((p) => labels[p] || p).join(", ")
}

async function listOpenCodeCliIntegrations(
  agent: ExternalAgentConfig
): Promise<OpenCodeCliIntegration[] | null> {
  const env = buildAgentProcessEnv(agent)
  const resolved = resolveExecutablePath(agent.command, env)
  if (!resolved) return null

  try {
    const { stdout } = await execCrossPlatform(resolved, ["auth", "list", "--format", "json"], {
      cwd: os.tmpdir(),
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
        connections: Array.isArray(item.connections)
          ? (item.connections as OpenCodeCliConnection[])
          : [],
      }))
      .filter((item) => item.id && item.connections.length > 0)
  } catch {
    return null
  }
}

function buildOpenCodeCliAuthStatus(
  integrations: OpenCodeCliIntegration[]
): AgentAuthStatus {
  const checkedAt = new Date().toISOString()
  const hasOpenCodeAccount = integrations.some((i) => i.id === "opencode")
  const providerNames = integrations
    .filter((i) => i.id !== "opencode")
    .map((i) => i.name || i.id)
    .filter(Boolean)

  const formatNames = (names: string[]) => {
    const preview = names.slice(0, 3).join(", ")
    return names.length > 3 ? `${preview} +${names.length - 3}` : preview
  }

  if (hasOpenCodeAccount) {
    return {
      status: "authenticated",
      type: "opencode",
      label:
        providerNames.length > 0
          ? `OpenCode account + ${formatNames(providerNames)}`
          : "OpenCode account signed in",
      canAuthenticate: true,
      canLogout: true,
      checkedAt,
    }
  }

  if (providerNames.length > 0) {
    return {
      status: "authenticated",
      type: "opencode_provider_keys",
      label: `Using OpenCode provider keys (${formatNames(providerNames)})`,
      canAuthenticate: true,
      canLogout: false,
      checkedAt,
    }
  }

  return {
    status: "unauthenticated",
    label: "Not signed in",
    canAuthenticate: true,
    canLogout: false,
    checkedAt,
  }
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
  const headers: Record<string, string> = {}
  if (password) {
    headers.Authorization = `Bearer ${password}`
  }
  try {
    const res = await fetch(`${serverUrl.replace(/\/+$/, "")}/health`, {
      headers,
      signal: AbortSignal.timeout(4000),
    })
    if (res.status === 401 || res.status === 403) {
      return {
        status: "unauthenticated",
        type: "server_password",
        label: "Server password required",
        canAuthenticate: true,
        canLogout: Boolean(password),
        checkedAt: new Date().toISOString(),
      }
    }
    if (res.ok) {
      return {
        status: "authenticated",
        type: "server_password",
        label: "Connected to OpenCode server",
        canAuthenticate: true,
        canLogout: Boolean(password),
        checkedAt: new Date().toISOString(),
      }
    }
    return {
      status: "unknown",
      label: `OpenCode server returned HTTP ${res.status}`,
      canAuthenticate: true,
      canLogout: Boolean(password),
      checkedAt: new Date().toISOString(),
    }
  } catch {
    return {
      status: "unknown",
      label: "OpenCode server unreachable",
      canAuthenticate: true,
      canLogout: Boolean(password),
      checkedAt: new Date().toISOString(),
    }
  }
}

export function createOpenCodeAuthController(agentId: string): BaseAgentAuthController {
  const getAgentOrThrow = (): ExternalAgentConfig => {
    const agent = getExternalAgent(agentId)
    if (!agent) throw new AgentAuthError("OpenCode agent configuration not found.")
    return agent
  }

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `acp:${agentId}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return { status: "unknown", checkedAt: new Date().toISOString() }

      const serverUrl = agent.authConfig?.serverUrl?.trim()
      if (serverUrl) {
        return probeExternalOpenCodeServer(agent, serverUrl)
      }

      const env = buildAgentProcessEnv(agent)
      if (!resolveExecutablePath(agent.command, env)) {
        return {
          status: "unknown",
          label: "CLI not installed",
          canAuthenticate: false,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        }
      }

      if (agent.authMethodId === OPENCODE_SHARED_KEYS_METHOD_ID) {
        const { providers } = getSharedOpenCodeApiKeyEnv()
        if (providers.length > 0) {
          return {
            status: "authenticated",
            type: "apiKey",
            label: `Using shared API keys (${formatSharedProviderList(providers)})`,
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          }
        }
        // Still check OpenCode CLI integrations (catalog keys / OpenCode account) so saving keys
        // in OpenCodeProvidersPanel immediately reflects as authenticated.
        const cliIntegrations = await listOpenCodeCliIntegrations(agent)
        if (cliIntegrations && cliIntegrations.length > 0) {
          return { ...buildOpenCodeCliAuthStatus(cliIntegrations), canLogout: true }
        }
        return {
          status: "unauthenticated",
          type: "apiKey",
          label: "Save an API key in Providers or OpenCode catalog",
          canAuthenticate: true,
          canLogout: true,
          checkedAt: new Date().toISOString(),
        }
      }

      const cliIntegrations = await listOpenCodeCliIntegrations(agent)
      if (cliIntegrations !== null) {
        return buildOpenCodeCliAuthStatus(cliIntegrations)
      }

      const confirmed = readAcpAuthConfirmation(agent)
      if (confirmed === true) {
        return {
          status: "authenticated",
          type: "opencode",
          label: "OpenCode signed in",
          canAuthenticate: true,
          canLogout: true,
          checkedAt: new Date().toISOString(),
        }
      }
      if (confirmed === false) {
        return {
          status: "unauthenticated",
          label: "Not signed in",
          canAuthenticate: true,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        }
      }
      return {
        status: "unknown",
        label: "Sign in with OpenCode or use saved API keys",
        canAuthenticate: true,
        canLogout: false,
        checkedAt: new Date().toISOString(),
      }
    },

    discoverMethods: async (): Promise<AgentAuthMethod[]> => {
      const agent = getExternalAgent(agentId)
      const methods: AgentAuthMethod[] = [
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
      ]
      if (agent?.authConfig?.serverUrl?.trim()) {
        methods.push({
          id: "opencode-server-password",
          name: "OpenCode server password",
          description: "Authenticate against an external OpenCode server.",
          type: "credentials",
          envVarNames: ["OPENCODE_SERVER_PASSWORD"],
        })
      }
      return methods
    },

    authenticate: async (methodId, ctx: AgentAuthFlowContext) => {
      const agent = getAgentOrThrow()
      const method = normalizeOpenCodeMethodId(methodId)

      if (method === OPENCODE_SHARED_KEYS_METHOD_ID) {
        const { env: sharedKeys, providers } = getSharedOpenCodeApiKeyEnv()
        if (providers.length === 0) {
          throw new AgentAuthError(
            "Save at least one API key (Gemini, OpenAI, Anthropic, OpenRouter, or Groq) in Providers first."
          )
        }
        ctx.setVerifying("Connecting OpenCode with saved API keys...")
        try {
          // Match T3 Code env_var auth rule: verify via session/new without calling ACP authenticate
          await verifyAcpSessionCreation(agent, sharedKeys)
        } catch {
          // Allow binding even if OpenCode requires a specific model selection on first turn
        }
        const label = `Using shared API keys (${formatSharedProviderList(providers)})`
        updateExternalAgent(agent.id, {
          authMethodId: OPENCODE_SHARED_KEYS_METHOD_ID,
          authStatus: {
            status: "authenticated",
            type: "apiKey",
            label,
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })
        return `Connected OpenCode (${label}).`
      }

      if (method === "opencode-server-password") {
        const values = await new Promise<Record<string, string>>((resolve, reject) => {
          const onAbort = () => reject(new AgentAuthError("Sign-in cancelled."))
          ctx.signal.addEventListener("abort", onAbort, { once: true })
          ctx.setInteraction(
            {
              type: "credentials",
              id: "opencode-server-password",
              fields: [
                {
                  name: "OPENCODE_SERVER_PASSWORD",
                  label: "OpenCode server password",
                  secret: true,
                },
              ],
            },
            async (response) => {
              if (response.type !== "credentials") return
              ctx.signal.removeEventListener("abort", onAbort)
              resolve(response.values)
            }
          )
        })
        const pw = (values.OPENCODE_SERVER_PASSWORD || "").trim()
        if (!pw) throw new AgentAuthError("Server password is required.")
        const serverUrl = agent.authConfig?.serverUrl?.trim()
        let verifiedStatus: AgentAuthStatus | undefined
        if (serverUrl) {
          ctx.setVerifying("Verifying server credentials...")
          // Verify candidate password BEFORE persisting to SecretStore/DB
          const status = await probeExternalOpenCodeServer(agent, serverUrl, pw)
          if (status.status !== "authenticated") {
            throw new AgentAuthError("OpenCode server rejected the provided password.")
          }
          verifiedStatus = status
        }
        setAgentSecretEnvValue(agent.id, "OPENCODE_SERVER_PASSWORD", pw)
        const nextSecrets = Array.from(
          new Set([...(agent.secretEnvKeys || []), "OPENCODE_SERVER_PASSWORD"])
        )
        updateExternalAgent(agent.id, {
          secretEnvKeys: nextSecrets,
          ...(verifiedStatus ? { authStatus: verifiedStatus } : {}),
        })
        return "OpenCode server credentials saved."
      }

      // OpenCode account sign-in via headless device-code OAuth:
      // `opencode auth login opencode --method device` works cleanly without a PTY and prints
      // a one-time verification code + https://opencode.ai/console/device?... link.
      const env = buildAgentProcessEnv(agent, { BROWSER: "true" })
      deleteEnvKey(env, "DISPLAY")
      deleteEnvKey(env, "WAYLAND_DISPLAY")

      const resolved = resolveExecutablePath(agent.command, env)
      if (!resolved) {
        throw new AgentAuthError(
          `OpenCode CLI (\`${agent.command}\`) was not found on PATH. Install it first, then try again.`
        )
      }

      const child = spawnCrossPlatform(
        resolved,
        ["auth", "login", "opencode", "--method", "device"],
        {
          cwd: os.tmpdir(),
          env,
          stdio: ["pipe", "pipe", "pipe"],
        }
      )

      const onAbort = () => {
        void killChildProcessTree(child, 1000)
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true })

      let rawOutput = ""
      let publishedInteraction = false
      let discoveredUrl: string | null = null
      let discoveredCode = ""

      const inspectLine = (rawLine: string) => {
        rawOutput += `${rawLine}\n`
        if (publishedInteraction) return
        const clean = stripAnsiCodes(rawLine)

        if (!discoveredUrl) {
          for (const match of clean.matchAll(/https:\/\/[^\s"'<>]+/gi)) {
            const safe = validateSafeAuthUrl(match[0], OPENCODE_AUTH_HOST_RE)
            if (safe) {
              discoveredUrl = safe
              try {
                const paramCode = new URL(safe).searchParams.get("user_code")?.trim()
                if (paramCode && !discoveredCode) discoveredCode = paramCode
              } catch {
                // ignore
              }
              break
            }
          }
        }

        if (!discoveredCode) {
          const codeMatch = clean.match(/Enter code:\s*([A-Z0-9-]{4,32})/i)
          if (codeMatch) {
            discoveredCode = codeMatch[1].trim()
          }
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
      }

      const stdoutScanner = createLineScanner(inspectLine)
      const stderrScanner = createLineScanner(inspectLine)
      child.stdout?.on("data", (d: Buffer) => stdoutScanner.push(d.toString("utf-8")))
      child.stdout?.on("end", () => stdoutScanner.flush())
      child.stderr?.on("data", (d: Buffer) => stderrScanner.push(d.toString("utf-8")))
      child.stderr?.on("end", () => stderrScanner.flush())

      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          child.once("error", (err) => reject(err))
          child.once("close", (code) => resolve(code))
        })
        stdoutScanner.flush()
        stderrScanner.flush()

        if (ctx.signal.aborted) {
          throw new AgentAuthError("Sign-in cancelled.")
        }
        if (exitCode !== 0) {
          const tail = stripAnsiAndTail(rawOutput, 4)
          throw new AgentAuthError(
            tail
              ? `OpenCode sign-in failed:\n${tail}`
              : `OpenCode sign-in exited with code ${exitCode ?? "unknown"}.`
          )
        }

        ctx.setVerifying("Verifying OpenCode session...")
        try {
          await verifyAcpSessionCreation(agent)
        } catch {
          // Still allow confirmation if device login exited 0 and provider uses lazy session setup
        }

        const cliIntegrations = await listOpenCodeCliIntegrations(agent)
        const nextStatus: AgentAuthStatus =
          cliIntegrations !== null
            ? buildOpenCodeCliAuthStatus(cliIntegrations)
            : {
                status: "authenticated",
                type: "opencode",
                label: "OpenCode account signed in",
                canAuthenticate: true,
                canLogout: true,
                checkedAt: new Date().toISOString(),
              }

        const updated = updateExternalAgent(agent.id, {
          authMethodId: OPENCODE_ACCOUNT_METHOD_ID,
          authStatus: nextStatus,
        })!
        writeAcpAuthConfirmation(updated, true)
        return "Signed in to OpenCode."
      } finally {
        ctx.signal.removeEventListener("abort", onAbort)
        await killChildProcessTree(child, 1500)
      }
    },

    logout: async () => {
      const agent = getAgentOrThrow()
      const serverUrl = agent.authConfig?.serverUrl?.trim()
      setAgentSecretEnvValue(agent.id, "OPENCODE_SERVER_PASSWORD", null)

      // External OpenCode server logout: clear server password & re-probe server (never touch local CLI!)
      if (serverUrl) {
        const nextStatus = await probeExternalOpenCodeServer(agent, serverUrl, null)
        updateExternalAgent(agent.id, { authStatus: nextStatus })
        return "Cleared OpenCode server credentials."
      }

      const wasSharedKeys = agent.authMethodId === OPENCODE_SHARED_KEYS_METHOD_ID

      // When signing out from OpenCode account mode, revoke stored `opencode` CLI credentials
      // (leaving unrelated third-party CLI integrations untouched).
      if (!wasSharedKeys) {
        const env = buildAgentProcessEnv(agent)
        const resolved = resolveExecutablePath(agent.command, env)
        const integrations = await listOpenCodeCliIntegrations(agent)
        const openCodeIntegration = integrations?.find((i) => i.id === "opencode")
        if (resolved && openCodeIntegration) {
          for (const conn of openCodeIntegration.connections) {
            if (!conn.id) continue
            await execCrossPlatform(resolved, ["auth", "logout", "opencode", conn.id], {
              cwd: os.tmpdir(),
              env,
              timeoutMs: 10_000,
            }).catch(() => {})
          }
        }
      }

      const remaining = await listOpenCodeCliIntegrations(agent)
      const nextStatus: AgentAuthStatus =
        remaining !== null
          ? buildOpenCodeCliAuthStatus(remaining)
          : {
              status: "unauthenticated",
              label: "Signed out",
              canAuthenticate: true,
              canLogout: false,
              checkedAt: new Date().toISOString(),
            }

      const updated = updateExternalAgent(agent.id, {
        authMethodId: OPENCODE_ACCOUNT_METHOD_ID,
        authStatus: nextStatus,
      })!
      writeAcpAuthConfirmation(updated, false)
      return wasSharedKeys
        ? "Disconnected OpenCode from saved In-Flo API keys."
        : "Signed out of OpenCode account."
    },
  })
}
