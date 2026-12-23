import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"
import type { RunEvent } from "@/shared/contracts/runs/events"

export const settleOpenAssistantParts = (
  parts: MessagePart[],
  fallbackStatus: "done" | "error"
): MessagePart[] => {
  let changed = false
  const next = parts.map((p): MessagePart => {
    if (p.type === "tool_call" && (p.status === "running" || p.status === "awaiting_approval")) {
      changed = true
      return { ...p, status: fallbackStatus, approvalId: undefined }
    }
    if (p.type === "ask_user" && p.status === "pending") {
      changed = true
      return { ...p, status: "answered", answers: p.answers ?? [] }
    }
    return p
  })
  return changed ? next : parts
}
export type AssistantEvent = Extract<
  RunEvent,
  {
    type:
      | "thinking_delta"
      | "thinking_done"
      | "text_delta"
      | "tool_start"
      | "tool_approval_required"
      | "tool_approval_resolved"
      | "tool_update"
      | "tool_end"
      | "plan_update"
      | "ask_user"
      | "ask_user_answered"
      | "research_update"
      | "html_render"
      | "sources"
  }
>

export function reduceAssistantEvent(
  message: AgentMessage,
  event: AssistantEvent,
  elapsedMs = 0
): AgentMessage {
  switch (event.type) {
    case "thinking_delta": {
      const parts = [...message.parts]
      const last = parts[parts.length - 1]
      if (last && last.type === "thinking") {
        parts[parts.length - 1] = {
          ...last,
          text: last.text + event.delta,
          durationMs: Math.max(100, elapsedMs),
        }
      } else {
        parts.push({ type: "thinking", text: event.delta, durationMs: 0 })
      }
      return { ...message, parts }
    }
    case "thinking_done": {
      const parts = [...message.parts]
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].type === "thinking") {
          parts[i] = { ...parts[i], durationMs: event.durationMs } as MessagePart
          break
        }
      }
      return { ...message, parts }
    }
    case "text_delta": {
      const parts = [...message.parts]
      const last = parts[parts.length - 1]
      if (last && last.type === "text") {
        parts[parts.length - 1] = { ...last, text: last.text + event.delta }
      } else {
        parts.push({ type: "text", text: event.delta })
      }
      return { ...message, content: message.content + event.delta, parts }
    }
    case "tool_start": {
      const parts = [...message.parts]
      const idx = parts.findIndex((p) => p.type === "tool_call" && p.callId === event.callId)
      const prevTool =
        idx >= 0 && parts[idx].type === "tool_call"
          ? (parts[idx] as Extract<MessagePart, { type: "tool_call" }>)
          : null
      // Never overwrite an active approval prompt or an already settled tool back to "running"
      const preservedStatus =
        prevTool &&
        (prevTool.status === "awaiting_approval" ||
          prevTool.status === "done" ||
          prevTool.status === "error" ||
          prevTool.status === "denied")
          ? prevTool.status
          : "running"
      const nextPart: MessagePart = {
        type: "tool_call",
        callId: event.callId,
        name: event.name,
        ...((event.kind ?? prevTool?.kind) ? { kind: event.kind ?? prevTool?.kind } : {}),
        args: event.args,
        status: preservedStatus,
        approvalId: preservedStatus === "awaiting_approval" ? prevTool?.approvalId : undefined,
        summary: event.summary ?? prevTool?.summary,
        diff: prevTool?.diff,
        output: prevTool?.output,
        durationMs: prevTool?.durationMs,
      }
      if (idx >= 0) parts[idx] = nextPart
      else parts.push(nextPart)
      return { ...message, parts }
    }
    case "tool_approval_required": {
      const parts = [...message.parts]
      const idx = parts.findIndex((p) => p.type === "tool_call" && p.callId === event.callId)
      const prevTool =
        idx >= 0 && parts[idx].type === "tool_call"
          ? (parts[idx] as Extract<MessagePart, { type: "tool_call" }>)
          : null
      const nextPart: MessagePart = {
        type: "tool_call",
        callId: event.callId,
        name: event.name,
        ...((event.kind ?? prevTool?.kind) ? { kind: event.kind ?? prevTool?.kind } : {}),
        args: event.args,
        status: "awaiting_approval",
        diff: event.diff,
        summary: event.summary,
        approvalId: event.approvalId,
      }
      if (idx >= 0) parts[idx] = nextPart
      else parts.push(nextPart)
      return { ...message, parts }
    }
    case "tool_approval_resolved":
      return {
        ...message,
        parts: message.parts.map((p) =>
          p.type === "tool_call" && p.callId === event.callId
            ? {
                ...p,
                status: event.decision === "deny" ? "denied" : "running",
                approvalId: undefined,
              }
            : p
        ),
      }
    case "tool_update": {
      const parts = message.parts
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i]
        if (p.type === "tool_call" && p.callId === event.callId) {
          const nextParts = parts.slice()
          nextParts[i] = { ...p, output: event.append ? (p.output ?? "") + event.output : event.output }
          return { ...message, parts: nextParts }
        }
      }
      return message
    }
    case "tool_end":
      return {
        ...message,
        sources: event.sources ? { ...(message.sources || {}), ...event.sources } : message.sources,
        parts: message.parts.map((p) =>
          p.type === "tool_call" && p.callId === event.callId
            ? {
                ...p,
                status: event.status,
                output: event.output,
                diff: event.diff ?? p.diff,
                durationMs: event.durationMs,
                approvalId: undefined,
              }
            : p
        ),
      }
    case "plan_update": {
      const parts = [...message.parts]
      const idx = parts.findIndex((p) => p.type === "plan")
      if (idx >= 0) parts[idx] = { type: "plan", steps: event.steps }
      else parts.push({ type: "plan", steps: event.steps })
      return { ...message, parts }
    }
    case "ask_user":
      return {
        ...message,
        parts: [
          ...message.parts,
          {
            type: "ask_user",
            requestId: event.requestId,
            questions: event.questions,
            status: "pending",
          },
        ],
      }
    case "ask_user_answered":
      return {
        ...message,
        parts: message.parts.map((p) =>
          p.type === "ask_user" && p.requestId === event.requestId
            ? { ...p, answers: event.answers, status: "answered" }
            : p
        ),
      }
    case "research_update": {
      const parts = [...message.parts]
      const idx = parts.findIndex((p) => p.type === "research")
      if (idx >= 0 && parts[idx].type === "research") {
        const prev = parts[idx] as Extract<MessagePart, { type: "research" }>
        parts[idx] = {
          ...prev,
          phase: event.phase,
          statusMessage: event.statusMessage ?? prev.statusMessage,
          planMd: event.planMd ?? prev.planMd,
          notesMd: event.notesMd ?? prev.notesMd,
        }
      } else {
        parts.push({
          type: "research",
          phase: event.phase,
          statusMessage: event.statusMessage,
          planMd: event.planMd,
          notesMd: event.notesMd,
        })
      }
      return { ...message, parts }
    }
    case "html_render":
      return {
        ...message,
        parts: [
          ...message.parts,
          {
            type: "html_render",
            id: event.id,
            title: event.title,
            html: event.html,
            height: event.height,
          },
        ],
      }
    case "sources":
      return {
        ...message,
        sources: { ...(message.sources || {}), ...event.sources },
      }
  }
}

type AssistantStart = Extract<RunEvent, { type: "run_started" | "assistant_turn_started" }>
export type HandoffDividerPart = Extract<MessagePart, { type: "handoff_divider" }>

export function prependHandoffDivider(message: AgentMessage, divider: HandoffDividerPart): AgentMessage {
  if (message.parts.some((p) => p.type === "handoff_divider")) return message
  return { ...message, parts: [divider, ...message.parts] }
}

// Sequence-zero replay must also reset turns started after a steer.
export function beginAssistantTurn(
  messages: AgentMessage[],
  threadId: string,
  event: AssistantStart,
  placeholderId: string,
  createdAt: string,
  initialParts: MessagePart[] = []
): AgentMessage[] {
  const existing = messages.find((m) => m.id === event.messageId)
  const placeholder = placeholderId ? messages.find((m) => m.id === placeholderId) : undefined
  const base = existing ?? placeholder
  const turn: AgentMessage = {
    ...base,
    id: event.messageId,
    threadId,
    role: "assistant",
    content: "",
    parts: initialParts.length > 0 ? [...initialParts] : [],
    model: event.model || base?.model,
    provider: event.provider || base?.provider,
    createdAt: base?.createdAt ?? createdAt,
    ...(event.type === "run_started"
      ? {
          runId: event.runId,
          agentId: event.agentId ?? base?.agentId,
          runOrdinal: event.runOrdinal ?? base?.runOrdinal,
        }
      : {}),
  }
  if (!base) return [...messages, turn]
  return messages.filter((m) => m !== placeholder || m === base).map((m) => (m === base ? turn : m))
}
