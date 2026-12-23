import { v4 as uuidv4 } from "uuid"
import { addMessage, deleteMessageById, updateMessage } from "@/server/db"
import type { AgentMessage, MessagePart, PlanStep, SourceItem } from "@/shared/contracts/chat/messages"

export type ToolCallPart = Extract<MessagePart, { type: "tool_call" }>

export interface TurnMessageAccumulatorOptions {
  threadId: string
  runId: string
  agentId: string
  modelId: string
  provider: string
  runOrdinal?: number
  ephemeral?: boolean
  initialMessageId?: string
  initialParts?: MessagePart[]
  onAssistantMessageCreated?: (msg: { id: string; createdAt: string }) => void
  onThinkingDone?: (durationMs: number) => void
  onToolSettled?: (part: ToolCallPart) => void
}

const normalizePlanStatus = (raw: string): PlanStep["status"] =>
  raw === "done" || raw === "completed" ? "done" : raw === "in_progress" || raw === "failed" ? raw : "pending"

export class TurnMessageAccumulator {
  private _messageId: string | null
  private _createdAt: string | null
  private _segmentStartMs = Date.now()
  private _content = ""
  private _parts: MessagePart[] = []
  private readonly _toolIndex = new Map<string, number>()
  private readonly _toolStartTimes = new Map<string, number>()
  private _thinkingStartMs: number | null = null
  private _thinkingPartIdx: number | null = null
  private _planPartIdx: number | null = null

  constructor(private readonly opts: TurnMessageAccumulatorOptions) {
    this._messageId = opts.initialMessageId ?? null
    this._createdAt = opts.initialMessageId ? new Date(this._segmentStartMs).toISOString() : null
    if (opts.initialParts?.length) {
      this._parts = [...opts.initialParts]
      this._parts.forEach((p, i) => {
        if (p.type === "tool_call") this._toolIndex.set(p.callId, i)
        else if (p.type === "plan") this._planPartIdx = i
      })
    }
  }

  get messageId() {
    return this._messageId
  }
  get createdAt() {
    return this._createdAt
  }
  get content() {
    return this._content
  }
  get parts() {
    return this._parts
  }
  get hasAssistantOutput() {
    return this._content.length > 0 || this._parts.some((p) => p.type !== "handoff_divider")
  }
  get hasVisibleOutput() {
    return this._parts.length > 0 || this._content.length > 0
  }
  get isThinkingOpen() {
    return this._thinkingStartMs !== null
  }

  ensureAssistantMessage(): string {
    if (this._messageId) return this._messageId
    const id = uuidv4(),
      now = Date.now(),
      createdAt = new Date(now).toISOString()
    this._messageId = id
    this._segmentStartMs = now
    this._createdAt = createdAt
    if (!this.opts.ephemeral) {
      addMessage(this.opts.threadId, {
        id,
        role: "assistant",
        content: "",
        parts: [],
        model: this.opts.modelId || undefined,
        provider: this.opts.provider || undefined,
        runId: this.opts.runId,
        agentId: this.opts.agentId,
        createdAt,
      })
    }
    this.opts.onAssistantMessageCreated?.({ id, createdAt })
    return id
  }

  markThinkingStart(atMs?: number): void {
    if (this._thinkingStartMs === null) this._thinkingStartMs = atMs ?? Date.now()
  }

  appendThinking(delta: string): void {
    if (!delta) return
    this.ensureAssistantMessage()
    this._thinkingStartMs ??= Date.now()
    const last = this._parts[this._parts.length - 1]
    if (last?.type === "thinking") {
      last.text += delta
    } else {
      this._parts.push({ type: "thinking", text: delta, durationMs: 100 })
    }
    this._thinkingPartIdx = this._parts.length - 1
  }

  finalizeThinking(): void {
    if (this._thinkingStartMs !== null && this._thinkingPartIdx !== null) {
      const target = this._parts[this._thinkingPartIdx]
      if (target?.type === "thinking") {
        target.durationMs = Math.max(100, Date.now() - this._thinkingStartMs)
        this.opts.onThinkingDone?.(target.durationMs)
      }
    }
    this._thinkingStartMs = this._thinkingPartIdx = null
  }

  appendText(delta: string): void {
    if (!delta) return
    this.ensureAssistantMessage()
    this._content += delta
    const last = this._parts[this._parts.length - 1]
    if (last?.type === "text") last.text += delta
    else this._parts.push({ type: "text", text: delta })
  }

  upsertToolPart(part: ToolCallPart): void {
    this.ensureAssistantMessage()
    if (!this._toolStartTimes.has(part.callId)) this._toolStartTimes.set(part.callId, Date.now())
    const idx = this._toolIndex.get(part.callId)
    if (idx !== undefined) this._parts[idx] = part
    else {
      this._toolIndex.set(part.callId, this._parts.length)
      this._parts.push(part)
    }
  }

  getToolPart(callId: string): ToolCallPart | undefined {
    const idx = this._toolIndex.get(callId)
    const part = idx !== undefined ? this._parts[idx] : undefined
    return part?.type === "tool_call" ? part : undefined
  }

  getToolDurationMs(callId: string): number {
    const started = this._toolStartTimes.get(callId)
    return started !== undefined ? Math.max(0, Date.now() - started) : 0
  }

  closeSegmentForSteer(sources?: Record<string, SourceItem>): {
    previousAssistantMessage?: AgentMessage
    discardEmptyAssistantId?: string
  } {
    let previousAssistantMessage: AgentMessage | undefined
    let discardEmptyAssistantId: string | undefined
    if (this._messageId) {
      if (this.hasVisibleOutput) {
        previousAssistantMessage = this.persist(sources ? { sources } : undefined) ?? undefined
      } else {
        if (!this.opts.ephemeral) deleteMessageById(this._messageId)
        discardEmptyAssistantId = this._messageId
      }
      this.resetSegment()
    }
    return { previousAssistantMessage, discardEmptyAssistantId }
  }

  upsertPlan(steps: Array<{ id?: string; step: string; status: string } | PlanStep>): void {
    this.ensureAssistantMessage()
    const planPart: Extract<MessagePart, { type: "plan" }> = {
      type: "plan",
      steps: steps.map((s, idx) => ({
        id: s.id || String(idx + 1),
        title: "title" in s && typeof s.title === "string" ? s.title : (s as { step: string }).step,
        status: normalizePlanStatus(s.status),
      })),
    }
    if (this._planPartIdx !== null && this._parts[this._planPartIdx]?.type === "plan") {
      this._parts[this._planPartIdx] = planPart
    } else {
      this._planPartIdx = this._parts.length
      this._parts.push(planPart)
    }
  }

  appendPart(part: MessagePart): void {
    this.ensureAssistantMessage()
    if (part.type === "tool_call") return this.upsertToolPart(part)
    if (part.type === "plan") this._planPartIdx = this._parts.length
    this._parts.push(part)
  }

  finalizeOpenWork(statusOnOpenTools: "done" | "error" | "interrupted" = "done"): void {
    this.finalizeThinking()
    const status: "done" | "error" = statusOnOpenTools === "done" ? "done" : "error"
    const now = Date.now()
    for (let i = 0; i < this._parts.length; i++) {
      const part = this._parts[i]
      if (part.type === "tool_call" && (part.status === "running" || part.status === "awaiting_approval")) {
        const started = this._toolStartTimes.get(part.callId)
        const settled: ToolCallPart = {
          ...part,
          status,
          approvalId: undefined,
          durationMs: part.durationMs ?? (started !== undefined ? Math.max(0, now - started) : 0),
        }
        this._parts[i] = settled
        this.opts.onToolSettled?.(settled)
      }
    }
  }

  buildAgentMessage(extra?: Partial<AgentMessage>): AgentMessage {
    const id = this._messageId ?? this.ensureAssistantMessage()
    return {
      id,
      threadId: this.opts.threadId,
      role: "assistant",
      content: this._content,
      parts: this._parts,
      model: this.opts.modelId || undefined,
      provider: this.opts.provider || undefined,
      runId: this.opts.runId,
      agentId: this.opts.agentId,
      runOrdinal: this.opts.runOrdinal,
      durationMs: extra?.durationMs ?? Math.max(0, Date.now() - this._segmentStartMs),
      createdAt: extra?.createdAt ?? this._createdAt ?? new Date(this._segmentStartMs).toISOString(),
      ...extra,
    }
  }

  persist(extra?: Partial<AgentMessage>): AgentMessage | null {
    if (!this._messageId) return null
    const msg = this.buildAgentMessage(extra)
    if (!this.opts.ephemeral) {
      updateMessage(msg.id, {
        content: msg.content,
        parts: msg.parts,
        sources: msg.sources,
        durationMs: msg.durationMs,
      })
    }
    return msg
  }

  resetSegment(): void {
    this._messageId =
      this._createdAt =
      this._thinkingStartMs =
      this._thinkingPartIdx =
      this._planPartIdx =
        null
    this._segmentStartMs = Date.now()
    this._content = ""
    this._parts = []
    this._toolIndex.clear()
    this._toolStartTimes.clear()
  }
}
