import { NextRequest } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { createSseResponse } from "@/server/http/sse"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  ensureAgentRuntimeInitialized()
  const runManager = getRunManager()

  return createSseResponse({
    signal: req.signal,
    start(ctx) {
      // Initial snapshot of all active / queued threads
      ctx.sendJson({ type: "snapshot", threads: runManager.getGlobalStatusSnapshot() })
      return runManager.subscribeGlobalStatus((summary) => {
        ctx.sendJson({ type: "update", thread: summary })
      })
    },
  })
}
