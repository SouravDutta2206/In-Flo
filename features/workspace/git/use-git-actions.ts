import { useMemo } from "react"
import { Check, GitCommitHorizontal, CloudUpload, CloudDownload, Download } from "lucide-react"
import { toast } from "sonner"
import { type LiveGitSummary } from "@/features/workspace/git/workspace-git-store"
import type { BranchListState } from "@/features/threads/details/branch-list"

interface GitActionsOptions {
  workspaceRoot: string | null
  setGitSummary: (root: string, summary: LiveGitSummary) => void
  setGitBusy: React.Dispatch<React.SetStateAction<boolean>>
  setCommitMessage: React.Dispatch<React.SetStateAction<string>>
  setCommitDialogOpen: React.Dispatch<React.SetStateAction<boolean>>
  setBranchPickerOpen: React.Dispatch<React.SetStateAction<boolean>>
  bumpRefreshTick: () => void
  loadProjects: () => Promise<void>
  git: LiveGitSummary | null
  setCommitMode: React.Dispatch<React.SetStateAction<"commit" | "commit-push">>
  branchQuery: string
  branchList: BranchListState | null
}

export function useGitActions({
  workspaceRoot,
  setGitSummary,
  setGitBusy,
  setCommitMessage,
  setCommitDialogOpen,
  setBranchPickerOpen,
  bumpRefreshTick,
  loadProjects,
  git,
  setCommitMode,
  branchQuery,
  branchList,
}: GitActionsOptions) {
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
      const data = await res.json().catch(() => ({}))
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
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Git action failed")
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
  return { runGitAction, quickGitAction, canCreateNewBranch, filteredLocalBranches, filteredRemoteBranches }
}
