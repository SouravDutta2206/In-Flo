import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"
import { getDataDir, getExternalAgent, updateExternalAgent } from "@/server/db"
import {
  attachStderrTail,
  killChildProcessTree,
  spawnCrossPlatform,
} from "@/server/agent/acp/processes/process-utils"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/flow/auth-flow"
import {
  buildHybridApiKeyHandlers,
  getAgentOrThrow,
  isAnyExecutableInstalled,
  makeAuthStatus,
  makeCliNotInstalledStatus,
  makeUnauthenticatedStatus,
  unlinkFilesQuietly,
} from "@/server/agent/auth/flow/auth-helpers"
import {
  buildAgentProcessEnv,
  resolveExecutablePath,
  runtimeHomedir,
  runtimePathJoin,
  runtimeTmpdir,
  validateSafeAuthUrl,
} from "@/server/agent/auth/credentials/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import { resolveSharedProviderApiKey } from "@/server/agent/auth/credentials/shared-api-keys"
import type { AgentAuthMethod, AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

const OPENAI_AUTH_HOST_RE = /(?:^|\.)(?:openai\.com|chatgpt\.com)$/i

const SHARED_CODEX_DIRS = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const
const PRIVATE_CODEX_FILES = ["auth.json", "auth.lock"] as const

export function resolveCodexHomeDir(agent: ExternalAgentConfig): { codexHome: string; extraArgs: string[] } {
  const customShadow = agent.authConfig?.shadowHomePath?.trim()
  const customHome = agent.authConfig?.homePath?.trim()
  const baseCodexDir = path.resolve(
    process.env.CODEX_HOME?.trim() || runtimePathJoin(runtimeHomedir(), ".codex")
  )

  if (!customShadow && !customHome) return { codexHome: baseCodexDir, extraArgs: [] }
  if (customHome && !customShadow) {
    const resolved = path.resolve(customHome)
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 })
    return { codexHome: resolved, extraArgs: [] }
  }

  const hash = crypto.createHash("sha256").update(agent.id).digest("hex").slice(0, 20)
  const shadowDir = path.resolve(
    customShadow || runtimePathJoin(getDataDir(), "providers", "codex", hash, "shadow")
  )
  fs.mkdirSync(shadowDir, { recursive: true, mode: 0o700 })
  const existsFn: (p: string) => boolean = fs["existsSync"]

  for (const priv of PRIVATE_CODEX_FILES) {
    const target = runtimePathJoin(shadowDir, priv)
    try {
      if (fs.lstatSync(target).isSymbolicLink()) fs.unlinkSync(target)
    } catch {
      /* absent */
    }
  }
  if (existsFn(baseCodexDir)) {
    for (const dirName of SHARED_CODEX_DIRS) {
      const src = runtimePathJoin(baseCodexDir, dirName),
        dst = runtimePathJoin(shadowDir, dirName)
      if (!existsFn(src) || existsFn(dst)) continue
      try {
        fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir")
      } catch {
        /* ignore */
      }
    }
  }

  const bundledMarketplaces = path.join(shadowDir, ".tmp", "bundled-marketplaces", "openai-bundled")
  return {
    codexHome: shadowDir,
    extraArgs: ["-c", `marketplaces.openai-bundled.source=${JSON.stringify(bundledMarketplaces)}`],
  }
}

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
  return buildAgentProcessEnv(agent, {
    CODEX_HOME: codexHome,
    OPENAI_API_KEY: effectiveMethod === "apiKey" ? resolveSharedProviderApiKey(agent) || null : null,
  })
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
    cwd: runtimeTmpdir(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  })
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
        if (msg.error) entry.reject(new Error(msg.error.message || `Codex RPC error ${msg.error.code ?? ""}`))
        else entry.resolve(msg.result ?? {})
      } else if (typeof msg.method === "string") {
        for (const h of notificationHandlers.get(msg.method) || []) {
          try {
            h(msg.params || {})
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore non-JSON lines */
    }
  })

  const rejectAll = (reason: string) => {
    deadReason ??= reason
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pending.clear()
    for (const h of closeHandlers.splice(0)) {
      try {
        h(reason)
      } catch {
        /* ignore */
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
        if (deadReason) return reject(new Error(deadReason))
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Codex RPC ${method} timed out`))
        }, timeoutMs)
        pending.set(id, { resolve: (val) => resolve(val as T), reject, timer })
        try {
          if (!child.stdin || child.stdin.destroyed) throw new Error("Codex app-server stdin is closed")
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} })}\n`)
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
    onClose: (handler) => (deadReason ? handler(deadReason) : void closeHandlers.push(handler)),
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
      const t = raw.tokens as Record<string, unknown>
      if (
        ["access_token", "refresh_token", "id_token"].some(
          (k) => typeof t[k] === "string" && (t[k] as string).trim().length > 0
        )
      ) {
        return { present: true, mode: "chatgpt" }
      }
    }
    if (typeof raw.OPENAI_API_KEY === "string" && raw.OPENAI_API_KEY.trim())
      return { present: true, mode: "apiKey" }
  } catch {
    /* ignore */
  }
  return { present: false }
}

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
    /* ignore */
  }
}

const codexHybridApiKey = buildHybridApiKeyHandlers({
  methodId: "apiKey",
  fallbackMethodId: "chatgpt",
  providerKey: "openai",
  apiKeyEnvVar: "OPENAI_API_KEY",
  interactionId: "codex-api-key",
  fieldName: "apiKey",
  providerDisplayName: "OpenAI",
  providerArticle: "an",
  agentDisplayName: "Codex",
  beforeDisconnectProbe: clearCodexAuthFileApiKey,
  resolvePreservedStatus: (updatedAgent) => {
    const authFile = hasCodexAuthFile(resolveCodexHomeDir(updatedAgent).codexHome)
    return authFile.present && authFile.mode !== "apiKey"
      ? makeAuthStatus("authenticated", {
          type: "chatgpt",
          label: "ChatGPT account signed in",
          canAuthenticate: true,
          canLogout: true,
        })
      : null
  },
})

export function createCodexAuthController(agentId: string): BaseAgentAuthController {
  const initialAgent = getExternalAgent(agentId)
  const initialHome = initialAgent
    ? resolveCodexHomeDir(initialAgent).codexHome
    : runtimePathJoin(runtimeHomedir(), ".codex")

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `codex:home:${initialHome}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return makeAuthStatus("unknown")
      const env = buildAgentProcessEnv(agent)
      if (!isAnyExecutableInstalled(["codex", "codex-acp", agent.command !== "npx" && agent.command], env)) {
        return makeCliNotInstalledStatus(agent.authMethodId === "apiKey" ? "apiKey" : "chatgpt")
      }
      if (agent.authMethodId === "apiKey") return codexHybridApiKey.probeStatus(agent)

      const authFile = hasCodexAuthFile(resolveCodexHomeDir(agent).codexHome)
      if (authFile.present) {
        return makeAuthStatus("authenticated", {
          type: authFile.mode || "chatgpt",
          label: authFile.mode === "apiKey" ? "OpenAI API key configured" : "ChatGPT account signed in",
          canAuthenticate: true,
          canLogout: true,
        })
      }
      return makeUnauthenticatedStatus("Not signed in", "chatgpt")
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
      const agent = getAgentOrThrow(agentId, "Codex")
      const method = methodId || agent.authMethodId || "chatgpt"
      if (method === "apiKey") return codexHybridApiKey.connect(agent, ctx)

      const { codexHome } = resolveCodexHomeDir(agent)
      const rpc = spawnCodexAppServerClient(agent, codexHome, "chatgpt")
      let activeLoginId: string | null = null
      const onAbort = () => {
        void (async () => {
          if (activeLoginId)
            await rpc.request("account/login/cancel", { loginId: activeLoginId }, 5_000).catch(() => {})
          await rpc.close()
        })()
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true })

      try {
        await rpc.request("initialize", { clientInfo: { name: "In-Flo", version: "1.0.0" } })
        let resolveLogin!: (p: Record<string, unknown>) => void
        let rejectLogin!: (e: Error) => void
        const loginDone = new Promise<Record<string, unknown>>((r, j) => {
          resolveLogin = r
          rejectLogin = j
        })
        loginDone.catch(() => {})

        rpc.onClose((reason) => rejectLogin(new AgentAuthError(reason)))
        rpc.onNotification("account/login/completed", (params) => {
          if (params.success === false || params.error) {
            rejectLogin(
              new AgentAuthError(
                typeof params.error === "string"
                  ? "ChatGPT sign-in did not complete."
                  : "ChatGPT sign-in failed."
              )
            )
          } else resolveLogin(params)
        })

        const loginType =
          method === "chatgptDeviceCode" || ctx.callbackMode === "client" ? "chatgptDeviceCode" : "chatgpt"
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
          [startRes.authUrl, startRes.verificationUrl, startRes.url].find(
            (v): v is string => typeof v === "string" && Boolean(v)
          ) || ""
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
          loginDone,
          new Promise<never>((_, reject) =>
            ctx.signal.addEventListener("abort", () => reject(new AgentAuthError("Sign-in cancelled.")), {
              once: true,
            })
          ),
        ])

        ctx.setVerifying("Verifying ChatGPT account...")
        const readRes = await rpc.request<{ account?: { email?: string; type?: string } | null }>(
          "account/read",
          { refreshToken: false },
          15_000
        )
        if (!readRes?.account)
          throw new AgentAuthError("Codex did not report an active account after sign-in.")
        const email = typeof readRes.account.email === "string" ? readRes.account.email : null
        updateExternalAgent(agent.id, {
          authMethodId: "chatgpt",
          authStatus: makeAuthStatus("authenticated", {
            type: "chatgpt",
            label: email ? `Signed in as ${email}` : "ChatGPT account signed in",
            email,
            canAuthenticate: true,
            canLogout: true,
          }),
        })
        return "Signed in to Codex."
      } finally {
        ctx.signal.removeEventListener("abort", onAbort)
        await rpc.close()
      }
    },

    logout: async () => {
      const agent = getAgentOrThrow(agentId, "Codex")
      if (agent.authMethodId === "apiKey") return codexHybridApiKey.disconnect(agent)
      const { codexHome } = resolveCodexHomeDir(agent)
      setAgentSecretEnvValue(agent.id, "OPENAI_API_KEY", null)
      try {
        const rpc = spawnCodexAppServerClient(agent, codexHome)
        try {
          await rpc.request("initialize", { clientInfo: { name: "In-Flo", version: "1.0.0" } })
          await rpc.request("account/logout", {}, 30_000)
        } finally {
          await rpc.close()
        }
      } catch {
        unlinkFilesQuietly([path.join(codexHome, "auth.json")])
      }
      updateExternalAgent(agent.id, {
        authMethodId: "chatgpt",
        authStatus: makeUnauthenticatedStatus("Signed out"),
      })
      return "Signed out of Codex."
    },
  })
}
