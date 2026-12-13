import { NextRequest, NextResponse } from "next/server"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { resolveUserAnswers } from "@/server/agent/interactions/run-interactions"

export const runtime = "nodejs"

export async function POST(req: NextRequest, context: { params: Promise<{ runId: string }> }) {
  const { runId } = await context.params
  const body = await req.json().catch(() => ({}))
  const requestId = typeof body.requestId === "string" ? body.requestId : ""
  const answers = Array.isArray(body.answers) ? body.answers.map(String) : []

  if (!requestId) {
    return NextResponse.json({ error: "requestId is required" }, { status: 400 })
  }

  const ok = resolveUserAnswers(requestId, answers)
  if (!ok) {
    return NextResponse.json({ error: "Question request not found or expired" }, { status: 404 })
  }

  getRunManager().notifyWaitingForUser(runId, false)
  return NextResponse.json({ status: "answered", requestId })
}
