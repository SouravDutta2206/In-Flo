import { getExternalAgent, listExternalAgents, updateExternalAgent } from "@/server/db"
import { verifyAcpSession } from "@/server/agent/acp/connection/acp-connection"
import { normalizeConfigOptions, parseAcpCapabilities } from "@/server/agent/acp/configuration/config-options"
import { buildDriverLaunchSpec } from "@/server/agent/acp/processes/process-manager"
import { execCrossPlatform } from "@/server/agent/acp/processes/process-utils"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import {
  buildAgentProcessEnv,
  refreshSystemPathCache,
  resolveExecutablePath,
} from "@/server/agent/auth/credentials/env-hygiene"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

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
    const { initRes, sessionRes } = await verifyAcpSession({
      agent: freshAgent,
      args: launchSpec.args,
      env: launchSpec.env,
      initTimeoutMs: launchSpec.initTimeoutMs,
      sessionTimeoutMs: 45_000,
      clientName: "In-Flo-Active-Probe",
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    })

    const configOptions = normalizeConfigOptions(sessionRes)
    const modeOpt = configOptions.find((o) => o.category === "mode" || o.id === "mode")
    const modelOpt = configOptions.find((o) => o.category === "model" || o.id === "model")
    const updated = updateExternalAgent(agentId, {
      binaryDetected: true,
      capabilities: parseAcpCapabilities(initRes, modeOpt ? modeOpt.options.map((o) => o.value) : []),
      advertisedConfigOptions: configOptions.length > 0 ? configOptions : freshAgent.advertisedConfigOptions,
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
