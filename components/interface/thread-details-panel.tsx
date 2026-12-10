"use client"

import { useState, useEffect, useMemo } from "react"
import {
  Folder,
  Copy,
  Check,
  GitBranch,
  GitCommitHorizontal,
  RefreshCw,
  CloudUpload,
  CloudDownload,
  Archive,
  ArchiveRestore,
  PlusSquare,
  FileDiff,
  Circle,
  CircleDot,
  Loader2,
  XCircle,
  Gauge,
  ChevronDown,
  Server,
  SquareMenu,
  Search,
  Plus,
  Download,
  MessageSquareDashed,
} from "lucide-react"
import { toast } from "sonner"
import { useActiveWorkspace } from "@/hooks/use-active-workspace"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { useChat } from "@/context/chat-context"
import { getThreadPanelKey, useRightPanelStore } from "@/lib/right-panel-store"
import {
  useThreadDetailsStore,
  type ThreadDetailsPresentation,
} from "@/lib/thread-details-store"
import {
  useLiveWorkspaceGit,
  useWorkspaceGitStore,
  type LiveGitSummary,
} from "@/lib/workspace-git-store"
import { OpenInPicker, openPathInEditor } from "@/components/interface/open-in-picker"
import { cn } from "@/lib/utils"
import type { PlanStep } from "@/types/agent"

interface BranchListState {
  current: string | null
  local: string[]
  remote: string[]
}

const INLINE_MIN_VIEWPORT_WIDTH = 1160

/** Shared hook determining whether Details floats inline on the canvas or anchors as a popover. */
export function useThreadDetailsPresentation(): {
  mode: ThreadDetailsPresentation
  isOpen: boolean
  inlineVisible: boolean
  enabled: boolean
} {
  const { activeSpace, currentThread } = useChat()
  const isEphemeral = Boolean(currentThread?.ephemeral)
  const enabled = activeSpace === "code" || isEphemeral
  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)
  const rightPanelOpen = useRightPanelStore((s) => {
    const p = s.byThread[threadKey]
    return Boolean(p && p.open && p.surfaces.length > 0)
  })
  const inlineOpen = useThreadDetailsStore((s) => s.inlineOpen)
  const popoverOpen = useThreadDetailsStore((s) => s.popoverOpen)
  const setPopoverOpen = useThreadDetailsStore((s) => s.setPopoverOpen)

  const [wideViewport, setWideViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= INLINE_MIN_VIEWPORT_WIDTH : true
  )

  useEffect(() => {
    const onResize = () => {
      setWideViewport(window.innerWidth >= INLINE_MIN_VIEWPORT_WIDTH)
    }
    onResize()
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])

  // Mirrors T3 Code: inline when right panel is closed & canvas has room; popover when a side tab opens
  const mode: ThreadDetailsPresentation = !rightPanelOpen && wideViewport ? "inline" : "popover"

  useEffect(() => {
    if (mode === "inline" && popoverOpen) {
      setPopoverOpen(false)
    }
  }, [mode, popoverOpen, setPopoverOpen])

  const isOpen = mode === "inline" ? inlineOpen : popoverOpen
  const inlineVisible = enabled && mode === "inline" && inlineOpen

  return { mode, isOpen, inlineVisible, enabled }
}

interface ThreadDetailsCardContentProps {
  onClosePopover?: () => void
}

export function ThreadDetailsCardContent({ onClosePopover }: ThreadDetailsCardContentProps) {
  const { activeSpace, currentThread, projects, settings, loadProjects } = useChat()
  const isEphemeral = Boolean(currentThread?.ephemeral)
  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const bumpRefreshTick = useRightPanelStore((s) => s.bumpRefreshTick)
  const setGitSummary = useWorkspaceGitStore((s) => s.setSummary)

  const [copiedPath, setCopiedPath] = useState(false)
  const [gitBusy, setGitBusy] = useState(false)
  const [tasksExpanded, setTasksExpanded] = useState(false)

  // Branch picker popover state
  const [branchPickerOpen, setBranchPickerOpen] = useState(false)
  const [branchQuery, setBranchQuery] = useState("")
  const [branchList, setBranchList] = useState<BranchListState | null>(null)
  const [loadingBranches, setLoadingBranches] = useState(false)

  // Commit dialog state
  const [commitDialogOpen, setCommitDialogOpen] = useState(false)
  const [commitMode, setCommitMode] = useState<"commit" | "commit-push">("commit")
  const [commitMessage, setCommitMessage] = useState("")

  const { activeProject, workspaceRoot, projectName } = useActiveWorkspace({
    includeOutsideCodeSpace: true,
  })

  const { git } = useLiveWorkspaceGit(workspaceRoot)

  // Fetch branch list whenever branch picker opens
  useEffect(() => {
    if (!branchPickerOpen || !workspaceRoot) return
    setBranchQuery("")
    setLoadingBranches(true)
    void fetch(`/api/workspace/git?root=${encodeURIComponent(workspaceRoot)}&branches=1`, {
      cache: "no-store",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.branches) {
          setBranchList(d.branches as BranchListState)
        }
        if (d && typeof d.isGitRepo === "boolean") {
          setGitSummary(workspaceRoot, d as LiveGitSummary)
        }
      })
      .finally(() => setLoadingBranches(false))
  }, [branchPickerOpen, workspaceRoot, setGitSummary])

  const latestPlanSteps = useMemo<PlanStep[]>(() => {
    if (isEphemeral) return []
    const msgs = currentThread?.messages || []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const parts = msgs[i].parts || []
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        if (part.type === "plan" && part.steps.length > 0) {
          return part.steps
        }
      }
    }
    return []
  }, [isEphemeral, currentThread?.messages])

  const usageStats = useMemo(() => {
    const telemetry = currentThread?.usageTelemetry
    const msgs = currentThread?.messages || []
    let totalChars = 0
    for (const m of msgs) {
      totalChars += (m.content || "").length
      for (const p of m.parts || []) {
        if (p.type === "tool_call" && p.output) {
          totalChars += Math.min(p.output.length, 4000)
        } else if (p.type === "thinking" && p.text) {
          totalChars += Math.min(p.text.length, 2000)
        }
      }
    }
    const estTokens = telemetry?.usedTokens ?? Math.round(totalChars / 4)
    const maxTokens =
      telemetry?.maxTokens ??
      (settings.activeProvider === "ollama"
        ? settings.ollamaNumCtx || 32768
        : 128000)
    const pct = Math.min(100, Math.round((estTokens / Math.max(1, maxTokens)) * 100))
    const cacheHitPct =
      telemetry?.cacheHitRatio !== null && telemetry?.cacheHitRatio !== undefined
        ? Math.round(telemetry.cacheHitRatio * 100)
        : null
    const totalSessionTokens = telemetry
      ? telemetry.inputTokens + telemetry.outputTokens + telemetry.cacheReadTokens
      : 0
    return { estTokens, maxTokens, pct, cacheHitPct, totalSessionTokens }
  }, [
    currentThread?.messages,
    currentThread?.usageTelemetry,
    settings.activeProvider,
    settings.ollamaNumCtx,
  ])

  const handleCopyPath = async () => {
    if (!workspaceRoot) return
    await navigator.clipboard.writeText(workspaceRoot)
    setCopiedPath(true)
    toast.success("Copied workspace path")
    setTimeout(() => setCopiedPath(false), 1400)
  }

  const handleRevealWorkspace = () => {
    if (isEphemeral) {
      void openPathInEditor({
        editor: "explorer",
        scratch: true,
        remember: false,
      })
      return
    }
    if (!workspaceRoot) return
    void openPathInEditor({
      root: workspaceRoot,
      editor: "explorer",
      remember: false,
    })
  }

  const runGitAction = async (
    action:
      | "stage-all"
      | "commit"
      | "commit-push"
      | "push"
      | "pull"
      | "fetch"
      | "stash"
      | "stash-pop"
      | "checkout"
      | "create-branch"
      | "refresh",
    extra?: { message?: string; branch?: string }
  ) => {
    if (!workspaceRoot) return
    setGitBusy(true)
    try {
      const res = await fetch("/api/workspace/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root: workspaceRoot, action, ...extra }),
      })
      const data = await res.json()
      if (typeof data.isGitRepo === "boolean") {
        setGitSummary(workspaceRoot, data as LiveGitSummary)
      }
      if (!res.ok) {
        toast.error(data.error || "Git action failed")
        return
      }
      if (data.message) toast.success(data.message)
      if (action === "commit" || action === "commit-push") {
        setCommitMessage("")
        setCommitDialogOpen(false)
      }
      if (action === "checkout" || action === "create-branch") {
        setBranchPickerOpen(false)
      }
      bumpRefreshTick()
      void loadProjects()
    } finally {
      setGitBusy(false)
    }
  }

  const quickGitAction = useMemo(() => {
    if (!git?.isGitRepo) return null
    if (git.dirty) {
      if (git.hasRemote) {
        return {
          label: "Commit & push",
          icon: CloudUpload,
          onClick: () => {
            setCommitMode("commit-push")
            setCommitDialogOpen(true)
          },
        }
      }
      return {
        label: "Commit",
        icon: GitCommitHorizontal,
        onClick: () => {
          setCommitMode("commit")
          setCommitDialogOpen(true)
        },
      }
    }
    if (git.behind > 0 && git.hasRemote) {
      return {
        label: `Pull (↓${git.behind})`,
        icon: CloudDownload,
        onClick: () => void runGitAction("pull"),
      }
    }
    if (git.ahead > 0 && git.hasRemote) {
      return {
        label: `Push (↑${git.ahead})`,
        icon: CloudUpload,
        onClick: () => void runGitAction("push"),
      }
    }
    if (git.hasRemote) {
      return {
        label: "Fetch",
        icon: Download,
        onClick: () => void runGitAction("fetch"),
      }
    }
    return {
      label: "Up to date",
      icon: Check,
      disabled: true,
      onClick: () => {},
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [git])

  const filteredLocalBranches = useMemo(() => {
    const q = branchQuery.trim().toLowerCase()
    const list = branchList?.local || []
    if (!q) return list
    return list.filter((b) => b.toLowerCase().includes(q))
  }, [branchList?.local, branchQuery])

  const filteredRemoteBranches = useMemo(() => {
    const q = branchQuery.trim().toLowerCase()
    const list = branchList?.remote || []
    if (!q) return list.slice(0, 15)
    return list.filter((b) => b.toLowerCase().includes(q)).slice(0, 15)
  }, [branchList?.remote, branchQuery])

  const canCreateNewBranch = useMemo(() => {
    const q = branchQuery.trim()
    if (!q) return false
    const all = new Set([...(branchList?.local || []), ...(branchList?.remote || [])])
    return !all.has(q)
  }, [branchList?.local, branchList?.remote, branchQuery])

  const rowClass =
    "w-full flex items-center justify-between gap-2.5 h-8 px-2.5 rounded-lg text-[13px] transition-colors hover:bg-accent/70 text-foreground"

  // No project (ephemeral) mode: "No project" + Open In (scratch dir / empty IDE) + Context meter (no git/changes)
  if (isEphemeral) {
    return (
      <div className="divide-y divide-border/70">
        <div className="p-1.5 space-y-0.5">
          <div className="flex items-center justify-between gap-1 h-8 px-2.5 rounded-lg">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <MessageSquareDashed className="h-4 w-4 text-muted-foreground shrink-0" />
              <span className="text-[13px] text-muted-foreground truncate">No project</span>
            </div>
            <button
              type="button"
              onClick={handleRevealWorkspace}
              title="Open scratch directory in File Explorer"
              className="p-1 rounded text-muted-foreground hover:text-foreground transition-colors"
            >
              <Folder className="h-4 w-4" />
            </button>
          </div>

          <OpenInPicker
            workspaceRoot={null}
            scratch={true}
            isFile={false}
            variant="panel"
          />
        </div>

        <div className="p-1.5 space-y-0.5">
          <div
            title={`~${usageStats.estTokens.toLocaleString()} / ${usageStats.maxTokens.toLocaleString()} tokens${
              usageStats.totalSessionTokens > 0
                ? ` · ${usageStats.totalSessionTokens.toLocaleString()} total session tokens`
                : ""
            }`}
            className="flex items-center justify-between gap-2.5 h-8 px-2.5 rounded-lg text-[13px]"
          >
            <span className="flex items-center gap-2 text-muted-foreground min-w-0">
              <Gauge className="h-4 w-4 shrink-0" />
              <span className="text-xs font-medium text-foreground/90">Context</span>
              {usageStats.cacheHitPct !== null && (
                <span
                  title="Prompt cache hit rate across this thread"
                  className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                >
                  {usageStats.cacheHitPct}% cache
                </span>
              )}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <div className="w-16 h-1.5 rounded-full bg-muted overflow-hidden">
                <div
                  className={cn(
                    "h-full rounded-full transition-all",
                    usageStats.pct > 80
                      ? "bg-destructive"
                      : usageStats.pct > 55
                        ? "bg-warning"
                        : "bg-primary"
                  )}
                  style={{ width: `${Math.max(3, usageStats.pct)}%` }}
                />
              </div>
              <span className="text-2xs font-mono text-muted-foreground w-7 text-right">
                {usageStats.pct}%
              </span>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const QuickIcon = quickGitAction?.icon || CloudUpload

  return (
    <>
      <div className="divide-y divide-border/70">
        {/* Top group: Workspace + Open In */}
        <div className="p-1.5 space-y-0.5">
          <div className="flex items-center justify-between gap-1 h-8 px-2.5 rounded-lg hover:bg-accent/60 transition-colors">
            <button
              type="button"
              onClick={() => void handleCopyPath()}
              title={workspaceRoot ? `Copy path: ${workspaceRoot}` : "No workspace"}
              className="flex items-center gap-2.5 min-w-0 flex-1 text-left"
            >
              <Server className="h-4 w-4 text-muted-foreground shrink-0" />
              <span className="text-[13px] text-muted-foreground truncate">
                {projectName}
              </span>
            </button>
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleCopyPath()}
                title="Copy workspace path"
                className="p-1 rounded text-muted-foreground hover:text-foreground"
              >
                {copiedPath ? (
                  <Check className="h-3.5 w-3.5 text-success" />
                ) : (
                  <Copy className="h-3.5 w-3.5 opacity-60 hover:opacity-100" />
                )}
              </button>
              <button
                type="button"
                onClick={handleRevealWorkspace}
                title="Open in File Explorer"
                className="p-1 rounded text-muted-foreground hover:text-foreground"
              >
                <Folder className="h-4 w-4" />
              </button>
            </div>
          </div>

          <OpenInPicker
            workspaceRoot={workspaceRoot}
            isFile={false}
            variant="panel"
          />
        </div>

        {/* Middle group: Git Branch & Actions + Changes */}
        <div className="p-1.5 space-y-0.5">
          {!git?.isGitRepo ? (
            <div className="flex items-center gap-2.5 h-8 px-2.5 text-xs text-muted-foreground">
              <GitBranch className="h-4 w-4 shrink-0 opacity-60" />
              <span>Not a Git repo</span>
            </div>
          ) : (
            <div className="space-y-0.5">
              {/* Branch Switcher & Creator Popover */}
              <Popover open={branchPickerOpen} onOpenChange={setBranchPickerOpen}>
                <PopoverTrigger asChild>
                  <button type="button" className={rowClass}>
                    <span className="flex items-center gap-2.5 min-w-0">
                      <GitBranch className="h-4 w-4 text-muted-foreground shrink-0" />
                      <span className="font-medium truncate">{git.branch}</span>
                      {(git.ahead > 0 || git.behind > 0) && (
                        <span className="text-3xs font-mono text-muted-foreground shrink-0">
                          {git.ahead > 0 ? `↑${git.ahead}` : ""}
                          {git.behind > 0 ? ` ↓${git.behind}` : ""}
                        </span>
                      )}
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  sideOffset={6}
                  className="w-64 p-0 bg-popover border-border rounded-xl shadow-2xl overflow-hidden"
                >
                  <div className="flex items-center gap-1.5 px-2.5 h-9 border-b border-border/70">
                    <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <input
                      autoFocus
                      value={branchQuery}
                      onChange={(e) => setBranchQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && canCreateNewBranch) {
                          e.preventDefault()
                          void runGitAction("create-branch", { branch: branchQuery.trim() })
                        }
                      }}
                      placeholder="Switch or create branch..."
                      className="flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
                    />
                  </div>

                  <div className="max-h-56 overflow-y-auto p-1">
                    {canCreateNewBranch && (
                      <button
                        type="button"
                        disabled={gitBusy}
                        onClick={() =>
                          void runGitAction("create-branch", { branch: branchQuery.trim() })
                        }
                        className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-primary hover:bg-primary/10 transition-colors text-left"
                      >
                        <Plus className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">
                          Create branch <span className="font-mono">{branchQuery.trim()}</span>
                        </span>
                      </button>
                    )}

                    {loadingBranches && !branchList ? (
                      <div className="flex items-center justify-center py-6">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                      </div>
                    ) : (
                      <>
                        {filteredLocalBranches.length > 0 && (
                          <>
                            <div className="px-2 pt-1.5 pb-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                              Local
                            </div>
                            {filteredLocalBranches.map((b) => {
                              const isCurrent = b === git.branch
                              return (
                                <button
                                  key={b}
                                  type="button"
                                  disabled={gitBusy || isCurrent}
                                  onClick={() => void runGitAction("checkout", { branch: b })}
                                  className={cn(
                                    "w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-xs text-left transition-colors",
                                    isCurrent
                                      ? "bg-accent/70 text-foreground font-medium"
                                      : "text-foreground/85 hover:bg-accent/50"
                                  )}
                                >
                                  <span className="truncate font-mono">{b}</span>
                                  {isCurrent && <Check className="h-3 w-3 text-primary shrink-0" />}
                                </button>
                              )
                            })}
                          </>
                        )}

                        {filteredRemoteBranches.length > 0 && (
                          <>
                            <div className="px-2 pt-2 pb-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                              Remote
                            </div>
                            {filteredRemoteBranches.map((b) => (
                              <button
                                key={b}
                                type="button"
                                disabled={gitBusy}
                                onClick={() => void runGitAction("checkout", { branch: b })}
                                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors text-left"
                              >
                                <span className="truncate font-mono">{b}</span>
                              </button>
                            ))}
                          </>
                        )}

                        {filteredLocalBranches.length === 0 &&
                          filteredRemoteBranches.length === 0 &&
                          !canCreateNewBranch && (
                            <div className="py-5 text-center text-xs text-muted-foreground">
                              No branches found
                            </div>
                          )}
                      </>
                    )}
                  </div>
                </PopoverContent>
              </Popover>

              {/* Split Git Actions row */}
              <div className="flex items-center h-8 rounded-lg hover:bg-accent/60 transition-colors">
                <button
                  type="button"
                  disabled={gitBusy || quickGitAction?.disabled}
                  onClick={() => quickGitAction?.onClick()}
                  className="flex items-center gap-2.5 min-w-0 flex-1 h-full pl-2.5 pr-1 text-left disabled:opacity-50"
                >
                  {gitBusy ? (
                    <Loader2 className="h-4 w-4 text-muted-foreground animate-spin shrink-0" />
                  ) : (
                    <QuickIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                  )}
                  <span className="text-[13px] font-medium text-foreground truncate">
                    {quickGitAction?.label || "Commit"}
                  </span>
                </button>

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="More Git actions"
                      disabled={gitBusy}
                      className="h-full px-2 text-muted-foreground hover:text-foreground inline-flex items-center disabled:opacity-40"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-48 bg-popover border-border">
                    <DropdownMenuItem
                      disabled={!git.dirty}
                      onClick={() => {
                        setCommitMode("commit")
                        setCommitDialogOpen(true)
                      }}
                      className="text-xs gap-2 cursor-pointer"
                    >
                      <GitCommitHorizontal className="h-3.5 w-3.5" />
                      Commit...
                    </DropdownMenuItem>
                    {git.hasRemote && (
                      <DropdownMenuItem
                        disabled={!git.dirty}
                        onClick={() => {
                          setCommitMode("commit-push")
                          setCommitDialogOpen(true)
                        }}
                        className="text-xs gap-2 cursor-pointer"
                      >
                        <CloudUpload className="h-3.5 w-3.5" />
                        Commit & push...
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      disabled={!git.dirty}
                      onClick={() => void runGitAction("stage-all")}
                      className="text-xs gap-2 cursor-pointer"
                    >
                      <PlusSquare className="h-3.5 w-3.5" />
                      Stage all changes
                    </DropdownMenuItem>

                    {git.hasRemote && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          disabled={git.ahead === 0 && Boolean(git.upstream)}
                          onClick={() => void runGitAction("push")}
                          className="text-xs gap-2 cursor-pointer"
                        >
                          <CloudUpload className="h-3.5 w-3.5" />
                          Push{git.ahead > 0 ? ` (↑${git.ahead})` : ""}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => void runGitAction("pull")}
                          className="text-xs gap-2 cursor-pointer"
                        >
                          <CloudDownload className="h-3.5 w-3.5" />
                          Pull{git.behind > 0 ? ` (↓${git.behind})` : ""}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => void runGitAction("fetch")}
                          className="text-xs gap-2 cursor-pointer"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Fetch
                        </DropdownMenuItem>
                      </>
                    )}

                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={!git.dirty}
                      onClick={() => void runGitAction("stash")}
                      className="text-xs gap-2 cursor-pointer"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      Stash changes
                    </DropdownMenuItem>
                    {git.stashCount > 0 && (
                      <DropdownMenuItem
                        onClick={() => void runGitAction("stash-pop")}
                        className="text-xs gap-2 cursor-pointer"
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        Pop stash ({git.stashCount})
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      onClick={() => void runGitAction("refresh")}
                      className="text-xs gap-2 cursor-pointer"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Refresh status
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          )}

          {/* Changes row */}
          <button
            type="button"
            onClick={() => {
              openSurface(threadKey, { id: "diff", kind: "diff" })
              onClosePopover?.()
            }}
            className={rowClass}
          >
            <span className="flex items-center gap-2 min-w-0">
              <FileDiff className="h-4 w-4 text-muted-foreground shrink-0" />
              <span className="font-medium shrink-0">Changes</span>
              <span className="text-xs text-muted-foreground truncate">
                {git?.changedFiles
                  ? `${git.changedFiles} ${git.changedFiles === 1 ? "file" : "files"}`
                  : "Clean"}
              </span>
            </span>
            {git && (git.added > 0 || git.removed > 0) && (
              <span className="text-xs font-mono shrink-0 flex items-center gap-1.5 tabular-nums">
                {git.added > 0 && (
                  <span className="text-diff-addition">+{git.added.toLocaleString()}</span>
                )}
                {git.removed > 0 && (
                  <span className="text-diff-deletion">-{git.removed.toLocaleString()}</span>
                )}
              </span>
            )}
          </button>
        </div>

        {/* Tasks section — mirrors T3 Code's ThreadDetailsTasks (shows current step even when collapsed) */}
        {latestPlanSteps.length > 0 && (() => {
          const done = latestPlanSteps.filter((s) => s.status === "done").length
          const current =
            latestPlanSteps.find((s) => s.status === "in_progress") ??
            latestPlanSteps.find((s) => s.status === "pending")
          const visibleSteps = tasksExpanded
            ? latestPlanSteps
            : current
              ? [current]
              : []

          return (
            <section
              aria-labelledby="thread-details-tasks-heading"
              className="px-2 pt-2 pb-2.5"
            >
              <div className="mb-1 flex min-h-7 min-w-0 items-center justify-between gap-2 px-2">
                <h3
                  id="thread-details-tasks-heading"
                  className="min-w-0 truncate text-2xs font-medium text-muted-foreground select-none"
                >
                  Tasks
                </h3>
                <button
                  type="button"
                  aria-expanded={tasksExpanded}
                  aria-label={
                    tasksExpanded
                      ? `Collapse tasks, ${done} of ${latestPlanSteps.length} completed`
                      : `Expand tasks, ${done} of ${latestPlanSteps.length} completed`
                  }
                  onClick={() => setTasksExpanded((v) => !v)}
                  className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-2xs font-medium tabular-nums text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
                >
                  <span
                    className={cn(
                      done === latestPlanSteps.length
                        ? "text-success-foreground"
                        : "text-muted-foreground"
                    )}
                  >
                    {done}/{latestPlanSteps.length}
                  </span>
                  <ChevronDown
                    aria-hidden="true"
                    className={cn(
                      "h-3 w-3 shrink-0 transition-transform",
                      !tasksExpanded && "-rotate-90"
                    )}
                  />
                </button>
              </div>
              <ul
                data-thread-details-task-list=""
                className="flex max-h-48 flex-col overflow-y-auto text-xs"
              >
                {!tasksExpanded && !current ? (
                  <li className="px-2 py-1 text-muted-foreground/60">All done</li>
                ) : null}
                {visibleSteps.map((step) => (
                  <li key={step.id} className="flex min-w-0 items-start gap-2 px-2 py-1">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "flex h-4 shrink-0 items-center [&>svg]:h-3.5 [&>svg]:w-3.5",
                        step.status === "done"
                          ? "text-success"
                          : step.status === "in_progress"
                            ? "text-primary"
                            : step.status === "failed"
                              ? "text-destructive"
                              : "text-muted-foreground/40"
                      )}
                    >
                      {step.status === "done" ? (
                        <Check />
                      ) : step.status === "in_progress" ? (
                        <CircleDot />
                      ) : step.status === "failed" ? (
                        <XCircle />
                      ) : (
                        <Circle />
                      )}
                    </span>
                    <span
                      className={cn(
                        "min-w-0 flex-1 break-words",
                        step.status === "done"
                          ? "text-muted-foreground/60"
                          : step.status === "in_progress"
                            ? "text-foreground/90"
                            : step.status === "failed"
                              ? "text-destructive"
                              : "text-muted-foreground"
                      )}
                    >
                      {step.title}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )
        })()}

        {/* Bottom group: Context */}
        <div className="p-1.5 space-y-0.5">

          <div
            title={`~${usageStats.estTokens.toLocaleString()} / ${usageStats.maxTokens.toLocaleString()} tokens${
              usageStats.totalSessionTokens > 0
                ? ` · ${usageStats.totalSessionTokens.toLocaleString()} total session tokens`
                : ""
            }`}
            className="flex items-center justify-between gap-2.5 h-8 px-2.5 rounded-lg text-[13px]"
          >
            <span className="flex items-center gap-2 text-muted-foreground min-w-0">
              <Gauge className="h-4 w-4 shrink-0" />
              <span className="text-xs font-medium text-foreground/90">Context</span>
              {usageStats.cacheHitPct !== null && (
                <span
                  title="Prompt cache hit rate across this thread"
                  className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-600 dark:text-emerald-400"
                >
                  {usageStats.cacheHitPct}% cache
                </span>
              )}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <div className="w-16 h-1.5 rounded-full bg-muted overflow-hidden">
                <div
                  className={cn(
                    "h-full rounded-full transition-all",
                    usageStats.pct > 80
                      ? "bg-destructive"
                      : usageStats.pct > 55
                        ? "bg-warning"
                        : "bg-primary"
                  )}
                  style={{ width: `${Math.max(3, usageStats.pct)}%` }}
                />
              </div>
              <span className="text-2xs font-mono text-muted-foreground w-7 text-right">
                {usageStats.pct}%
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Commit / Commit & Push Dialog */}
      <Dialog open={commitDialogOpen} onOpenChange={setCommitDialogOpen}>
        <DialogContent className="max-w-md bg-popover border-border rounded-xl">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold">
              {commitMode === "commit-push" ? "Commit & Push Changes" : "Commit Changes"}
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {git?.branch && (
                <span>
                  Branch <span className="font-mono text-foreground">{git.branch}</span>
                </span>
              )}
              {git && (
                <span>
                  {" · "}
                  {git.changedFiles} {git.changedFiles === 1 ? "file" : "files"} (
                  <span className="font-mono text-diff-addition">+{git.added.toLocaleString()}</span>{" "}
                  <span className="font-mono text-diff-deletion">-{git.removed.toLocaleString()}</span>)
                </span>
              )}
            </DialogDescription>
          </DialogHeader>

          <Textarea
            autoFocus
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && commitMessage.trim()) {
                e.preventDefault()
                void runGitAction(commitMode, { message: commitMessage })
              }
            }}
            placeholder="Write a concise commit message... (Ctrl+Enter to submit)"
            className="min-h-[88px] text-xs bg-background border-border resize-none"
          />

          <DialogFooter className="gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setCommitDialogOpen(false)}
              className="h-8 text-xs"
            >
              Cancel
            </Button>
            {commitMode === "commit-push" ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={gitBusy || !commitMessage.trim()}
                  onClick={() => void runGitAction("commit", { message: commitMessage })}
                  className="h-8 text-xs"
                >
                  Commit Only
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={gitBusy || !commitMessage.trim()}
                  onClick={() => void runGitAction("commit-push", { message: commitMessage })}
                  className="h-8 text-xs gap-1.5"
                >
                  {gitBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Commit & Push
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={gitBusy || !commitMessage.trim()}
                onClick={() => void runGitAction("commit", { message: commitMessage })}
                className="h-8 text-xs gap-1.5"
              >
                {gitBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Commit
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/**
 * Top-bar toggle button matching T3 Code's PanelLayoutControls.tsx (SquareMenu icon).
 */
export function ThreadDetailsToggle() {
  const { mode, isOpen, enabled } = useThreadDetailsPresentation()
  const toggleForMode = useThreadDetailsStore((s) => s.toggleForMode)
  const setPopoverOpen = useThreadDetailsStore((s) => s.setPopoverOpen)

  if (!enabled) return null

  if (mode === "inline") {
    return (
      <Button
        variant="ghost"
        size="icon"
        aria-pressed={isOpen}
        aria-label="Toggle thread details"
        title={isOpen ? "Hide thread details" : "Show thread details"}
        onClick={() => toggleForMode("inline")}
        className={cn(
          "h-7 w-7 rounded-md transition-colors",
          isOpen
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:text-foreground"
        )}
      >
        <SquareMenu className="h-4 w-4" />
      </Button>
    )
  }

  return (
    <Popover open={isOpen} onOpenChange={setPopoverOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-pressed={isOpen}
          aria-label="Toggle thread details"
          title="Toggle thread details"
          className={cn(
            "h-7 w-7 rounded-md transition-colors",
            isOpen
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <SquareMenu className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        className="w-[272px] p-0 bg-card/95 backdrop-blur-md border-border rounded-2xl shadow-2xl overflow-hidden"
      >
        <ThreadDetailsCardContent onClosePopover={() => setPopoverOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/**
 * Persistent floating card in the top-right corner of the canvas.
 */
export function FloatingThreadDetailsCard() {
  const { inlineVisible } = useThreadDetailsPresentation()

  if (!inlineVisible) return null

  return (
    <aside
      aria-label="Thread details"
      data-thread-details-panel="inline"
      className="absolute top-3 right-3 z-20 w-[272px] max-h-[calc(100%-24px)] overflow-y-auto rounded-2xl border border-border bg-card/90 backdrop-blur-md shadow-2xl"
    >
      <ThreadDetailsCardContent />
    </aside>
  )
}
