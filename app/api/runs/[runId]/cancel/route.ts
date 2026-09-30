import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/run-manager"

export const runtime = "nodejs"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ runId: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { runId } = await context.params
  const runManager = getRunManager()
  let cancelled = await runManager.cancelRun(runId)
  if (!cancelled) {
    const body = await req.json().catch(() => ({}))
    const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : ""
    if (threadId) {
      const active = runManager.getActiveRunForThread(threadId)
      if (active) {
        cancelled = await runManager.cancelRun(active.runId)
      }
    }
  }
  return NextResponse.json({ status: cancelled ? "cancelled" : "not_found" })
}
