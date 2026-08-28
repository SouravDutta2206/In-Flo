import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { BUILTIN_AGENT_ID, resolveBackendForAgent } from "@/server/agent/backend"
import { pruneHiddenCheckpointRefsForThread } from "@/server/agent/checkpoints"
import { getRunManager } from "@/server/agent/run-manager"
import {
  deleteThread,
  getThreadWithMessages,
  listAgentSessionsForThread,
  updateThread,
} from "@/server/db"

export const runtime = "nodejs"

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params
  const thread = getThreadWithMessages(id)
  if (!thread) {
    return NextResponse.json({ error: "Thread not found" }, { status: 404 })
  }
  return NextResponse.json(thread)
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params
  const body = await req.json().catch(() => ({}))
  const updated = updateThread(id, {
    title: typeof body.title === "string" ? body.title : undefined,
    space: body.space === "chat" || body.space === "code" ? body.space : undefined,
    projectId:
      body.projectId === null || typeof body.projectId === "string" ? body.projectId : undefined,
    workspacePath:
      body.workspacePath === null || typeof body.workspacePath === "string"
        ? body.workspacePath
        : undefined,
    selectedBankIds: Array.isArray(body.selectedBankIds)
      ? body.selectedBankIds.map(String)
      : undefined,
    pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
    archived: typeof body.archived === "boolean" ? body.archived : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
    provider: typeof body.provider === "string" ? body.provider : undefined,
    activeAgentId:
      typeof body.activeAgentId === "string" && body.activeAgentId.trim()
        ? body.activeAgentId.trim()
        : undefined,
    lastEditedBranch:
      body.lastEditedBranch === null || typeof body.lastEditedBranch === "string"
        ? body.lastEditedBranch
        : undefined,
  })
  if (!updated) {
    return NextResponse.json({ error: "Thread not found" }, { status: 404 })
  }
  return NextResponse.json(updated)
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id } = await context.params
  await getRunManager().cancelRunForThread(id)
  const sessions = listAgentSessionsForThread(id)
  for (const s of sessions) {
    if (s.agentId !== BUILTIN_AGENT_ID) {
      const backend = resolveBackendForAgent(s.agentId)
      await backend?.closeSession?.(id).catch(() => {})
    }
  }
  await pruneHiddenCheckpointRefsForThread(id).catch(() => {})
  const ok = deleteThread(id)
  if (!ok) {
    return NextResponse.json({ error: "Thread not found" }, { status: 404 })
  }
  return NextResponse.json({ status: "deleted" })
}
