import { v4 as uuidv4 } from "uuid"
import { updateAgentSession, updateExternalAgent } from "@/server/db"
import {
  enrichAcpConfigOptionsVisionSync,
  normalizeAcpAvailableCommands,
  normalizeConfigOptions,
} from "@/server/agent/acp/configuration/config-options"
import type { PooledAcpSession } from "@/server/agent/acp/sessions/session-pool"
import type { AgentSlashCommand } from "@/shared/contracts/agents/configuration"
import type { TurnMessageAccumulator } from "@/server/agent/turns/turn-accumulator"
import type { PlanStep } from "@/shared/contracts/chat/messages"
import type { RunEvent } from "@/shared/contracts/runs/events"

const DONE_STATUSES = new Set(["completed", "done", "succeeded", "success", "finished", "ok"])
const DENIED_STATUSES = new Set(["denied", "rejected", "declined"])
const ERROR_STATUSES = new Set([
  "failed",
  "error",
  "cancelled",
  "canceled",
  "aborted",
  "timed_out",
  "timeout",
])

export function extractTextFromContentBlock(block: unknown): string {
  if (!block || typeof block !== "object") return ""
  const rec = block as Record<string, unknown>
  if (typeof rec.text === "string") return rec.text
  return rec.content && typeof rec.content === "object" ? extractTextFromContentBlock(rec.content) : ""
}

export function resolveAcpTerminalToolStatus(statusRaw: string): "done" | "error" | "denied" | null {
  const n = statusRaw.trim().toLowerCase()
  if (DONE_STATUSES.has(n)) return "done"
  if (DENIED_STATUSES.has(n)) return "denied"
  if (ERROR_STATUSES.has(n)) return "error"
  return null
}

export const isSettledToolStatus = (status?: string): boolean =>
  status === "done" || status === "error" || status === "denied"

function extractToolOutputText(raw: unknown): string {
  if (typeof raw === "string") return raw
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === "string") return item
        if (!item || typeof item !== "object") return ""
        const r = item as Record<string, unknown>
        if (r.type === "content" && r.content) return extractTextFromContentBlock(r.content)
        if (r.type === "diff" && typeof r.path === "string") return `Edited ${r.path}`
        return typeof r.text === "string" ? r.text : ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>
    if (typeof r.text === "string") return r.text
    if (typeof r.output === "string") return r.output
    if (Object.keys(r).every((key) => key === "metadata")) return ""
    try {
      return JSON.stringify(r, null, 2).slice(0, 4000)
    } catch {
      return ""
    }
  }
  return ""
}

export interface AcpUpdateHandlerContext {
  pooled: PooledAcpSession
  dbSessionId: string
  agentId: string
  authDriver?: string
  accumulator: TurnMessageAccumulator
  toolStartTimes: Map<string, number>
  emit: (event: RunEvent) => void
  onStreamingStarted: () => void
  onContextUsage: (usage: { usedTokens?: number; maxTokens?: number }) => void
}

export function createAcpSessionUpdateHandler(
  ctx: AcpUpdateHandlerContext
): (notification: unknown, normalizedCommands?: AgentSlashCommand[]) => void {
  const {
    pooled,
    dbSessionId,
    agentId,
    authDriver,
    accumulator,
    toolStartTimes,
    emit,
    onStreamingStarted,
    onContextUsage,
  } = ctx

  const applyToolCallNotification = (update: Record<string, unknown>, isInitial: boolean) => {
    accumulator.finalizeThinking()
    const callId = String(update.toolCallId || (isInitial ? uuidv4() : ""))
    if (!callId) return
    if (!toolStartTimes.has(callId)) toolStartTimes.set(callId, Date.now())

    const existing = accumulator.getToolPart(callId)
    const name = existing?.name || String(update.title || update.kind || "tool")
    const toolKind =
      typeof update.kind === "string" && update.kind.trim().length > 0 ? update.kind.trim() : existing?.kind
    const incomingArgs =
      update.rawInput && typeof update.rawInput === "object"
        ? (update.rawInput as Record<string, unknown>)
        : undefined
    const args = incomingArgs || existing?.args || {}
    const summary = typeof update.title === "string" ? update.title : existing?.summary
    const terminalStatus = resolveAcpTerminalToolStatus(String(update.status || ""))
    // OpenCode puts the readable result in content and execution metadata in rawOutput.
    // Codex can stream terminal bytes even after the call has been marked completed.
    const meta = update._meta as { terminal_output_delta?: { data?: unknown } } | undefined
    const delta = meta?.terminal_output_delta?.data
    const content = extractToolOutputText(update.content)
    const append = !content && typeof delta === "string" ? delta : ""
    const outputText = append
      ? (existing?.output ?? "") + append
      : content || extractToolOutputText(update.rawOutput)
    const emitOutput = () => {
      if (append) emit({ type: "tool_update", callId, output: append, append: true })
      else if (outputText) emit({ type: "tool_update", callId, output: outputText })
    }

    if (terminalStatus) {
      const started = toolStartTimes.get(callId) ?? Date.now()
      const durationMs = isInitial
        ? (existing?.durationMs ?? Math.max(0, Date.now() - started))
        : Math.max(0, Date.now() - started)
      const finalOutput = outputText || existing?.output || ""
      const finalStatus = existing?.status === "denied" ? "denied" : terminalStatus
      accumulator.upsertToolPart({
        type: "tool_call",
        callId,
        name,
        ...(toolKind ? { kind: toolKind } : {}),
        args,
        status: finalStatus,
        approvalId: undefined,
        output: finalOutput,
        diff: existing?.diff,
        summary,
        durationMs,
      })
      if (!existing)
        emit({ type: "tool_start", callId, name, ...(toolKind ? { kind: toolKind } : {}), args, summary })
      emit({ type: "tool_end", callId, status: finalStatus, output: finalOutput, durationMs })
      return
    }

    if (!isInitial && !(outputText || incomingArgs || typeof update.title === "string")) return

    const awaitingApproval =
      existing?.status === "awaiting_approval" || pooled.callbacks.isAwaitingApproval(callId)
    const settled = Boolean(existing && isSettledToolStatus(existing.status))
    if (settled || awaitingApproval) {
      const nextStatus = settled ? existing!.status : "awaiting_approval"
      accumulator.upsertToolPart({
        type: "tool_call",
        callId,
        name,
        ...(toolKind ? { kind: toolKind } : {}),
        args,
        status: nextStatus,
        approvalId: nextStatus === "awaiting_approval" ? existing?.approvalId : undefined,
        output: outputText || existing?.output,
        diff: existing?.diff,
        summary,
        durationMs: existing?.durationMs,
      })
      if (!isInitial) emitOutput()
      return
    }

    accumulator.upsertToolPart({
      type: "tool_call",
      callId,
      name,
      ...(toolKind ? { kind: toolKind } : {}),
      args,
      status: "running",
      output: outputText || existing?.output,
      diff: existing?.diff,
      summary,
    })
    if (isInitial || !existing)
      emit({ type: "tool_start", callId, name, ...(toolKind ? { kind: toolKind } : {}), args, summary })
    emitOutput()
  }

  return (notification: unknown, normalizedCommands?: AgentSlashCommand[]) => {
    const update = (notification as { update?: Record<string, unknown> })?.update
    if (!update || typeof update !== "object") return
    const kind = String(update.sessionUpdate || "")

    if (kind === "agent_message_chunk") {
      const text = extractTextFromContentBlock(update.content)
      if (text) {
        accumulator.finalizeThinking()
        accumulator.appendText(text)
        emit({ type: "text_delta", delta: text })
      }
    } else if (kind === "agent_thought_chunk") {
      const text = extractTextFromContentBlock(update.content)
      if (text) {
        accumulator.appendThinking(text)
        emit({ type: "thinking_delta", delta: text })
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      applyToolCallNotification(update, kind === "tool_call")
    } else if (kind === "plan") {
      accumulator.finalizeThinking()
      const entries = Array.isArray(update.entries) ? (update.entries as Array<Record<string, unknown>>) : []
      const steps: PlanStep[] = entries.map((e, i) => ({
        id: String(i + 1),
        title: String(e.content || e.title || ""),
        status:
          e.status === "completed"
            ? "done"
            : e.status === "in_progress" || e.status === "failed"
              ? e.status
              : "pending",
      }))
      accumulator.upsertPlan(steps.map((s) => ({ id: s.id, step: s.title, status: s.status })))
      emit({ type: "plan_update", steps })
    } else if (kind === "config_option_update" || kind === "current_mode_update") {
      pooled.configOptionUpdates += 1
      const normalized = normalizeConfigOptions(update)
      if (normalized.length > 0) {
        const nextOpts = enrichAcpConfigOptionsVisionSync(authDriver, normalized)
        pooled.configOptions = nextOpts
        updateAgentSession(dbSessionId, { configOptions: nextOpts })
        updateExternalAgent(agentId, { advertisedConfigOptions: nextOpts })
        emit({ type: "config_options_updated", configOptions: nextOpts })
      } else if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
        const modeId = update.currentModeId
        const updated = pooled.configOptions.map((o) =>
          o.category === "mode" || o.id === "mode" ? { ...o, currentValue: modeId } : o
        )
        pooled.configOptions = updated
        updateAgentSession(dbSessionId, { configOptions: updated })
        emit({ type: "config_options_updated", configOptions: updated })
      }
    } else if (kind === "available_commands_update") {
      const commands = normalizedCommands ?? normalizeAcpAvailableCommands(update)
      if (!normalizedCommands) {
        pooled.availableCommands = commands
        updateExternalAgent(agentId, { advertisedSlashCommands: commands })
      }
      emit({ type: "available_commands_updated", commands })
    } else if (kind === "usage_update") {
      const used = Number(update.used ?? update.usedTokens ?? 0)
      const size = Number(update.size ?? update.maxTokens ?? 0)
      if (used > 0 || size > 0) {
        onContextUsage({
          ...(used > 0 ? { usedTokens: used } : {}),
          ...(size > 0 ? { maxTokens: size } : {}),
        })
      }
    }
    if (accumulator.hasAssistantOutput) onStreamingStarted()
  }
}
