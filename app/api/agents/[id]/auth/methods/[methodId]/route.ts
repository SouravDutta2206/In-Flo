import { NextRequest } from "next/server"
import { withAgentAuthRoute } from "@/server/http/route-helpers"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string; methodId: string }> }
) {
  return withAgentAuthRoute(
    context.params,
    "Failed to remove authentication profile.",
    ({ agentId, params, authService }) =>
      authService.removeMethod(agentId, decodeURIComponent(params.methodId))
  )
}
