import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { getDataDir, getExternalAgent, updateExternalAgent } from "@/server/db"
import {
  verifyAcpSession,
  withDisposableAcpConnection,
  withTimeout,
} from "@/server/agent/acp/acp-connection"
import {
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
  buildAgentProcessEnv,
  resolveExecutablePath,
  stripAnsiAndTail,
  validateSafeAuthUrl,
} from "@/server/agent/auth/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/secret-store"
import type {
  AgentAuthMethod,
  AgentAuthStatus,
  ExternalAgentConfig,
} from "@/types/agent"

interface AcpAuthCacheFile {
  binding: string
  authenticated: boolean
  checkedAt: string
}

interface DiscoveredAcpMethodMeta {
  id: string
  name: string
  description: string | null
  kind: "agent" | "terminal" | "env_var"
  args?: string[]
  env?: Record<string, string>
  vars?: Array<{ name: string; label?: string }>
  link?: string
}

function getAcpAuthCachePath(agentId: string): string {
  const dir = path.join(getDataDir(), "cache")
  fs.mkdirSync(dir, { recursive: true })
  const hash = crypto.createHash("sha256").update(agentId).digest("hex").slice(0, 24)
  return path.join(dir, `acp-auth-${hash}.json`)
}

export function computeAcpAuthBindingHash(agent: ExternalAgentConfig): string {
  const sortedEnv = Object.entries(agent.env || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
  const payload = JSON.stringify({
    command: agent.command,
    args: agent.args,
    authMethodId: agent.authMethodId ?? null,
    sortedEnv,
    secretKeys: [...(agent.secretEnvKeys || [])].sort(),
    HOME: process.env.HOME ?? null,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? null,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? null,
    APPDATA: process.env.APPDATA ?? null,
    LOCALAPPDATA: process.env.LOCALAPPDATA ?? null,
  })
  return crypto.createHash("sha256").update(payload).digest("hex")
}

export function readAcpAuthConfirmation(agent: ExternalAgentConfig): boolean | null {
  try {
    const filePath = getAcpAuthCachePath(agent.id)
    if (!fs.existsSync(filePath)) return null
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as AcpAuthCacheFile
    if (parsed.binding !== computeAcpAuthBindingHash(agent)) return null
    return Boolean(parsed.authenticated)
  } catch {
    return null
  }
}

export function writeAcpAuthConfirmation(agent: ExternalAgentConfig, authenticated: boolean): void {
  try {
    const filePath = getAcpAuthCachePath(agent.id)
    const payload: AcpAuthCacheFile = {
      binding: computeAcpAuthBindingHash(agent),
      authenticated,
      checkedAt: new Date().toISOString(),
    }
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf-8")
  } catch {
    // ignore cache write failure
  }
}

function normalizeRawAuthMethods(raw: unknown): DiscoveredAcpMethodMeta[] {
  if (!Array.isArray(raw)) return []
  const out: DiscoveredAcpMethodMeta[] = []
  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id || id.length > 128) continue
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id
    const description =
      typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : null
    const rawType = typeof rec.type === "string" ? rec.type : "agent"
    const kind: DiscoveredAcpMethodMeta["kind"] =
      rawType === "terminal" ? "terminal" : rawType === "env_var" ? "env_var" : "agent"
    const args = Array.isArray(rec.args) ? rec.args.map(String) : undefined
    const env =
      rec.env && typeof rec.env === "object"
        ? Object.fromEntries(
            Object.entries(rec.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])
          )
        : undefined
    const vars = Array.isArray(rec.vars)
      ? (rec.vars as Array<Record<string, unknown>>)
          .filter((v) => v && typeof v.name === "string" && v.name.trim())
          .map((v) => ({
            name: String(v.name).trim(),
            label: typeof v.label === "string" ? v.label : undefined,
          }))
      : undefined
    const link =
      typeof rec.link === "string" ? validateSafeAuthUrl(rec.link) ?? undefined : undefined
    out.push({ id, name, description, kind, args, env, vars, link })
  }
  return out
}

export async function runDisposableAcpInitialize(
  agent: ExternalAgentConfig,
  extraEnv?: Record<string, string | null>,
  extraArgs?: string[],
  timeoutMs?: number
): Promise<{
  authMethods: DiscoveredAcpMethodMeta[]
  supportsLogout: boolean
  supportsSessionDelete: boolean
}> {
  const env = buildAgentProcessEnv(agent, extraEnv)
  return withDisposableAcpConnection(
    {
      agent,
      args: [...agent.args, ...(extraArgs || [])],
      env,
      clientName: "In-Flo-Auth-Probe",
      initTimeoutMs: timeoutMs,
    },
    async ({ initRes }) => {
      const caps = (initRes.agentCapabilities || {}) as Record<string, unknown>
      const authCaps = (caps.auth || {}) as Record<string, unknown>
      const sessionCaps = (caps.sessionCapabilities || {}) as Record<string, unknown>
      return {
        authMethods: normalizeRawAuthMethods(initRes.authMethods),
        supportsLogout: Boolean(authCaps.logout),
        supportsSessionDelete: Boolean(sessionCaps.delete),
      }
    }
  )
}

export async function verifyAcpSessionCreation(
  agent: ExternalAgentConfig,
  extraEnv?: Record<string, string | null>,
  extraArgs?: string[],
  timeoutMs?: number
): Promise<void> {
  const env = buildAgentProcessEnv(agent, extraEnv)
  await verifyAcpSession({
    agent,
    args: [...agent.args, ...(extraArgs || [])],
    env,
    initTimeoutMs: timeoutMs,
    sessionTimeoutMs: timeoutMs ?? 45_000,
    clientName: "In-Flo-Auth-Verify",
  })
}

export async function runTerminalAuthProcess(opts: {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  ctx: AgentAuthFlowContext
}): Promise<void> {
  const { command, args, env, ctx } = opts
  const resolved = resolveExecutablePath(command, env)
  if (!resolved) {
    throw new AgentAuthError(`Command "${command}" was not found on PATH.`)
  }
  const child = spawnCrossPlatform(resolved, args, {
    cwd: os.tmpdir(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  })

  let buffer = ""
  let totalOffset = 0
  const MAX_TAIL = 16_384

  const pushOutput = (chunk: string) => {
    totalOffset += chunk.length
    buffer += chunk
    if (buffer.length > MAX_TAIL) {
      buffer = buffer.slice(buffer.length - MAX_TAIL)
    }
    ctx.setInteraction(
      {
        type: "terminal",
        id: "terminal",
        output: buffer,
        outputOffset: totalOffset,
      },
      async (response) => {
        if (response.type !== "terminal") return
        if (response.data === "\u0003") {
          // Non-PTY pipes cannot deliver Ctrl+C as SIGINT; interrupt the process tree directly.
          void killChildProcessTree(child, 500)
          return
        }
        if (response.data && child.stdin && !child.stdin.destroyed) {
          child.stdin.write(response.data)
        }
      }
    )
  }

  pushOutput(`$ ${command} ${args.join(" ")}\n`)
  child.stdout?.on("data", (d: Buffer) => pushOutput(d.toString("utf-8")))
  child.stderr?.on("data", (d: Buffer) => pushOutput(d.toString("utf-8")))

  const onAbort = () => {
    void killChildProcessTree(child, 1000)
  }
  ctx.signal.addEventListener("abort", onAbort, { once: true })

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", (err) => reject(err))
      child.once("close", (code) => resolve(code))
    })
    if (ctx.signal.aborted) {
      throw new AgentAuthError("Sign-in was cancelled.")
    }
    if (exitCode !== 0) {
      const tail = stripAnsiAndTail(buffer, 5)
      throw new AgentAuthError(
        tail
          ? `Terminal sign-in exited with code ${exitCode}:\n${tail}`
          : `Terminal sign-in exited with code ${exitCode}.`
      )
    }
  } finally {
    ctx.signal.removeEventListener("abort", onAbort)
    await killChildProcessTree(child, 1000)
  }
}

export function createGenericAcpAuthController(
  agentId: string,
  extraMethodsProvider?: (agent: ExternalAgentConfig) => AgentAuthMethod[]
): BaseAgentAuthController {
  let cachedDiscovered: DiscoveredAcpMethodMeta[] = []

  const getAgentOrThrow = (): ExternalAgentConfig => {
    const agent = getExternalAgent(agentId)
    if (!agent) throw new AgentAuthError("External agent configuration not found.")
    return agent
  }

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `acp:${agentId}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return { status: "unknown", checkedAt: new Date().toISOString() }
      const confirmed = readAcpAuthConfirmation(agent)
      if (confirmed === true) {
        return {
          status: "authenticated",
          type: agent.authMethodId || "acp",
          label: "Signed in",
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
        label: "Not verified yet",
        canAuthenticate: true,
        canLogout: false,
        checkedAt: new Date().toISOString(),
      }
    },

    discoverMethods: async (): Promise<AgentAuthMethod[]> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return []
      const extra = extraMethodsProvider ? extraMethodsProvider(agent) : []
      try {
        const init = await runDisposableAcpInitialize(agent, undefined, undefined, 10_000)
        cachedDiscovered = init.authMethods
        const mapped: AgentAuthMethod[] = init.authMethods.map((m) => ({
          id: m.id,
          name: m.name,
          description: m.description,
          type: m.kind === "env_var" ? "credentials" : m.kind,
          envVarNames: m.vars?.map((v) => v.name),
          command:
            m.kind === "terminal"
              ? [agent.command, ...agent.args, ...(m.args || [])].join(" ")
              : undefined,
          link: m.link,
        }))
        const seen = new Set(mapped.map((m) => m.id))
        for (const em of extra) {
          if (!seen.has(em.id)) mapped.push(em)
        }
        return mapped
      } catch {
        return extra
      }
    },

    authenticate: async (methodId, ctx) => {
      const agent = getAgentOrThrow()
      if (cachedDiscovered.length === 0) {
        try {
          const init = await runDisposableAcpInitialize(agent)
          cachedDiscovered = init.authMethods
        } catch {
          cachedDiscovered = []
        }
      }
      const chosen =
        cachedDiscovered.find((m) => m.id === methodId) || cachedDiscovered[0] || null

      if (!chosen) {
        throw new AgentAuthError("No supported sign-in method was advertised by this ACP agent.")
      }

      if (chosen.kind === "env_var") {
        const fields = (chosen.vars || [{ name: "API_KEY", label: "API Key" }]).map((v) => ({
          name: v.name,
          label: v.label || v.name,
          secret: true,
        }))
        const values = await new Promise<Record<string, string>>((resolve, reject) => {
          const onAbort = () => reject(new AgentAuthError("Sign-in cancelled."))
          ctx.signal.addEventListener("abort", onAbort, { once: true })
          ctx.setInteraction(
            { type: "credentials", id: "env-vars", fields },
            async (response) => {
              if (response.type !== "credentials") return
              ctx.signal.removeEventListener("abort", onAbort)
              resolve(response.values)
            }
          )
        })

        // Verify candidate credentials BEFORE persisting to SecretStore/DB so failed keys never stick
        const candidateEnv: Record<string, string | null> = {}
        const candidateEntries: Array<[string, string]> = []
        for (const field of fields) {
          const val = (values[field.name] || "").trim()
          if (val) {
            candidateEnv[field.name] = val
            candidateEntries.push([field.name, val])
          }
        }
        if (candidateEntries.length === 0) {
          throw new AgentAuthError("At least one credential value is required.")
        }

        ctx.setVerifying("Verifying credentials...")
        await verifyAcpSessionCreation(agent, candidateEnv)

        const updatedSecretKeys = new Set(agent.secretEnvKeys || [])
        for (const [key, val] of candidateEntries) {
          setAgentSecretEnvValue(agent.id, key, val)
          updatedSecretKeys.add(key)
        }
        const updated = updateExternalAgent(agent.id, {
          secretEnvKeys: Array.from(updatedSecretKeys),
          authMethodId: chosen.id,
          authStatus: {
            status: "authenticated",
            type: chosen.id,
            label: "API key configured",
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })!
        writeAcpAuthConfirmation(updated, true)
        return "Credentials saved and verified."
      }

      if (chosen.kind === "terminal") {
        const env = buildAgentProcessEnv(agent, chosen.env)
        await runTerminalAuthProcess({
          command: agent.command,
          args: [...agent.args, ...(chosen.args || [])],
          env,
          ctx,
        })
        ctx.setVerifying("Verifying sign-in...")
        await verifyAcpSessionCreation(agent)
        const updated = updateExternalAgent(agent.id, {
          authMethodId: chosen.id,
          authStatus: {
            status: "authenticated",
            type: chosen.id,
            label: "Signed in",
            canAuthenticate: true,
            canLogout: true,
            checkedAt: new Date().toISOString(),
          },
        })!
        writeAcpAuthConfirmation(updated, true)
        return "Signed in successfully."
      }

      // Standard ACP agent auth + elicitation/create (url)
      const env = buildAgentProcessEnv(agent)
      await withDisposableAcpConnection(
        {
          agent,
          args: agent.args,
          env,
          clientName: "In-Flo-ACP-Auth",
          clientCapabilities: {
            elicitation: { url: {} },
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          signal: ctx.signal,
          configureClient: (app) => {
            app.onRequest("elicitation/create", async ({ params }) => {
              const rec = params as unknown as Record<string, unknown>
              const url = typeof rec.url === "string" ? validateSafeAuthUrl(rec.url) : null
              if (!url) {
                return { action: "decline" } as never
              }
              const elicitationId =
                typeof rec.elicitationId === "string" ? rec.elicitationId : crypto.randomUUID()
              const decision = await new Promise<"accept" | "decline">((resolve) => {
                const onAbort = () => resolve("decline")
                ctx.signal.addEventListener("abort", onAbort, { once: true })
                ctx.setInteraction(
                  {
                    type: "browser",
                    id: elicitationId,
                    url,
                    requiresConsent: true,
                    acceptsCallback: false,
                  },
                  async (response) => {
                    if (response.type !== "browser") return
                    ctx.signal.removeEventListener("abort", onAbort)
                    resolve(response.action)
                  }
                )
              })
              return { action: decision } as never
            })
          },
        },
        async ({ child, connection }) => {
          await raceWithChildError(
            child,
            connection.agent.request("authenticate", { methodId: chosen.id }),
            agent.name
          )
        }
      )

      ctx.setVerifying("Verifying session...")
      await verifyAcpSessionCreation(agent)
      const updated = updateExternalAgent(agent.id, {
        authMethodId: chosen.id,
        authStatus: {
          status: "authenticated",
          type: chosen.id,
          label: "Signed in",
          canAuthenticate: true,
          canLogout: true,
          checkedAt: new Date().toISOString(),
        },
      })!
      writeAcpAuthConfirmation(updated, true)
      return "Signed in successfully."
    },

    logout: async () => {
      const agent = getAgentOrThrow()
      const env = buildAgentProcessEnv(agent)
      if (resolveExecutablePath(agent.command, env)) {
        try {
          await withDisposableAcpConnection(
            {
              agent,
              args: agent.args,
              env,
              clientName: "In-Flo-ACP-Logout",
              initTimeoutMs: 30_000,
            },
            async ({ child, connection, initRes }) => {
              const caps = (initRes.agentCapabilities || {}) as Record<string, unknown>
              const authCaps = (caps.auth || {}) as Record<string, unknown>
              if (authCaps.logout) {
                await raceWithChildError(
                  child,
                  withTimeout(connection.agent.request("logout", {}), 60_000, "Logout timed out"),
                  agent.name
                )
              }
            }
          )
        } catch {
          // Fallback: clear local secret env vars & confirmation cache even if agent lacks ACP logout
        }
      }

      for (const secretKey of agent.secretEnvKeys || []) {
        setAgentSecretEnvValue(agent.id, secretKey, null)
      }
      const updated = updateExternalAgent(agent.id, {
        authStatus: {
          status: "unauthenticated",
          label: "Signed out",
          canAuthenticate: true,
          canLogout: false,
          checkedAt: new Date().toISOString(),
        },
      })!
      writeAcpAuthConfirmation(updated, false)
      return "Signed out."
    },
  })
}
