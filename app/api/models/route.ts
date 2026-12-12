import { NextRequest, NextResponse } from "next/server"
import { jsonError } from "@/server/http/route-helpers"
import { listAllAvailableModels } from "@/server/llm/catalog/models-catalog"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  try {
    const refresh = req.nextUrl.searchParams.get("refresh")
    const forceRefresh = refresh === "1" || refresh === "true"
    const models = await listAllAvailableModels({ forceRefresh })
    return NextResponse.json({ data: models })
  } catch (err) {
    return jsonError(err, "Failed to load models", 500)
  }
}

export async function POST(req: NextRequest) {
  return GET(req)
}
