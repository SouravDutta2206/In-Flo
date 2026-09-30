import { NextRequest, NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { BUILTIN_AGENT_ID } from "@/server/agent/backend"
import { getRunManager, type LiveRun } from "@/server/agent/run-manager"
import { getClientSettings, getThreadWithMessages } from "@/server/db"
import type {
  ApprovalPolicy,
  SelectedDocumentBank,
  ThinkingLevel,
  ToolGroup,
  UploadedFileContext,
  WorkspaceSpace,
} from "@/types/agent"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function streamLiveRunSse(liveRun: LiveRun, afterSeq: number, signal: AbortSignal): Response {
  const encoder = new TextEncoder()
  const runManager = getRunManager()

  const stream = new ReadableStream({
    start(controller) {
      let closed = false
      let unsubscribe: (() => void) | null = null

      const closeStream = () => {
        if (closed) return
        closed = true
        clearInterval(keepaliveTimer)
        unsubscribe?.()
        unsubscribe = null
        try {
          controller.close()
        } catch {
          // ignore
        }
      }

      const safeWrite = (chunk: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(chunk))
        } catch {
          closeStream()
        }
      }

      const keepaliveTimer = setInterval(() => {
        safeWrite(`: keepalive\n\n`)
      }, 15_000)

      // Client disconnecting only detaches the SSE reader — NEVER cancels the background run!
      const onClientAbort = () => closeStream()
      signal.addEventListener("abort", onClientAbort, { once: true })

      unsubscribe = runManager.subscribeRunEvents(liveRun, afterSeq, (entry) => {
        safeWrite(`id: ${entry.seq}\ndata: ${JSON.stringify(entry.event)}\n\n`)
        if (
          entry.event.type === "run_complete" ||
          entry.event.type === "run_error" ||
          entry.event.type === "run_interrupted"
        ) {
          // Allow any trailing checkpoint_ready event queued synchronously before closing
          setTimeout(() => {
            if (liveRun.settled) closeStream()
          }, 50)
        }
      })

      void liveRun.done.finally(() => {
        // Flush any remaining buffered events then close
        setTimeout(() => closeStream(), 30)
      })
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Inflo-Run-Id": liveRun.runId,
    },
  })
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  ensureAgentRuntimeInitialized()
  const { id: threadId } = await context.params
  const body = await req.json().catch(() => null)
  if (!body || typeof body.content !== "string" || !body.content.trim()) {
    return NextResponse.json({ error: "Message content is required" }, { status: 400 })
  }

  const settings = getClientSettings()
  const ephemeral = threadId === "ephemeral" || Boolean(body.ephemeral)
  const thread = ephemeral ? null : getThreadWithMessages(threadId)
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
  const provider = String(body.provider || settings.activeProvider || "").trim().toLowerCase()
  if (agentId === BUILTIN_AGENT_ID && (!modelId || !provider)) {
    return NextResponse.json(
      { error: "No active model selected. Please pick a model first." },
      { status: 400 }
    )
  }

  const deepResearch = Boolean(body.deepResearch) || body.mode === "research"
  const validLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
  const thinkingLevel: ThinkingLevel =
    typeof body.thinkingLevel === "string" && validLevels.has(body.thinkingLevel)
      ? (body.thinkingLevel as ThinkingLevel)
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
  const attachedFiles: UploadedFileContext[] = Array.isArray(body.files) ? body.files : []
  const configOverrides: Record<string, string> | undefined =
    body.configOverrides && typeof body.configOverrides === "object"
      ? body.configOverrides
      : undefined

  try {
    const dispatchResult = await getRunManager().dispatchTurn({
      threadId,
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

    const wantsAsync =
      req.nextUrl.searchParams.get("mode") === "async" || Boolean(body.detach)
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
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to start run" },
      { status: 400 }
    )
  }
}
