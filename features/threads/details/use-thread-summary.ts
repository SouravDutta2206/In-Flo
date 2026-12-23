import type { ExtendedSettings } from "@/features/chat/chat-contract"
import type { Thread } from "@/shared/contracts/threads"
import { useEffect, useMemo } from "react"
import { type LiveGitSummary } from "@/features/workspace/git/workspace-git-store"
import type { PlanStep } from "@/shared/contracts/chat/messages"
import type { BranchListState } from "@/features/threads/details/branch-list"

interface ThreadSummaryOptions {
  currentThread: Thread | null
  workspaceRoot: string | null
  branchPickerOpen: boolean
  setBranchQuery: React.Dispatch<React.SetStateAction<string>>
  setLoadingBranches: React.Dispatch<React.SetStateAction<boolean>>
  setBranchList: React.Dispatch<React.SetStateAction<BranchListState | null>>
  setGitSummary: (root: string, summary: LiveGitSummary) => void
  isEphemeral: boolean
  settings: ExtendedSettings
  activeModelContextWindow?: number | null
}

export function useThreadSummary({
  currentThread,
  workspaceRoot,
  branchPickerOpen,
  setBranchQuery,
  setLoadingBranches,
  setBranchList,
  setGitSummary,
  isEphemeral,
  settings,
  activeModelContextWindow,
}: ThreadSummaryOptions) {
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
  }, [branchPickerOpen, workspaceRoot, setGitSummary, setBranchQuery, setLoadingBranches, setBranchList])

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
    let estTokens: number
    if (telemetry?.usedTokens != null) {
      estTokens = telemetry.usedTokens
    } else {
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
      estTokens = Math.round(totalChars / 4)
    }
    const maxTokens =
      telemetry?.maxTokens ??
      (activeModelContextWindow && activeModelContextWindow > 0 ? activeModelContextWindow : null) ??
      (settings.activeProvider === "ollama" ? settings.ollamaNumCtx || 32768 : 128000)
    const pct = Math.min(100, Math.round((estTokens / Math.max(1, maxTokens)) * 100))
    const cacheHitPct =
      telemetry?.cacheHitRatio !== null && telemetry?.cacheHitRatio !== undefined
        ? Math.round(telemetry.cacheHitRatio * 100)
        : null
    const totalSessionTokens = telemetry
      ? telemetry.inputTokens +
        telemetry.outputTokens +
        telemetry.cacheReadTokens +
        telemetry.cacheWriteTokens
      : 0
    return { estTokens, maxTokens, pct, cacheHitPct, totalSessionTokens }
  }, [
    currentThread?.messages,
    currentThread?.usageTelemetry,
    activeModelContextWindow,
    settings.activeProvider,
    settings.ollamaNumCtx,
  ])
  return { usageStats, latestPlanSteps }
}
