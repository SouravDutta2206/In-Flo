import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { AgentAuthError } from "@/server/agent/auth/auth-flow"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import type { AgentAuthResponse } from "@/types/agent"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)
  const body = await req.json().catch(() => null)

  if (
    !body ||
    typeof body.flowId !== "string" ||
    typeof body.interactionId !== "string" ||
    !body.response ||
    typeof body.response !== "object"
  ) {
    return NextResponse.json({ error: "Invalid auth response payload" }, { status: 400 })
  }

  try {
    const state = await getAgentAuthService().respond(agentId, {
      flowId: body.flowId,
      interactionId: body.interactionId,
      response: body.response as AgentAuthResponse,
    })
    return NextResponse.json(state)
  } catch (err) {
    const message = err instanceof AgentAuthError ? err.message : "Failed to submit auth response."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
