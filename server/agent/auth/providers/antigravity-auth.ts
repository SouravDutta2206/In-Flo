import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { getDataDir, getExternalAgent, updateExternalAgent } from "@/server/db"
import { verifyAcpSession } from "@/server/agent/acp/connection/acp-connection"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/flow/auth-flow"
import {
  buildHybridApiKeyHandlers,
  getAgentOrThrow,
  makeAuthStatus,
  makeCliNotInstalledStatus,
  makeUnauthenticatedStatus,
  tryDisposableAcpLogout,
  unlinkFilesQuietly,
} from "@/server/agent/auth/flow/auth-helpers"
import { runAuthCliProcess } from "@/server/agent/auth/flow/cli-auth-runner"
import {
  ANTIGRAVITY_AMBIENT_STRIP_VARS,
  buildAgentProcessEnv,
  getEnvKey,
  resolveExecutablePath,
  runtimeHomedir,
  runtimePathJoin,
  setEnvKey,
  stripAnsiCodes,
  validateSafeAuthUrl,
} from "@/server/agent/auth/credentials/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import { resolveSharedProviderApiKey } from "@/server/agent/auth/credentials/shared-api-keys"
import type { AgentAuthMethod, AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

const GOOGLE_OAUTH_HOST_RE = /^accounts\.google\.com$/i
const LINUX_CA_CANDIDATES = [
  "/etc/ssl/certs/ca-bundle.crt",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/cert.pem",
]
const TOKEN_SUBPATHS = [
  ["antigravity-acp", "antigravity-oauth-token"],
  ["antigravity-acp", "acp_token.json"],
  ["antigravity-acp", "oauth_creds.json"],
  ["oauth_creds.json"],
]

export interface AntigravityPreparedProfile {
  profileDir: string
  appDataSubdir: string
  argsPrefix: string[]
  env: NodeJS.ProcessEnv
  authMethod: "oauth-personal" | "gemini-api-key"
}

export function getAntigravityProfileDir(agentId: string): string {
  const hash = crypto.createHash("sha256").update(agentId).digest("hex").slice(0, 24)
  return path.join(getDataDir(), "providers", "antigravity", hash)
}

function bridgeUserGeminiSkillsAndRules(profileDir: string): void {
  const userGeminiDir = runtimePathJoin(runtimeHomedir(), ".gemini")
  const existsFn: (p: string) => boolean = fs["existsSync"]
  if (!existsFn(userGeminiDir)) return

  const userSkillsDir = runtimePathJoin(userGeminiDir, "skills")
  const targetSkillsDir = runtimePathJoin(profileDir, "skills")
  if (existsFn(userSkillsDir) && !existsFn(targetSkillsDir)) {
    try {
      fs.symlinkSync(userSkillsDir, targetSkillsDir, process.platform === "win32" ? "junction" : "dir")
    } catch {
      /* ignore */
    }
  }

  const copied: string[] = []
  for (const rel of [
    "AGENTS.md",
    "GEMINI.md",
    runtimePathJoin("config", "skills.json"),
    runtimePathJoin("config", "mcp_config.json"),
  ]) {
    const src = runtimePathJoin(userGeminiDir, rel),
      dst = runtimePathJoin(profileDir, rel)
    if (!existsFn(src)) continue
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
      copied.push(rel)
    } catch {
      /* ignore */
    }
  }
  if (copied.length > 0) {
    try {
      fs.writeFileSync(
        path.join(profileDir, ".inflo-rule-copies.json"),
        JSON.stringify({ copied, updatedAt: new Date().toISOString() }, null, 2),
        "utf-8"
      )
    } catch {
      /* ignore */
    }
  }
}

export function prepareAntigravityProfile(
  agent: ExternalAgentConfig,
  overrideMethod?: "oauth-personal" | "gemini-api-key",
  overrideApiKey?: string | null
): AntigravityPreparedProfile {
  const authMethod: "oauth-personal" | "gemini-api-key" =
    overrideMethod || (agent.authMethodId === "gemini-api-key" ? "gemini-api-key" : "oauth-personal")
  const profileDir = getAntigravityProfileDir(agent.id)
  const appDataSubdir = "antigravity-acp"
  const appDataDir = path.join(profileDir, appDataSubdir)
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 })
  try {
    fs.writeFileSync(
      path.join(appDataDir, "settings.json"),
      JSON.stringify({ auth: { type: authMethod } }, null, 2),
      { mode: 0o600 }
    )
  } catch {
    /* ignore */
  }

  bridgeUserGeminiSkillsAndRules(profileDir)

  const envOverrides: Record<string, string | null> = {
    GEMINI_HOME: profileDir,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    PYTHONUNBUFFERED: "1",
    BROWSER: "true",
    GOOGLE_API_KEY: null,
  }
  if (authMethod === "oauth-personal") {
    envOverrides.SSH_CONNECTION = getEnvKey(process.env, "SSH_CONNECTION") || "127.0.0.1 0 127.0.0.1 0"
    envOverrides.GEMINI_API_KEY = null
  } else {
    envOverrides.GEMINI_API_KEY =
      (overrideApiKey !== undefined ? overrideApiKey : resolveSharedProviderApiKey(agent)) || null
  }

  const env = buildAgentProcessEnv(agent, envOverrides, ANTIGRAVITY_AMBIENT_STRIP_VARS)
  if (process.platform === "linux" && !getEnvKey(env, "SSL_CERT_FILE") && !getEnvKey(env, "SSL_CERT_DIR")) {
    const nixCert = getEnvKey(process.env, "NIX_SSL_CERT_FILE")
    const found = (nixCert ? [nixCert, ...LINUX_CA_CANDIDATES] : LINUX_CA_CANDIDATES).find((p) => {
      try {
        return fs.existsSync(p)
      } catch {
        return false
      }
    })
    if (found) setEnvKey(env, "SSL_CERT_FILE", found)
  }

  return {
    profileDir,
    appDataSubdir,
    argsPrefix: ["--gemini-dir", profileDir, "--app-data-dir", appDataSubdir],
    env,
    authMethod,
  }
}

function parseAntigravityCodeOrUrl(rawInput: string, expectedState?: string | null): string | null {
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > 8192) return null
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const code = parsed.searchParams.get("code")?.trim()
      const state = parsed.searchParams.get("state")?.trim()
      if (!code) return null
      if (expectedState && state && state !== expectedState)
        throw new AgentAuthError("OAuth state mismatch. Please start sign-in again.")
      return code
    } catch (err) {
      if (err instanceof AgentAuthError) throw err
      return null
    }
  }
  return /\s/.test(trimmed) ? null : trimmed
}

const hasAntigravityTokenFile = (profileDir: string): boolean =>
  TOKEN_SUBPATHS.some((parts) => {
    const p = path.join(profileDir, ...parts)
    try {
      return fs.existsSync(p) && fs.statSync(p).size > 2
    } catch {
      return false
    }
  })

async function verifyAntigravitySession(
  agent: ExternalAgentConfig,
  profile: AntigravityPreparedProfile
): Promise<void> {
  if (!resolveExecutablePath(agent.command, profile.env)) {
    throw new AgentAuthError(
      `Antigravity CLI (\`${agent.command}\`) was not found on PATH. Install it first, then try again.`
    )
  }
  try {
    await verifyAcpSession({
      agent,
      args: [...agent.args, ...profile.argsPrefix],
      env: profile.env,
      methodId: profile.authMethod,
      initTimeoutMs: 90_000,
      sessionTimeoutMs: 45_000,
      clientName: "In-Flo-Antigravity-Verify",
    })
  } catch (err) {
    if (err instanceof AgentAuthError) throw err
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("SUBSCRIPTION_REQUIRED"))
      throw new AgentAuthError("Your Google account requires an active Antigravity/Gemini subscription.")
    if (msg.includes("initialize timed out")) {
      throw new AgentAuthError(
        "Antigravity did not respond within 90 seconds. On Windows, first launch unpacks the CLI — please try again."
      )
    }
    throw new AgentAuthError("Antigravity sign-in could not be verified. Please try again.")
  }
}

const antigravityHybridApiKey = buildHybridApiKeyHandlers({
  methodId: "gemini-api-key",
  fallbackMethodId: "oauth-personal",
  providerKey: "gemini",
  apiKeyEnvVar: "GEMINI_API_KEY",
  interactionId: "gemini-api-key",
  fieldName: "GEMINI_API_KEY",
  providerDisplayName: "Gemini",
  providerArticle: "a",
  agentDisplayName: "Antigravity",
  verify: async (agent, apiKey, ctx) => {
    ctx.setVerifying("Verifying shared Gemini API key...")
    const profile = prepareAntigravityProfile(agent, "gemini-api-key", apiKey)
    try {
      await verifyAntigravitySession(agent, profile)
    } catch (err) {
      prepareAntigravityProfile(agent)
      throw err
    }
  },
  resolvePreservedStatus: (updatedAgent) =>
    hasAntigravityTokenFile(getAntigravityProfileDir(updatedAgent.id))
      ? makeAuthStatus("authenticated", {
          type: "oauth-personal",
          label: "Google account signed in",
          canAuthenticate: true,
          canLogout: true,
        })
      : null,
})

export function createAntigravityAuthController(agentId: string): BaseAgentAuthController {
  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `antigravity:${agentId}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return makeAuthStatus("unknown")
      const method = agent.authMethodId === "gemini-api-key" ? "gemini-api-key" : "oauth-personal"
      if (!resolveExecutablePath(agent.command, buildAgentProcessEnv(agent)))
        return makeCliNotInstalledStatus(method)
      if (method === "gemini-api-key") return antigravityHybridApiKey.probeStatus(agent)
      const hasToken = hasAntigravityTokenFile(getAntigravityProfileDir(agent.id))
      return makeAuthStatus(hasToken ? "authenticated" : "unauthenticated", {
        type: "oauth-personal",
        label: hasToken ? "Google account signed in" : "Not signed in",
        canAuthenticate: true,
        canLogout: hasToken,
      })
    },

    discoverMethods: async (): Promise<AgentAuthMethod[]> => [
      {
        id: "oauth-personal",
        name: "Google account",
        description: "Sign in with your personal Google account in an isolated profile.",
        type: "agent",
      },
      {
        id: "gemini-api-key",
        name: "Gemini API key (shared)",
        description: "Authenticate using the shared Gemini API key saved in Providers.",
        type: "credentials",
        envVarNames: ["GEMINI_API_KEY"],
      },
    ],

    authenticate: async (methodId, ctx: AgentAuthFlowContext) => {
      const agent = getAgentOrThrow(agentId, "Antigravity")
      if (methodId === "gemini-api-key") return antigravityHybridApiKey.connect(agent, ctx)

      const profile = prepareAntigravityProfile(agent, "oauth-personal")
      const loginEnv: NodeJS.ProcessEnv = { ...profile.env, BROWSER: "true" }
      delete loginEnv.DISPLAY
      delete loginEnv.WAYLAND_DISPLAY

      let stdoutAcc = "",
        publishedUrl = false
      let expectedState: string | null = null

      const { exitCode } = await runAuthCliProcess({
        command: agent.command,
        args: [...agent.args, ...profile.argsPrefix, "--login"],
        env: loginEnv,
        signal: ctx.signal,
        notFoundMessage: `Antigravity CLI (\`${agent.command}\`) was not found on PATH. Install it first, then try again.`,
        onLine: (rawLine, child) => {
          const clean = stripAnsiCodes(rawLine)
          stdoutAcc += `${clean}\n`
          if (publishedUrl) return
          for (const match of clean.matchAll(
            /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/gi
          )) {
            const safeUrl = validateSafeAuthUrl(match[0], GOOGLE_OAUTH_HOST_RE)
            if (!safeUrl) continue
            publishedUrl = true
            try {
              const u = new URL(safeUrl)
              expectedState = u.searchParams.get("state")
              const redir = u.searchParams.get("redirect_uri") || ""
              if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/i.test(redir)) {
                const ru = new URL(redir)
                ctx.setInteraction(
                  {
                    type: "browser",
                    id: "antigravity-loopback",
                    url: safeUrl,
                    requiresConsent: false,
                    acceptsCallback: true,
                  },
                  undefined,
                  (callbackUrl) =>
                    forwardAntigravityLoopback(callbackUrl, ru.origin, ru.pathname, expectedState)
                )
                return
              }
            } catch {
              /* fall through to code prompt */
            }

            ctx.setInteraction(
              {
                type: "browser",
                id: "antigravity-oauth-code",
                url: safeUrl,
                requiresConsent: false,
                acceptsCallback: true,
              },
              undefined,
              async (rawCodeOrUrl) => {
                const code = parseAntigravityCodeOrUrl(rawCodeOrUrl, expectedState)
                if (!code)
                  throw new AgentAuthError("Please paste the sign-in code from the Antigravity page.")
                if (child.stdin && !child.stdin.destroyed) child.stdin.write(`${code}\n`)
                ctx.setMessage("Code submitted — completing Google sign-in...")
              }
            )
            return
          }
        },
      })

      if (exitCode !== 0) {
        if (stdoutAcc.includes("access_denied"))
          throw new AgentAuthError("Google sign-in was cancelled or denied.")
        if (stdoutAcc.includes("SUBSCRIPTION_REQUIRED"))
          throw new AgentAuthError("This Google account requires an Antigravity subscription.")
        throw new AgentAuthError(
          "Antigravity sign-in failed. Verify `agy` is installed and Google is reachable."
        )
      }

      ctx.setVerifying("Verifying Antigravity session...")
      await verifyAntigravitySession(agent, prepareAntigravityProfile(agent, "oauth-personal"))
      updateExternalAgent(agent.id, {
        authMethodId: "oauth-personal",
        authStatus: makeAuthStatus("authenticated", {
          type: "oauth-personal",
          label: "Google account signed in",
          canAuthenticate: true,
          canLogout: true,
        }),
      })
      return "Signed in to Antigravity."
    },

    logout: async () => {
      const agent = getAgentOrThrow(agentId, "Antigravity")
      if (agent.authMethodId === "gemini-api-key") return antigravityHybridApiKey.disconnect(agent)

      setAgentSecretEnvValue(agent.id, "GEMINI_API_KEY", null)
      const profile = prepareAntigravityProfile(agent)
      await tryDisposableAcpLogout({
        agent,
        args: [...agent.args, ...profile.argsPrefix],
        env: profile.env,
        clientName: "In-Flo-Antigravity-Logout",
        logoutTimeoutMs: 90_000,
      })
      unlinkFilesQuietly([
        ...TOKEN_SUBPATHS.map((parts) => path.join(profile.profileDir, ...parts)),
        path.join(profile.profileDir, "antigravity-acp", "cache", "acp-auth-state.json"),
      ])
      updateExternalAgent(agent.id, {
        authMethodId: "oauth-personal",
        authStatus: makeUnauthenticatedStatus("Signed out"),
      })
      return "Signed out of Antigravity."
    },

    isLogoutPrompt: (text, hasAttachments) => !hasAttachments && text.trim() === "/logout",
  })
}

async function forwardAntigravityLoopback(
  rawCallbackUrl: string,
  expectedOrigin: string,
  expectedPathname: string,
  expectedState: string | null
): Promise<void> {
  const safe = validateSafeAuthUrl(rawCallbackUrl)
  if (!safe) throw new AgentAuthError("Invalid callback URL.")
  const parsed = new URL(safe)
  const port = Number.parseInt(parsed.port, 10)
  if (
    parsed.origin !== expectedOrigin ||
    parsed.pathname !== expectedPathname ||
    !Number.isFinite(port) ||
    port < 1024
  ) {
    throw new AgentAuthError("Callback URL does not match the active sign-in session.")
  }
  if (expectedState && parsed.searchParams.get("state") !== expectedState)
    throw new AgentAuthError("Callback state mismatch.")
  const iss = parsed.searchParams.get("iss")
  if (iss && iss !== "https://accounts.google.com") throw new AgentAuthError("Unexpected OAuth issuer.")
  if (!parsed.searchParams.get("code") && !parsed.searchParams.get("error")) {
    throw new AgentAuthError("Callback URL is missing authorization code.")
  }
  await new Promise<void>((resolve, reject) => {
    const req = http.get(parsed.toString(), { timeout: 10_000 }, (res) => {
      res.resume()
      resolve()
    })
    req.on("error", () => reject(new AgentAuthError("Failed delivering loopback callback.")))
    req.on("timeout", () => {
      req.destroy()
      reject(new AgentAuthError("Loopback callback timed out."))
    })
  })
}
