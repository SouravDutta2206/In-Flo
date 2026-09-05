import { NextRequest, NextResponse } from "next/server"
import { listAllAvailableModels } from "@/server/llm/models-catalog"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url)
    const forceRefresh = searchParams.get("refresh") === "1" || searchParams.get("refresh") === "true"
    const models = await listAllAvailableModels({ forceRefresh })
    return NextResponse.json({ data: models })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load models" },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  return GET(req)
}
