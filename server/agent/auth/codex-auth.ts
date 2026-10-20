import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import {
  getExternalAgent,
  updateExternalAgent,
  updateProviderSettings,
} from "@/server/db"
import {
  attachStderrTail,
  killChildProcessTree,
  spawnCrossPlatform,
} from "@/server/agent/acp/process-utils"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/auth-flow"
import { resolveCodexHomeDir } from "@/server/agent/auth/codex-home"
import {
  buildAgentProcessEnv,
  resolveExecutablePath,
  runtimeHomedir,
  runtimePathJoin,
  validateSafeAuthUrl,
} from "@/server/agent/auth/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/secret-store"
import { resolveSharedProviderApiKey } from "@/server/agent/auth/shared-api-keys"
import type {
  AgentAuthMethod,
  AgentAuthStatus,
  ExternalAgentConfig,
} from "@/types/agent"

const OPENAI_AUTH_HOST_RE = /(?:^|\.)(?:openai\.com|chatgpt\.com)$/i

interface JsonRpcLineClient {
  request: <T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ) => Promise<T>
  onNotification: (method: string, handler: (params: Record<string, unknown>) => void) => void
  onClose: (handler: (reason: string) => void) => void
  close: () => Promise<void>
}

export function buildCodexEnv(
  agent: ExternalAgentConfig,
  codexHome: string,
  overrideMethod?: string
): NodeJS.ProcessEnv {
  const effectiveMethod = overrideMethod ?? agent.authMethodId ?? "chatgpt"
  const overrides: Record<string, string | null> = { CODEX_HOME: codexHome }
  if (effectiveMethod === "apiKey") {
    const sharedKey = resolveSharedProviderApiKey(agent)
    overrides.OPENAI_API_KEY = sharedKey || null
  } else {
    // Match T3 Code CodexManagedRuntime: never let a saved OpenAI API key override ChatGPT subscription auth
    overrides.OPENAI_API_KEY = null
  }
  return buildAgentProcessEnv(agent, overrides)
}

function spawnCodexAppServerClient(
  agent: ExternalAgentConfig,
  codexHome: string,
  overrideMethod?: string
): JsonRpcLineClient {
  const env = buildCodexEnv(agent, codexHome, overrideMethod)
  const codexBin = resolveExecutablePath("codex", env)
  if (!codexBin) {
    throw new AgentAuthError(
      "Codex CLI (`codex`) was not found on PATH. Install `@openai/codex` first, then try again."
    )
  }

  const child = spawnCrossPlatform(codexBin, ["app-server"], {
    cwd: os.tmpdir(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  // Always drain stderr to prevent Windows 4 KB pipe buffer deadlocks
  attachStderrTail(child, 50)

  let nextId = 1
  const pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >()
  const notificationHandlers = new Map<string, Array<(params: Record<string, unknown>) => void>>()
  const closeHandlers: Array<(reason: string) => void> = []
  let deadReason: string | null = null

  const rl = readline.createInterface({ input: child.stdout! })
  rl.on("line", (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
        result?: unknown
        error?: { code?: number; message?: string }
      }
      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id)
        if (!entry) return
        pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `Codex RPC error ${msg.error.code ?? ""}`))
        } else {
          entry.resolve(msg.result ?? {})
        }
      } else if (typeof msg.method === "string") {
        const handlers = notificationHandlers.get(msg.method) || []
        for (const h of handlers) {
          try {
            h(msg.params || {})
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore non-JSON diagnostic lines
    }
  })

  const rejectAll = (reason: string) => {
    if (!deadReason) deadReason = reason
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pending.clear()
    const handlers = closeHandlers.splice(0)
    for (const h of handlers) {
      try {
        h(reason)
      } catch {
        // ignore
      }
    }
  }

  child.once("error", (err) => rejectAll(`Codex app-server failed to start: ${err.message}`))
  child.once("exit", (code) => rejectAll(`Codex app-server exited unexpectedly (code=${code ?? "null"})`))

  return {
    request: <T = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      timeoutMs = 30_000
    ) =>
      new Promise<T>((resolve, reject) => {
        if (deadReason) {
          reject(new Error(deadReason))
          return
        }
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Codex RPC ${method} timed out`))
        }, timeoutMs)
        pending.set(id, {
          resolve: (val) => resolve(val as T),
          reject,
          timer,
        })
        const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }) + "\n"
        try {
          if (!child.stdin || child.stdin.destroyed) {
            throw new Error("Codex app-server stdin is closed")
          }
          child.stdin.write(payload)
        } catch (err) {
          pending.delete(id)
          clearTimeout(timer)
          reject(err instanceof Error ? err : new Error("Failed writing to Codex app-server"))
        }
      }),
    onNotification: (method, handler) => {
      const list = notificationHandlers.get(method) || []
      list.push(handler)
      notificationHandlers.set(method, list)
    },
    onClose: (handler) => {
      if (deadReason) {
        handler(deadReason)
      } else {
        closeHandlers.push(handler)
      }
    },
    close: async () => {
      rl.close()
      rejectAll("Codex app-server closed")
      await killChildProcessTree(child, 1500)
    },
  }
}

function hasCodexAuthFile(codexHome: string): { present: boolean; mode?: string } {
  const authPath = path.join(codexHome, "auth.json")
  try {
    if (!fs.existsSync(authPath)) return { present: false }
    const raw = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, unknown>
    if (raw.tokens && typeof raw.tokens === "object") {
      const tokens = raw.tokens as Record<string, unknown>
      const hasTokenValue =
        (typeof tokens.access_token === "string" && tokens.access_token.trim().length > 0) ||
        (typeof tokens.refresh_token === "string" && tokens.refresh_token.trim().length > 0) ||
        (typeof tokens.id_token === "string" && tokens.id_token.trim().length > 0)
      if (hasTokenValue) {
        return { present: true, mode: "chatgpt" }
      }
    }
    if (typeof raw.OPENAI_API_KEY === "string" && raw.OPENAI_API_KEY.trim()) {
      return { present: true, mode: "apiKey" }
    }
    return { present: false }
  } catch {
    return { present: false }
  }
}

/**
 * Removes any legacy `OPENAI_API_KEY` entry written into `codexHome/auth.json` without
 * disturbing any existing ChatGPT OAuth tokens stored in the same file.
 */
export function clearCodexAuthFileApiKey(agent: ExternalAgentConfig): void {
  const { codexHome } = resolveCodexHomeDir(agent)
  const authPath = path.join(codexHome, "auth.json")
  try {
    if (!fs.existsSync(authPath)) return
    const raw = JSON.parse(fs.readFileSync(authPath, "utf-8")) as Record<string, unknown>
    if (typeof raw.OPENAI_API_KEY !== "string" || !raw.OPENAI_API_KEY.trim()) return
    delete raw.OPENAI_API_KEY
    const remaining = hasCodexAuthFile(codexHome)
    if (
      raw.tokens &&
      typeof raw.tokens === "object" &&
      Object.values(raw.tokens as Record<string, unknown>).some(
        (v) => typeof v === "string" && v.trim().length > 0
      )
    ) {
      fs.writeFileSync(authPath, JSON.stringify(raw, null, 2), { mode: 0o600 })
    } else if (remaining.mode === "apiKey") {
      fs.unlinkSync(authPath)
    }
  } catch {
    // ignore
  }
}

export function createCodexAuthController(agentId: string): BaseAgentAuthController {
  const initialAgent = getExternalAgent(agentId)
  const initialHome = initialAgent
    ? resolveCodexHomeDir(initialAgent).codexHome
    : runtimePathJoin(runtimeHomedir(), ".codex")

  const getAgentOrThrow = (): ExternalAgentConfig => {
    const agent = getExternalAgent(agentId)
    if (!agent) throw new AgentAuthError("Codex agent configuration not found.")
    return agent
  }

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `codex:home:${initialHome}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return { status: "unknown", checkedAt: new Date().toISOString() }

      const env = buildAgentProcessEnv(agent)
      const cliInstalled = Boolean(
        resolveExecutablePath("codex", env) ||
          resolveExecutablePath("codex-acp", env) ||
          (agent.command !== "npx" && resolveExecutablePath(agent.command, env))
      )
      if (!cliInstalled) {
        return {
          status: "unknown",
          type: agent.authMethodId === "apiKey" ? "apiKey" : "chatgpt",
          label: "CLI not installed",
          canAuthenticate: false,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        }
      }

      if (agent.authMethodId === "apiKey") {
        const hasKey = Boolean(resolveSharedProviderApiKey(agent))
        return {
          status: hasKey ? "authenticated" : "unauthenticated",
          type: "apiKey",
          label: hasKey ? "Using shared OpenAI API key" : "Save an OpenAI API key above",
          canAuthenticate: true,
          canLogout: hasKey,
          checkedAt: new Date().toISOString(),
        }
      }

      const { codexHome } = resolveCodexHomeDir(agent)
      const authFile = hasCodexAuthFile(codexHome)
      if (authFile.present) {
        return {
          status: "authenticated",
          type: authFile.mode || "chatgpt",
          label:
            authFile.mode === "apiKey" ? "OpenAI API key configured" : "ChatGPT account signed in",
          canAuthenticate: true,
          canLogout: true,
          checkedAt: new Date().toISOString(),
        }
      }

      return {
        status: "unauthenticated",
        type: "chatgpt",
        label: "Not signed in",
        canAuthenticate: true,
        canLogout: false,
        checkedAt: new Date().toISOString(),
      }
    },

    discoverMethods: async (): Promise<AgentAuthMethod[]> => [
      {
        id: "chatgpt",
        name: "ChatGPT account",
        description: "Sign in with your ChatGPT Plus, Pro, Team, or Enterprise account.",
        type: "agent",
      },
      {
        id: "chatgptDeviceCode",
        name: "ChatGPT device code",
        description: "Sign in using a one-time device code in any browser.",
        type: "agent",
      },
      {
        id: "apiKey",
        name: "OpenAI API key (shared)",
        description: "Authenticate using the shared OpenAI API key saved in Providers.",
        type: "credentials",
        envVarNames: ["OPENAI_API_KEY"],
      },
    ],

    authenticate: async (methodId, ctx: AgentAuthFlowContext) => {
      const agent = getAgentOrThrow()
      const method = methodId || agent.authMethodId || "chatgpt"
      const { codexHome } = resolveCodexHomeDir(agent)

      if (method === "apiKey") {
        let apiKey = resolveSharedProviderApiKey(agent) || ""
        if (!apiKey) {
          const values = await new Promise<Record<string, string>>((resolve, reject) => {
            const onAbort = () => reject(new AgentAuthError("Sign-in cancelled."))
            ctx.signal.addEventListener("abort", onAbort, { once: true })
            ctx.setInteraction(
              {
                type: "credentials",
                id: "codex-api-key",
                fields: [{ name: "apiKey", label: "OpenAI API key", secret: true }],
              },
              async (response) => {
                if (response.type !== "credentials") return
                ctx.signal.removeEventListener("abort", onAbort)
                resolve(response.values)
              }
            )
          })

          apiKey = (values.apiKey || "").trim()
          if (!apiKey) throw new AgentAuthError("OpenAI API key is required.")
          updateProviderSettings({ provider: "openai", apiKey })
        }

        // Do NOT call `account/login/start { type: "apiKey" }` because that overwrites `auth.json`
        // and destroys any existing ChatGPT OAuth session. `buildCodexEnv` injects OPENAI_API_KEY
        // cleanly at process spawn so ChatGPT and API-key modes remain completely isolated.
        updateExternalAgent(agent.id, {
          authMethodId: "apiKey",
          authStatus: {
            status: "authenticated",
            type: "apiKey",
            label: "Using shared OpenAI API key",
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })
        return "Connected to Codex using shared OpenAI API key."
      }

      // ChatGPT OAuth or Device Code via `codex app-server`
      const rpc = spawnCodexAppServerClient(agent, codexHome, "chatgpt")
      let activeLoginId: string | null = null

      const onAbort = () => {
        void (async () => {
          if (activeLoginId) {
            await rpc.request("account/login/cancel", { loginId: activeLoginId }, 5_000).catch(() => {})
          }
          await rpc.close()
        })()
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true })

      try {
        await rpc.request("initialize", {
          clientInfo: { name: "In-Flo", version: "1.0.0" },
        })

        let resolveLoginCompleted!: (payload: Record<string, unknown>) => void
        let rejectLoginCompleted!: (err: Error) => void
        const loginCompletedPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
          resolveLoginCompleted = resolve
          rejectLoginCompleted = reject
        })
        // Prevent UnhandledPromiseRejection if `account/login/start` throws before we await this promise
        loginCompletedPromise.catch(() => {})

        // Register notification & crash listeners BEFORE calling account/login/start
        rpc.onClose((reason) => {
          rejectLoginCompleted(new AgentAuthError(reason))
        })
        rpc.onNotification("account/login/completed", (params) => {
          if (params.success === false || params.error) {
            rejectLoginCompleted(
              new AgentAuthError(
                typeof params.error === "string"
                  ? "ChatGPT sign-in did not complete."
                  : "ChatGPT sign-in failed."
              )
            )
          } else {
            resolveLoginCompleted(params)
          }
        })

        const loginType =
          method === "chatgptDeviceCode" || ctx.callbackMode === "client"
            ? "chatgptDeviceCode"
            : "chatgpt"

        let startRes: Record<string, unknown>
        try {
          startRes = await rpc.request("account/login/start", { type: loginType }, 30_000)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (loginType === "chatgptDeviceCode" && (msg.includes("403") || msg.includes("404"))) {
            throw new AgentAuthError(
              "Device code login is disabled for your ChatGPT workspace. Enable it in ChatGPT Security Settings or use browser sign-in."
            )
          }
          throw new AgentAuthError("Failed to start Codex sign-in.")
        }

        activeLoginId = typeof startRes.loginId === "string" ? startRes.loginId : null
        const rawUrl =
          (typeof startRes.authUrl === "string" && startRes.authUrl) ||
          (typeof startRes.verificationUrl === "string" && startRes.verificationUrl) ||
          (typeof startRes.url === "string" && startRes.url) ||
          ""
        const safeUrl = validateSafeAuthUrl(rawUrl, OPENAI_AUTH_HOST_RE)
        const userCode = typeof startRes.userCode === "string" ? startRes.userCode.trim() : ""

        if (userCode && safeUrl) {
          ctx.setInteraction({
            type: "deviceCode",
            id: activeLoginId || "codex-device-code",
            url: safeUrl,
            userCode,
          })
        } else if (safeUrl) {
          ctx.setInteraction({
            type: "browser",
            id: activeLoginId || "codex-browser",
            url: safeUrl,
            requiresConsent: false,
            acceptsCallback: false,
          })
        } else {
          throw new AgentAuthError(
            "Codex did not return a recognized OpenAI sign-in URL. Please try device code or API key sign-in."
          )
        }

        await Promise.race([
          loginCompletedPromise,
          new Promise<never>((_, reject) => {
            ctx.signal.addEventListener(
              "abort",
              () => reject(new AgentAuthError("Sign-in cancelled.")),
              { once: true }
            )
          }),
        ])

        ctx.setVerifying("Verifying ChatGPT account...")
        const readRes = await rpc.request<{ account?: { email?: string; type?: string } | null }>(
          "account/read",
          { refreshToken: false },
          15_000
        )
        if (!readRes?.account) {
          throw new AgentAuthError("Codex did not report an active account after sign-in.")
        }

        const email = typeof readRes.account.email === "string" ? readRes.account.email : null
        updateExternalAgent(agent.id, {
          authMethodId: "chatgpt",
          authStatus: {
            status: "authenticated",
            type: "chatgpt",
            label: email ? `Signed in as ${email}` : "ChatGPT account signed in",
            email,
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })
        return "Signed in to Codex."
      } finally {
        ctx.signal.removeEventListener("abort", onAbort)
        await rpc.close()
      }
    },

    logout: async () => {
      const agent = getAgentOrThrow()
      const wasApiKey = agent.authMethodId === "apiKey"
      const { codexHome } = resolveCodexHomeDir(agent)
      setAgentSecretEnvValue(agent.id, "OPENAI_API_KEY", null)

      // When disconnecting shared API-key mode, clear any legacy OPENAI_API_KEY from auth.json
      // while preserving any existing ChatGPT account sign-in.
      if (wasApiKey) {
        clearCodexAuthFileApiKey(agent)
        const authFile = hasCodexAuthFile(codexHome)
        const hasAccount = authFile.present && authFile.mode !== "apiKey"
        updateExternalAgent(agent.id, {
          authMethodId: "chatgpt",
          authStatus: hasAccount
            ? {
                status: "authenticated",
                type: "chatgpt",
                label: "ChatGPT account signed in",
                canAuthenticate: true,
                canLogout: true,
                checkedAt: new Date().toISOString(),
              }
            : {
                status: "unauthenticated",
                type: "chatgpt",
                label: "Disconnected shared API key",
                canAuthenticate: true,
                canLogout: false,
                checkedAt: new Date().toISOString(),
              },
        })
        return "Disconnected Codex from shared OpenAI API key."
      }

      try {
        const rpc = spawnCodexAppServerClient(agent, codexHome)
        try {
          await rpc.request("initialize", {
            clientInfo: { name: "In-Flo", version: "1.0.0" },
          })
          await rpc.request("account/logout", {}, 30_000)
        } finally {
          await rpc.close()
        }
      } catch {
        // Fallback: clear local auth.json if present
        const authPath = path.join(codexHome, "auth.json")
        try {
          if (fs.existsSync(authPath)) fs.unlinkSync(authPath)
        } catch {
          // ignore
        }
      }
      updateExternalAgent(agent.id, {
        authMethodId: "chatgpt",
        authStatus: {
          status: "unauthenticated",
          label: "Signed out",
          canAuthenticate: true,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        },
      })
      return "Signed out of Codex."
    },
  })
}
