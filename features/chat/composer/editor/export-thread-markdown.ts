import type { Thread } from "@/shared/contracts/threads"

function sanitizeFilename(title: string): string {
  const cleaned = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
  return `${cleaned || "thread"}.md`
}

export function formatThreadAsMarkdown(thread: Thread): string {
  const lines: string[] = [
    `# ${thread.title || "Conversation"}`,
    "",
    `- Space: ${thread.space}`,
    `- Exported: ${new Date().toISOString()}`,
    "",
    "---",
    "",
  ]

  for (const msg of thread.messages || []) {
    const roleLabel = msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "System"
    const meta = msg.role === "assistant" && msg.model ? ` (${msg.model})` : ""
    lines.push(`## ${roleLabel}${meta}`, "")

    const body =
      msg.content?.trim() ||
      (msg.parts || [])
        .map((p) => (p.type === "text" ? p.text : p.type === "tool_call" ? `> Tool: \`${p.name}\`` : ""))
        .filter(Boolean)
        .join("\n\n")
        .trim()

    if (body) lines.push(body, "")
  }

  return lines.join("\n")
}

export async function exportThreadMarkdown(
  thread: Thread
): Promise<{ method: "download" | "clipboard"; filename: string }> {
  const markdown = formatThreadAsMarkdown(thread)
  const filename = sanitizeFilename(thread.title || thread.id)

  if (
    typeof document !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    try {
      const a = document.createElement("a")
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      return { method: "download", filename }
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  }

  await navigator.clipboard.writeText(markdown)
  return { method: "clipboard", filename }
}
