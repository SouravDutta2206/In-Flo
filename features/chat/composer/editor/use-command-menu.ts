import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import { useEffect, useMemo } from "react"
import {
  buildSlashCommandItems,
  detectComposerTrigger,
  type ComposerCommandItem,
  type ComposerTrigger,
} from "@/features/chat/composer/editor/composer-command-menu"

interface WorkspaceTreeEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
}

function splitParentPath(relativePath: string): { basename: string; dir: string } {
  const normalized = relativePath.replace(/\\/g, "/")
  const idx = normalized.lastIndexOf("/")
  return idx < 0
    ? { basename: normalized, dir: "" }
    : { basename: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}

interface CommandMenuOptions {
  activeSpace: WorkspaceSpace
  input: string
  setMenuDismissedKey: React.Dispatch<React.SetStateAction<string | null>>
  hasPendingQuestions: boolean
  isCurrentThreadGenerating: boolean
  canSteer: boolean
  willQueue: boolean
  cursorPos: number
  menuDismissedKey: string | null
  workspaceRoot: string | null
  setPathItems: React.Dispatch<React.SetStateAction<ComposerCommandItem[]>>
  setPathLoading: React.Dispatch<React.SetStateAction<boolean>>
  pathItems: ComposerCommandItem[]
  webSearch: boolean
  deepResearch: boolean
  selectedAgentId: string
  activeExternalAgent: ExternalAgentConfig | null
  hasConversationHistory: boolean
  currentThinkingLabel?: string | null
  activeMenuItemId: string | null
}

export function useCommandMenu({
  activeSpace,
  input,
  setMenuDismissedKey,
  hasPendingQuestions,
  isCurrentThreadGenerating,
  canSteer,
  willQueue,
  cursorPos,
  menuDismissedKey,
  workspaceRoot,
  setPathItems,
  setPathLoading,
  pathItems,
  webSearch,
  deepResearch,
  selectedAgentId,
  activeExternalAgent,
  hasConversationHistory,
  currentThinkingLabel,
  activeMenuItemId,
}: CommandMenuOptions) {
  // Detect active @ or / trigger (stays enabled while steering or queueing an active run)
  const trigger: ComposerTrigger | null = useMemo(() => {
    if (hasPendingQuestions || (isCurrentThreadGenerating && !canSteer && !willQueue)) return null
    return detectComposerTrigger(input, cursorPos, activeSpace)
  }, [activeSpace, canSteer, cursorPos, hasPendingQuestions, input, isCurrentThreadGenerating, willQueue])

  const triggerDismissKey = trigger ? `${trigger.kind}:${trigger.rangeStart}:${trigger.query}` : null
  const commandMenuVisible = Boolean(trigger && menuDismissedKey !== triggerDismissKey)

  // Reset dismissed key once trigger disappears
  useEffect(() => {
    if (!trigger && menuDismissedKey !== null) {
      setMenuDismissedKey(null)
    }
  }, [trigger, menuDismissedKey, setMenuDismissedKey])

  // Fetch workspace files for `@` mentions in Code space
  useEffect(() => {
    if (!commandMenuVisible || trigger?.kind !== "path" || !workspaceRoot) {
      setPathItems([])
      setPathLoading(false)
      return
    }

    const controller = new AbortController()
    const search = async () => {
      setPathLoading(true)
      try {
        const params = new URLSearchParams({
          root: workspaceRoot,
          limit: "30",
        })
        if (trigger.query.trim()) {
          params.set("q", trigger.query.trim())
        } else {
          params.set("mode", "index")
        }
        const res = await fetch(`/api/workspace/tree?${params.toString()}`, {
          signal: controller.signal,
        })
        if (!res.ok) {
          setPathItems([])
          return
        }
        const data = (await res.json()) as { entries?: WorkspaceTreeEntry[] }
        const entries = Array.isArray(data.entries) ? data.entries : []
        const mapped: ComposerCommandItem[] = entries.map((entry) => {
          const { basename, dir } = splitParentPath(entry.relativePath)
          return {
            id: `path:${entry.relativePath}`,
            type: "path",
            path: entry.relativePath,
            pathKind: entry.type,
            label: basename,
            description: dir || ".",
          }
        })
        setPathItems(mapped)
      } catch (err) {
        if (!(err instanceof Error && err.name === "AbortError")) {
          setPathItems([])
        }
      } finally {
        if (!controller.signal.aborted) setPathLoading(false)
      }
    }
    const timer = window.setTimeout(() => void search(), 100)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [commandMenuVisible, setPathItems, setPathLoading, trigger?.kind, trigger?.query, workspaceRoot])

  const commandMenuItems = useMemo<ComposerCommandItem[]>(() => {
    if (!commandMenuVisible || !trigger) return []
    if (trigger.kind === "path") return pathItems
    return buildSlashCommandItems({
      space: activeSpace,
      query: trigger.query,
      webSearch,
      deepResearch,
      selectedAgentId,
      activeExternalAgent,
      hasConversationHistory,
      currentThinkingLabel,
    })
  }, [
    activeExternalAgent,
    activeSpace,
    commandMenuVisible,
    currentThinkingLabel,
    deepResearch,
    hasConversationHistory,
    pathItems,
    selectedAgentId,
    trigger,
    webSearch,
  ])

  const resolvedActiveMenuItem = useMemo(() => {
    if (commandMenuItems.length === 0) return null
    return commandMenuItems.find((item) => item.id === activeMenuItemId) ?? commandMenuItems[0]
  }, [activeMenuItemId, commandMenuItems])
  return { trigger, triggerDismissKey, commandMenuVisible, commandMenuItems, resolvedActiveMenuItem }
}
