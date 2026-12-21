import { NextRequest, NextResponse } from "next/server"
import { deleteAttachmentDirs } from "@/server/attachments/attachment-sidecar"
import { getActiveSteerAttachmentIds } from "@/server/agent/runs/run-state"
import { deleteStagedChatAttachments } from "@/server/db"

export const runtime = "nodejs"

export async function DELETE(req: NextRequest) {
  const { searchParams } = req.nextUrl
  const threadId = searchParams.get("threadId")
  const draftId = searchParams.get("draftId")
  const fileId = searchParams.get("fileId")
  const protectedFileIds = getActiveSteerAttachmentIds()

  let deletedIds: string[]
  let fileIds: string[] | undefined
  if (fileId) {
    deletedIds = deleteStagedChatAttachments({ fileId, protectedFileIds })
  } else {
    const body = req.body ? await req.json().catch(() => null) : undefined
    if (
      body !== undefined &&
      (!Array.isArray(body?.fileIds) || !body.fileIds.every((id: unknown) => typeof id === "string" && id))
    ) {
      return NextResponse.json({ error: "Invalid attachment IDs" }, { status: 400 })
    }
    if (!threadId && !draftId && body === undefined) {
      return NextResponse.json({ error: "Specify a thread or attachment IDs" }, { status: 400 })
    }
    fileIds = body?.fileIds
    deletedIds = deleteStagedChatAttachments({
      threadId: threadId || null,
      draftId: draftId || null,
      fileIds,
      protectedFileIds,
    })
  }
  deleteAttachmentDirs(deletedIds)
  return NextResponse.json({ status: "cleared" })
}
