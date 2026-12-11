import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/run-manager"
import { streamLiveRunSse } from "@/server/http/sse"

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

  const liveRun = getRunManager().getLiveRun(threadId, runId)
  if (!liveRun) {
    return NextResponse.json({ error: "No live or recent run found for thread" }, { status: 404 })
  }

  return streamLiveRunSse(liveRun, afterSeq, req.signal)
}
