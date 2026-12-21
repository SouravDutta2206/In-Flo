import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { BUILTIN_AGENT_ID } from "@/server/agent/backend"
import { isBuiltinAttachmentValidationError } from "@/server/agent/builtin/builtin-attachments"
import { getRunManager } from "@/server/agent/runs/run-manager"
import {
  chatDocumentMetaToAttachment,
  getClientSettings,
  getThreadById,
  resolveThreadAttachments,
} from "@/server/db"
import { isValidThinkingLevel, jsonError } from "@/server/http/route-helpers"
import { streamLiveRunSse } from "@/server/http/sse"
import type { ApprovalPolicy } from "@/shared/contracts/agents/configuration"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { ToolGroup } from "@/shared/contracts/settings"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const body = await req.json().catch(() => null)
  if (!body || typeof body.content !== "string" || !body.content.trim()) {
    return NextResponse.json({ error: "Message content is required" }, { status: 400 })
  }

  const settings = getClientSettings()
  const ephemeral = threadId === "ephemeral" || Boolean(body.ephemeral)
  const thread = ephemeral ? null : getThreadById(threadId)
  if (!ephemeral && !thread) {
    return NextResponse.json({ error: "Thread not found" }, { status: 404 })
  }

  const space: WorkspaceSpace =
    body.space === "code" || body.space === "chat"
      ? body.space
      : thread?.space === "code"
        ? "code"
        : body.mode === "agent"
          ? "code"
          : "chat"

  const agentId =
    space === "code" && typeof body.agentId === "string" && body.agentId.trim()
      ? body.agentId.trim()
      : space === "code" && thread?.activeAgentId
        ? thread.activeAgentId
        : BUILTIN_AGENT_ID

  const modelId = String(body.model || settings.activeModel || "").trim()
  const provider = String(body.provider || settings.activeProvider || "")
    .trim()
    .toLowerCase()
  if (agentId === BUILTIN_AGENT_ID && (!modelId || !provider)) {
    return NextResponse.json(
      { error: "No active model selected. Please pick a model first." },
      { status: 400 }
    )
  }

  const deepResearch = Boolean(body.deepResearch) || body.mode === "research"
  const thinkingLevel: ThinkingLevel = isValidThinkingLevel(body.thinkingLevel)
    ? body.thinkingLevel
    : settings.thinkingLevel || "medium"
  const enabledToolGroups: ToolGroup[] = Array.isArray(body.enabledToolGroups)
    ? body.enabledToolGroups
    : settings.enabledToolGroups
  const approvalPolicy: ApprovalPolicy =
    body.approvalPolicy === "ask" ||
    body.approvalPolicy === "auto-edits" ||
    body.approvalPolicy === "auto-all"
      ? body.approvalPolicy
      : settings.approvalPolicy
  const workspacePath: string | null =
    !ephemeral && space === "code"
      ? body.workspacePath !== undefined
        ? body.workspacePath
        : thread?.workspacePath ||
          settings.defaultWorkspace ||
          process.env.INFLO_DEFAULT_WORKSPACE ||
          process.cwd()
      : null
  const selectedDocumentBanks: SelectedDocumentBank[] = Array.isArray(body.documentBanks)
    ? body.documentBanks
    : []
  const draftId = typeof body.draftId === "string" && body.draftId.trim() ? body.draftId.trim() : null
  const requestedFileIds: string[] = Array.isArray(body.files)
    ? body.files
        .map((f: unknown) =>
          f && typeof f === "object" && typeof (f as { id?: unknown }).id === "string"
            ? (f as { id: string }).id
            : ""
        )
        .filter(Boolean)
    : []
  const attachedFiles: UploadedFileContext[] = resolveThreadAttachments({
    threadId: ephemeral ? null : threadId,
    draftId,
    fileIds: requestedFileIds,
    allowAnyUnownedDraft: ephemeral,
  }).map(chatDocumentMetaToAttachment)
  const configOverrides: Record<string, string> | undefined =
    body.configOverrides && typeof body.configOverrides === "object" ? body.configOverrides : undefined

  try {
    const dispatchResult = await getRunManager().dispatchTurn({
      threadId,
      draftId,
      ephemeral,
      ephemeralHistory: Array.isArray(body.history) ? body.history : undefined,
      userContent: body.content.trim(),
      agentId,
      modelId,
      provider,
      space,
      deepResearch,
      thinkingLevel,
      cacheRetention: settings.cacheRetention,
      attachmentReadMode: settings.attachmentReadMode,
      webSearch: Boolean(body.webSearch),
      enabledToolGroups,
      approvalPolicy,
      workspacePath,
      selectedDocumentBanks,
      attachedFiles,
      configOverrides,
      forceQueue: Boolean(body.forceQueue),
      sentByPerson: body.sentByPerson !== false,
    })

    if (dispatchResult.status !== "started") {
      return NextResponse.json(dispatchResult)
    }

    const wantsAsync = req.nextUrl.searchParams.get("mode") === "async" || Boolean(body.detach)
    if (wantsAsync) {
      return NextResponse.json({
        status: "started",
        runId: dispatchResult.runId,
        threadId,
        agentId,
      })
    }

    return streamLiveRunSse(dispatchResult.liveRun, 0, req.signal)
  } catch (err) {
    if (isBuiltinAttachmentValidationError(err)) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    return jsonError(err, "Failed to start run", 400)
  }
}
