import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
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
  const flowId = typeof body?.flowId === "string" ? body.flowId : ""

  try {
    const state = await getAgentAuthService().cancel(agentId, flowId)
    return NextResponse.json(state)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to cancel sign-in" },
      { status: 400 }
    )
  }
}
