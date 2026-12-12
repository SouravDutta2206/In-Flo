import { NextRequest, NextResponse } from "next/server"
import { clearChatAttachments, deleteChatAttachment } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function DELETE(req: NextRequest) {
  const { searchParams } = req.nextUrl
  const threadId = searchParams.get("threadId")
  const fileId = searchParams.get("fileId")

  if (fileId) {
    deleteChatAttachment(fileId)
  } else {
    const body = req.body ? await req.json().catch(() => null) : undefined
    if (
      body !== undefined &&
      (!Array.isArray(body?.fileIds) || !body.fileIds.every((id: unknown) => typeof id === "string" && id))
    ) {
      return NextResponse.json({ error: "Invalid attachment IDs" }, { status: 400 })
    }
    if (!threadId && !body?.fileIds?.length) {
      return NextResponse.json({ error: "Specify a thread or attachment IDs" }, { status: 400 })
    }
    clearChatAttachments(threadId, body?.fileIds)
  }
  return NextResponse.json({ status: "cleared" })
}
