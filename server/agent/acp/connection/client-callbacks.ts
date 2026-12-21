import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { RequestError } from "@agentclientprotocol/sdk"
import { createTwoFilesPatch } from "diff"
import { v4 as uuidv4 } from "uuid"
import { killChildProcessTree, spawnCrossPlatform } from "@/server/agent/acp/processes/process-utils"
import { resolveAllowedThreadAttachmentPath } from "@/server/agent/acp/attachments/acp-document-delivery"
import { isInfloSafeMcpToolPermission } from "@/server/agent/acp/mcp/inflo-mcp-bridge"
import {
  isThreadAutoApproved,
  resolveApproval,
  setThreadAutoApproved,
  waitForApproval,
} from "@/server/agent/interactions/run-interactions"
import type { ApprovalPolicy } from "@/shared/contracts/agents/configuration"
import type { RunEvent } from "@/shared/contracts/runs/events"

const MAX_READ_BYTES = 5 * 1024 * 1024
const DEFAULT_TERMINAL_OUTPUT_LIMIT = 256_000
const EDIT_TOOL_KINDS = new Set(["edit", "write", "delete", "move"])

/** Confine `targetPath` to `workspacePath` via `realpathSync` on target or nearest existing ancestor. */
export function resolveSafeWorkspacePath(
  workspacePath: string,
  targetPath: string,
  cachedRealRoot?: string
): string {
  const realRoot = cachedRealRoot ?? fs.realpathSync(path.resolve(workspacePath))
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realRoot, targetPath)
  const trailing: string[] = []
  let probe = candidate
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    trailing.unshift(path.basename(probe))
    probe = parent
  }
  let realProbe: string
  try {
    realProbe = fs.realpathSync(probe)
  } catch {
    throw RequestError.invalidParams(undefined, `Path is outside the active workspace: ${targetPath}`)
  }
  const finalPath = trailing.length ? path.join(realProbe, ...trailing) : realProbe
  const isWin = process.platform === "win32"
  const cmpRoot = isWin ? realRoot.toLowerCase() : realRoot
  const cmpFinal = isWin ? finalPath.toLowerCase() : finalPath
  if (cmpFinal !== cmpRoot && !cmpFinal.startsWith(cmpRoot + path.sep)) {
    throw RequestError.invalidParams(undefined, `Path is outside the active workspace: ${targetPath}`)
  }
  return finalPath
}

export interface ManagedTerminal {
  id: string
  child: ChildProcess
  chunks: Buffer[]
  totalBytes: number
  outputByteLimit: number
  truncated: boolean
  exited: boolean
  exitCode: number | null
  signal: string | null
  exitPromise: Promise<{ exitCode: number | null; signal: string | null }>
}

function trimLeadingUtf8Continuation(buf: Buffer): Buffer {
  let offset = 0
  while (offset < buf.length && offset < 3 && (buf[offset] & 0xc0) === 0x80) offset++
  return offset > 0 ? buf.subarray(offset) : buf
}

export interface AcpCallbackTurnContext {
  threadId: string
  runId: string
  approvalPolicy: ApprovalPolicy
  signal: AbortSignal
  emit: (event: RunEvent) => void
  onWaitingForUser?: (waiting: boolean) => void
}

export class AcpClientCallbackManager {
  readonly workspacePath: string
  private cachedRealRoot: string | null = null
  private terminals = new Map<string, ManagedTerminal>()
  private activeTurn: AcpCallbackTurnContext | null = null
  private pendingApprovalCallIds = new Set<string>()
  private pendingApprovalIds = new Set<string>()
  private steerCancelledApprovalIds = new Set<string>()

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath
  }

  private getRealRoot(): string {
    if (!this.cachedRealRoot) this.cachedRealRoot = fs.realpathSync(path.resolve(this.workspacePath))
    return this.cachedRealRoot
  }

  setActiveTurn(ctx: AcpCallbackTurnContext | null): void {
    this.activeTurn = ctx
    if (!ctx) {
      this.pendingApprovalCallIds.clear()
      this.pendingApprovalIds.clear()
      this.steerCancelledApprovalIds.clear()
    }
  }

  cancelPendingApprovalsForSteer(): void {
    for (const id of Array.from(this.pendingApprovalIds)) {
      this.steerCancelledApprovalIds.add(id)
      resolveApproval(id, "deny")
    }
  }

  isAwaitingApproval(callId: string): boolean {
    return this.pendingApprovalCallIds.has(callId)
  }

  hasActiveTerminals(): boolean {
    for (const term of this.terminals.values()) if (!term.exited) return true
    return false
  }

  async readTextFile(params: {
    path: string
    line?: number | null
    limit?: number | null
  }): Promise<{ content: string }> {
    let safePath: string
    try {
      safePath = resolveSafeWorkspacePath(this.workspacePath, params.path, this.getRealRoot())
    } catch (workspaceErr) {
      const allowedAttachment = this.activeTurn?.threadId
        ? resolveAllowedThreadAttachmentPath(this.activeTurn.threadId, params.path)
        : null
      if (!allowedAttachment) throw workspaceErr
      safePath = allowedAttachment
    }
    let stat: fs.Stats
    try {
      stat = await fsp.stat(safePath)
    } catch {
      throw RequestError.resourceNotFound(params.path)
    }
    if (!stat.isFile()) throw RequestError.invalidParams(undefined, `Not a file: ${params.path}`)
    if (stat.size > MAX_READ_BYTES) {
      throw RequestError.invalidParams(
        undefined,
        `File exceeds 5 MB read limit (${stat.size} bytes): ${params.path}`
      )
    }
    const raw = await fsp.readFile(safePath, "utf-8")
    if (params.line == null && params.limit == null) return { content: raw }
    const lines = raw.split(/\r?\n/)
    const startIdx = Math.max(0, (params.line ?? 1) - 1)
    const endIdx = params.limit != null && params.limit > 0 ? startIdx + params.limit : lines.length
    return { content: lines.slice(startIdx, endIdx).join("\n") }
  }

  async writeTextFile(params: { path: string; content: string }): Promise<{ diff?: string }> {
    const safePath = resolveSafeWorkspacePath(this.workspacePath, params.path, this.getRealRoot())
    const relPath = path.relative(this.workspacePath, safePath).replace(/\\/g, "/")
    const prevContent = await fsp.readFile(safePath, "utf-8").catch(() => "")
    await fsp.mkdir(path.dirname(safePath), { recursive: true })
    const tmpPath = `${safePath}.${uuidv4().slice(0, 8)}.inflo.tmp`
    try {
      await fsp.writeFile(tmpPath, params.content, "utf-8")
      await fsp.rename(tmpPath, safePath)
    } catch {
      await fsp.unlink(tmpPath).catch(() => {})
      await fsp.writeFile(safePath, params.content, "utf-8")
    }
    return {
      diff: createTwoFilesPatch(`a/${relPath}`, `b/${relPath}`, prevContent, params.content, "", "", {
        context: 3,
      }),
    }
  }

  async requestPermission(params: {
    toolCall?: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown }
    options?: Array<{ optionId: string; name?: string; kind?: string }>
  }): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    const options = Array.isArray(params.options) ? params.options : []
    const selectOption = (opt?: { optionId: string }) =>
      opt
        ? { outcome: { outcome: "selected" as const, optionId: opt.optionId } }
        : { outcome: { outcome: "cancelled" as const } }
    const findOption = (...kinds: string[]) => options.find((o) => o.kind && kinds.includes(o.kind))

    const turn = this.activeTurn
    if (!turn) return selectOption()

    const isEditTool = EDIT_TOOL_KINDS.has(String(params.toolCall?.kind || "").toLowerCase())
    if (
      turn.approvalPolicy === "auto-all" ||
      isThreadAutoApproved(turn.threadId) ||
      (turn.approvalPolicy === "auto-edits" && isEditTool) ||
      isInfloSafeMcpToolPermission(params.toolCall)
    ) {
      return selectOption(findOption("allow_once", "allow_always") || options[0])
    }

    const approvalId = uuidv4()
    const callId = params.toolCall?.toolCallId || approvalId
    const toolName = params.toolCall?.title || params.toolCall?.kind || "tool"
    const toolKind =
      typeof params.toolCall?.kind === "string" && params.toolCall.kind.trim().length > 0
        ? params.toolCall.kind.trim()
        : undefined
    const args =
      params.toolCall?.rawInput && typeof params.toolCall.rawInput === "object"
        ? (params.toolCall.rawInput as Record<string, unknown>)
        : {}

    this.pendingApprovalCallIds.add(callId)
    this.pendingApprovalIds.add(approvalId)
    turn.onWaitingForUser?.(true)
    turn.emit({
      type: "tool_approval_required",
      callId,
      approvalId,
      name: toolName,
      ...(toolKind ? { kind: toolKind } : {}),
      args,
      summary: params.toolCall?.title,
    })

    const decision = await waitForApproval(approvalId, turn.runId, turn.signal)
    this.pendingApprovalIds.delete(approvalId)
    this.pendingApprovalCallIds.delete(callId)
    const cancelledForSteer = this.steerCancelledApprovalIds.delete(approvalId)
    turn.onWaitingForUser?.(false)
    turn.emit({ type: "tool_approval_resolved", callId, approvalId, decision })

    if (turn.signal.aborted || cancelledForSteer) return selectOption()
    if (decision === "allow-thread") {
      setThreadAutoApproved(turn.threadId)
      return selectOption(findOption("allow_always", "allow_once") || options[0])
    }
    if (decision === "allow") return selectOption(findOption("allow_once", "allow_always") || options[0])
    return selectOption(findOption("reject_once", "reject_always"))
  }

  async createTerminal(params: {
    command: string
    args?: string[]
    cwd?: string | null
    env?: Array<{ name: string; value: string }>
    outputByteLimit?: number | null
  }): Promise<{ terminalId: string }> {
    const cwd = params.cwd ? resolveSafeWorkspacePath(this.workspacePath, params.cwd) : this.workspacePath
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.INFLO_SECRET_KEY
    for (const pair of Array.isArray(params.env) ? params.env : []) {
      if (pair?.name) env[pair.name] = String(pair.value ?? "")
    }

    const child = spawnCrossPlatform(params.command, Array.isArray(params.args) ? params.args : [], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const terminalId = uuidv4()
    const limit =
      typeof params.outputByteLimit === "number" && params.outputByteLimit > 0
        ? Math.min(params.outputByteLimit, 2 * 1024 * 1024)
        : DEFAULT_TERMINAL_OUTPUT_LIMIT

    let resolveExit!: (res: { exitCode: number | null; signal: string | null }) => void
    const exitPromise = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
      resolveExit = r
    })
    const managed: ManagedTerminal = {
      id: terminalId,
      child,
      chunks: [],
      totalBytes: 0,
      outputByteLimit: limit,
      truncated: false,
      exited: false,
      exitCode: null,
      signal: null,
      exitPromise,
    }

    const append = (chunk: Buffer) => {
      if (chunk.length === 0) return
      const cap = managed.outputByteLimit
      if (chunk.length >= cap) {
        managed.truncated = true
        managed.chunks = [chunk.subarray(chunk.length - cap)]
        managed.totalBytes = cap
        return
      }
      managed.chunks.push(chunk)
      managed.totalBytes += chunk.length
      if (managed.totalBytes > cap) {
        managed.truncated = true
        let excess = managed.totalBytes - cap,
          drop = 0
        while (drop < managed.chunks.length && managed.chunks[drop].length <= excess) {
          excess -= managed.chunks[drop++].length
        }
        if (drop > 0) managed.chunks.splice(0, drop)
        if (excess > 0 && managed.chunks.length > 0) managed.chunks[0] = managed.chunks[0].subarray(excess)
        managed.totalBytes = cap
      }
    }

    child.stdout?.on("data", append)
    child.stderr?.on("data", append)
    child.once("exit", (code, sig) => {
      managed.exited = true
      managed.exitCode = code
      managed.signal = sig
      resolveExit({ exitCode: code, signal: sig })
    })
    child.once("error", (err) => {
      append(Buffer.from(`\n[spawn error: ${err.message}]`, "utf-8"))
      managed.exited = true
      managed.exitCode = -1
      resolveExit({ exitCode: -1, signal: null })
    })

    this.terminals.set(terminalId, managed)
    return { terminalId }
  }

  terminalOutput(terminalId: string): {
    output: string
    truncated: boolean
    exitStatus?: { exitCode: number | null; signal: string | null }
  } {
    const term = this.terminals.get(terminalId)
    if (!term) throw RequestError.resourceNotFound(terminalId)
    const combined =
      term.chunks.length === 0
        ? Buffer.alloc(0)
        : term.chunks.length === 1
          ? term.chunks[0]
          : Buffer.concat(term.chunks, term.totalBytes)
    const output = (term.truncated ? trimLeadingUtf8Continuation(combined) : combined).toString("utf-8")
    return {
      output,
      truncated: term.truncated,
      ...(term.exited ? { exitStatus: { exitCode: term.exitCode, signal: term.signal } } : {}),
    }
  }

  async waitForTerminalExit(terminalId: string): Promise<{ exitCode: number | null; signal: string | null }> {
    const term = this.terminals.get(terminalId)
    if (!term) throw RequestError.resourceNotFound(terminalId)
    return term.exitPromise
  }

  async killTerminal(terminalId: string): Promise<void> {
    const term = this.terminals.get(terminalId)
    if (term) await killChildProcessTree(term.child, 1000)
  }

  async releaseTerminal(terminalId: string): Promise<void> {
    const term = this.terminals.get(terminalId)
    if (!term) return
    this.terminals.delete(terminalId)
    if (!term.exited) await killChildProcessTree(term.child, 1000)
    term.chunks.length = 0
    term.totalBytes = 0
  }

  async killAllTerminals(): Promise<void> {
    await Promise.all(Array.from(this.terminals.keys()).map((id) => this.releaseTerminal(id).catch(() => {})))
  }
}
