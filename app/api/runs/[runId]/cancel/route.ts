import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/runs/run-manager"

export const runtime = "nodejs"

export async function POST(req: NextRequest, context: { params: Promise<{ runId: string }> }) {
  ensureAgentRuntimeInitialized()
  const { runId } = await context.params
  const body = runId === "starting" ? await req.json().catch(() => ({})) : {}
  const threadId = typeof body?.threadId === "string" ? body.threadId.trim() : undefined
  const cancelled = await getRunManager().cancelRunByRequest(runId, threadId)
  return NextResponse.json({ status: cancelled ? "cancelled" : "not_found" })
}
