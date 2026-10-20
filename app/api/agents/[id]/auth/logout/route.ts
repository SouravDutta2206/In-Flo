import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { AgentAuthError } from "@/server/agent/auth/auth-flow"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)

  try {
    const state = await getAgentAuthService().logout(agentId)
    return NextResponse.json(state)
  } catch (err) {
    const message = err instanceof AgentAuthError ? err.message : "Failed to sign out."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
