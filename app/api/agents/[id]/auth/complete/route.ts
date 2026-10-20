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
  const body = await req.json().catch(() => null)

  if (!body || typeof body.flowId !== "string" || typeof body.callbackUrl !== "string") {
    return NextResponse.json({ error: "flowId and callbackUrl are required" }, { status: 400 })
  }

  try {
    const state = await getAgentAuthService().complete(agentId, {
      flowId: body.flowId,
      callbackUrl: body.callbackUrl,
    })
    return NextResponse.json(state)
  } catch (err) {
    const message = err instanceof AgentAuthError ? err.message : "Failed to complete sign-in."
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
