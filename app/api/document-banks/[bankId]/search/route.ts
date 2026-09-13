import { NextRequest, NextResponse } from "next/server"
import { queryDocuments } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ bankId: string }> }
) {
  const { bankId } = await context.params
  const body = await req.json().catch(() => ({}))
  const query = typeof body.query === "string" ? body.query.trim() : ""
  const topK = typeof body.topK === "number" ? Math.min(Math.max(body.topK, 1), 20) : 6

  if (!query) {
    return NextResponse.json({ error: "Search query is required" }, { status: 400 })
  }

  try {
    const results = await queryDocuments({
      query,
      bankIds: [bankId],
      topK,
    })
    return NextResponse.json({
      query,
      results: results.map((r) => ({
        filename: r.filename,
        page: r.page,
        score: r.score,
        content: r.content,
      })),
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to search bank" },
      { status: 500 }
    )
  }
}
