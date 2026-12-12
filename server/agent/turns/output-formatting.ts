import type { Message as PiMessage } from "@earendil-works/pi-ai"

export function truncateKeepEnds(text: string, maxChars: number, note: string): string {
  if (text.length <= maxChars) return text
  const head = Math.max(200, Math.floor(maxChars * 0.7))
  const tail = Math.max(100, maxChars - head)
  return `${text.slice(0, head)}\n\n...[${note}; omitted ${text.length - head - tail} chars]...\n\n${text.slice(-tail)}`
}

export function extractVisibleAssistantText(message: PiMessage): string {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return ""
  const raw = message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("")
  return raw
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/<think>[\s\S]*$/g, "")
    .trim()
}

export function extractToolText(result: unknown): string {
  if (!result) return ""
  if (typeof result === "string") return result
  const content = (result as { content?: unknown }).content
  if (!Array.isArray(content)) return ""
  return content
    .filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
}
