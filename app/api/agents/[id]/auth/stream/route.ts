import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import { getExternalAgent } from "@/server/db"
import { createSseResponse } from "@/server/http/sse"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)
  if (!getExternalAgent(agentId)) {
    return NextResponse.json({ error: "External agent not found" }, { status: 404 })
  }

  const ctrl = getAgentAuthService().getController(agentId)

  return createSseResponse({
    signal: req.signal,
    start(ctx) {
      // Emit current state immediately; only discover methods if not already populated
      const initialState = ctrl.getState()
      ctx.sendJson(initialState)
      const unsubscribe = ctrl.subscribe((state) => {
        ctx.sendJson(state)
      })
      if (!initialState.methods || initialState.methods.length === 0) {
        void ctrl.refreshMethods().catch(() => {})
      }
      return unsubscribe
    },
  })
}
