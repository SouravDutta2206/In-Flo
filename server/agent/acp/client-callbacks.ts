import type { ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { RequestError } from "@agentclientprotocol/sdk"
import { createTwoFilesPatch } from "diff"
import { v4 as uuidv4 } from "uuid"
import { killChildProcessTree, spawnCrossPlatform } from "@/server/agent/acp/process-utils"
import { isInfloSafeMcpToolPermission } from "@/server/agent/acp/inflo-mcp-bridge"
import {
  isThreadAutoApproved,
  resolveApproval,
  setThreadAutoApproved,
  waitForApproval,
} from "@/server/agent/runtime-store"
import type { ApprovalPolicy, RunEvent } from "@/types/agent"

const MAX_READ_BYTES = 5 * 1024 * 1024 // 5 MB cap
const DEFAULT_TERMINAL_OUTPUT_LIMIT = 256_000

/**
 * Strictly confine a path to `workspacePath` using `realpathSync` on the target
 * or nearest existing ancestor so `..` and symlink escapes are impossible.
 */
export function resolveSafeWorkspacePath(workspacePath: string, targetPath: string): string {
  const realRoot = fs.realpathSync(path.resolve(workspacePath))
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realRoot, targetPath)

  // Walk up until we find an existing ancestor to resolve symlinks safely
  const trailingSegments: string[] = []
  let probe = candidate
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    trailingSegments.unshift(path.basename(probe))
    probe = parent
  }

  let realProbe: string
  try {
    realProbe = fs.realpathSync(probe)
  } catch {
    throw RequestError.invalidParams(undefined, `Path is outside the active workspace: ${targetPath}`)
  }

  const finalPath =
    trailingSegments.length > 0 ? path.join(realProbe, ...trailingSegments) : realProbe

  const cmpRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot
  const cmpFinal = process.platform === "win32" ? finalPath.toLowerCase() : finalPath

  if (cmpFinal !== cmpRoot && !cmpFinal.startsWith(cmpRoot + path.sep)) {
    throw RequestError.invalidParams(
      undefined,
      `Path is outside the active workspace: ${targetPath}`
    )
  }

  return finalPath
}

export interface ManagedTerminal {
  id: string
  child: ChildProcess
  output: string
  outputByteLimit: number
  truncated: boolean
  exited: boolean
  exitCode: number | null
  signal: string | null
  exitPromise: Promise<{ exitCode: number | null; signal: string | null }>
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
  private terminals = new Map<string, ManagedTerminal>()
  private activeTurn: AcpCallbackTurnContext | null = null
  private pendingApprovalCallIds = new Set<string>()
  private pendingApprovalIds = new Set<string>()
  private steerCancelledApprovalIds = new Set<string>()

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath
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
    for (const approvalId of Array.from(this.pendingApprovalIds)) {
      this.steerCancelledApprovalIds.add(approvalId)
      resolveApproval(approvalId, "deny")
    }
  }

  isAwaitingApproval(callId: string): boolean {
    return this.pendingApprovalCallIds.has(callId)
  }

  hasActiveTerminals(): boolean {
    for (const term of this.terminals.values()) {
      if (!term.exited) return true
    }
    return false
  }

  async readTextFile(params: {
    path: string
    line?: number | null
    limit?: number | null
  }): Promise<{ content: string }> {
    const safePath = resolveSafeWorkspacePath(this.workspacePath, params.path)
    let stat: fs.Stats
    try {
      stat = fs.statSync(safePath)
    } catch {
      throw RequestError.resourceNotFound(params.path)
    }
    if (!stat.isFile()) {
      throw RequestError.invalidParams(undefined, `Not a file: ${params.path}`)
    }
    if (stat.size > MAX_READ_BYTES) {
      throw RequestError.invalidParams(
        undefined,
        `File exceeds 5 MB read limit (${stat.size} bytes): ${params.path}`
      )
    }

    const raw = fs.readFileSync(safePath, "utf-8")
    if (params.line == null && params.limit == null) {
      return { content: raw }
    }

    const lines = raw.split(/\r?\n/)
    const startIdx = Math.max(0, (params.line ?? 1) - 1)
    const endIdx = params.limit != null && params.limit > 0 ? startIdx + params.limit : lines.length
    return { content: lines.slice(startIdx, endIdx).join("\n") }
  }

  async writeTextFile(params: { path: string; content: string }): Promise<{ diff?: string }> {
    const safePath = resolveSafeWorkspacePath(this.workspacePath, params.path)
    const relPath = path.relative(this.workspacePath, safePath).replace(/\\/g, "/")
    const prevContent = fs.existsSync(safePath)
      ? fs.readFileSync(safePath, "utf-8")
      : ""

    fs.mkdirSync(path.dirname(safePath), { recursive: true })
    const tmpPath = `${safePath}.${uuidv4().slice(0, 8)}.inflo.tmp`
    try {
      fs.writeFileSync(tmpPath, params.content, "utf-8")
      fs.renameSync(tmpPath, safePath)
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
      } catch {
        // ignore
      }
      fs.writeFileSync(safePath, params.content, "utf-8")
    }

    const diff = createTwoFilesPatch(
      `a/${relPath}`,
      `b/${relPath}`,
      prevContent,
      params.content,
      "",
      "",
      { context: 3 }
    )
    return { diff }
  }

  async requestPermission(params: {
    toolCall?: {
      toolCallId?: string
      title?: string
      kind?: string
      rawInput?: unknown
    }
    options?: Array<{
      optionId: string
      name?: string
      kind?: string
    }>
  }): Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }> {
    const options = Array.isArray(params.options) ? params.options : []
    const findOption = (...kinds: string[]) =>
      options.find((o) => o.kind && kinds.includes(o.kind))

    const turn = this.activeTurn
    if (!turn) {
      return { outcome: { outcome: "cancelled" } }
    }

    const toolKind = String(params.toolCall?.kind || "").toLowerCase()
    const isEditTool =
      toolKind === "edit" || toolKind === "write" || toolKind === "delete" || toolKind === "move"

    if (
      turn.approvalPolicy === "auto-all" ||
      isThreadAutoApproved(turn.threadId) ||
      (turn.approvalPolicy === "auto-edits" && isEditTool) ||
      isInfloSafeMcpToolPermission(params.toolCall)
    ) {
      const allowOpt = findOption("allow_once", "allow_always") || options[0]
      if (allowOpt) {
        return { outcome: { outcome: "selected", optionId: allowOpt.optionId } }
      }
      return { outcome: { outcome: "cancelled" } }
    }

    const approvalId = uuidv4()
    const callId = params.toolCall?.toolCallId || approvalId
    const toolName = params.toolCall?.title || params.toolCall?.kind || "tool"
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
      args,
      summary: params.toolCall?.title,
    })

    const decision = await waitForApproval(approvalId, turn.runId, turn.signal)
    this.pendingApprovalIds.delete(approvalId)
    this.pendingApprovalCallIds.delete(callId)
    const cancelledForSteer = this.steerCancelledApprovalIds.delete(approvalId)
    turn.onWaitingForUser?.(false)
    turn.emit({
      type: "tool_approval_resolved",
      callId,
      approvalId,
      decision,
    })

    if (turn.signal.aborted || cancelledForSteer) {
      return { outcome: { outcome: "cancelled" } }
    }

    if (decision === "allow-thread") {
      setThreadAutoApproved(turn.threadId)
      const opt = findOption("allow_always", "allow_once") || options[0]
      return opt
        ? { outcome: { outcome: "selected", optionId: opt.optionId } }
        : { outcome: { outcome: "cancelled" } }
    }

    if (decision === "allow") {
      const opt = findOption("allow_once", "allow_always") || options[0]
      return opt
        ? { outcome: { outcome: "selected", optionId: opt.optionId } }
        : { outcome: { outcome: "cancelled" } }
    }

    const rejectOpt = findOption("reject_once", "reject_always")
    if (rejectOpt) {
      return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } }
    }
    return { outcome: { outcome: "cancelled" } }
  }

  async createTerminal(params: {
    command: string
    args?: string[]
    cwd?: string | null
    env?: Array<{ name: string; value: string }>
    outputByteLimit?: number | null
  }): Promise<{ terminalId: string }> {
    const cwd = params.cwd
      ? resolveSafeWorkspacePath(this.workspacePath, params.cwd)
      : this.workspacePath
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.INFLO_SECRET_KEY
    if (Array.isArray(params.env)) {
      for (const pair of params.env) {
        if (pair?.name) env[pair.name] = String(pair.value ?? "")
      }
    }

    const args = Array.isArray(params.args) ? params.args : []
    const child = spawnCrossPlatform(params.command, args, {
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
      output: "",
      outputByteLimit: limit,
      truncated: false,
      exited: false,
      exitCode: null,
      signal: null,
      exitPromise,
    }

    const append = (chunk: Buffer) => {
      managed.output += chunk.toString("utf-8")
      if (Buffer.byteLength(managed.output, "utf-8") > managed.outputByteLimit) {
        managed.truncated = true
        // Keep trailing output within byte limit
        const buf = Buffer.from(managed.output, "utf-8")
        managed.output = buf.subarray(buf.length - managed.outputByteLimit).toString("utf-8")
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
      managed.output += `\n[spawn error: ${err.message}]`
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
    if (!term) {
      throw RequestError.resourceNotFound(terminalId)
    }
    return {
      output: term.output,
      truncated: term.truncated,
      ...(term.exited
        ? { exitStatus: { exitCode: term.exitCode, signal: term.signal } }
        : {}),
    }
  }

  async waitForTerminalExit(
    terminalId: string
  ): Promise<{ exitCode: number | null; signal: string | null }> {
    const term = this.terminals.get(terminalId)
    if (!term) {
      throw RequestError.resourceNotFound(terminalId)
    }
    return term.exitPromise
  }

  async killTerminal(terminalId: string): Promise<void> {
    const term = this.terminals.get(terminalId)
    if (!term) return
    await killChildProcessTree(term.child, 1000)
  }

  async releaseTerminal(terminalId: string): Promise<void> {
    const term = this.terminals.get(terminalId)
    if (!term) return
    this.terminals.delete(terminalId)
    if (!term.exited) {
      await killChildProcessTree(term.child, 1000)
    }
    term.output = ""
  }

  async killAllTerminals(): Promise<void> {
    const all = Array.from(this.terminals.keys())
    await Promise.all(all.map((id) => this.releaseTerminal(id).catch(() => {})))
  }
}
