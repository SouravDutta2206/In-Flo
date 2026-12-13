import type { Message as PiMessage } from "@earendil-works/pi-ai"

// ── Error formatting ─────────────────────────────────────────────────────────

export function formatCleanError(raw: string): string {
  let msg = raw
  for (let depth = 0; depth < 3; depth++) {
    try {
      const parsed = JSON.parse(msg) as {
        error?: { code?: number; message?: string } | string
        message?: string
      }
      if (parsed?.error && typeof parsed.error === "object") {
        const inner = parsed.error.message || ""
        if (inner.trim().startsWith("{")) {
          msg = inner
          continue
        }
        return inner
          ? `${parsed.error.code ? `Error ${parsed.error.code}` : "Provider error"}: ${inner}`
          : raw
      }
      if (typeof parsed?.error === "string") {
        msg = parsed.error
        continue
      }
      if (typeof parsed?.message === "string") {
        msg = parsed.message
        continue
      }
      break
    } catch {
      break
    }
  }
  return msg
}

// ── Output & message formatting ──────────────────────────────────────────────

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

// ── Inline <think> tag stream parser ─────────────────────────────────────────

export class ThinkTagSplitter {
  private inThink = false
  private pending = ""

  push(chunk: string): { text: string; thinking: string } {
    this.pending += chunk
    let text = "",
      thinking = ""
    while (this.pending.length > 0) {
      const tag = this.inThink ? "</think>" : "<think>"
      const idx = this.pending.indexOf(tag)
      if (idx !== -1) {
        if (this.inThink) thinking += this.pending.slice(0, idx)
        else text += this.pending.slice(0, idx)
        this.pending = this.pending.slice(idx + tag.length)
        this.inThink = !this.inThink
      } else {
        const lastLt = this.pending.lastIndexOf("<")
        const hold = lastLt !== -1 && this.pending.length - lastLt < tag.length ? lastLt : this.pending.length
        if (this.inThink) thinking += this.pending.slice(0, hold)
        else text += this.pending.slice(0, hold)
        this.pending = this.pending.slice(hold)
        if (this.pending.length > 0) break
      }
    }
    return { text, thinking }
  }

  flush(): { text: string; thinking: string } {
    const rest = this.pending
    this.pending = ""
    return this.inThink ? { text: "", thinking: rest } : { text: rest, thinking: "" }
  }

  reset(): void {
    this.inThink = false
    this.pending = ""
  }
}
