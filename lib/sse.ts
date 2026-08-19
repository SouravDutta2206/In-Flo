import type { RunEvent } from "@/types/agent"

/**
 * Properly line-buffered SSE stream reader.
 * Handles JSON payloads split across arbitrary TCP chunks without dropping events.
 */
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

    for (const line of lines) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === "[DONE]") continue
      try {
        onEvent(JSON.parse(payload) as T)
      } catch {
        // Ignore malformed partial heartbeat frames
      }
    }
  }

  // Flush any trailing buffered line
  const tail = buffer.trim()
  if (tail.startsWith("data:")) {
    const payload = tail.slice(5).trim()
    if (payload && payload !== "[DONE]") {
      try {
        onEvent(JSON.parse(payload) as T)
      } catch {
        // Ignore
      }
    }
  }
}
