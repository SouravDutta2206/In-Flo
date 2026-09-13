import { NextRequest, NextResponse } from "next/server"
import { clearChatAttachments, deleteChatAttachment } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function DELETE(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const threadId = searchParams.get("threadId")
  const fileId = searchParams.get("fileId")

  if (fileId) {
    deleteChatAttachment(fileId)
  } else {
    clearChatAttachments(threadId)
  }
  return NextResponse.json({ status: "cleared" })
}
