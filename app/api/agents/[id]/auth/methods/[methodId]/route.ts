import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { AgentAuthError } from "@/server/agent/auth/auth-flow"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string; methodId: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id, methodId } = await context.params
  const agentId = decodeURIComponent(id)

  try {
    const state = await getAgentAuthService().removeMethod(agentId, decodeURIComponent(methodId))
    return NextResponse.json(state)
  } catch (err) {
    const message =
      err instanceof AgentAuthError ? err.message : "Failed to remove authentication profile."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
