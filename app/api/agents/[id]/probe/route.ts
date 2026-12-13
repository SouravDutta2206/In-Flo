import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import {
  discoverAgentCommands,
  probeExternalAgentActive,
  probeExternalAgentPassive,
} from "@/server/agent/registry"
import { ensureValidWorkspace } from "@/server/workspace/access/workspace-guard"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  const agentId = decodeURIComponent(id)
  const body = await req.json().catch(() => ({}))
  const mode = body?.mode === "active" ? "active" : "passive"

  try {
    if (body?.mode === "commands") {
      const rawWorkspacePath =
        typeof body.workspacePath === "string" && body.workspacePath.trim()
          ? ensureValidWorkspace(body.workspacePath)
          : undefined
      const commands = await discoverAgentCommands(agentId, {
        threadId: typeof body.threadId === "string" ? body.threadId : undefined,
        workspacePath: rawWorkspacePath,
        force: body.force === true,
      })
      return NextResponse.json({ commands })
    }
    if (mode === "active") {
      const result = await probeExternalAgentActive(agentId)
      return NextResponse.json(result)
    }
    const agent = await probeExternalAgentPassive(agentId)
    if (!agent) {
      return NextResponse.json({ error: "External agent not found" }, { status: 404 })
    }
    return NextResponse.json({ agent, ok: true })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Probe failed" }, { status: 400 })
  }
}
