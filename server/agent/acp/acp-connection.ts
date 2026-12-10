import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import {
  client as acpClient,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
} from "@agentclientprotocol/sdk"
import {
  attachStderrTail,
  childStdioToWebStreams,
  killChildProcessTree,
  raceWithChildError,
  spawnCrossPlatform,
} from "@/server/agent/acp/process-utils"
import {
  resolveExecutablePath,
  runtimePathJoin,
  runtimeTmpdir,
} from "@/server/agent/auth/env-hygiene"
import type { ExternalAgentConfig } from "@/types/agent"

/**
 * Banner prefix `agy acp` may emit on stdout when unauthenticated; must be stripped before
 * `ndJsonStream` parses JSON-RPC frames.
 */
export const ANTIGRAVITY_STDOUT_AUTH_PREFIX =
  "Open the following link to authenticate the ACP server: "

export function isAcpAuthRequiredError(err: unknown): boolean {
  if (!err) return false
  const rec = err as { code?: number; message?: string }
  if (rec.code === -32000) return true
  const msg = String(rec.message || err).toLowerCase()
  if (rec.code === -32603 && msg.includes("no browser is available")) return true
  return (
    msg.includes("authentication required") ||
    msg.includes("not authenticated") ||
    msg.includes("unauthenticated") ||
    msg.includes("please log in") ||
    msg.includes("please sign in") ||
    msg.includes("unauthorized") ||
    msg.includes("invalid api key")
  )
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/**
 * Sends ACP `authenticate({ methodId })` when required:
 * - Antigravity requires eager authentication before `session/new` so the CLI selects its
 *   configured credential source (`oauth-personal` vs `gemini-api-key`).
 * - Other ACP agents may return `-32000` on `session/new` when an advertised method needs
 *   an explicit `authenticate` call.
 */
export async function sendAcpAuthenticate(opts: {
  connection: ClientConnection
  child: ChildProcess
  agentName: string
  methodId: string
  timeoutMs?: number
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 45_000
  await raceWithChildError(
    opts.child,
    withTimeout(
      opts.connection.agent.request("authenticate", { methodId: opts.methodId }),
      timeoutMs,
      `${opts.agentName} authenticate timed out.`
    ),
    opts.agentName
  )
}

export function getAdvertisedAuthMethodIds(initRes: Record<string, unknown>): Set<string> {
  const ids = new Set<string>()
  if (!Array.isArray(initRes.authMethods)) return ids
  for (const m of initRes.authMethods as Array<Record<string, unknown>>) {
    if (m && typeof m.id === "string" && m.id.trim()) {
      ids.add(m.id.trim())
    }
  }
  return ids
}

export interface DisposableAcpContext {
  child: ChildProcess
  connection: ClientConnection
  initRes: Record<string, unknown>
  getStderrTail: (lines?: number) => string
}

/**
 * Single DRY lifecycle wrapper for all short-lived ACP operations (active probe, auth verify,
 * auth initialize, logout). Always drains stderr (preventing Windows 4 KB pipe deadlocks),
 * filters Antigravity's stray stdout auth banner, and cleans up the child process tree.
 */
export async function withDisposableAcpConnection<T>(
  opts: {
    agent: ExternalAgentConfig
    command?: string
    args: string[]
    env: NodeJS.ProcessEnv
    cwd?: string
    clientName: string
    clientCapabilities?: Record<string, unknown>
    initTimeoutMs?: number
    signal?: AbortSignal
    configureClient?: (app: ReturnType<typeof acpClient>) => void
  },
  fn: (ctx: DisposableAcpContext) => Promise<T>
): Promise<T> {
  const cmd = opts.command || opts.agent.command
  const resolved = resolveExecutablePath(cmd, opts.env)
  if (!resolved) {
    throw new Error(`Command "${cmd}" was not found on PATH.`)
  }

  const child = spawnCrossPlatform(resolved, opts.args, {
    cwd: opts.cwd || runtimeTmpdir(),
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const stderr = attachStderrTail(child)

  const app = acpClient({ name: opts.clientName })
  opts.configureClient?.(app)

  const { output, input } = childStdioToWebStreams(child, {
    dropStdoutPrefix:
      opts.agent.authDriver === "antigravity" ? ANTIGRAVITY_STDOUT_AUTH_PREFIX : undefined,
  })
  const connection = app.connect(ndJsonStream(output, input))

  const onAbort = () => {
    try {
      connection.close()
    } catch {
      // ignore
    }
    void killChildProcessTree(child, 1000)
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const initTimeoutMs =
      opts.initTimeoutMs ??
      (opts.agent.authDriver === "antigravity"
        ? 90_000
        : cmd === "npx"
          ? 120_000
          : 30_000)
    const initRes = (await raceWithChildError(
      child,
      withTimeout(
        connection.agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: opts.clientCapabilities ?? {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "In-Flo", version: "1.0.0" },
        }),
        initTimeoutMs,
        `${opts.agent.name} initialize timed out after ${Math.round(initTimeoutMs / 1000)}s.`
      ),
      opts.agent.name
    )) as unknown as Record<string, unknown>

    return await fn({ child, connection, initRes, getStderrTail: stderr.getTail })
  } catch (err) {
    if (isAcpAuthRequiredError(err)) throw err
    const tail = stderr.getTail(15)
    if (tail && err instanceof Error && !err.message.includes("Agent stderr:")) {
      throw new Error(`${err.message}\n\nAgent stderr:\n${tail}`)
    }
    throw err
  } finally {
    opts.signal?.removeEventListener("abort", onAbort)
    try {
      connection.close()
    } catch {
      // ignore
    }
    await killChildProcessTree(child, 1500)
  }
}

/**
 * Verifies an ACP agent can initialize and create a session in an isolated temp workspace,
 * performing eager authentication for Antigravity (or `-32000` auth retry when applicable)
 * and deleting the temporary session afterward if supported.
 */
export async function verifyAcpSession(opts: {
  agent: ExternalAgentConfig
  args: string[]
  env: NodeJS.ProcessEnv
  methodId?: string | null
  initTimeoutMs?: number
  sessionTimeoutMs?: number
  clientCapabilities?: Record<string, unknown>
  clientName?: string
}): Promise<{
  initRes: Record<string, unknown>
  sessionRes: Record<string, unknown>
  stderrTail: string
}> {
  const tmpCwd = fs.mkdtempSync(runtimePathJoin(runtimeTmpdir(), "inflo-acp-probe-"))
  try {
    return await withDisposableAcpConnection(
      {
        agent: opts.agent,
        args: opts.args,
        env: opts.env,
        cwd: tmpCwd,
        clientName: opts.clientName || "In-Flo-ACP-Verify",
        clientCapabilities: opts.clientCapabilities,
        initTimeoutMs: opts.initTimeoutMs,
      },
      async ({ child, connection, initRes, getStderrTail }) => {
        const sessionTimeoutMs = opts.sessionTimeoutMs ?? 45_000
        const effectiveMethod = opts.methodId ?? opts.agent.authMethodId ?? null

        if (opts.agent.authDriver === "antigravity") {
          await sendAcpAuthenticate({
            connection,
            child,
            agentName: opts.agent.name,
            methodId: effectiveMethod === "gemini-api-key" ? "gemini-api-key" : "oauth-personal",
            timeoutMs: sessionTimeoutMs,
          })
        }

        const openSession = async () =>
          (await raceWithChildError(
            child,
            withTimeout(
              connection.agent.request("session/new", { cwd: tmpCwd, mcpServers: [] }),
              sessionTimeoutMs,
              "session/new timed out"
            ),
            opts.agent.name
          )) as unknown as Record<string, unknown>

        let sessionRes: Record<string, unknown>
        try {
          sessionRes = await openSession()
        } catch (err) {
          const advertised = getAdvertisedAuthMethodIds(initRes)
          if (
            opts.agent.authDriver !== "antigravity" &&
            isAcpAuthRequiredError(err) &&
            effectiveMethod &&
            advertised.has(effectiveMethod)
          ) {
            await sendAcpAuthenticate({
              connection,
              child,
              agentName: opts.agent.name,
              methodId: effectiveMethod,
              timeoutMs: sessionTimeoutMs,
            })
            sessionRes = await openSession()
          } else {
            throw err
          }
        }

        const caps = (initRes.agentCapabilities || {}) as Record<string, unknown>
        const sessionCaps = (caps.sessionCapabilities || {}) as Record<string, unknown>
        const sessionId = typeof sessionRes.sessionId === "string" ? sessionRes.sessionId : null
        if (sessionId && (sessionCaps.delete || opts.agent.authDriver === "antigravity")) {
          await connection.agent.request("session/delete", { sessionId }).catch(() => {})
        }

        return { initRes, sessionRes, stderrTail: getStderrTail(15) }
      }
    )
  } finally {
    try {
      fs.rmSync(tmpCwd, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}
