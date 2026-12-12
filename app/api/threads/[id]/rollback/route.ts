import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { rollbackThreadToOrdinal } from "@/server/agent/recovery/checkpoints"
import { getThreadWithMessages } from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const body = await req.json().catch(() => null)
  const targetRunOrdinal =
    typeof body?.targetRunOrdinal === "number" &&
    Number.isInteger(body.targetRunOrdinal) &&
    body.targetRunOrdinal >= 0
      ? body.targetRunOrdinal
      : -1

  if (targetRunOrdinal < 0) {
    return NextResponse.json({ error: "Valid targetRunOrdinal (>= 0) is required" }, { status: 400 })
  }

  try {
    const result = await rollbackThreadToOrdinal(threadId, targetRunOrdinal)
    const thread = getThreadWithMessages(threadId)
    return NextResponse.json({
      ...result,
      thread,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : "Rollback failed"
    const status = message.includes("while a run is active") ? 409 : 400
    return NextResponse.json({ error: message }, { status })
  }
}
