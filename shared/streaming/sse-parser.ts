import type { RunEvent } from "@/shared/contracts/runs/events"

function processSseLine<T>(line: string, onEvent: (event: T) => void): void {
  if (!line.startsWith("data:")) return
  const payload = line.slice(5).trim()
  if (!payload || payload === "[DONE]") return
  let event: T
  try {
    event = JSON.parse(payload) as T
  } catch {
    return
  }
  onEvent(event)
}

export async function streamSSE<T = RunEvent>(
  response: Response,
  onEvent: (event: T) => void
): Promise<void> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error("No response stream available")

  const decoder = new TextDecoder()
  let buffer = ""

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const scanFrom = buffer.length
      buffer += decoder.decode(value, { stream: true })
      let lineStart = 0
      for (let nl = buffer.indexOf("\n", scanFrom); nl !== -1; nl = buffer.indexOf("\n", nl + 1)) {
        const end = nl > lineStart && buffer.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
        processSseLine(buffer.slice(lineStart, end), onEvent)
        lineStart = nl + 1
      }
      if (lineStart > 0) buffer = buffer.slice(lineStart)
    }

    const tail = (buffer + decoder.decode()).trim()
    if (tail) processSseLine(tail, onEvent)
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}
