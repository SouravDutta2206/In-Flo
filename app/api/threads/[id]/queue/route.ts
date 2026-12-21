import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/runs/run-manager"
import {
  bindDraftAttachmentsToThread,
  chatDocumentMetaToAttachment,
  enqueueMessage,
  getClientSettings,
  getDb,
  getDocumentBank,
  getThreadById,
  resolveThreadAttachments,
  runInTransaction,
} from "@/server/db"
import { isValidThinkingLevel, queueSnapshotResponse } from "@/server/http/route-helpers"
import type { UploadedFileContext } from "@/shared/contracts/documents"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(_req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id: threadId } = await context.params
  return queueSnapshotResponse(threadId)
}

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const body = await req.json().catch(() => null)
  const content = typeof body?.content === "string" ? body.content.trim() : ""
  if (!content) {
    return NextResponse.json({ error: "Message content is required" }, { status: 400 })
  }
  const draftId = typeof body?.draftId === "string" && body.draftId.trim() ? body.draftId.trim() : null
  const requestedFileIds: string[] = Array.isArray(body?.files)
    ? body.files
        .map((f: unknown) =>
          f && typeof f === "object" && typeof (f as { id?: unknown }).id === "string"
            ? (f as { id: string }).id
            : ""
        )
        .filter(Boolean)
    : []
  const files: UploadedFileContext[] = resolveThreadAttachments({
    threadId,
    draftId,
    fileIds: requestedFileIds,
  }).map(chatDocumentMetaToAttachment)
  const settings = getClientSettings()
  const banks = body.selectedDocumentBanks ?? body.documentBanks
  const selectedDocumentBanks =
    Array.isArray(banks) &&
    banks.every((bank) => typeof bank?.id === "string" && bank.id.trim() && typeof bank.name === "string")
      ? banks.map(({ id, name }) => ({ id, name }))
      : (getThreadById(threadId)?.selectedBankIds ?? []).flatMap((id) => {
          const bank = getDocumentBank(id)
          return bank ? [{ id, name: bank.name }] : []
        })
  const { approvalPolicy, thinkingLevel, cacheRetention, enabledToolGroups, attachmentReadMode } = body
  const queuedTurn = runInTransaction(getDb(), () => {
    if (draftId && files.length) {
      bindDraftAttachmentsToThread({ threadId, draftId, fileIds: files.map((file) => file.id) })
    }
    return enqueueMessage({
      threadId,
      content,
      files,
      deepResearch: body.deepResearch === true || body.mode === "research",
      webSearch: body.webSearch === true,
      targetAgentId: typeof body?.targetAgentId === "string" ? body.targetAgentId : null,
      targetProvider: typeof body?.targetProvider === "string" ? body.targetProvider : null,
      targetModel: typeof body?.targetModel === "string" ? body.targetModel : null,
      submissionOptions: {
        approvalPolicy: ["ask", "auto-edits", "auto-all"].includes(approvalPolicy)
          ? approvalPolicy
          : settings.approvalPolicy,
        thinkingLevel: isValidThinkingLevel(thinkingLevel) ? thinkingLevel : settings.thinkingLevel,
        cacheRetention: ["none", "short", "long"].includes(cacheRetention)
          ? cacheRetention
          : settings.cacheRetention,
        enabledToolGroups:
          Array.isArray(enabledToolGroups) &&
          enabledToolGroups.every((group) => ["web", "documents", "coding"].includes(group))
            ? enabledToolGroups
            : settings.enabledToolGroups,
        selectedDocumentBanks,
        attachmentReadMode: ["auto", "tools", "direct"].includes(attachmentReadMode)
          ? attachmentReadMode
          : settings.attachmentReadMode,
      },
    })
  })
  getRunManager().notifyQueueChanged(threadId)
  return queueSnapshotResponse(threadId, { queuedTurn })
}
