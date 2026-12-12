"use client"

import { useState } from "react"
import {
  Check,
  ChevronRight,
  FileCode2,
  FilePenLine,
  FolderOpen,
  Globe,
  Library,
  Loader2,
  Search,
  ShieldAlert,
  Terminal,
  Wrench,
  X,
  AlertCircle,
  GitBranch,
  Code2,
  MessagesSquare,
  ExternalLink,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useChat } from "@/context/chat-context"
import { getThreadPanelKey } from "@/lib/right-panel-store"
import { openWorkspaceFileResolved } from "@/lib/workspace-file-open"
import { cn } from "@/lib/utils"
import type { ApprovalDecision, MessagePart } from "@/types/agent"

type ToolCallPart = Extract<MessagePart, { type: "tool_call" }>

interface ToolCallCardProps {
  part: ToolCallPart
  isStreaming?: boolean
  onApprove?: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}

function getToolMeta(name: string): {
  label: string
  icon: React.ComponentType<{ className?: string }>
} {
  switch (name) {
    case "read_file":
      return { label: "Read", icon: FileCode2 }
    case "write_file":
      return { label: "Write", icon: FilePenLine }
    case "edit_file":
      return { label: "Edit", icon: FilePenLine }
    case "list_dir":
    case "glob_files":
      return { label: "Browse", icon: FolderOpen }
    case "grep_search":
      return { label: "Search", icon: Search }
    case "run_command":
      return { label: "Run", icon: Terminal }
    case "web_search":
      return { label: "Web search", icon: Globe }
    case "web_fetch":
      return { label: "Fetch", icon: Globe }
    case "search_documents":
    case "read_document":
    case "get_document_outline":
    case "list_documents":
    case "save_to_document_bank":
      return { label: "Documents", icon: Library }
    case "html_render":
      return { label: "Render visual", icon: Code2 }
    case "thread_search":
    case "thread_list":
    case "thread_read":
    case "thread_organize":
      return { label: "Threads", icon: MessagesSquare }
    case "git_status":
    case "git_diff":
    case "git_log":
      return { label: name.replace("_", " "), icon: GitBranch }
    default:
      return { label: name, icon: Wrench }
  }
}

function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split(/\r?\n/)
  return (
    <div className="rounded-md border border-border bg-muted/40 overflow-x-auto font-mono text-[11px] leading-5 p-2">
      {lines.map((line, i) => {
        const isAdd = line.startsWith("+") && !line.startsWith("+++")
        const isDel = line.startsWith("-") && !line.startsWith("---")
        const isHunk = line.startsWith("@@")
        return (
          <div
            key={i}
            className={cn(
              "px-1.5 whitespace-pre",
              isAdd && "bg-diff-addition/15 text-diff-addition",
              isDel && "bg-diff-deletion/15 text-diff-deletion",
              isHunk && "text-info bg-info/10",
              !isAdd && !isDel && !isHunk && "text-muted-foreground"
            )}
          >
            {line || " "}
          </div>
        )
      })}
    </div>
  )
}

export function ToolCallCard({ part, isStreaming = false, onApprove }: ToolCallCardProps) {
  const { activeSpace, currentThread, projects, settings } = useChat()
  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)
  const workspaceRoot =
    activeSpace === "code"
      ? currentThread?.workspacePath ||
        projects.find((p) => p.id === currentThread?.projectId)?.rootPath ||
        projects[0]?.rootPath ||
        settings.defaultWorkspace ||
        null
      : null

  const [isOpen, setIsOpen] = useState(part.status === "awaiting_approval")
  const [submitting, setSubmitting] = useState(false)
  const { label, icon: Icon } = getToolMeta(part.name)

  const awaiting = isStreaming && part.status === "awaiting_approval" && Boolean(part.approvalId)
  const isRunning = isStreaming && part.status === "running"
  const filePathArg =
    (part.name === "read_file" || part.name === "edit_file" || part.name === "write_file") &&
    typeof part.args?.path === "string"
      ? part.args.path
      : null

  const handleDecision = async (decision: ApprovalDecision) => {
    if (!part.approvalId || !onApprove || submitting) return
    setSubmitting(true)
    try {
      await onApprove(part.approvalId, decision)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className={cn(
        "my-1.5 rounded-lg border transition-colors overflow-hidden",
        awaiting
          ? "border-primary/50 bg-primary/5"
          : part.status === "error" || part.status === "denied"
            ? "border-destructive/35 bg-destructive/5"
            : "border-border/70 bg-card/40"
      )}
    >
      <Collapsible open={awaiting ? true : isOpen} onOpenChange={setIsOpen}>
        <div className="flex items-center">
          <CollapsibleTrigger className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-accent/50 transition-colors">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <ChevronRight
                className={cn(
                  "h-3 w-3 text-muted-foreground shrink-0 transition-transform duration-150",
                  (awaiting || isOpen) && "rotate-90"
                )}
              />

              {isRunning ? (
                <Loader2 className="h-3.5 w-3.5 text-info animate-spin shrink-0" />
              ) : awaiting ? (
                <ShieldAlert className="h-3.5 w-3.5 text-warning shrink-0" />
              ) : part.status === "done" ? (
                <Check className="h-3.5 w-3.5 text-success shrink-0" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 text-destructive shrink-0" />
              )}

              <Icon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span className="text-xs font-medium text-foreground shrink-0">{label}</span>

              {part.summary && (
                <span className="text-2xs font-mono text-muted-foreground truncate">
                  {part.summary}
                </span>
              )}
            </div>

            {part.durationMs !== undefined && part.status !== "running" && (
              <span className="text-3xs font-mono text-muted-foreground/80 shrink-0">
                {part.durationMs < 1000
                  ? `${part.durationMs}ms`
                  : `${(part.durationMs / 1000).toFixed(1)}s`}
              </span>
            )}
          </CollapsibleTrigger>

          {filePathArg && activeSpace === "code" && (
            <button
              type="button"
              onClick={() =>
                void openWorkspaceFileResolved({
                  threadKey,
                  workspaceRoot,
                  rawPath: filePathArg,
                })
              }
              title={`Open ${filePathArg} in tab`}
              className="px-2 py-1.5 text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors shrink-0 border-l border-border/50"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          )}
        </div>

        <CollapsibleContent>
          <div className="px-2.5 pb-2.5 pt-2 space-y-2 border-t border-border/60 bg-background/40">
            {part.name === "run_command" && typeof part.args.command === "string" ? (
              <div className="rounded-md bg-muted/50 border border-border px-2.5 py-1.5 font-mono text-[11px] text-foreground overflow-x-auto">
                $ {part.args.command}
              </div>
            ) : (
              Object.keys(part.args || {}).length > 0 &&
              !part.diff && (
                <pre className="rounded-md bg-muted/40 border border-border p-2 font-mono text-[11px] text-muted-foreground overflow-x-auto max-h-36">
                  {JSON.stringify(part.args, null, 2)}
                </pre>
              )
            )}

            {part.diff && <DiffBlock diff={part.diff} />}

            {part.output && (
              <pre className="rounded-md bg-muted/40 border border-border p-2 font-mono text-[11px] text-foreground/85 overflow-x-auto max-h-56 whitespace-pre-wrap break-words">
                {part.output}
              </pre>
            )}

            {awaiting && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60">
                <span className="text-xs text-foreground/90">
                  Approve this {part.name === "run_command" ? "command" : "file change"}?
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={submitting}
                    onClick={() => handleDecision("deny")}
                    className="h-7 px-2.5 text-xs rounded-md text-destructive hover:text-destructive hover:bg-destructive/10"
                  >
                    <X className="h-3.5 w-3.5 mr-1" />
                    Deny
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={submitting}
                    onClick={() => handleDecision("allow-thread")}
                    className="h-7 px-2.5 text-xs rounded-md"
                  >
                    Allow for Thread
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={submitting}
                    onClick={() => handleDecision("allow")}
                    className="h-7 px-2.5 text-xs rounded-md"
                  >
                    <Check className="h-3.5 w-3.5 mr-1" />
                    Allow Once
                  </Button>
                </div>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
