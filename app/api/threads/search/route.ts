import { NextRequest, NextResponse } from "next/server"
import { searchThreadsFts } from "@/server/db"

export const runtime = "nodejs"

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q") || ""
  const limitParam = Number.parseInt(req.nextUrl.searchParams.get("limit") || "20", 10)
  const limit = Number.isFinite(limitParam) ? limitParam : 20

  if (!q.trim()) {
    return NextResponse.json({ query: "", results: [] })
  }

  const results = searchThreadsFts(q, limit)
  return NextResponse.json({ query: q, results })
}
