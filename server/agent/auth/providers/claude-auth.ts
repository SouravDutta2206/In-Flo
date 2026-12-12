import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { getExternalAgent, updateExternalAgent } from "@/server/db"
import { execCrossPlatform } from "@/server/agent/acp/processes/process-utils"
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
} from "@/server/agent/auth/flow/auth-helpers"
import { runAuthCliProcess } from "@/server/agent/auth/flow/cli-auth-runner"
import {
  buildAgentProcessEnv,
  resolveExecutablePath,
  runtimeHomedir,
  runtimePathJoin,
  runtimeTmpdir,
  stripAnsiCodes,
  validateSafeAuthUrl,
} from "@/server/agent/auth/credentials/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import { resolveSharedProviderApiKey } from "@/server/agent/auth/credentials/shared-api-keys"
import type { AgentAuthMethod, AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

const CLAUDE_AUTH_HOST_RE = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/i

export function resolveClaudeConfigDir(agent: ExternalAgentConfig): string {
  const raw =
    agent.authConfig?.homePath?.trim() ||
    process.env.CLAUDE_CONFIG_DIR?.trim() ||
    runtimePathJoin(runtimeHomedir(), ".claude")
  const resolved = path.resolve(raw)
  const existsFn: (p: string) => boolean = fs["existsSync"]
  try {
    return existsFn(resolved) ? fs.realpathSync(resolved) : resolved
  } catch {
    return resolved
  }
}

export function buildClaudeEnv(agent: ExternalAgentConfig, overrideMethod?: string): NodeJS.ProcessEnv {
  const effectiveMethod = overrideMethod ?? agent.authMethodId ?? "claudeai"
  const overrides: Record<string, string | null> = {}
  if (agent.authConfig?.homePath?.trim()) {
    const dir = resolveClaudeConfigDir(agent)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    overrides.CLAUDE_CONFIG_DIR = dir
  }
  if (effectiveMethod === "api_key") {
    overrides.ANTHROPIC_API_KEY = resolveSharedProviderApiKey(agent) || null
  } else {
    overrides.ANTHROPIC_API_KEY = null
    overrides.ANTHROPIC_AUTH_TOKEN = null
  }
  return buildAgentProcessEnv(agent, overrides)
}

async function runClaudeStatusJson(
  agent: ExternalAgentConfig,
  overrideMethod?: string,
  prebuilt?: { env: NodeJS.ProcessEnv; claudeBin: string | null }
): Promise<{ loggedIn: boolean; email?: string | null; authMethod?: string }> {
  const env = prebuilt ? prebuilt.env : buildClaudeEnv(agent, overrideMethod)
  const claudeBin = prebuilt ? prebuilt.claudeBin : resolveExecutablePath("claude", env)
  if (!claudeBin) return { loggedIn: false }
  try {
    const { stdout } = await execCrossPlatform(claudeBin, ["auth", "status", "--json"], {
      env,
      timeoutMs: 30_000,
    })
    const parsed = JSON.parse(stdout.trim()) as { loggedIn?: boolean; email?: string; authMethod?: string }
    return {
      loggedIn: Boolean(parsed.loggedIn),
      email: typeof parsed.email === "string" ? parsed.email : null,
      authMethod: typeof parsed.authMethod === "string" ? parsed.authMethod : undefined,
    }
  } catch {
    return { loggedIn: false }
  }
}

const makeClaudeSignedInStatus = (
  status: { email?: string | null; authMethod?: string },
  fallbackType = "claudeai"
) =>
  makeAuthStatus("authenticated", {
    type: status.authMethod || fallbackType,
    label: status.email ? `Signed in as ${status.email}` : "Signed in",
    email: status.email ?? null,
    canAuthenticate: true,
    canLogout: true,
  })

const claudeHybridApiKey = buildHybridApiKeyHandlers({
  methodId: "api_key",
  fallbackMethodId: "claudeai",
  providerKey: "anthropic",
  apiKeyEnvVar: "ANTHROPIC_API_KEY",
  interactionId: "claude-api-key",
  fieldName: "ANTHROPIC_API_KEY",
  providerDisplayName: "Anthropic",
  providerArticle: "an",
  agentDisplayName: "Claude Code",
  resolvePreservedStatus: async (updatedAgent) => {
    const cliStatus = await runClaudeStatusJson(updatedAgent)
    return cliStatus.loggedIn ? makeClaudeSignedInStatus(cliStatus) : null
  },
})

export function createClaudeAuthController(agentId: string): BaseAgentAuthController {
  const agentSnapshot = getExternalAgent(agentId)
  const configDir = agentSnapshot
    ? resolveClaudeConfigDir(agentSnapshot)
    : runtimePathJoin(runtimeHomedir(), ".claude")

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `claude:home:${configDir}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return makeAuthStatus("unknown")
      const env = buildClaudeEnv(agent)
      const claudeBin = resolveExecutablePath("claude", env)
      const cliInstalled =
        Boolean(claudeBin) ||
        isAnyExecutableInstalled(["claude-agent-acp", agent.command !== "npx" && agent.command], env)
      if (!cliInstalled)
        return makeCliNotInstalledStatus(agent.authMethodId === "api_key" ? "api_key" : "claudeai")
      if (agent.authMethodId === "api_key") return claudeHybridApiKey.probeStatus(agent)

      const status = await runClaudeStatusJson(agent, undefined, { env, claudeBin })
      return status.loggedIn
        ? makeClaudeSignedInStatus(status)
        : makeUnauthenticatedStatus("Not signed in", "claudeai")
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
      { id: "sso", name: "Single sign-on (SSO)", description: "Sign in via enterprise SSO.", type: "agent" },
      {
        id: "api_key",
        name: "Anthropic API key (shared)",
        description: "Authenticate using the shared Anthropic API key saved in Providers.",
        type: "credentials",
        envVarNames: ["ANTHROPIC_API_KEY"],
      },
    ],

    authenticate: async (methodId, ctx: AgentAuthFlowContext) => {
      const agent = getAgentOrThrow(agentId, "Claude Code")
      const method = methodId || agent.authMethodId || "claudeai"
      if (method === "api_key") return claudeHybridApiKey.connect(agent, ctx)

      const env = buildClaudeEnv(agent, method)
      const cliMethod = method === "console" || method === "sso" ? method : "claudeai"
      const usePosixBrowserHelper = process.platform !== "win32" && ctx.callbackMode === "server"

      let tempDir: string | null = null
      let watcher: fs.FSWatcher | null = null
      let spawnedChild: ChildProcess | null = null
      let publishedUrl = false

      const publishCapturedUrl = (rawUrl: string) => {
        if (publishedUrl) return
        const safeUrl = validateSafeAuthUrl(rawUrl, CLAUDE_AUTH_HOST_RE)
        if (!safeUrl) return
        try {
          const { hostname } = new URL(safeUrl)
          if (hostname.startsWith("docs.") || hostname.startsWith("status.")) return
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
                if (!code || /\s/.test(code) || code.length > 4096)
                  throw new AgentAuthError("Please enter a valid one-time sign-in code.")
                if (spawnedChild?.stdin && !spawnedChild.stdin.destroyed)
                  spawnedChild.stdin.write(`${code}\n`)
                ctx.setMessage("Code submitted — completing Claude Code sign-in...")
              }
            : undefined
        )
      }

      try {
        if (usePosixBrowserHelper) {
          tempDir = fs.mkdtempSync(runtimePathJoin(runtimeTmpdir(), "inflo-claude-auth-"))
          fs.chmodSync(tempDir, 0o700)
          const helperPath = path.join(tempDir, "browser"),
            urlPath = path.join(tempDir, "url")
          fs.writeFileSync(
            helperPath,
            `#!/bin/sh\nprintf '%s' "$1" > "${urlPath}.partial"\nmv "${urlPath}.partial" "${urlPath}"\n`,
            { mode: 0o700 }
          )
          env.BROWSER = helperPath
          watcher = fs.watch(tempDir, () => {
            try {
              if (fs.existsSync(urlPath)) {
                const captured = fs.readFileSync(urlPath, "utf-8").trim()
                if (captured) publishCapturedUrl(captured)
              }
            } catch {
              /* ignore */
            }
          })
        } else {
          env.BROWSER = "true"
        }

        const { exitCode } = await runAuthCliProcess({
          command: "claude",
          args: ["auth", "login", `--${cliMethod}`],
          env,
          signal: ctx.signal,
          notFoundMessage:
            "Claude Code CLI (`claude`) was not found on PATH. Install it first, then try again.",
          onSpawn: (child) => {
            spawnedChild = child
          },
          onLine: (rawLine) => {
            if (publishedUrl) return
            for (const match of stripAnsiCodes(rawLine).matchAll(/https:\/\/[^\s"'<>]+/gi)) {
              publishCapturedUrl(match[0])
              if (publishedUrl) return
            }
          },
        })
        if (exitCode !== 0) throw new AgentAuthError("Claude Code sign-in failed. Please try again.")

        ctx.setVerifying("Verifying Claude Code sign-in...")
        const status = await runClaudeStatusJson(agent, cliMethod)
        if (!status.loggedIn)
          throw new AgentAuthError("Claude Code did not report an active sign-in after login.")
        updateExternalAgent(agent.id, {
          authMethodId: cliMethod,
          authStatus: makeClaudeSignedInStatus(status, cliMethod),
        })
        return "Signed in to Claude Code."
      } finally {
        watcher?.close()
        if (tempDir) {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true })
          } catch {
            /* ignore */
          }
        }
      }
    },

    logout: async () => {
      const agent = getAgentOrThrow(agentId, "Claude Code")
      if (agent.authMethodId === "api_key") return claudeHybridApiKey.disconnect(agent)
      setAgentSecretEnvValue(agent.id, "ANTHROPIC_API_KEY", null)
      const env = buildClaudeEnv(agent, "claudeai")
      const claudeBin = resolveExecutablePath("claude", env)
      if (claudeBin)
        await execCrossPlatform(claudeBin, ["auth", "logout"], { env, timeoutMs: 30_000 }).catch(() => {})
      updateExternalAgent(agent.id, {
        authMethodId: "claudeai",
        authStatus: makeUnauthenticatedStatus("Signed out"),
      })
      return "Signed out of Claude Code."
    },
  })
}
