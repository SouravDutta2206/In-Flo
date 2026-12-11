import { NextRequest } from "next/server"
import { documentFilePreview } from "@/server/http/document-file-preview"

export const runtime = "nodejs"

export async function GET(req: NextRequest, context: { params: Promise<{ fileId: string }> }) {
  const { fileId } = await context.params
  return documentFilePreview(fileId, req.nextUrl.searchParams)
}
