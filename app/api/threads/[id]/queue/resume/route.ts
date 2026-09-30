import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/run-manager"
import { isThreadQueueHeld, listQueuedMessages } from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const dispatched = await getRunManager().resumeQueue(threadId)
  return NextResponse.json({
    dispatched,
    queued: listQueuedMessages(threadId),
    queueHeld: isThreadQueueHeld(threadId),
  })
}
