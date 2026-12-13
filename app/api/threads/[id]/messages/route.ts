import { NextRequest, NextResponse } from "next/server"
import { deleteMessagePair, listAgentSessionsForThread, truncateThreadFromMessage } from "@/server/db"
import { BUILTIN_AGENT_ID, resolveBackendForAgent } from "@/server/agent/backend"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/runs/run-manager"

export const runtime = "nodejs"

export async function DELETE(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const { searchParams } = req.nextUrl
  const messageId = searchParams.get("messageId")
  const action = searchParams.get("action") || "pair"

  if (!messageId) {
    return NextResponse.json({ error: "messageId is required" }, { status: 400 })
  }

  if (action !== "truncate" && action !== "pair")
    return NextResponse.json({ error: "Invalid message action" }, { status: 400 })

  const runManager = getRunManager()
  return runManager.withThreadLock(id, async () => {
    if (runManager.hasActiveRun(id)) {
      return NextResponse.json(
        { error: "Cannot modify messages while a run is active. Stop the active run first." },
        { status: 409 }
      )
    }

    const updated =
      action === "truncate" ? truncateThreadFromMessage(id, messageId) : deleteMessagePair(id, messageId)

    if (!updated) {
      return NextResponse.json({ error: "Thread or message not found" }, { status: 404 })
    }

    for (const s of listAgentSessionsForThread(id)) {
      if (s.agentId !== BUILTIN_AGENT_ID) {
        await resolveBackendForAgent(s.agentId)
          ?.closeSession?.(id)
          .catch(() => {})
      }
    }

    return NextResponse.json(updated)
  })
}
