import { NextRequest } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/run-manager"
import { queueSnapshotResponse } from "@/server/http/route-helpers"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const dispatched = await getRunManager().resumeQueue(threadId)
  return queueSnapshotResponse(threadId, { dispatched })
}
