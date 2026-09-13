import { NextRequest, NextResponse } from "next/server"
import { indexFileIntoBank, isSupportedDocumentFilename } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ bankId: string }> }
) {
  try {
    const { bankId } = await context.params
    const formData = await req.formData()
    const file = formData.get("file")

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
    const result = await indexFileIntoBank(bankId, file.name, buffer)
    return NextResponse.json(result)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to index document" },
      { status: 500 }
    )
  }
}
