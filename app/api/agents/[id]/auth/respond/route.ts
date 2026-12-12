import { NextRequest, NextResponse } from "next/server"
import { withAgentAuthRoute } from "@/server/http/route-helpers"
import type { AgentAuthResponse } from "@/shared/contracts/agents/authentication"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withAgentAuthRoute(
    context.params,
    "Failed to submit auth response.",
    async ({ agentId, authService }) => {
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
      return authService.respond(agentId, {
        flowId: body.flowId,
        interactionId: body.interactionId,
        response: body.response as AgentAuthResponse,
      })
    }
  )
}
