import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { AgentAuthError } from "@/server/agent/auth/auth-flow"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)
  const body = await req.json().catch(() => ({}))

  try {
    const state = await getAgentAuthService().start(agentId, {
      methodId: typeof body.methodId === "string" ? body.methodId : undefined,
      callbackMode:
        body.callbackMode === "client" || body.callbackMode === "server"
          ? body.callbackMode
          : undefined,
    })
    return NextResponse.json(state)
  } catch (err) {
    const message = err instanceof AgentAuthError ? err.message : "Failed to start sign-in."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
