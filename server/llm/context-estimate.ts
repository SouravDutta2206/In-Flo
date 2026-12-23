import type { Message, TranscriptContext, Usage } from "./types"
import { getCurrentSystemMessage, getSystemMessageText } from "./transcript-utils"
export function calculateContextTokens(usage: Usage) {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite
}
export function estimateMessageTokens(message: Message) {
  let chars = 0
  if (message.role === "system") {
    chars = getSystemMessageText(message).length
    for (const changes of [message.toolsAdded, message.toolsRemoved])
      if (changes?.length) chars += JSON.stringify(changes).length
  } else if (typeof message.content === "string") chars = message.content.length
  else
    for (const block of message.content) {
      const type = (block as { type?: string }).type
      switch (type) {
        case "text":
          chars += (block as { text: string }).text.length
          break
        case "thinking":
          chars += (block as { thinking: string }).thinking.length
          break
        case "image":
        case "image_ref":
          chars += 4800
          break
        case "toolCall": {
          const tc = block as { name: string; arguments?: unknown }
          chars += tc.name.length + (JSON.stringify(tc.arguments ?? {}) ?? "{}").length
          break
        }
      }
    }
  return Math.ceil(chars / 3.5)
}
export function estimateContextTokens(
  context: TranscriptContext | readonly Message[],
  options?: { minUsageIndex?: number }
) {
  const messages = "messages" in context ? context.messages : context
  const minUsageIndex = options?.minUsageIndex ?? 0
  let newest = 0,
    usageTokens = 0,
    lastUsageIndex: number | null = null
  for (const [index, message] of messages.entries()) {
    if (
      index >= minUsageIndex &&
      message.role === "assistant" &&
      message.timestamp >= newest &&
      message.usage &&
      ["stop", "length", "toolUse"].includes(message.stopReason)
    ) {
      const count = calculateContextTokens(message.usage)
      if (Number.isFinite(count) && count > 0) {
        usageTokens = count
        lastUsageIndex = index
      }
    }
    newest = Math.max(newest, message.timestamp)
  }
  let trailingTokens = 0
  if (lastUsageIndex === null) {
    const effectiveSystem = getCurrentSystemMessage(messages)
    if (effectiveSystem) trailingTokens += estimateMessageTokens(effectiveSystem)
    for (const message of messages) {
      if (message.role !== "system") trailingTokens += estimateMessageTokens(message)
    }
  } else {
    const prevSystem = getCurrentSystemMessage(messages.slice(0, lastUsageIndex + 1))
    const currentSystem = getCurrentSystemMessage(messages)
    const systemDelta = Math.max(
      0,
      (currentSystem ? estimateMessageTokens(currentSystem) : 0) -
        (prevSystem ? estimateMessageTokens(prevSystem) : 0)
    )
    trailingTokens += systemDelta
    for (let i = lastUsageIndex + 1; i < messages.length; i++) {
      if (messages[i].role !== "system") trailingTokens += estimateMessageTokens(messages[i])
    }
  }
  return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex }
}
