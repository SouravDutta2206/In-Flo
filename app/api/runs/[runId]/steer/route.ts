import { NextRequest, NextResponse } from "next/server"
import { removeSteerFromRun, steerRun } from "@/server/agent/interactions/run-interactions"
import type { UploadedFileContext } from "@/shared/contracts/documents"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest, context: { params: Promise<{ runId: string }> }) {
  const { runId } = await context.params
  const body = await req.json().catch(() => null)
  const content = typeof body?.content === "string" ? body.content.trim() : ""
  const steerId = typeof body?.steerId === "string" ? body.steerId.trim() : undefined
  const files: UploadedFileContext[] = Array.isArray(body?.files) ? body.files : []

  if (!content) {
    return NextResponse.json({ error: "Steering message content is required" }, { status: 400 })
  }

  try {
    const result = await steerRun(runId, { steerId, content, files })
    if (result.status === "not_found") {
      return NextResponse.json({ status: "not_found", error: "Active run not found" }, { status: 404 })
    }
    if (result.status === "not_steerable") {
      return NextResponse.json(
        { status: "not_steerable", error: "This run does not support steering" },
        { status: 409 }
      )
    }
    return NextResponse.json(result)
  } catch (err) {
    return NextResponse.json(
      {
        status: "not_found",
        error: err instanceof Error ? err.message : "Failed to steer active run",
      },
      { status: 404 }
    )
  }
}

export async function DELETE(req: NextRequest, context: { params: Promise<{ runId: string }> }) {
  const { runId } = await context.params
  let steerId = req.nextUrl.searchParams.get("steerId")?.trim() || ""
  if (!steerId) {
    const body = await req.json().catch(() => null)
    if (typeof body?.steerId === "string") {
      steerId = body.steerId.trim()
    }
  }
  if (!steerId) {
    return NextResponse.json({ error: "steerId is required" }, { status: 400 })
  }

  const result = removeSteerFromRun(runId, steerId)
  if (result === "not_found") {
    return NextResponse.json({ status: "not_found" }, { status: 404 })
  }
  if (result === "not_steerable") {
    return NextResponse.json({ status: "not_steerable" }, { status: 409 })
  }
  return NextResponse.json({ status: "removed", steerId })
}
