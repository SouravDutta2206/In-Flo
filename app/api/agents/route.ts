import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { probeAllExternalAgentsPassive } from "@/server/agent/registry"
import { listExternalAgents } from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  ensureAgentRuntimeInitialized()
  const probe = req.nextUrl.searchParams.get("probe")
  const agents =
    probe === "passive" ? await probeAllExternalAgentsPassive() : listExternalAgents()
  return NextResponse.json({ agents })
}
