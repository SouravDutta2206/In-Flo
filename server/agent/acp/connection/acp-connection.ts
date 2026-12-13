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
} from "@/server/agent/acp/processes/process-utils"
import {
  resolveExecutablePath,
  runtimePathJoin,
  runtimeTmpdir,
} from "@/server/agent/auth/credentials/env-hygiene"
import { normalizeAcpAvailableCommands } from "@/server/agent/acp/configuration/config-options"
import type { AgentSlashCommand, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

export const ANTIGRAVITY_STDOUT_AUTH_PREFIX = "Open the following link to authenticate the ACP server: "

const DEFAULT_SESSION_TIMEOUT_MS = 45_000
const AUTH_ERROR_PHRASES = [
  "authentication required",
  "not authenticated",
  "unauthenticated",
  "please log in",
  "please sign in",
  "unauthorized",
  "invalid api key",
]

export function isAcpAuthRequiredError(err: unknown): boolean {
  if (!err) return false
  const rec = err as { code?: number; message?: string }
  if (rec.code === -32000) return true
  const msg = String(rec.message || err).toLowerCase()
  return (
    (rec.code === -32603 && msg.includes("no browser is available")) ||
    AUTH_ERROR_PHRASES.some((p) => msg.includes(p))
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

export function enrichAcpErrorWithStderr(err: unknown, stderrTail: string): unknown {
  if (isAcpAuthRequiredError(err) || !stderrTail) return err
  const message = err instanceof Error ? err.message : String(err)
  return message.includes("Agent stderr:") ? err : new Error(`${message}\n\nAgent stderr:\n${stderrTail}`)
}

export async function sendAcpAuthenticate(opts: {
  connection: ClientConnection
  child: ChildProcess
  agentName: string
  methodId: string
  timeoutMs?: number
}): Promise<void> {
  await raceWithChildError(
    opts.child,
    withTimeout(
      opts.connection.agent.request("authenticate", { methodId: opts.methodId }),
      opts.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
      `${opts.agentName} authenticate timed out.`
    ),
    opts.agentName
  )
}

export function getAdvertisedAuthMethodIds(initRes: Record<string, unknown>): Set<string> {
  const ids = new Set<string>()
  if (Array.isArray(initRes.authMethods)) {
    for (const m of initRes.authMethods as Array<Record<string, unknown>>) {
      if (m && typeof m.id === "string" && m.id.trim()) ids.add(m.id.trim())
    }
  }
  return ids
}

export async function initializeAcpConnection(opts: {
  agent: ExternalAgentConfig
  child: ChildProcess
  app: ReturnType<typeof acpClient>
  initTimeoutMs: number
  clientCapabilities?: Record<string, unknown>
  eagerAuthenticate?: boolean
  authMethodId?: string | null
  authTimeoutMs?: number
  signal?: AbortSignal
}): Promise<{ connection: ClientConnection; initRes: Record<string, unknown> }> {
  const { output, input } = childStdioToWebStreams(opts.child, {
    dropStdoutPrefix: opts.agent.authDriver === "antigravity" ? ANTIGRAVITY_STDOUT_AUTH_PREFIX : undefined,
  })
  const connection = opts.app.connect(ndJsonStream(output, input))
  const closeQuietly = () => {
    try {
      connection.close()
    } catch {
      /* ignore */
    }
  }
  opts.signal?.addEventListener("abort", closeQuietly, { once: true })

  try {
    const initRes = (await raceWithChildError(
      opts.child,
      withTimeout(
        connection.agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: opts.clientCapabilities ?? {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "In-Flo", version: "1.0.0" },
        }),
        opts.initTimeoutMs,
        `${opts.agent.name} did not respond to ACP initialize within ${Math.round(opts.initTimeoutMs / 1000)}s.`
      ),
      opts.agent.name
    )) as unknown as Record<string, unknown>

    if (opts.eagerAuthenticate && opts.agent.authDriver === "antigravity") {
      const effectiveMethod = opts.authMethodId ?? opts.agent.authMethodId ?? null
      await sendAcpAuthenticate({
        connection,
        child: opts.child,
        agentName: opts.agent.name,
        methodId: effectiveMethod === "gemini-api-key" ? "gemini-api-key" : "oauth-personal",
        timeoutMs: opts.authTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS,
      })
    }
    return { connection, initRes }
  } catch (err) {
    closeQuietly()
    throw err
  } finally {
    opts.signal?.removeEventListener("abort", closeQuietly)
  }
}

export async function openAcpSessionWithAuthRetry(opts: {
  agent: ExternalAgentConfig
  connection: ClientConnection
  child: ChildProcess
  advertisedAuthMethods: Set<string>
  params: Record<string, unknown>
  allowAuthRetry?: boolean
  methodId?: string | null
  timeoutMs?: number
}): Promise<Record<string, unknown>> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS
  const effectiveMethod = opts.methodId ?? opts.agent.authMethodId ?? null
  const requestNew = async () =>
    (await raceWithChildError(
      opts.child,
      withTimeout(
        opts.connection.agent.request("session/new", opts.params as never),
        timeoutMs,
        "session/new timed out"
      ),
      opts.agent.name
    )) as unknown as Record<string, unknown>

  try {
    return await requestNew()
  } catch (err) {
    if (
      opts.allowAuthRetry !== false &&
      opts.agent.authDriver !== "antigravity" &&
      isAcpAuthRequiredError(err) &&
      effectiveMethod &&
      opts.advertisedAuthMethods.has(effectiveMethod)
    ) {
      await sendAcpAuthenticate({
        connection: opts.connection,
        child: opts.child,
        agentName: opts.agent.name,
        methodId: effectiveMethod,
        timeoutMs,
      })
      return requestNew()
    }
    throw err
  }
}

export interface DisposableAcpContext {
  child: ChildProcess
  connection: ClientConnection
  initRes: Record<string, unknown>
  getStderrTail: (lines?: number) => string
}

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
    eagerAuthenticate?: boolean
    authMethodId?: string | null
    authTimeoutMs?: number
    signal?: AbortSignal
    configureClient?: (app: ReturnType<typeof acpClient>) => void
  },
  fn: (ctx: DisposableAcpContext) => Promise<T>
): Promise<T> {
  const cmd = opts.command || opts.agent.command
  const resolved = resolveExecutablePath(cmd, opts.env)
  if (!resolved) throw new Error(`Command "${cmd}" was not found on PATH.`)

  const child = spawnCrossPlatform(resolved, opts.args, {
    cwd: opts.cwd || runtimeTmpdir(),
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const stderr = attachStderrTail(child)
  const app = acpClient({ name: opts.clientName })
  opts.configureClient?.(app)

  let connection: ClientConnection | null = null
  const closeConn = () => {
    try {
      connection?.close()
    } catch {
      /* ignore */
    }
  }
  const onAbort = () => {
    closeConn()
    void killChildProcessTree(child, 1000)
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const initTimeoutMs =
      opts.initTimeoutMs ??
      (opts.agent.authDriver === "antigravity" ? 90_000 : cmd === "npx" ? 120_000 : 30_000)
    const initialized = await initializeAcpConnection({
      agent: opts.agent,
      child,
      app,
      initTimeoutMs,
      clientCapabilities: opts.clientCapabilities,
      eagerAuthenticate: opts.eagerAuthenticate,
      authMethodId: opts.authMethodId,
      authTimeoutMs: opts.authTimeoutMs,
      signal: opts.signal,
    })
    connection = initialized.connection
    return await fn({ child, connection, initRes: initialized.initRes, getStderrTail: stderr.getTail })
  } catch (err) {
    throw enrichAcpErrorWithStderr(err, stderr.getTail(15))
  } finally {
    opts.signal?.removeEventListener("abort", onAbort)
    closeConn()
    await killChildProcessTree(child, 1500)
  }
}

const COMMAND_ADVERTISEMENT_GRACE_MS = 1_500

export async function verifyAcpSession(opts: {
  agent: ExternalAgentConfig
  args: string[]
  env: NodeJS.ProcessEnv
  workspacePath?: string
  commandsOnly?: boolean
  methodId?: string | null
  initTimeoutMs?: number
  sessionTimeoutMs?: number
  clientCapabilities?: Record<string, unknown>
  clientName?: string
}): Promise<{
  initRes: Record<string, unknown>
  sessionRes: Record<string, unknown>
  availableCommands?: AgentSlashCommand[]
  stderrTail: string
}> {
  const sessionTimeoutMs = opts.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS
  const effectiveMethod = opts.methodId ?? opts.agent.authMethodId ?? null
  const tmpCwd = opts.workspacePath
    ? null
    : fs.mkdtempSync(runtimePathJoin(runtimeTmpdir(), "inflo-acp-probe-"))
  const cwd = tmpCwd ?? opts.workspacePath!

  let advertisedCommands: AgentSlashCommand[] | undefined
  let resolveCommands: (() => void) | null = null
  const commandsReady = new Promise<void>((resolve) => {
    resolveCommands = resolve
  })

  const eagerAuth =
    !opts.commandsOnly ||
    (opts.agent.authDriver === "antigravity" && opts.agent.authStatus?.status === "authenticated")

  try {
    return await withDisposableAcpConnection(
      {
        agent: opts.agent,
        args: opts.args,
        env: opts.env,
        cwd,
        clientName: opts.clientName || "In-Flo-ACP-Verify",
        clientCapabilities: opts.clientCapabilities,
        initTimeoutMs: opts.initTimeoutMs,
        eagerAuthenticate: eagerAuth,
        authMethodId: effectiveMethod,
        authTimeoutMs: sessionTimeoutMs,
        configureClient: (app) => {
          app.onNotification("session/update", ({ params }) => {
            const update = (params as { update?: Record<string, unknown> } | undefined)?.update
            if (update?.sessionUpdate === "available_commands_update") {
              advertisedCommands = normalizeAcpAvailableCommands(update)
              if (advertisedCommands.length > 0 || !opts.commandsOnly) resolveCommands?.()
            }
          })
        },
      },
      async ({ child, connection, initRes, getStderrTail }) => {
        const sessionRes = await openAcpSessionWithAuthRetry({
          agent: opts.agent,
          connection,
          child,
          advertisedAuthMethods: getAdvertisedAuthMethodIds(initRes),
          allowAuthRetry: !opts.commandsOnly,
          params: { cwd, mcpServers: [] },
          methodId: effectiveMethod,
          timeoutMs: sessionTimeoutMs,
        })
        if (advertisedCommands === undefined || (opts.commandsOnly && advertisedCommands.length === 0)) {
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([
            commandsReady,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, opts.commandsOnly ? 4_000 : COMMAND_ADVERTISEMENT_GRACE_MS)
            }),
          ])
          if (timer) clearTimeout(timer)
        }
        const sessionCaps = ((initRes.agentCapabilities as Record<string, unknown> | undefined)
          ?.sessionCapabilities || {}) as Record<string, unknown>
        const sessionId = typeof sessionRes.sessionId === "string" ? sessionRes.sessionId : null
        if (sessionId && (sessionCaps.delete || opts.agent.authDriver === "antigravity")) {
          await connection.agent.request("session/delete", { sessionId }).catch(() => {})
        }
        return {
          initRes,
          sessionRes,
          ...(advertisedCommands !== undefined ? { availableCommands: advertisedCommands } : {}),
          stderrTail: getStderrTail(15),
        }
      }
    )
  } finally {
    try {
      if (tmpCwd) fs.rmSync(tmpCwd, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}
