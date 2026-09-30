import { NextRequest } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/run-manager"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  ensureAgentRuntimeInitialized()
  const runManager = getRunManager()
  const encoder = new TextEncoder()

  const stream = new ReadableStream({
    start(controller) {
      let closed = false
      let unsubscribe: (() => void) | null = null

      const closeStream = () => {
        if (closed) return
        closed = true
        clearInterval(keepaliveTimer)
        unsubscribe?.()
        unsubscribe = null
        try {
          controller.close()
        } catch {
          // ignore
        }
      }

      const safeWrite = (chunk: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          closeStream()
        }
      }

      const keepaliveTimer = setInterval(() => {
        safeWrite(`: keepalive\n\n`)
      }, 15_000)

      req.signal.addEventListener("abort", () => closeStream(), { once: true })

      // Initial snapshot of all active / queued threads
      const snapshot = runManager.getGlobalStatusSnapshot()
      safeWrite(`data: ${JSON.stringify({ type: "snapshot", threads: snapshot })}\n\n`)

      unsubscribe = runManager.subscribeGlobalStatus((summary) => {
        safeWrite(`data: ${JSON.stringify({ type: "update", thread: summary })}\n\n`)
      })
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  })
}
