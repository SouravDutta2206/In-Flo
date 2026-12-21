import { MAX_RAW_IMAGE_UPLOAD_BYTES, type AttachmentKind } from "@/shared/contracts/attachments"
import { isSupportedImageFilename } from "@/shared/documents/chat-attachment-policy"
import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { AgentAuthError } from "@/server/agent/auth/flow/auth-flow"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import { isThreadQueueHeld, listQueuedMessages } from "@/server/db"
import { isSupportedDocumentFilename } from "@/shared/documents/supported-formats"
import type { ThinkingLevel } from "@/shared/contracts/models"

export const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])

export const isValidThinkingLevel = (value: unknown): value is ThinkingLevel =>
  typeof value === "string" && VALID_THINKING_LEVELS.has(value as ThinkingLevel)

export const jsonError = (err: unknown, fallback: string, status = 500): NextResponse =>
  NextResponse.json({ error: err instanceof Error ? err.message : fallback }, { status })

export async function readJsonObject(req: NextRequest): Promise<Record<string, unknown>> {
  const parsed = await req.json().catch(() => null)
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
}

export type ParsedDocumentUpload =
  | { ok: true; file: File; filename: string; buffer: Buffer; formData: FormData }
  | { ok: false; response: NextResponse }

export async function parseDocumentUpload(req: NextRequest): Promise<ParsedDocumentUpload> {
  const formData = await req.formData()
  const file = formData.get("file")
  if (!(file instanceof File)) {
    return { ok: false, response: NextResponse.json({ error: "File is required" }, { status: 400 }) }
  }
  if (!isSupportedDocumentFilename(file.name)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "Unsupported file type. Supported: PDF, Office, OpenDocument, notebooks, text, data and code files.",
        },
        { status: 400 }
      ),
    }
  }
  return { ok: true, file, filename: file.name, buffer: Buffer.from(await file.arrayBuffer()), formData }
}

export async function parseChatAttachmentUpload(req: NextRequest): Promise<
  | {
      ok: true
      kind: AttachmentKind
      file: File
      filename: string
      mimeType: string
      buffer: Buffer
      formData: FormData
    }
  | { ok: false; response: NextResponse }
> {
  const formData = await req.formData()
  const file = formData.get("file")
  if (!(file instanceof File))
    return { ok: false, response: NextResponse.json({ error: "File is required" }, { status: 400 }) }
  const filename = file.name
  const mimeType = file.type
  const image = isSupportedImageFilename(filename)
  if (!image && !isSupportedDocumentFilename(filename))
    return { ok: false, response: NextResponse.json({ error: "Unsupported file type." }, { status: 400 }) }
  const kind: AttachmentKind = image ? "image" : "document"
  if (kind === "image" && file.size > MAX_RAW_IMAGE_UPLOAD_BYTES)
    return {
      ok: false,
      response: NextResponse.json({ error: "Image exceeds the 20 MB upload limit." }, { status: 413 }),
    }
  return { ok: true, kind, file, filename, mimeType, buffer: Buffer.from(await file.arrayBuffer()), formData }
}

export const queueSnapshotResponse = (threadId: string, extra?: Record<string, unknown>): NextResponse =>
  NextResponse.json({
    ...extra,
    queued: listQueuedMessages(threadId),
    queueHeld: isThreadQueueHeld(threadId),
  })

export async function withAgentAuthRoute<P extends { id: string }>(
  paramsPromise: Promise<P>,
  fallbackError: string,
  handler: (ctx: {
    agentId: string
    params: P
    authService: ReturnType<typeof getAgentAuthService>
  }) => Promise<unknown>,
  opts?: { exposeAnyError?: boolean }
): Promise<NextResponse> {
  ensureAgentRuntimeInitialized()
  const params = await paramsPromise
  try {
    const result = await handler({
      agentId: decodeURIComponent(params.id),
      params,
      authService: getAgentAuthService(),
    })
    return result instanceof NextResponse ? result : NextResponse.json(result)
  } catch (err) {
    const message =
      err instanceof AgentAuthError || (opts?.exposeAnyError && err instanceof Error)
        ? err.message
        : fallbackError
    return NextResponse.json({ error: message }, { status: 400 })
  }
}
