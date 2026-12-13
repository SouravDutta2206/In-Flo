import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { probeAllExternalAgentsPassive } from "@/server/agent/registry"
import { enrichCodexSlashCommands } from "@/server/agent/acp/configuration/codex-skills"
import { isCodexAgent } from "@/shared/chat/slash-commands"
import { listExternalAgents } from "@/server/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  ensureAgentRuntimeInitialized()
  const probe = req.nextUrl.searchParams.get("probe")
  const rawAgents = probe === "passive" ? await probeAllExternalAgentsPassive() : listExternalAgents()
  const agents = rawAgents.map((agent) =>
    isCodexAgent({ agentId: agent.id, authDriver: agent.authDriver }) && agent.advertisedSlashCommands?.length
      ? { ...agent, advertisedSlashCommands: enrichCodexSlashCommands(agent.advertisedSlashCommands) }
      : agent
  )
  return NextResponse.json({ agents })
}
