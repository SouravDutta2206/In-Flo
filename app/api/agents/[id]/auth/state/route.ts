import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import { getExternalAgent } from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)
  if (!getExternalAgent(agentId)) {
    return NextResponse.json({ error: "External agent not found" }, { status: 404 })
  }

  const ctrl = getAgentAuthService().getController(agentId)
  await ctrl.refreshMethods().catch(() => {})
  return NextResponse.json(ctrl.getState())
}
