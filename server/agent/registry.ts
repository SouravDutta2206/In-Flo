import {
  getClientSettings,
  getExternalAgent,
  getThreadById,
  listExternalAgents,
  listProjects,
  updateExternalAgent,
} from "@/server/db"
import { verifyAcpSession } from "@/server/agent/acp/connection/acp-connection"
import { enrichCodexSlashCommands } from "@/server/agent/acp/configuration/codex-skills"
import {
  enrichAcpConfigOptionsVision,
  normalizeConfigOptions,
  parseAcpCapabilities,
} from "@/server/agent/acp/configuration/config-options"
import { isCodexAgent } from "@/shared/chat/slash-commands"
import { buildDriverLaunchSpec } from "@/server/agent/acp/processes/process-manager"
import { execCrossPlatform } from "@/server/agent/acp/processes/process-utils"
import { getAcpSessionPool } from "@/server/agent/acp/sessions/session-pool"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import { ensureValidWorkspace } from "@/server/workspace/access/workspace-guard"
import {
  buildAgentProcessEnv,
  refreshSystemPathCache,
  resolveExecutablePath,
} from "@/server/agent/auth/credentials/env-hygiene"
import type { AgentSlashCommand, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

async function detectFirstBinary(
  candidates: string[],
  env: NodeJS.ProcessEnv
): Promise<{ detected: boolean; version: string | null }> {
  for (const cmd of candidates) {
    const resolved = resolveExecutablePath(cmd, env)
    if (!resolved) continue
    try {
      const { stdout, stderr } = await execCrossPlatform(resolved, ["--version"], { env, timeoutMs: 3_000 })
      const firstLine = (stdout || stderr || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean)
      return { detected: true, version: firstLine ? firstLine.slice(0, 80) : null }
    } catch {
      return { detected: true, version: null }
    }
  }
  return { detected: false, version: null }
}

function getPassiveBinaryCandidates(agent: ExternalAgentConfig): string[] {
  if (agent.command !== "npx") return [agent.command]
  if (agent.authDriver === "claude") return ["claude", "claude-agent-acp"]
  if (agent.authDriver === "codex_cli" || agent.authDriver === "codex_chatgpt") return ["codex", "codex-acp"]
  const pkgArg = agent.args.find((a) => !a.startsWith("-"))
  const pkgBin = pkgArg ? pkgArg.replace(/^@[^/]+\//, "").replace(/@[^@]+$/, "") : null
  return pkgBin ? [pkgBin] : []
}

export async function probeExternalAgentPassive(
  agentId: string,
  opts?: { skipPathRefresh?: boolean }
): Promise<ExternalAgentConfig | null> {
  const agent = getExternalAgent(agentId)
  if (!agent) return null
  if (!opts?.skipPathRefresh) await refreshSystemPathCache()

  const env = buildAgentProcessEnv(agent)
  const { detected, version } = await detectFirstBinary(getPassiveBinaryCandidates(agent), env)
  let authStatus = agent.authStatus ?? null
  try {
    authStatus = await getAgentAuthService().probePassiveStatus(agentId)
  } catch {
    /* keep previous */
  }

  return updateExternalAgent(agentId, {
    binaryDetected: detected,
    binaryVersion: version,
    authStatus,
    lastProbedAt: new Date().toISOString(),
  })
}

export async function probeAllExternalAgentsPassive(): Promise<ExternalAgentConfig[]> {
  await refreshSystemPathCache({ force: true })
  const updated = await Promise.all(
    listExternalAgents().map((a) => probeExternalAgentPassive(a.id, { skipPathRefresh: true }).catch(() => a))
  )
  return updated.filter((x): x is ExternalAgentConfig => x !== null)
}

function resolveDiscoveryWorkspace(opts?: {
  threadId?: string
  workspacePath?: string
  sessionWorkspacePath?: string
}): string | undefined {
  const tryValid = (candidate?: string | null): string | undefined => {
    if (!candidate?.trim()) return undefined
    try {
      return ensureValidWorkspace(candidate)
    } catch {
      return undefined
    }
  }
  return (
    tryValid(opts?.workspacePath) ??
    tryValid(opts?.sessionWorkspacePath) ??
    (opts?.threadId ? tryValid(getThreadById(opts.threadId)?.workspacePath) : undefined) ??
    tryValid(getClientSettings().defaultWorkspace) ??
    tryValid(listProjects()[0]?.rootPath)
  )
}

/**
 * Discovers advertised ACP slash commands without submitting a chat turn.
 * Uses the live pooled session or DB cache unless `force` is true (e.g. after `/reload-skills`).
 */
export async function discoverAgentCommands(
  agentId: string,
  opts?: { threadId?: string; workspacePath?: string; force?: boolean }
): Promise<AgentSlashCommand[]> {
  const agent = getExternalAgent(agentId)
  if (!agent?.enabled) throw new Error("Agent is unavailable.")

  const session = opts?.threadId ? getAcpSessionPool().get(opts.threadId, agentId) : null
  const workspacePath = resolveDiscoveryWorkspace({
    threadId: opts?.threadId,
    workspacePath: opts?.workspacePath,
    sessionWorkspacePath: session?.workspacePath,
  })
  const enrich = (cmds: AgentSlashCommand[]) =>
    isCodexAgent({ agentId: agent.id, authDriver: agent.authDriver })
      ? enrichCodexSlashCommands(cmds, { workspacePath })
      : cmds

  if (!opts?.force) {
    if (session?.availableCommands.length) return enrich(session.availableCommands)
    if (agent.advertisedSlashCommands?.length) return enrich(agent.advertisedSlashCommands)
  }
  if (agent.authStatus?.status === "unauthenticated") return []

  return getAgentAuthService().withAgentAccess(agentId, async () => {
    const launch = buildDriverLaunchSpec(agent)
    if (!launch.resolved) throw new Error("Agent executable not found.")
    const { availableCommands } = await verifyAcpSession({
      agent,
      workspacePath,
      args: launch.args,
      env: launch.env,
      initTimeoutMs: launch.initTimeoutMs,
      clientName: "In-Flo-Commands",
      commandsOnly: true,
    })
    const latest = getExternalAgent(agentId)
    if (!latest?.enabled) throw new Error("Agent is unavailable.")
    if (!opts?.force && latest.advertisedSlashCommands?.length) return latest.advertisedSlashCommands
    if (!availableCommands?.length) return []
    const enriched = enrich(availableCommands)
    updateExternalAgent(agentId, { advertisedSlashCommands: enriched })
    if (session && !session.closed) session.availableCommands = enriched
    return enriched
  })
}

export async function probeExternalAgentActive(
  agentId: string,
  opts?: { skipPassive?: boolean }
): Promise<{ agent: ExternalAgentConfig; ok: boolean; error?: string }> {
  const agent = getExternalAgent(agentId)
  if (!agent) throw new Error(`External agent "${agentId}" not found`)
  if (!opts?.skipPassive) await probeExternalAgentPassive(agentId)
  const freshAgent = getExternalAgent(agentId) || agent

  const launchSpec = buildDriverLaunchSpec(freshAgent)
  if (!launchSpec.resolved) {
    return {
      agent: freshAgent,
      ok: false,
      error: `Command "${freshAgent.command}" was not found on PATH. Install it first or set the executable path.`,
    }
  }

  try {
    const { initRes, sessionRes, availableCommands } = await verifyAcpSession({
      agent: freshAgent,
      args: launchSpec.args,
      env: launchSpec.env,
      initTimeoutMs: launchSpec.initTimeoutMs,
      sessionTimeoutMs: 45_000,
      clientName: "In-Flo-Active-Probe",
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    })

    const configOptions = await enrichAcpConfigOptionsVision(
      freshAgent.authDriver,
      normalizeConfigOptions(sessionRes)
    )
    const modeOpt = configOptions.find((o) => o.category === "mode" || o.id === "mode")
    const modelOpt = configOptions.find((o) => o.category === "model" || o.id === "model")
    const updated = updateExternalAgent(agentId, {
      binaryDetected: true,
      capabilities: parseAcpCapabilities(initRes, modeOpt ? modeOpt.options.map((o) => o.value) : []),
      advertisedConfigOptions: configOptions.length > 0 ? configOptions : freshAgent.advertisedConfigOptions,
      ...(availableCommands !== undefined ? { advertisedSlashCommands: availableCommands } : {}),
      defaultModel: freshAgent.defaultModel || modelOpt?.currentValue || null,
      lastProbedAt: new Date().toISOString(),
    })!
    return { agent: updated, ok: true }
  } catch (err) {
    return {
      agent: getExternalAgent(agentId) || freshAgent,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
