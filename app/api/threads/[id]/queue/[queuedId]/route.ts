import { NextRequest, NextResponse } from "next/server"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { getActiveSteerAttachmentIds } from "@/server/agent/runs/run-state"
import { deleteAttachmentDirs } from "@/server/attachments/attachment-sidecar"
import { deleteStagedChatAttachments, removeQueuedMessage, updateQueuedMessage } from "@/server/db"
import { queueSnapshotResponse } from "@/server/http/route-helpers"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string; queuedId: string }> }
) {
  const { id: threadId, queuedId } = await context.params
  const body = await req.json().catch(() => null)
  const content = typeof body?.content === "string" ? body.content.trim() : ""
  if (!content) {
    return NextResponse.json({ error: "Content is required" }, { status: 400 })
  }
  const updated = updateQueuedMessage(threadId, queuedId, content)
  if (!updated) {
    return NextResponse.json({ error: "Queued message not found" }, { status: 404 })
  }
  getRunManager().notifyQueueChanged(threadId)
  return queueSnapshotResponse(threadId, { queuedTurn: updated })
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string; queuedId: string }> }
) {
  const { id: threadId, queuedId } = await context.params
  const removed = removeQueuedMessage(threadId, queuedId)
  if (!removed) {
    return NextResponse.json({ error: "Queued message not found" }, { status: 404 })
  }
  const deletedIds = deleteStagedChatAttachments({
    threadId,
    fileIds: removed.files.map((file) => file.id),
    protectedFileIds: getActiveSteerAttachmentIds(),
  })
  deleteAttachmentDirs(deletedIds)
  getRunManager().notifyQueueChanged(threadId)
  return queueSnapshotResponse(threadId, { status: "removed" })
}
