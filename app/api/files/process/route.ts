import { NextRequest, NextResponse } from "next/server"
import { indexChatAttachment, isSupportedDocumentFilename } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData()
    const file = formData.get("file")
    const threadId = formData.get("threadId")

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "File is required" }, { status: 400 })
    }
    if (!isSupportedDocumentFilename(file.name)) {
      return NextResponse.json(
        { error: "Unsupported file type. Supported: PDF, Markdown, TXT, JSON, CSV, and code files." },
        { status: 400 }
      )
    }

    const buffer = Buffer.from(await file.arrayBuffer())
    const indexed = await indexChatAttachment(
      file.name,
      buffer,
      typeof threadId === "string" && threadId ? threadId : null
    )
    return NextResponse.json(indexed)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to process file" },
      { status: 500 }
    )
  }
}
