import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/run-manager"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const runId = req.nextUrl.searchParams.get("runId")
  const afterSeqRaw = Number.parseInt(req.nextUrl.searchParams.get("afterSeq") || "0", 10)
  const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw >= 0 ? afterSeqRaw : 0

  const runManager = getRunManager()
  const liveRun = runManager.getLiveRun(threadId, runId)
  if (!liveRun) {
    return NextResponse.json({ error: "No live or recent run found for thread" }, { status: 404 })
  }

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

      unsubscribe = runManager.subscribeRunEvents(liveRun, afterSeq, (entry) => {
        safeWrite(`id: ${entry.seq}\ndata: ${JSON.stringify(entry.event)}\n\n`)
        if (
          entry.event.type === "run_complete" ||
          entry.event.type === "run_error" ||
          entry.event.type === "run_interrupted"
        ) {
          setTimeout(() => {
            if (liveRun.settled) closeStream()
          }, 50)
        }
      })

      if (liveRun.settled) {
        setTimeout(() => closeStream(), 30)
      } else {
        void liveRun.done.finally(() => {
          setTimeout(() => closeStream(), 30)
        })
      }
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Inflo-Run-Id": liveRun.runId,
    },
  })
}
