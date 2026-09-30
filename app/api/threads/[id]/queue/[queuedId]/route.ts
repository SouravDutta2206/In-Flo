import { NextRequest, NextResponse } from "next/server"
import { getRunManager } from "@/server/agent/run-manager"
import {
  isThreadQueueHeld,
  listQueuedMessages,
  removeQueuedMessage,
  updateQueuedMessage,
} from "@/server/db"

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
  return NextResponse.json({
    queuedTurn: updated,
    queued: listQueuedMessages(threadId),
    queueHeld: isThreadQueueHeld(threadId),
  })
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
  getRunManager().notifyQueueChanged(threadId)
  return NextResponse.json({
    status: "removed",
    queued: listQueuedMessages(threadId),
    queueHeld: isThreadQueueHeld(threadId),
  })
}
