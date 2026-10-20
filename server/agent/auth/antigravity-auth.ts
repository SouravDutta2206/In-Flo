import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import {
  getDataDir,
  getExternalAgent,
  updateExternalAgent,
  updateProviderSettings,
} from "@/server/db"
import {
  verifyAcpSession,
  withDisposableAcpConnection,
  withTimeout,
} from "@/server/agent/acp/acp-connection"
import {
  createLineScanner,
  killChildProcessTree,
  raceWithChildError,
  spawnCrossPlatform,
} from "@/server/agent/acp/process-utils"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/auth-flow"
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
} from "@/server/agent/auth/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/secret-store"
import { resolveSharedProviderApiKey } from "@/server/agent/auth/shared-api-keys"
import type {
  AgentAuthMethod,
  AgentAuthStatus,
  ExternalAgentConfig,
} from "@/types/agent"

const GOOGLE_OAUTH_HOST_RE = /^accounts\.google\.com$/i
const LINUX_CA_CANDIDATES = [
  "/etc/ssl/certs/ca-bundle.crt",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/cert.pem",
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

  // Bridge skills directories (symlinks on POSIX, junctions on Windows so no admin elevation needed)
  const userSkillsDir = runtimePathJoin(userGeminiDir, "skills")
  const targetSkillsDir = runtimePathJoin(profileDir, "skills")
  if (existsFn(userSkillsDir) && !existsFn(targetSkillsDir)) {
    try {
      fs.symlinkSync(
        userSkillsDir,
        targetSkillsDir,
        process.platform === "win32" ? "junction" : "dir"
      )
    } catch {
      // ignore if cannot bridge
    }
  }

  // Manifest-tracked copy of rule/config files
  const filesToBridge = [
    "AGENTS.md",
    "GEMINI.md",
    runtimePathJoin("config", "skills.json"),
    runtimePathJoin("config", "mcp_config.json"),
  ]
  const copied: string[] = []
  for (const rel of filesToBridge) {
    const src = runtimePathJoin(userGeminiDir, rel)
    const dst = runtimePathJoin(profileDir, rel)
    if (!existsFn(src)) continue
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
      copied.push(rel)
    } catch {
      // ignore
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
      // ignore
    }
  }
}

export function prepareAntigravityProfile(
  agent: ExternalAgentConfig,
  overrideMethod?: "oauth-personal" | "gemini-api-key",
  overrideApiKey?: string | null
): AntigravityPreparedProfile {
  const authMethod: "oauth-personal" | "gemini-api-key" =
    overrideMethod ||
    (agent.authMethodId === "gemini-api-key" ? "gemini-api-key" : "oauth-personal")

  const profileDir = getAntigravityProfileDir(agent.id)
  const appDataSubdir = "antigravity-acp"
  const appDataDir = path.join(profileDir, appDataSubdir)
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 })

  // Non-secret settings file telling Antigravity CLI which auth type this isolated profile uses
  try {
    fs.writeFileSync(
      path.join(appDataDir, "settings.json"),
      JSON.stringify({ auth: { type: authMethod } }, null, 2),
      { mode: 0o600 }
    )
  } catch {
    // ignore
  }

  bridgeUserGeminiSkillsAndRules(profileDir)

  // Strip ambient Google/Gemini/Vertex credentials and suppress unexpected browser popups during runs
  const envOverrides: Record<string, string | null> = {
    GEMINI_HOME: profileDir,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    PYTHONUNBUFFERED: "1",
    BROWSER: "true",
  }

  if (authMethod === "oauth-personal") {
    // Critical for Antigravity 1.5 CLI isolation: forces per-profile file storage instead of shared OS keyring
    // and guarantees any saved GEMINI_API_KEY / GOOGLE_API_KEY never overrides Google account auth.
    const existingSsh = getEnvKey(process.env, "SSH_CONNECTION")
    envOverrides.SSH_CONNECTION = existingSsh || "127.0.0.1 0 127.0.0.1 0"
    envOverrides.GEMINI_API_KEY = null
    envOverrides.GOOGLE_API_KEY = null
  } else {
    const geminiKey =
      overrideApiKey !== undefined ? overrideApiKey : resolveSharedProviderApiKey(agent)
    envOverrides.GEMINI_API_KEY = geminiKey || null
    envOverrides.GOOGLE_API_KEY = null
  }

  const env = buildAgentProcessEnv(agent, envOverrides, ANTIGRAVITY_AMBIENT_STRIP_VARS)

  // Linux CA bundle auto-detection when SSL_CERT_FILE/SSL_CERT_DIR are unset
  if (
    process.platform === "linux" &&
    !getEnvKey(env, "SSL_CERT_FILE") &&
    !getEnvKey(env, "SSL_CERT_DIR")
  ) {
    const nixCert = getEnvKey(process.env, "NIX_SSL_CERT_FILE")
    const candidates = nixCert ? [nixCert, ...LINUX_CA_CANDIDATES] : LINUX_CA_CANDIDATES
    const found = candidates.find((p) => {
      try {
        return fs.existsSync(p)
      } catch {
        return false
      }
    })
    if (found) {
      setEnvKey(env, "SSL_CERT_FILE", found)
    }
  }

  const argsPrefix = ["--gemini-dir", profileDir, "--app-data-dir", appDataSubdir]
  return { profileDir, appDataSubdir, argsPrefix, env, authMethod }
}

function parseAntigravityCodeOrUrl(
  rawInput: string,
  expectedState?: string | null
): string | null {
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > 8192) return null

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const code = parsed.searchParams.get("code")?.trim()
      const state = parsed.searchParams.get("state")?.trim()
      if (!code) return null
      if (expectedState && state && state !== expectedState) {
        throw new AgentAuthError("OAuth state mismatch. Please start sign-in again.")
      }
      return code
    } catch (err) {
      if (err instanceof AgentAuthError) throw err
      return null
    }
  }

  if (/\s/.test(trimmed)) return null
  return trimmed
}

function hasAntigravityTokenFile(profileDir: string): boolean {
  const candidates = [
    path.join(profileDir, "antigravity-acp", "antigravity-oauth-token"),
    path.join(profileDir, "antigravity-acp", "acp_token.json"),
    path.join(profileDir, "antigravity-acp", "oauth_creds.json"),
    path.join(profileDir, "oauth_creds.json"),
  ]
  return candidates.some((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).size > 2
    } catch {
      return false
    }
  })
}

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
    if (msg.includes("SUBSCRIPTION_REQUIRED")) {
      throw new AgentAuthError(
        "Your Google account requires an active Antigravity/Gemini subscription."
      )
    }
    if (msg.includes("initialize timed out")) {
      throw new AgentAuthError(
        "Antigravity did not respond within 90 seconds. On Windows, first launch unpacks the CLI — please try again."
      )
    }
    throw new AgentAuthError("Antigravity sign-in could not be verified. Please try again.")
  }
}

export function createAntigravityAuthController(agentId: string): BaseAgentAuthController {
  const getAgentOrThrow = (): ExternalAgentConfig => {
    const agent = getExternalAgent(agentId)
    if (!agent) throw new AgentAuthError("Antigravity agent configuration not found.")
    return agent
  }

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `antigravity:${agentId}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return { status: "unknown", checkedAt: new Date().toISOString() }
      const method = agent.authMethodId === "gemini-api-key" ? "gemini-api-key" : "oauth-personal"
      const env = buildAgentProcessEnv(agent)
      if (!resolveExecutablePath(agent.command, env)) {
        return {
          status: "unknown",
          type: method,
          label: "CLI not installed",
          canAuthenticate: false,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        }
      }
      if (method === "gemini-api-key") {
        const hasKey = Boolean(resolveSharedProviderApiKey(agent))
        return {
          status: hasKey ? "authenticated" : "unauthenticated",
          type: "gemini-api-key",
          label: hasKey ? "Using shared Gemini API key" : "Save a Gemini API key above",
          canAuthenticate: true,
          canLogout: hasKey,
          checkedAt: new Date().toISOString(),
        }
      }
      const profileDir = getAntigravityProfileDir(agent.id)
      const hasToken = hasAntigravityTokenFile(profileDir)
      return {
        status: hasToken ? "authenticated" : "unauthenticated",
        type: "oauth-personal",
        label: hasToken ? "Google account signed in" : "Not signed in",
        canAuthenticate: true,
        canLogout: hasToken,
        checkedAt: new Date().toISOString(),
      }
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
      const agent = getAgentOrThrow()
      const method: "oauth-personal" | "gemini-api-key" =
        methodId === "gemini-api-key" ? "gemini-api-key" : "oauth-personal"

      if (method === "gemini-api-key") {
        let apiKey = resolveSharedProviderApiKey(agent) || ""
        let enteredNewKey = false
        if (!apiKey) {
          const values = await new Promise<Record<string, string>>((resolve, reject) => {
            const onAbort = () => reject(new AgentAuthError("Sign-in cancelled."))
            ctx.signal.addEventListener("abort", onAbort, { once: true })
            ctx.setInteraction(
              {
                type: "credentials",
                id: "gemini-api-key",
                fields: [{ name: "GEMINI_API_KEY", label: "Gemini API key", secret: true }],
              },
              async (response) => {
                if (response.type !== "credentials") return
                ctx.signal.removeEventListener("abort", onAbort)
                resolve(response.values)
              }
            )
          })

          apiKey = (values.GEMINI_API_KEY || "").trim()
          if (!apiKey) {
            throw new AgentAuthError("Gemini API key is required.")
          }
          enteredNewKey = true
        }

        // Verify candidate key BEFORE persisting to providers/external_agents so invalid keys never stick
        ctx.setVerifying("Verifying shared Gemini API key...")
        const profile = prepareAntigravityProfile(agent, "gemini-api-key", apiKey)
        try {
          await verifyAntigravitySession(agent, profile)
        } catch (err) {
          // Restore profile settings.json to previous auth method on failed verification
          prepareAntigravityProfile(agent)
          throw err
        }

        if (enteredNewKey) {
          updateProviderSettings({ provider: "gemini", apiKey })
        }
        updateExternalAgent(agent.id, {
          authMethodId: "gemini-api-key",
          authStatus: {
            status: "authenticated",
            type: "gemini-api-key",
            label: "Using shared Gemini API key",
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })
        return "Connected to Antigravity using shared Gemini API key."
      }

      // Primary browser-suppressed oauth-personal login: `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp --login`
      const profile = prepareAntigravityProfile(agent, "oauth-personal")
      const loginEnv: NodeJS.ProcessEnv = { ...profile.env }
      delete loginEnv.DISPLAY
      delete loginEnv.WAYLAND_DISPLAY
      loginEnv.BROWSER = "true"

      const resolved = resolveExecutablePath(agent.command, loginEnv)
      if (!resolved) {
        throw new AgentAuthError(
          `Antigravity CLI (\`${agent.command}\`) was not found on PATH. Install it first, then try again.`
        )
      }
      const child = spawnCrossPlatform(resolved, [...agent.args, ...profile.argsPrefix, "--login"], {
        cwd: os.tmpdir(),
        env: loginEnv,
        stdio: ["pipe", "pipe", "pipe"],
      })

      const onAbort = () => {
        void killChildProcessTree(child, 1000)
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true })

      let stdoutAcc = ""
      let publishedUrl = false
      let expectedState: string | null = null
      let loopbackOrigin: string | null = null
      let loopbackPathname: string | null = null

      const inspectLine = (rawLine: string) => {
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
              loopbackOrigin = ru.origin
              loopbackPathname = ru.pathname
              ctx.setInteraction(
                {
                  type: "browser",
                  id: "antigravity-loopback",
                  url: safeUrl,
                  requiresConsent: false,
                  acceptsCallback: true,
                },
                undefined,
                async (callbackUrl) => {
                  await forwardAntigravityLoopback(
                    callbackUrl,
                    loopbackOrigin!,
                    loopbackPathname!,
                    expectedState
                  )
                }
              )
              return
            }
          } catch {
            // fall through to code prompt
          }

          // Standard antigravity.google/oauth-callback code paste flow (keep handler alive for retry on bad code)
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
              if (!code) {
                throw new AgentAuthError("Please paste the sign-in code from the Antigravity page.")
              }
              if (child.stdin && !child.stdin.destroyed) {
                child.stdin.write(`${code}\n`)
              }
              ctx.setMessage("Code submitted — completing Google sign-in...")
            }
          )
          return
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
          if (stdoutAcc.includes("access_denied")) {
            throw new AgentAuthError("Google sign-in was cancelled or denied.")
          }
          if (stdoutAcc.includes("SUBSCRIPTION_REQUIRED")) {
            throw new AgentAuthError("This Google account requires an Antigravity subscription.")
          }
          throw new AgentAuthError(
            "Antigravity sign-in failed. Verify `agy` is installed and Google is reachable."
          )
        }

        ctx.setVerifying("Verifying Antigravity session...")
        await verifyAntigravitySession(agent, prepareAntigravityProfile(agent, "oauth-personal"))
        updateExternalAgent(agent.id, {
          authMethodId: "oauth-personal",
          authStatus: {
            status: "authenticated",
            type: "oauth-personal",
            label: "Google account signed in",
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })
        return "Signed in to Antigravity."
      } finally {
        ctx.signal.removeEventListener("abort", onAbort)
        await killChildProcessTree(child, 1500)
      }
    },

    logout: async () => {
      const agent = getAgentOrThrow()
      const wasApiKey = agent.authMethodId === "gemini-api-key"
      setAgentSecretEnvValue(agent.id, "GEMINI_API_KEY", null)

      // When disconnecting shared API-key mode, preserve any isolated Google account token.
      if (wasApiKey) {
        const profileDir = getAntigravityProfileDir(agent.id)
        const hasToken = hasAntigravityTokenFile(profileDir)
        updateExternalAgent(agent.id, {
          authMethodId: "oauth-personal",
          authStatus: {
            status: hasToken ? "authenticated" : "unauthenticated",
            type: "oauth-personal",
            label: hasToken ? "Google account signed in" : "Disconnected shared API key",
            canAuthenticate: true,
            canLogout: hasToken,
            checkedAt: new Date().toISOString(),
          },
        })
        return "Disconnected Antigravity from shared Gemini API key."
      }

      const profile = prepareAntigravityProfile(agent)
      if (resolveExecutablePath(agent.command, profile.env)) {
        try {
          await withDisposableAcpConnection(
            {
              agent,
              args: [...agent.args, ...profile.argsPrefix],
              env: profile.env,
              clientName: "In-Flo-Antigravity-Logout",
              initTimeoutMs: 30_000,
            },
            async ({ child, connection, initRes }) => {
              const caps = (initRes.agentCapabilities || {}) as Record<string, unknown>
              const authCaps = (caps.auth || {}) as Record<string, unknown>
              if (authCaps.logout) {
                await raceWithChildError(
                  child,
                  withTimeout(connection.agent.request("logout", {}), 90_000, "Logout timed out"),
                  agent.name
                )
              }
            }
          )
        } catch {
          // Fallback: remove profile token files directly
        }
      }

      for (const file of [
        path.join(profile.profileDir, "antigravity-acp", "antigravity-oauth-token"),
        path.join(profile.profileDir, "antigravity-acp", "cache", "acp-auth-state.json"),
        path.join(profile.profileDir, "antigravity-acp", "acp_token.json"),
        path.join(profile.profileDir, "antigravity-acp", "oauth_creds.json"),
        path.join(profile.profileDir, "oauth_creds.json"),
      ]) {
        try {
          if (fs.existsSync(file)) fs.unlinkSync(file)
        } catch {
          // ignore
        }
      }
      updateExternalAgent(agent.id, {
        authMethodId: "oauth-personal",
        authStatus: {
          status: "unauthenticated",
          label: "Signed out",
          canAuthenticate: true,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        },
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
  if (expectedState && parsed.searchParams.get("state") !== expectedState) {
    throw new AgentAuthError("Callback state mismatch.")
  }
  const iss = parsed.searchParams.get("iss")
  if (iss && iss !== "https://accounts.google.com") {
    throw new AgentAuthError("Unexpected OAuth issuer.")
  }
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
