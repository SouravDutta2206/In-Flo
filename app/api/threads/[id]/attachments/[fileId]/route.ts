import { NextRequest, NextResponse } from "next/server"
import {
  chatDocumentMetaToAttachment,
  getThreadById,
  listActiveThreadAttachments,
  setThreadAttachmentState,
} from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function PATCH(req: NextRequest, context: { params: Promise<{ id: string; fileId: string }> }) {
  const { id: threadId, fileId } = await context.params
  if (!getThreadById(threadId)) {
    return NextResponse.json({ error: "Thread not found" }, { status: 404 })
  }

  const body = await req.json().catch(() => null)
  const state = body?.state
  if (state !== "released" && state !== "active") {
    return NextResponse.json({ error: 'Invalid state. Expected "released" or "active".' }, { status: 400 })
  }

  const updated = setThreadAttachmentState(threadId, fileId, state)
  if (!updated) {
    return NextResponse.json({ error: "Attachment not found in thread" }, { status: 404 })
  }

  const activeAttachments = listActiveThreadAttachments(threadId).map(chatDocumentMetaToAttachment)
  return NextResponse.json({
    attachment: chatDocumentMetaToAttachment(updated),
    activeAttachments,
  })
}
