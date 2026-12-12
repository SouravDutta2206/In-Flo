import type { ChildProcess } from "node:child_process"
import {
  createLineScanner,
  killChildProcessTree,
  spawnCrossPlatform,
} from "@/server/agent/acp/processes/process-utils"
import { AgentAuthError } from "@/server/agent/auth/flow/auth-flow"
import { resolveExecutablePath, runtimeTmpdir } from "@/server/agent/auth/credentials/env-hygiene"

export interface RunAuthCliProcessOptions {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  cwd?: string
  notFoundMessage?: string
  cancelledMessage?: string
  killTimeoutMs?: number
  onSpawn?: (child: ChildProcess) => void
  onLine?: (line: string, child: ChildProcess) => void
  onChunk?: (chunk: string, child: ChildProcess) => void
}

export async function runAuthCliProcess(
  opts: RunAuthCliProcessOptions
): Promise<{ exitCode: number | null }> {
  const resolved = resolveExecutablePath(opts.command, opts.env)
  if (!resolved) {
    throw new AgentAuthError(opts.notFoundMessage ?? `Command "${opts.command}" was not found on PATH.`)
  }

  const child = spawnCrossPlatform(resolved, opts.args, {
    cwd: opts.cwd ?? runtimeTmpdir(),
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  opts.onSpawn?.(child)

  const onAbort = () => {
    void killChildProcessTree(child, 1000)
  }
  opts.signal.addEventListener("abort", onAbort, { once: true })

  const scanners = opts.onLine
    ? [createLineScanner((l) => opts.onLine!(l, child)), createLineScanner((l) => opts.onLine!(l, child))]
    : null
  const streams = [child.stdout, child.stderr]
  streams.forEach((stream, i) => {
    if (scanners) {
      stream?.on("data", (d: Buffer) => scanners[i].push(d.toString("utf-8")))
      stream?.on("end", () => scanners[i].flush())
    }
    if (opts.onChunk) stream?.on("data", (d: Buffer) => opts.onChunk!(d.toString("utf-8"), child))
  })

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", resolve)
    })
    scanners?.forEach((s) => s.flush())
    if (opts.signal.aborted) throw new AgentAuthError(opts.cancelledMessage ?? "Sign-in cancelled.")
    return { exitCode }
  } finally {
    opts.signal.removeEventListener("abort", onAbort)
    await killChildProcessTree(child, opts.killTimeoutMs ?? 1500)
  }
}
