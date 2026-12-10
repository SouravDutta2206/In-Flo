import {
  getExternalAgent,
  listExternalAgents,
  updateExternalAgent,
} from "@/server/db"
import { normalizeConfigOptions } from "@/server/agent/acp/acp-backend"
import { verifyAcpSession } from "@/server/agent/acp/acp-connection"
import { buildDriverLaunchSpec } from "@/server/agent/acp/process-manager"
import { execCrossPlatform } from "@/server/agent/acp/process-utils"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import {
  buildAgentProcessEnv,
  refreshSystemPathCache,
  resolveExecutablePath,
} from "@/server/agent/auth/env-hygiene"
import type {
  AcpConfigOption,
  AgentCapabilities,
  ExternalAgentConfig,
} from "@/types/agent"

async function detectBinaryVersion(
  command: string,
  env: NodeJS.ProcessEnv,
  versionArgs = ["--version"]
): Promise<{ detected: boolean; version: string | null }> {
  const resolved = resolveExecutablePath(command, env)
  if (!resolved) return { detected: false, version: null }

  try {
    const { stdout, stderr } = await execCrossPlatform(resolved, versionArgs, {
      env,
      timeoutMs: 3_000,
    })
    const firstLine = (stdout || stderr || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean)
    return {
      detected: true,
      version: firstLine ? firstLine.slice(0, 80) : null,
    }
  } catch {
    return { detected: true, version: null }
  }
}

/**
 * Fast, side-effect-free passive probe: checks binary presence/version and driver passive auth status.
 * NEVER spawns an ACP session or triggers login popups.
 */
export async function probeExternalAgentPassive(
  agentId: string,
  opts?: { skipPathRefresh?: boolean }
): Promise<ExternalAgentConfig | null> {
  const agent = getExternalAgent(agentId)
  if (!agent) return null

  if (!opts?.skipPathRefresh) {
    await refreshSystemPathCache()
  }

  const env = buildAgentProcessEnv(agent)
  let detected = false
  let version: string | null = null

  if (agent.command === "npx") {
    // `npx` alone only means Node.js is installed — check for the actual agent CLI or ACP binary.
    if (agent.authDriver === "claude") {
      const claudeRes = await detectBinaryVersion("claude", env)
      const acpRes = claudeRes.detected ? null : await detectBinaryVersion("claude-agent-acp", env)
      const hit = claudeRes.detected ? claudeRes : acpRes
      detected = Boolean(hit?.detected)
      version = hit?.version ?? null
    } else if (agent.authDriver === "codex_cli" || agent.authDriver === "codex_chatgpt") {
      const codexRes = await detectBinaryVersion("codex", env)
      const acpRes = codexRes.detected ? null : await detectBinaryVersion("codex-acp", env)
      const hit = codexRes.detected ? codexRes : acpRes
      detected = Boolean(hit?.detected)
      version = hit?.version ?? null
    } else {
      const pkgArg = agent.args.find((a) => !a.startsWith("-"))
      const pkgBin = pkgArg ? pkgArg.replace(/^@[^/]+\//, "").replace(/@[^@]+$/, "") : null
      if (pkgBin) {
        const res = await detectBinaryVersion(pkgBin, env)
        detected = res.detected
        version = res.version
      }
    }
  } else {
    const res = await detectBinaryVersion(agent.command, env)
    detected = res.detected
    version = res.version
  }

  let authStatus = agent.authStatus ?? null
  try {
    authStatus = await getAgentAuthService().probePassiveStatus(agentId)
  } catch {
    // keep previous status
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
  const all = listExternalAgents()
  const updated = await Promise.all(
    all.map((a) => probeExternalAgentPassive(a.id, { skipPathRefresh: true }).catch(() => a))
  )
  return updated.filter((x): x is ExternalAgentConfig => x !== null)
}

/**
 * Explicit active probe ("Test & Fetch Models"): spawns the ACP process in a temporary workspace,
 * sends `initialize` + `session/new` (deleting the session afterward if advertised), caches
 * advertised capabilities and configOptions (models/modes/effort), and tears down cleanly.
 */
export async function probeExternalAgentActive(agentId: string): Promise<{
  agent: ExternalAgentConfig
  ok: boolean
  error?: string
}> {
  const agent = getExternalAgent(agentId)
  if (!agent) {
    throw new Error(`External agent "${agentId}" not found`)
  }

  // First refresh passive binary/auth info
  await probeExternalAgentPassive(agentId)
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
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
    })

    const capsRaw = (initRes.agentCapabilities || {}) as Record<string, unknown>
    const sessionCaps = (capsRaw.sessionCapabilities || {}) as Record<string, unknown>
    const configOptions: AcpConfigOption[] = normalizeConfigOptions(sessionRes)
    const modeOpt = configOptions.find((o) => o.category === "mode" || o.id === "mode")
    const modelOpt = configOptions.find((o) => o.category === "model" || o.id === "model")

    const capabilities: AgentCapabilities = {
      supportsPersistentSession: true,
      supportsNativeResume: Boolean(sessionCaps.resume),
      supportsSessionLoad: Boolean(capsRaw.loadSession),
      supportsMidTurnSteer: true,
      supportsModelSwitchInSession: true,
      supportsModeSwitchInSession: true,
      supportsNativeHistoryInjection: false,
      supportsNativeRollback: false,
      supportedPermissionModes: modeOpt ? modeOpt.options.map((o) => o.value) : [],
    }

    const defaultModel = freshAgent.defaultModel || modelOpt?.currentValue || null
    const updated = updateExternalAgent(agentId, {
      binaryDetected: true,
      capabilities,
      advertisedConfigOptions:
        configOptions.length > 0 ? configOptions : freshAgent.advertisedConfigOptions,
      defaultModel,
      lastProbedAt: new Date().toISOString(),
    })!

    return { agent: updated, ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      agent: getExternalAgent(agentId) || freshAgent,
      ok: false,
      error: msg,
    }
  }
}
