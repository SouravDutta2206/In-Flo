import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import {
  attachStderrTail,
  killChildProcessTree,
  spawnCrossPlatform,
} from "@/server/agent/acp/processes/process-utils"
import { prepareAntigravityProfile } from "@/server/agent/auth/providers/antigravity-auth"
import { buildClaudeEnv } from "@/server/agent/auth/providers/claude-auth"
import { buildCodexEnv } from "@/server/agent/auth/providers/codex/codex-auth"
import { resolveCodexHomeDir } from "@/server/agent/auth/providers/codex/codex-home"
import { buildOpenCodeEnv } from "@/server/agent/auth/providers/opencode/opencode-auth"
import { buildAgentProcessEnv, resolveExecutablePath } from "@/server/agent/auth/credentials/env-hygiene"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

export interface ManagedAcpProcess {
  child: ChildProcess
  agentId: string
  workspacePath: string
  getStderrTail: () => string
  close: (graceMs?: number) => Promise<void>
}

export interface DriverLaunchSpec {
  command: string
  resolved: string | null
  args: string[]
  env: NodeJS.ProcessEnv
  initTimeoutMs: number
  nativeInstructionsInjected: boolean
}

export function buildDriverLaunchSpec(agent: ExternalAgentConfig): DriverLaunchSpec {
  const isNpx = agent.command === "npx"
  let env: NodeJS.ProcessEnv
  let args = [...agent.args]
  let initTimeoutMs = isNpx ? 120_000 : 30_000

  if (agent.authDriver === "antigravity") {
    const profile = prepareAntigravityProfile(agent)
    env = profile.env
    args = [...agent.args, ...profile.argsPrefix]
    initTimeoutMs = 90_000
  } else if (agent.authDriver === "claude") {
    env = buildClaudeEnv(agent)
    initTimeoutMs = isNpx ? 120_000 : 45_000
  } else if (agent.authDriver === "codex_cli" || agent.authDriver === "codex_chatgpt") {
    const { codexHome, extraArgs } = resolveCodexHomeDir(agent)
    env = buildCodexEnv(agent, codexHome)
    args = [...agent.args, ...extraArgs]
    initTimeoutMs = isNpx ? 120_000 : 45_000
  } else if (agent.authDriver === "opencode") {
    env = buildOpenCodeEnv(agent)
  } else {
    env = buildAgentProcessEnv(agent)
  }

  const resolved = resolveExecutablePath(agent.command, env)
  return {
    command: resolved || agent.command,
    resolved,
    args,
    env,
    initTimeoutMs,
    nativeInstructionsInjected: false,
  }
}

export function spawnManagedAcpProcess(
  agent: ExternalAgentConfig,
  workspacePath: string,
  launchSpec?: DriverLaunchSpec
): ManagedAcpProcess {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    throw new Error(
      `Workspace folder does not exist: ${workspacePath || "(none)"}. Please select a valid folder.`
    )
  }
  const spec = launchSpec ?? buildDriverLaunchSpec(agent)
  if (!spec.resolved) {
    throw new Error(
      `Command "${agent.command}" for ${agent.name} was not found on PATH. Install it first or update the command path in Settings.`
    )
  }
  const child = spawnCrossPlatform(spec.resolved, spec.args, {
    cwd: workspacePath,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const stderr = attachStderrTail(child, 200)
  let closed = false
  return {
    child,
    agentId: agent.id,
    workspacePath,
    getStderrTail: () => stderr.getTail(30),
    close: async (graceMs = 3_000) => {
      if (closed) return
      closed = true
      await killChildProcessTree(child, graceMs)
    },
  }
}
