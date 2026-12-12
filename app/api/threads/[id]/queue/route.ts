import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { enqueueMessage } from "@/server/db"
import { queueSnapshotResponse } from "@/server/http/route-helpers"
import type { UploadedFileContext } from "@/shared/contracts/documents"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(_req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id: threadId } = await context.params
  return queueSnapshotResponse(threadId)
}

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const body = await req.json().catch(() => null)
  const content = typeof body?.content === "string" ? body.content.trim() : ""
  if (!content) {
    return NextResponse.json({ error: "Message content is required" }, { status: 400 })
  }
  const files: UploadedFileContext[] = Array.isArray(body?.files) ? body.files : []
  const queuedTurn = enqueueMessage({
    threadId,
    content,
    files,
    deepResearch: body.deepResearch === true || body.mode === "research",
    webSearch: body.webSearch === true,
    targetAgentId: typeof body?.targetAgentId === "string" ? body.targetAgentId : null,
    targetProvider: typeof body?.targetProvider === "string" ? body.targetProvider : null,
    targetModel: typeof body?.targetModel === "string" ? body.targetModel : null,
  })
  getRunManager().notifyQueueChanged(threadId)
  return queueSnapshotResponse(threadId, { queuedTurn })
}
