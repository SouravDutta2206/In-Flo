import { NextRequest, NextResponse } from "next/server"
import { withAgentAuthRoute } from "@/server/http/route-helpers"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return withAgentAuthRoute(
    context.params,
    "Failed to complete sign-in.",
    async ({ agentId, authService }) => {
      const body = await req.json().catch(() => null)
      if (!body || typeof body.flowId !== "string" || typeof body.callbackUrl !== "string") {
        return NextResponse.json({ error: "flowId and callbackUrl are required" }, { status: 400 })
      }
      return authService.complete(agentId, {
        flowId: body.flowId,
        callbackUrl: body.callbackUrl,
      })
    }
  )
}
