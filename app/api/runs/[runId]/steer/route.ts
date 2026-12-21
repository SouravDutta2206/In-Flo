import { NextRequest, NextResponse } from "next/server"
import { removeSteerFromRun, steerRun } from "@/server/agent/interactions/run-interactions"
import { getStore } from "@/server/agent/runs/run-state"
import { chatDocumentMetaToAttachment, resolveThreadAttachments } from "@/server/db"
import type { UploadedFileContext } from "@/shared/contracts/documents"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest, context: { params: Promise<{ runId: string }> }) {
  const { runId } = await context.params
  const body = await req.json().catch(() => null)
  const content = typeof body?.content === "string" ? body.content.trim() : ""
  const steerId = typeof body?.steerId === "string" ? body.steerId.trim() : undefined
  const draftId = typeof body?.draftId === "string" && body.draftId.trim() ? body.draftId.trim() : null
  const requestedFileIds: string[] = Array.isArray(body?.files)
    ? body.files
        .map((f: unknown) =>
          f && typeof f === "object" && typeof (f as { id?: unknown }).id === "string"
            ? (f as { id: string }).id
            : ""
        )
        .filter(Boolean)
    : []

  if (!content) {
    return NextResponse.json({ error: "Steering message content is required" }, { status: 400 })
  }

  const active = getStore().activeRuns.get(runId)
  if (!active || active.abortController.signal.aborted) {
    return NextResponse.json({ status: "not_found", error: "Active run not found" }, { status: 404 })
  }

  const files: UploadedFileContext[] = resolveThreadAttachments({
    threadId: active.threadId === "ephemeral" ? null : active.threadId,
    draftId,
    fileIds: requestedFileIds,
  }).map(chatDocumentMetaToAttachment)

  try {
    const result = await steerRun(runId, { steerId, content, files, draftId })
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
    return NextResponse.json({ status: "not_found", error: "Active run not found" }, { status: 404 })
  }
  if (result === "not_steerable") {
    return NextResponse.json(
      { status: "not_steerable", error: "This run does not support steering" },
      { status: 409 }
    )
  }
  return NextResponse.json({ status: "removed", steerId })
}
