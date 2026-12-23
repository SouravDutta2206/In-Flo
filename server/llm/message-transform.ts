import type { AssistantMessage, Message, Model, ToolCall, TextContent, ImageContent } from "./types"
export function transformMessages<A extends string>(
  messages: readonly Message[],
  model: Model<A>,
  normalizeToolCallId?: (id: string, model: Model<A>, source: AssistantMessage) => string
): Message[] {
  const result: Message[] = []
  const pending = new Map<string, ToolCall>()
  const deferredSystem: Message[] = []
  function flushDeferredSystem() {
    if (deferredSystem.length > 0) {
      result.push(...deferredSystem)
      deferredSystem.length = 0
    }
  }
  function repair(timestamp: number) {
    for (const call of pending.values())
      result.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        isError: true,
        content: [{ type: "text", text: "Tool result unavailable" }],
        timestamp,
      })
    pending.clear()
    flushDeferredSystem()
  }
  function adapt(blocks: (ImageContent | TextContent)[] | undefined) {
    if (!Array.isArray(blocks)) return []
    return model.input.includes("image")
      ? blocks
      : blocks.map((b): TextContent =>
          b.type === "image" ? { type: "text", text: "[Image omitted: model does not support images]" } : b
        )
  }
  for (const message of messages) {
    if (message.role === "toolResult") {
      const call = pending.get(message.toolCallId)
      if (!call) continue
      pending.delete(message.toolCallId)
      result.push({ ...message, toolCallId: call.id, content: adapt(message.content) })
      if (pending.size === 0) flushDeferredSystem()
      continue
    }
    if (message.role === "system") {
      // Defer mid-exchange system patches until pending tool results finish so valid results are not orphaned.
      if (pending.size > 0) deferredSystem.push(message)
      else result.push(message)
      continue
    }
    repair(message.timestamp)
    if (message.role === "user") {
      const content =
        typeof message.content === "string"
          ? message.content
          : Array.isArray(message.content)
            ? adapt(message.content)
            : ""
      result.push({ ...message, content })
    } else {
      if (!["stop", "length", "toolUse"].includes(message.stopReason)) continue
      const local =
        message.api === model.api && message.provider === model.provider && message.model === model.id
      const content: AssistantMessage["content"] = []
      for (const block of message.content ?? []) {
        if (block.type === "thinking") {
          if (!local) continue
          if (!block.redacted && !block.thinkingSignature && !block.thinking?.trim()) continue
          content.push(block)
          continue
        }
        if (block.type === "text") {
          content.push(local ? block : { type: "text", text: block.text })
          continue
        }
        if (block.type !== "toolCall") {
          content.push(block)
          continue
        }
        const normalizedId = !local ? (normalizeToolCallId?.(block.id, model, message) ?? block.id) : block.id
        const call = { ...block, id: normalizedId }
        if (!local) delete call.thoughtSignature
        pending.set(block.id, call)
        content.push(call)
      }
      if (content.length) result.push({ ...message, content })
    }
  }
  repair(messages.at(-1)?.timestamp ?? 0)
  return result
}
