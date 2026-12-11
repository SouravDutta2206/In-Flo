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
    "Failed to start sign-in.",
    async ({ agentId, authService }) => {
      const body = await req.json().catch(() => ({}))
      return authService.start(agentId, {
        methodId: typeof body.methodId === "string" ? body.methodId : undefined,
        callbackMode:
          body.callbackMode === "client" || body.callbackMode === "server"
            ? body.callbackMode
            : undefined,
      })
    }
  )
}
