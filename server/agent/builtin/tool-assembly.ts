import { v4 as uuidv4 } from "uuid"
import type {
  AfterToolCallContext,
  AfterToolCallResult,
  AgentTool,
  BeforeToolCallContext,
  BeforeToolCallResult,
} from "@/server/agent/engine"
import { CitationRegistry } from "@/server/agent/turns/citation-registry"
import {
  isThreadAutoApproved,
  setThreadAutoApproved,
  waitForApproval,
} from "@/server/agent/interactions/run-interactions"
import { truncateKeepEnds } from "@/server/agent/turns/turn-formatting"
import { computeCodingDiffPreview, createCodingTools } from "@/server/tools/coding/coding-tools"
import { createGitReadTools } from "@/server/tools/git/git-tools"
import { createHtmlRenderTool } from "@/server/tools/rendering/html-tools"
import { createDocumentTools } from "@/server/tools/documents/document-tools"
import { createImageViewTool } from "@/server/tools/documents/image-tools"
import { createWebTools } from "@/server/tools/web/web-tools"
import { createMetaTools } from "@/server/tools/shared/meta"
import { createThreadTools } from "@/server/tools/thread/thread-tools"
import type { ApprovalPolicy } from "@/shared/contracts/agents/configuration"
import type {
  ClarificationQuestionInput,
  MessagePart,
  PlanStep,
  SourceItem,
} from "@/shared/contracts/chat/messages"
import type { RunEvent } from "@/shared/contracts/runs/events"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export const MAX_SINGLE_TOOL_OUTPUT_CHARS = 24_576

const WEB_TOOLS = new Set(["web_search", "web_fetch"])
const DOCUMENT_TOOLS = new Set([
  "list_documents",
  "search_documents",
  "grep_document",
  "get_document_outline",
  "read_document",
  "save_to_document_bank",
])
const APPROVAL_TOOLS = new Set(["write_file", "edit_file", "run_command", "save_to_document_bank"])
const SEQUENTIAL_TOOLS = new Set([...APPROVAL_TOOLS, "ask_user", "update_plan", "thread_organize"])
const EDIT_TOOLS = new Set(["write_file", "edit_file", "save_to_document_bank"])

export function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "read_file":
    case "write_file":
    case "edit_file":
    case "list_dir":
      return String(args.path || ".")
    case "glob_files":
      return String(args.pattern || "")
    case "grep_search":
      return `"${String(args.pattern || "")}"${args.path ? ` in ${args.path}` : ""}`
    case "run_command":
      return String(args.command || "").slice(0, 90)
    case "web_search":
    case "search_documents":
      return `"${String(args.query || "").slice(0, 80)}"`
    case "grep_document":
      return `"${String(args.pattern || "").slice(0, 60)}"`
    case "read_document":
    case "get_document_outline":
      return String(args.file_id || "")
    case "view_image":
      return String(args.path || args.file_id || "")
    case "web_fetch":
      return String(args.url || "").slice(0, 80)
    case "save_to_document_bank":
      return String(args.filename || "")
    case "html_render":
      return String(args.title || "Visual")
    case "thread_search":
      return `"${String(args.query || "").slice(0, 60)}"`
    case "thread_read":
    case "thread_organize":
      return String(args.threadId || "").slice(0, 12)
    case "git_diff":
      return String(args.path || (args.staged ? "--cached" : "HEAD"))
    case "git_log":
      return `last ${String(args.limit || 15)} commits`
    default:
      return ""
  }
}

export interface AssembleBuiltinToolsOptions {
  threadId: string
  ephemeral?: boolean
  ephemeralDraftId?: string | null
  modelSupportsImages?: boolean
  space: WorkspaceSpace
  runId: string
  workspacePath: string | null
  tavilyKey: string
  selectedBankIds: string[]
  attachedFiles?: UploadedFileContext[]
  getAttachedFiles?: () => UploadedFileContext[]
  citations: CitationRegistry
  onSourcesUpdated: (sources: Record<string, SourceItem>) => void
  onPlanUpdate: (steps: PlanStep[]) => void
  onAskUser: (requestId: string, questions: ClarificationQuestionInput[]) => void
  onAskUserAnswered: (requestId: string, answers: string[]) => void
  onHtmlRender: (payload: { id: string; title: string; html: string; height?: number }) => void
}

/**
 * Assemble the deterministic tool set (full Chat superset so mid-thread toggles never mutate
 * token-0 tool schemas; runtime availability is enforced via `[Turn Context]` + `beforeToolCall`).
 */
export function assembleBuiltinTools(opts: AssembleBuiltinToolsOptions): AgentTool[] {
  const {
    threadId,
    ephemeral,
    ephemeralDraftId,
    modelSupportsImages = false,
    space,
    runId,
    workspacePath,
    tavilyKey,
    selectedBankIds,
    attachedFiles,
    getAttachedFiles,
    citations,
    onSourcesUpdated,
  } = opts
  const tools: AgentTool[] = [
    ...createWebTools({ tavilyApiKey: tavilyKey, citations, onSourcesUpdated }),
    ...createDocumentTools({ selectedBankIds, attachedFiles, getAttachedFiles, citations, onSourcesUpdated }),
    ...(modelSupportsImages
      ? [
          createImageViewTool({
            threadId,
            ephemeral,
            ephemeralDraftId,
            space,
            workspacePath,
            modelSupportsImages,
          }),
        ]
      : []),
    ...createMetaTools({
      runId,
      includePlan: space === "code",
      onPlanUpdate: space === "code" ? opts.onPlanUpdate : () => {},
      onAskUser: opts.onAskUser,
      onAskUserAnswered: opts.onAskUserAnswered,
    }),
    createHtmlRenderTool({ onHtmlRender: opts.onHtmlRender }),
    ...createThreadTools(),
  ]
  if (space === "code" && workspacePath) {
    try {
      tools.push(...createCodingTools(workspacePath), ...createGitReadTools(workspacePath))
    } catch (err) {
      console.warn("[In-Flo] Coding tools skipped due to invalid workspace:", err)
    }
  }
  for (const tool of tools) if (SEQUENTIAL_TOOLS.has(tool.name)) tool.executionMode = "sequential"
  return tools.sort((a, b) => a.name.localeCompare(b.name))
}

export function createAfterToolCallCap(): (
  ctx: AfterToolCallContext
) => Promise<AfterToolCallResult | undefined> {
  return async ({ result }) => {
    if (!result || !Array.isArray(result.content)) return undefined
    let changed = false
    const capped = result.content.map((block) => {
      if (block.type === "text" && block.text.length > MAX_SINGLE_TOOL_OUTPUT_CHARS) {
        changed = true
        return {
          ...block,
          text: truncateKeepEnds(
            block.text,
            MAX_SINGLE_TOOL_OUTPUT_CHARS,
            "tool output capped at capture time"
          ),
        }
      }
      return block
    })
    return changed ? { content: capped } : undefined
  }
}

export interface BeforeToolCallGateOptions {
  threadId: string
  runId: string
  space: WorkspaceSpace
  webSearch?: boolean
  selectedBankIds: string[]
  attachedFiles?: UploadedFileContext[]
  getAttachedFiles?: () => UploadedFileContext[]
  approvalPolicy: ApprovalPolicy
  workspacePath: string | null
  planMode?: boolean
  isWrapUpRequested: () => boolean
  finalizeThinking: () => void
  upsertToolPart: (part: Extract<MessagePart, { type: "tool_call" }>) => void
  getToolPart: (callId: string) => Extract<MessagePart, { type: "tool_call" }> | undefined
  emit: (event: RunEvent) => void
}

export function createBeforeToolCallGate(
  opts: BeforeToolCallGateOptions
): (ctx: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined> {
  const {
    threadId,
    runId,
    space,
    planMode = false,
    webSearch,
    selectedBankIds,
    attachedFiles,
    getAttachedFiles,
    approvalPolicy,
    workspacePath,
    isWrapUpRequested,
    finalizeThinking,
    upsertToolPart,
    getToolPart,
    emit,
  } = opts
  const activeAttachedCount = () =>
    getAttachedFiles ? getAttachedFiles().length : (attachedFiles?.length ?? 0)

  return async ({ toolCall, args }, toolSignal) => {
    const name = toolCall.name
    if (isWrapUpRequested()) {
      return {
        block: true,
        reason:
          "Tool step limit reached for this turn. Do not call any more tools — synthesize your findings and write your final response now.",
      }
    }
    if (space !== "code") {
      if (!webSearch && WEB_TOOLS.has(name)) {
        return { block: true, reason: "Web search is disabled for this turn. Answer using existing context." }
      }
      if (selectedBankIds.length === 0 && activeAttachedCount() === 0 && DOCUMENT_TOOLS.has(name)) {
        return { block: true, reason: "No Document Banks or files are attached for this turn." }
      }
    }

    if (planMode && (APPROVAL_TOOLS.has(name) || name === "update_plan")) {
      return {
        block: true,
        reason:
          "Read-only planning/review mode is active: do not modify files, run mutating commands, or call update_plan. Write your response directly in Markdown.",
      }
    }
    const typedArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>
    const summary = summarizeToolArgs(name, typedArgs)
    if (!APPROVAL_TOOLS.has(name)) return undefined
    if (
      approvalPolicy === "auto-all" ||
      (approvalPolicy === "auto-edits" && EDIT_TOOLS.has(name)) ||
      isThreadAutoApproved(threadId)
    )
      return undefined

    finalizeThinking()
    const approvalId = uuidv4()
    const diff =
      workspacePath && (name === "write_file" || name === "edit_file")
        ? await computeCodingDiffPreview(workspacePath, name, typedArgs)
        : undefined

    upsertToolPart({
      type: "tool_call",
      callId: toolCall.id,
      name,
      args: typedArgs,
      status: "awaiting_approval",
      diff,
      summary,
      approvalId,
    })
    emit({
      type: "tool_approval_required",
      callId: toolCall.id,
      approvalId,
      name,
      args: typedArgs,
      diff,
      summary,
    })

    const decision = await waitForApproval(approvalId, runId, toolSignal)
    emit({ type: "tool_approval_resolved", callId: toolCall.id, approvalId, decision })
    if (decision === "allow-thread") setThreadAutoApproved(threadId)

    if (decision === "deny") {
      const prev = getToolPart(toolCall.id)
      upsertToolPart({
        type: "tool_call",
        callId: toolCall.id,
        name,
        args: typedArgs,
        status: "denied",
        output: "Action denied by user.",
        diff: prev?.diff ?? diff,
        summary,
      })
      emit({
        type: "tool_end",
        callId: toolCall.id,
        status: "denied",
        output: "Action denied by user.",
        diff,
        durationMs: 0,
      })
      return {
        block: true,
        reason:
          "The user denied permission to run this tool. Acknowledge and continue without performing this action.",
      }
    }
    return undefined
  }
}
