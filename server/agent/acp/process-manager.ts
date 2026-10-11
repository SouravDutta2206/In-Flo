import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import {
  attachStderrTail,
  killChildProcessTree,
  spawnCrossPlatform,
} from "@/server/agent/acp/process-utils"
import { prepareAntigravityProfile } from "@/server/agent/auth/antigravity-auth"
import { buildClaudeEnv } from "@/server/agent/auth/claude-auth"
import { buildCodexEnv } from "@/server/agent/auth/codex-auth"
import { resolveCodexHomeDir } from "@/server/agent/auth/codex-home"
import { buildOpenCodeEnv } from "@/server/agent/auth/opencode-auth"
import {
  buildAgentProcessEnv,
  resolveExecutablePath,
} from "@/server/agent/auth/env-hygiene"
import type { ExternalAgentConfig } from "@/types/agent"

const MAX_STDERR_LINES = 200

export interface ManagedAcpProcess {
  child: ChildProcess
  agentId: string
  workspacePath: string
  getStderrTail: () => string
  close: (graceMs?: number) => Promise<void>
}

export function buildDriverLaunchSpec(agent: ExternalAgentConfig): {
  command: string
  resolved: string | null
  args: string[]
  env: NodeJS.ProcessEnv
  initTimeoutMs: number
} {
  if (agent.authDriver === "antigravity") {
    const profile = prepareAntigravityProfile(agent)
    const resolved = resolveExecutablePath(agent.command, profile.env)
    return {
      command: resolved || agent.command,
      resolved,
      args: [...agent.args, ...profile.argsPrefix],
      env: profile.env,
      initTimeoutMs: 90_000,
    }
  }

  if (agent.authDriver === "claude") {
    const env = buildClaudeEnv(agent)
    const resolved = resolveExecutablePath(agent.command, env)
    return {
      command: resolved || agent.command,
      resolved,
      args: [...agent.args],
      env,
      initTimeoutMs: 45_000,
    }
  }

  if (agent.authDriver === "codex_cli" || agent.authDriver === "codex_chatgpt") {
    const { codexHome, extraArgs } = resolveCodexHomeDir(agent)
    const env = buildCodexEnv(agent, codexHome)
    const resolved = resolveExecutablePath(agent.command, env)
    return {
      command: resolved || agent.command,
      resolved,
      // Append extraArgs AFTER agent.args so `npx -y @agentclientprotocol/codex-acp` never sees `-c` before the package
      args: [...agent.args, ...extraArgs],
      env,
      initTimeoutMs: 45_000,
    }
  }

  if (agent.authDriver === "opencode") {
    const env = buildOpenCodeEnv(agent)
    const resolved = resolveExecutablePath(agent.command, env)
    return {
      command: resolved || agent.command,
      resolved,
      args: [...agent.args],
      env,
      initTimeoutMs: 30_000,
    }
  }

  const env = buildAgentProcessEnv(agent)
  const resolved = resolveExecutablePath(agent.command, env)
  return {
    command: resolved || agent.command,
    resolved,
    args: [...agent.args],
    env,
    initTimeoutMs: 30_000,
  }
}

export function spawnManagedAcpProcess(
  agent: ExternalAgentConfig,
  workspacePath: string
): ManagedAcpProcess {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    throw new Error(
      `Workspace folder does not exist: ${workspacePath || "(none)"}. Please select a valid folder.`
    )
  }

  const spec = buildDriverLaunchSpec(agent)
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
  const stderr = attachStderrTail(child, MAX_STDERR_LINES)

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
