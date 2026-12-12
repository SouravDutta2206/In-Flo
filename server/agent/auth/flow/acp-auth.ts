import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { getDataDir, getExternalAgent, updateExternalAgent } from "@/server/db"
import { verifyAcpSession, withDisposableAcpConnection } from "@/server/agent/acp/connection/acp-connection"
import { killChildProcessTree, raceWithChildError } from "@/server/agent/acp/processes/process-utils"
import {
  AgentAuthError,
  BaseAgentAuthController,
  type AgentAuthFlowContext,
} from "@/server/agent/auth/flow/auth-flow"
import {
  getAgentOrThrow,
  makeAuthStatus,
  makeUnauthenticatedStatus,
  tryDisposableAcpLogout,
} from "@/server/agent/auth/flow/auth-helpers"
import { runAuthCliProcess } from "@/server/agent/auth/flow/cli-auth-runner"
import {
  buildAgentProcessEnv,
  stripAnsiAndTail,
  validateSafeAuthUrl,
} from "@/server/agent/auth/credentials/env-hygiene"
import { setAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import type { AgentAuthMethod, AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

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
  return path.join(
    dir,
    `acp-auth-${crypto.createHash("sha256").update(agentId).digest("hex").slice(0, 24)}.json`
  )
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
    return parsed.binding === computeAcpAuthBindingHash(agent) ? Boolean(parsed.authenticated) : null
  } catch {
    return null
  }
}

export function writeAcpAuthConfirmation(agent: ExternalAgentConfig, authenticated: boolean): void {
  try {
    fs.writeFileSync(
      getAcpAuthCachePath(agent.id),
      JSON.stringify(
        { binding: computeAcpAuthBindingHash(agent), authenticated, checkedAt: new Date().toISOString() },
        null,
        2
      ),
      "utf-8"
    )
  } catch {
    /* ignore */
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
    out.push({
      id,
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id,
      description:
        typeof rec.description === "string" && rec.description.trim() ? rec.description.trim() : null,
      kind: rec.type === "terminal" ? "terminal" : rec.type === "env_var" ? "env_var" : "agent",
      args: Array.isArray(rec.args) ? rec.args.map(String) : undefined,
      env:
        rec.env && typeof rec.env === "object"
          ? Object.fromEntries(
              Object.entries(rec.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])
            )
          : undefined,
      vars: Array.isArray(rec.vars)
        ? (rec.vars as Array<Record<string, unknown>>)
            .filter((v) => v && typeof v.name === "string" && v.name.trim())
            .map((v) => ({
              name: String(v.name).trim(),
              label: typeof v.label === "string" ? v.label : undefined,
            }))
        : undefined,
      link: typeof rec.link === "string" ? (validateSafeAuthUrl(rec.link) ?? undefined) : undefined,
    })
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
  return withDisposableAcpConnection(
    {
      agent,
      args: [...agent.args, ...(extraArgs || [])],
      env: buildAgentProcessEnv(agent, extraEnv),
      clientName: "In-Flo-Auth-Probe",
      initTimeoutMs: timeoutMs,
    },
    async ({ initRes }) => {
      const caps = (initRes.agentCapabilities || {}) as Record<string, unknown>
      return {
        authMethods: normalizeRawAuthMethods(initRes.authMethods),
        supportsLogout: Boolean((caps.auth as Record<string, unknown> | undefined)?.logout),
        supportsSessionDelete: Boolean(
          (caps.sessionCapabilities as Record<string, unknown> | undefined)?.delete
        ),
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
  await verifyAcpSession({
    agent,
    args: [...agent.args, ...(extraArgs || [])],
    env: buildAgentProcessEnv(agent, extraEnv),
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
  let buffer = "",
    totalOffset = 0
  const MAX_TAIL = 16_384

  const pushOutput = (chunk: string, child: import("node:child_process").ChildProcess) => {
    totalOffset += chunk.length
    buffer = buffer.length + chunk.length > MAX_TAIL ? (buffer + chunk).slice(-MAX_TAIL) : buffer + chunk
    ctx.setInteraction(
      { type: "terminal", id: "terminal", output: buffer, outputOffset: totalOffset },
      async (response) => {
        if (response.type !== "terminal") return
        if (response.data === "\u0003") {
          void killChildProcessTree(child, 500)
          return
        }
        if (response.data && child.stdin && !child.stdin.destroyed) child.stdin.write(response.data)
      }
    )
  }

  const { exitCode } = await runAuthCliProcess({
    command,
    args,
    env,
    signal: ctx.signal,
    cancelledMessage: "Sign-in was cancelled.",
    killTimeoutMs: 1000,
    onSpawn: (child) => pushOutput(`$ ${command} ${args.join(" ")}\n`, child),
    onChunk: pushOutput,
  })
  if (exitCode !== 0) {
    const tail = stripAnsiAndTail(buffer, 5)
    throw new AgentAuthError(
      tail
        ? `Terminal sign-in exited with code ${exitCode}:\n${tail}`
        : `Terminal sign-in exited with code ${exitCode}.`
    )
  }
}

function markAcpAuthenticated(
  agentId: string,
  methodId: string,
  label: string,
  extra?: Partial<ExternalAgentConfig>
): void {
  const updated = updateExternalAgent(agentId, {
    ...extra,
    authMethodId: methodId,
    authStatus: makeAuthStatus("authenticated", {
      type: methodId,
      label,
      canAuthenticate: true,
      canLogout: true,
    }),
  })!
  writeAcpAuthConfirmation(updated, true)
}

export function createGenericAcpAuthController(
  agentId: string,
  extraMethodsProvider?: (agent: ExternalAgentConfig) => AgentAuthMethod[]
): BaseAgentAuthController {
  let cachedDiscovered: DiscoveredAcpMethodMeta[] = []

  return new BaseAgentAuthController({
    agentId,
    credentialBinding: { owner: "provider", key: `acp:${agentId}` },
    credentialOwner: "provider",

    probePassiveStatus: async (): Promise<AgentAuthStatus> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return makeAuthStatus("unknown")
      const confirmed = readAcpAuthConfirmation(agent)
      if (confirmed === true) {
        return makeAuthStatus("authenticated", {
          type: agent.authMethodId || "acp",
          label: "Signed in",
          canAuthenticate: true,
          canLogout: true,
        })
      }
      return confirmed === false
        ? makeUnauthenticatedStatus("Not signed in")
        : makeAuthStatus("unknown", { label: "Not verified yet", canAuthenticate: true, canLogout: false })
    },

    discoverMethods: async (): Promise<AgentAuthMethod[]> => {
      const agent = getExternalAgent(agentId)
      if (!agent) return []
      const extra = extraMethodsProvider ? extraMethodsProvider(agent) : []
      try {
        cachedDiscovered = (await runDisposableAcpInitialize(agent, undefined, undefined, 10_000)).authMethods
        const mapped: AgentAuthMethod[] = cachedDiscovered.map((m) => ({
          id: m.id,
          name: m.name,
          description: m.description,
          type: m.kind === "env_var" ? "credentials" : m.kind,
          envVarNames: m.vars?.map((v) => v.name),
          command:
            m.kind === "terminal" ? [agent.command, ...agent.args, ...(m.args || [])].join(" ") : undefined,
          link: m.link,
        }))
        const seen = new Set(mapped.map((m) => m.id))
        return [...mapped, ...extra.filter((em) => !seen.has(em.id))]
      } catch {
        return extra
      }
    },

    authenticate: async (methodId, ctx) => {
      const agent = getAgentOrThrow(agentId, "External")
      if (cachedDiscovered.length === 0) {
        try {
          cachedDiscovered = (await runDisposableAcpInitialize(agent)).authMethods
        } catch {
          cachedDiscovered = []
        }
      }
      const chosen = cachedDiscovered.find((m) => m.id === methodId) || cachedDiscovered[0] || null
      if (!chosen) throw new AgentAuthError("No supported sign-in method was advertised by this ACP agent.")

      if (chosen.kind === "env_var") {
        const fields = (chosen.vars || [{ name: "API_KEY", label: "API Key" }]).map((v) => ({
          name: v.name,
          label: v.label || v.name,
          secret: true,
        }))
        const values = await ctx.promptCredentials("env-vars", fields)
        const candidateEntries = fields
          .map((f) => [f.name, (values[f.name] || "").trim()] as [string, string])
          .filter(([, val]) => Boolean(val))
        if (candidateEntries.length === 0)
          throw new AgentAuthError("At least one credential value is required.")

        ctx.setVerifying("Verifying credentials...")
        await verifyAcpSessionCreation(agent, Object.fromEntries(candidateEntries))

        const updatedSecretKeys = new Set(agent.secretEnvKeys || [])
        for (const [key, val] of candidateEntries) {
          setAgentSecretEnvValue(agent.id, key, val)
          updatedSecretKeys.add(key)
        }
        markAcpAuthenticated(agent.id, chosen.id, "API key configured", {
          secretEnvKeys: Array.from(updatedSecretKeys),
        })
        return "Credentials saved and verified."
      }

      if (chosen.kind === "terminal") {
        await runTerminalAuthProcess({
          command: agent.command,
          args: [...agent.args, ...(chosen.args || [])],
          env: buildAgentProcessEnv(agent, chosen.env),
          ctx,
        })
        ctx.setVerifying("Verifying sign-in...")
        await verifyAcpSessionCreation(agent)
        markAcpAuthenticated(agent.id, chosen.id, "Signed in")
        return "Signed in successfully."
      }

      await withDisposableAcpConnection(
        {
          agent,
          args: agent.args,
          env: buildAgentProcessEnv(agent),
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
              if (!url) return { action: "decline" } as never
              const id = typeof rec.elicitationId === "string" ? rec.elicitationId : crypto.randomUUID()
              const action = await new Promise<"accept" | "decline">((resolve) => {
                const onAbort = () => resolve("decline")
                ctx.signal.addEventListener("abort", onAbort, { once: true })
                ctx.setInteraction(
                  { type: "browser", id, url, requiresConsent: true, acceptsCallback: false },
                  async (res) => {
                    if (res.type !== "browser") return
                    ctx.signal.removeEventListener("abort", onAbort)
                    resolve(res.action)
                  }
                )
              })
              return { action } as never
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
      markAcpAuthenticated(agent.id, chosen.id, "Signed in")
      return "Signed in successfully."
    },

    logout: async () => {
      const agent = getAgentOrThrow(agentId, "External")
      await tryDisposableAcpLogout({
        agent,
        env: buildAgentProcessEnv(agent),
        clientName: "In-Flo-ACP-Logout",
        logoutTimeoutMs: 60_000,
      })
      for (const secretKey of agent.secretEnvKeys || []) setAgentSecretEnvValue(agent.id, secretKey, null)
      const updated = updateExternalAgent(agent.id, { authStatus: makeUnauthenticatedStatus("Signed out") })!
      writeAcpAuthConfirmation(updated, false)
      return "Signed out."
    },
  })
}
