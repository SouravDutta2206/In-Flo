import { NextRequest } from "next/server"
import { withAgentAuthRoute } from "@/server/http/route-helpers"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return withAgentAuthRoute(
    context.params,
    "Failed to cancel sign-in",
    async ({ agentId, authService }) => {
      const body = await req.json().catch(() => ({}))
      const flowId = typeof body?.flowId === "string" ? body.flowId : ""
      return authService.cancel(agentId, flowId)
    },
    { exposeAnyError: true }
  )
}
