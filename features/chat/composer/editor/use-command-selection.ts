import type { RightPanelSurface } from "@/features/workspace/panel/right-panel-store"
import type { Thread } from "@/shared/contracts/threads"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import { useCallback } from "react"
import { type ComposerPromptEditorHandle } from "@/features/chat/composer/editor/composer-prompt-editor"
import {
  type ComposerCommandItem,
  type ComposerTrigger,
} from "@/features/chat/composer/editor/composer-command-menu"

interface CommandSelectionOptions {
  activeSpace: WorkspaceSpace
  activeDraftKey: string
  inputRef: React.RefObject<string>
  setCursorPos: React.Dispatch<React.SetStateAction<number>>
  promptEditorRef: React.RefObject<ComposerPromptEditorHandle | null>
  draftsByKeyRef: React.RefObject<Map<string, string>>
  setInput: (value: string) => void
  setStashMenuOpen: React.Dispatch<React.SetStateAction<boolean>>
  trigger: ComposerTrigger | null
  webSearch: boolean
  deepResearch: boolean
  movePromptCursor: (offset: number, focus?: boolean) => void
  setActiveMenuItemId: React.Dispatch<React.SetStateAction<string | null>>
  createNewThread: (opts?: { space?: WorkspaceSpace; projectId?: string | null }) => Promise<Thread | null>
  openSurface: (threadKey: string, surface: RightPanelSurface) => void
  threadKey: string
  setPermissionsOpen: React.Dispatch<React.SetStateAction<boolean>>
  setWebSearch: (value: boolean) => void
  setDeepResearch: (value: boolean) => void
  onBankIndicatorClick: (() => void) | undefined
}

export function useCommandSelection({
  activeSpace,
  activeDraftKey,
  inputRef,
  setCursorPos,
  promptEditorRef,
  draftsByKeyRef,
  setInput,
  setStashMenuOpen,
  trigger,
  webSearch,
  deepResearch,
  movePromptCursor,
  setActiveMenuItemId,
  createNewThread,
  openSurface,
  threadKey,
  setPermissionsOpen,
  setWebSearch,
  setDeepResearch,
  onBankIndicatorClick,
}: CommandSelectionOptions) {
  // Handle selecting an item from @ or / command menu
  const handleSelectCommandItem = useCallback(
    (item: ComposerCommandItem) => {
      if (!trigger) return

      if (item.type === "path") {
        const before = inputRef.current.slice(0, trigger.rangeStart)
        const after = inputRef.current.slice(trigger.rangeEnd)
        const insertion = `@${item.path} `
        const nextValue = `${before}${insertion}${after.replace(/^\s+/, "")}`
        const nextCursor = before.length + insertion.length
        setInput(nextValue)
        movePromptCursor(nextCursor)
        setActiveMenuItemId(null)
        return
      }

      // Slash command execution
      setInput("")
      setCursorPos(0)
      setActiveMenuItemId(null)

      switch (item.command) {
        case "new":
          void createNewThread({ space: activeSpace })
          break
        case "clear":
          draftsByKeyRef.current.set(activeDraftKey, "")
          break
        case "stash":
          setStashMenuOpen((v) => !v)
          break
        case "files":
          openSurface(threadKey, { id: "files", kind: "files" })
          break
        case "diff":
          openSurface(threadKey, { id: "diff", kind: "diff" })
          break
        case "permissions":
          setPermissionsOpen(true)
          break
        case "search":
          setWebSearch(!webSearch)
          break
        case "research":
          setDeepResearch(!deepResearch)
          break
        case "banks":
          onBankIndicatorClick?.()
          break
      }

      requestAnimationFrame(() => promptEditorRef.current?.focus())
    },
    [
      activeDraftKey,
      activeSpace,
      createNewThread,
      deepResearch,
      draftsByKeyRef,
      inputRef,
      movePromptCursor,
      onBankIndicatorClick,
      openSurface,
      promptEditorRef,
      setActiveMenuItemId,
      setCursorPos,
      setDeepResearch,
      setInput,
      setPermissionsOpen,
      setStashMenuOpen,
      setWebSearch,
      threadKey,
      trigger,
      webSearch,
    ]
  )
  return { handleSelectCommandItem }
}
