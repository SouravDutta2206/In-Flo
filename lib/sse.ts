import type { RunEvent } from "@/types/agent"

function processSseLine<T>(line: string, onEvent: (event: T) => void): void {
  if (!line.startsWith("data:")) return
  const payload = line.slice(5).trim()
  if (!payload || payload === "[DONE]") return
  try { onEvent(JSON.parse(payload) as T) } catch {}
}

export async function streamSSE<T = RunEvent>(
  response: Response,
  onEvent: (event: T) => void
): Promise<void> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("No response stream available")

  const decoder = new TextDecoder()
  let buffer = ""

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ""
    for (const line of lines) processSseLine(line, onEvent)
  }

  const tail = buffer.trim()
  if (tail) processSseLine(tail, onEvent)
}
