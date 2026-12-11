import { NextRequest } from "next/server"
import { withAgentAuthRoute } from "@/server/http/route-helpers"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return withAgentAuthRoute(context.params, "Failed to sign out.", ({ agentId, authService }) =>
    authService.logout(agentId)
  )
}
