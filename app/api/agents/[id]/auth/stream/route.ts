import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import { getExternalAgent } from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)
  if (!getExternalAgent(agentId)) {
    return NextResponse.json({ error: "External agent not found" }, { status: 404 })
  }

  const authService = getAgentAuthService()
  const ctrl = authService.getController(agentId)
  const encoder = new TextEncoder()

  let cleanupStream: (() => void) | null = null
  const stream = new ReadableStream({
    start(controller) {
      let closed = false
      let unsubscribe: (() => void) | null = null
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null

      const closeStream = () => {
        if (closed) return
        closed = true
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer)
          keepaliveTimer = null
        }
        unsubscribe?.()
        unsubscribe = null
        try {
          controller.close()
        } catch {
          // ignore
        }
      }
      cleanupStream = closeStream

      if (req.signal.aborted) {
        closeStream()
        return
      }

      const safeWrite = (chunk: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          closeStream()
        }
      }

      keepaliveTimer = setInterval(() => {
        safeWrite(`: keepalive\n\n`)
      }, 15_000)

      req.signal.addEventListener("abort", () => closeStream(), { once: true })

      // Emit current state immediately; only discover methods if not already populated
      const initialState = ctrl.getState()
      safeWrite(`data: ${JSON.stringify(initialState)}\n\n`)
      unsubscribe = ctrl.subscribe((state) => {
        safeWrite(`data: ${JSON.stringify(state)}\n\n`)
      })

      if (!initialState.methods || initialState.methods.length === 0) {
        void ctrl.refreshMethods().catch(() => {})
      }
    },
    cancel() {
      cleanupStream?.()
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
