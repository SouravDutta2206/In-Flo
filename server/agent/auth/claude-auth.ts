import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  getExternalAgent,
  updateExternalAgent,
  updateProviderSettings,
} from "@/server/db"
import {
  createLineScanner,
  execCrossPlatform,
  killChildProcessTree,
  spawnCrossPlatform,
} from "@/server/agent/acp/process-utils"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/auth-flow"
import {
  buildAgentProcessEnv,
  resolveExecutablePath,
  runtimeHomedir,
  runtimePathJoin,
  runtimeTmpdir,
  stripAnsiCodes,
  validateSafeAuthUrl,
} from "@/server/agent/auth/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/secret-store"
import { resolveSharedProviderApiKey } from "@/server/agent/auth/shared-api-keys"
import type {
  AgentAuthMethod,
  AgentAuthStatus,
  ExternalAgentConfig,
} from "@/types/agent"

const CLAUDE_AUTH_HOST_RE = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/i

export function resolveClaudeConfigDir(agent: ExternalAgentConfig): string {
  const configured = agent.authConfig?.homePath?.trim()
  const raw =
    configured || process.env.CLAUDE_CONFIG_DIR?.trim() || runtimePathJoin(runtimeHomedir(), ".claude")
  const resolved = path.resolve(raw)
  const existsFn: (p: string) => boolean = fs["existsSync"]
  try {
    return existsFn(resolved) ? fs.realpathSync(resolved) : resolved
  } catch {
    return resolved
  }
}

export function buildClaudeEnv(
  agent: ExternalAgentConfig,
  overrideMethod?: string
): NodeJS.ProcessEnv {
  const effectiveMethod = overrideMethod ?? agent.authMethodId ?? "claudeai"
  const overrides: Record<string, string | null> = {}
  // Never mutate HOME (breaks macOS Keychain lookup); isolate strictly via CLAUDE_CONFIG_DIR
  if (agent.authConfig?.homePath?.trim()) {
    const dir = resolveClaudeConfigDir(agent)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    overrides.CLAUDE_CONFIG_DIR = dir
  }
  if (effectiveMethod === "api_key") {
    const sharedKey = resolveSharedProviderApiKey(agent)
    overrides.ANTHROPIC_API_KEY = sharedKey || null
  } else {
    // Never let a saved Anthropic API key hijack Claude Pro/Max subscription auth
    overrides.ANTHROPIC_API_KEY = null
    overrides.ANTHROPIC_AUTH_TOKEN = null
  }
  return buildAgentProcessEnv(agent, overrides)
}

async function runClaudeStatusJson(
  agent: ExternalAgentConfig,
  overrideMethod?: string
): Promise<{ loggedIn: boolean; email?: string | null; authMethod?: string }> {
  const env = buildClaudeEnv(agent, overrideMethod)
  const claudeBin = resolveExecutablePath("claude", env)
  if (!claudeBin) {
    return { loggedIn: false }
  }
  try {
    const { stdout } = await execCrossPlatform(claudeBin, ["auth", "status", "--json"], {
      env,
      timeoutMs: 30_000,
    })
    const parsed = JSON.parse(stdout.trim()) as {
      loggedIn?: boolean
      email?: string
      authMethod?: string
    }
    return {
      loggedIn: Boolean(parsed.loggedIn),
      email: typeof parsed.email === "string" ? parsed.email : null,
      authMethod: typeof parsed.authMethod === "string" ? parsed.authMethod : undefined,
    }
  } catch {
    return { loggedIn: false }
  }
}

export function createClaudeAuthController(agentId: string): BaseAgentAuthController {
  const agentSnapshot = getExternalAgent(agentId)
  const configDir = agentSnapshot
    ? resolveClaudeConfigDir(agentSnapshot)
    : runtimePathJoin(runtimeHomedir(), ".claude")

  const getAgentOrThrow = (): ExternalAgentConfig => {
    const agent = getExternalAgent(agentId)
    if (!agent) throw new AgentAuthError("Claude Code agent configuration not found.")
    return agent
  }

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `claude:home:${configDir}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return { status: "unknown", checkedAt: new Date().toISOString() }

      const env = buildClaudeEnv(agent)
      const cliInstalled = Boolean(
        resolveExecutablePath("claude", env) ||
          resolveExecutablePath("claude-agent-acp", env) ||
          (agent.command !== "npx" && resolveExecutablePath(agent.command, env))
      )
      if (!cliInstalled) {
        return {
          status: "unknown",
          type: agent.authMethodId === "api_key" ? "api_key" : "claudeai",
          label: "CLI not installed",
          canAuthenticate: false,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        }
      }

      if (agent.authMethodId === "api_key") {
        const hasKey = Boolean(resolveSharedProviderApiKey(agent))
        return {
          status: hasKey ? "authenticated" : "unauthenticated",
          type: "api_key",
          label: hasKey ? "Using shared Anthropic API key" : "Save an Anthropic API key above",
          canAuthenticate: true,
          canLogout: hasKey,
          checkedAt: new Date().toISOString(),
        }
      }

      const status = await runClaudeStatusJson(agent)
      if (status.loggedIn) {
        return {
          status: "authenticated",
          type: status.authMethod || "claudeai",
          label: status.email ? `Signed in as ${status.email}` : "Signed in",
          email: status.email ?? null,
          canAuthenticate: true,
          canLogout: true,
          checkedAt: new Date().toISOString(),
        }
      }

      return {
        status: "unauthenticated",
        type: "claudeai",
        label: "Not signed in",
        canAuthenticate: true,
        canLogout: false,
        checkedAt: new Date().toISOString(),
      }
    },

    discoverMethods: async (): Promise<AgentAuthMethod[]> => [
      {
        id: "claudeai",
        name: "Claude subscription",
        description: "Sign in with Claude Pro, Max, Team, or Enterprise.",
        type: "agent",
      },
      {
        id: "console",
        name: "Anthropic Console",
        description: "Sign in with an Anthropic Console API billing account.",
        type: "agent",
      },
      {
        id: "sso",
        name: "Single sign-on (SSO)",
        description: "Sign in via enterprise SSO.",
        type: "agent",
      },
      {
        id: "api_key",
        name: "Anthropic API key (shared)",
        description: "Authenticate using the shared Anthropic API key saved in Providers.",
        type: "credentials",
        envVarNames: ["ANTHROPIC_API_KEY"],
      },
    ],

    authenticate: async (methodId, ctx: AgentAuthFlowContext) => {
      const agent = getAgentOrThrow()
      const method = methodId || agent.authMethodId || "claudeai"

      if (method === "api_key") {
        let key = resolveSharedProviderApiKey(agent) || ""
        if (!key) {
          const values = await new Promise<Record<string, string>>((resolve, reject) => {
            const onAbort = () => reject(new AgentAuthError("Sign-in cancelled."))
            ctx.signal.addEventListener("abort", onAbort, { once: true })
            ctx.setInteraction(
              {
                type: "credentials",
                id: "claude-api-key",
                fields: [{ name: "ANTHROPIC_API_KEY", label: "Anthropic API key", secret: true }],
              },
              async (response) => {
                if (response.type !== "credentials") return
                ctx.signal.removeEventListener("abort", onAbort)
                resolve(response.values)
              }
            )
          })
          key = (values.ANTHROPIC_API_KEY || "").trim()
          if (!key) throw new AgentAuthError("Anthropic API key is required.")
          updateProviderSettings({ provider: "anthropic", apiKey: key })
        }

        updateExternalAgent(agent.id, {
          authMethodId: "api_key",
          authStatus: {
            status: "authenticated",
            type: "api_key",
            label: "Using shared Anthropic API key",
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })
        return "Connected to Claude Code using shared Anthropic API key."
      }

      const env = buildClaudeEnv(agent, method)
      const claudeBin = resolveExecutablePath("claude", env)
      if (!claudeBin) {
        throw new AgentAuthError(
          "Claude Code CLI (`claude`) was not found on PATH. Install it first, then try again."
        )
      }

      const cliMethod = method === "console" ? "console" : method === "sso" ? "sso" : "claudeai"
      const usePosixBrowserHelper = process.platform !== "win32" && ctx.callbackMode === "server"

      let tempDir: string | null = null
      let watcher: fs.FSWatcher | null = null

      if (usePosixBrowserHelper) {
        tempDir = fs.mkdtempSync(runtimePathJoin(runtimeTmpdir(), "inflo-claude-auth-"))
        fs.chmodSync(tempDir, 0o700)
        const helperPath = path.join(tempDir, "browser")
        const urlPath = path.join(tempDir, "url")
        fs.writeFileSync(
          helperPath,
          `#!/bin/sh\nprintf '%s' "$1" > "${urlPath}.partial"\nmv "${urlPath}.partial" "${urlPath}"\n`,
          { mode: 0o700 }
        )
        env.BROWSER = helperPath
      } else {
        env.BROWSER = "true"
      }

      const child = spawnCrossPlatform(claudeBin, ["auth", "login", `--${cliMethod}`], {
        cwd: os.tmpdir(),
        env,
        stdio: ["pipe", "pipe", "pipe"],
      })

      const onAbort = () => {
        void killChildProcessTree(child, 1000)
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true })

      let publishedUrl = false

      const publishCapturedUrl = (rawUrl: string) => {
        if (publishedUrl) return
        const safeUrl = validateSafeAuthUrl(rawUrl, CLAUDE_AUTH_HOST_RE)
        if (!safeUrl) return
        // Ignore docs/status links that may appear before the actual OAuth login URL
        try {
          const parsed = new URL(safeUrl)
          if (parsed.hostname.startsWith("docs.") || parsed.hostname.startsWith("status.")) {
            return
          }
        } catch {
          return
        }
        publishedUrl = true
        ctx.setInteraction(
          {
            type: "browser",
            id: "claude-login",
            url: safeUrl,
            requiresConsent: false,
            acceptsCallback: !usePosixBrowserHelper,
          },
          undefined,
          !usePosixBrowserHelper
            ? async (rawCode) => {
                const code = rawCode.trim()
                if (!code || /\s/.test(code) || code.length > 4096) {
                  throw new AgentAuthError("Please enter a valid one-time sign-in code.")
                }
                if (child.stdin && !child.stdin.destroyed) {
                  child.stdin.write(`${code}\n`)
                }
                ctx.setMessage("Code submitted — completing Claude Code sign-in...")
              }
            : undefined
        )
      }

      if (tempDir) {
        const urlFile = path.join(tempDir, "url")
        watcher = fs.watch(tempDir, () => {
          try {
            if (fs.existsSync(urlFile)) {
              const captured = fs.readFileSync(urlFile, "utf-8").trim()
              if (captured) publishCapturedUrl(captured)
            }
          } catch {
            // ignore
          }
        })
      }

      const inspectLine = (rawLine: string) => {
        if (publishedUrl) return
        const clean = stripAnsiCodes(rawLine)
        for (const match of clean.matchAll(/https:\/\/[^\s"'<>]+/gi)) {
          publishCapturedUrl(match[0])
          if (publishedUrl) return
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
          throw new AgentAuthError("Claude Code sign-in failed. Please try again.")
        }

        ctx.setVerifying("Verifying Claude Code sign-in...")
        // Pass cliMethod explicitly so switching from api_key strips ANTHROPIC_API_KEY during verification
        const status = await runClaudeStatusJson(agent, cliMethod)
        if (!status.loggedIn) {
          throw new AgentAuthError("Claude Code did not report an active sign-in after login.")
        }

        updateExternalAgent(agent.id, {
          authMethodId: cliMethod,
          authStatus: {
            status: "authenticated",
            type: status.authMethod || cliMethod,
            label: status.email ? `Signed in as ${status.email}` : "Signed in",
            email: status.email ?? null,
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })
        return "Signed in to Claude Code."
      } finally {
        ctx.signal.removeEventListener("abort", onAbort)
        watcher?.close()
        if (tempDir) {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true })
          } catch {
            // ignore
          }
        }
        await killChildProcessTree(child, 1500)
      }
    },

    logout: async () => {
      const agent = getAgentOrThrow()
      const wasApiKey = agent.authMethodId === "api_key"
      setAgentSecretEnvValue(agent.id, "ANTHROPIC_API_KEY", null)

      // When disconnecting shared API-key mode, preserve any existing Claude CLI subscription sign-in.
      if (wasApiKey) {
        const updated = updateExternalAgent(agent.id, { authMethodId: "claudeai" })!
        const cliStatus = await runClaudeStatusJson(updated)
        updateExternalAgent(agent.id, {
          authStatus: cliStatus.loggedIn
            ? {
                status: "authenticated",
                type: cliStatus.authMethod || "claudeai",
                label: cliStatus.email ? `Signed in as ${cliStatus.email}` : "Signed in",
                email: cliStatus.email ?? null,
                canAuthenticate: true,
                canLogout: true,
                checkedAt: new Date().toISOString(),
              }
            : {
                status: "unauthenticated",
                type: "claudeai",
                label: "Disconnected shared API key",
                canAuthenticate: true,
                canLogout: false,
                checkedAt: new Date().toISOString(),
              },
        })
        return "Disconnected Claude Code from shared Anthropic API key."
      }

      const env = buildClaudeEnv(agent, "claudeai")
      const claudeBin = resolveExecutablePath("claude", env)
      if (claudeBin) {
        try {
          await execCrossPlatform(claudeBin, ["auth", "logout"], {
            env,
            timeoutMs: 30_000,
          })
        } catch {
          // continue clearing secret key
        }
      }
      updateExternalAgent(agent.id, {
        authMethodId: "claudeai",
        authStatus: {
          status: "unauthenticated",
          label: "Signed out",
          canAuthenticate: true,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        },
      })
      return "Signed out of Claude Code."
    },
  })
}
