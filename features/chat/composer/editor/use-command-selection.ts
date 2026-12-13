import type { RightPanelSurface } from "@/features/workspace/panel/right-panel-store"
import type { Thread } from "@/shared/contracts/threads"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import { useCallback } from "react"
import { type ComposerPromptEditorHandle } from "@/features/chat/composer/editor/composer-prompt-editor"
import {
  type ComposerCommandItem,
  type ComposerSlashCommandId,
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
  setModelSelectorOpen: React.Dispatch<React.SetStateAction<boolean>>
  setModelSelectorInitialQuery: React.Dispatch<React.SetStateAction<string>>
  setHelpDialogOpen: React.Dispatch<React.SetStateAction<boolean>>
  setWebSearch: (value: boolean) => void
  setDeepResearch: (value: boolean) => void
  onBankIndicatorClick: (() => void) | undefined
  onExecuteClear: () => void
  onExecuteExport: () => void
  onExecuteRewind: () => void
  onExecuteThink: (args: string) => void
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
  setModelSelectorOpen,
  setModelSelectorInitialQuery,
  setHelpDialogOpen,
  setWebSearch,
  setDeepResearch,
  onBankIndicatorClick,
  onExecuteClear,
  onExecuteExport,
  onExecuteRewind,
  onExecuteThink,
}: CommandSelectionOptions) {
  const executeLocalSlashCommand = useCallback(
    (command: Exclude<ComposerSlashCommandId, "logout">, args = "") => {
      setInput("")
      draftsByKeyRef.current.set(activeDraftKey, "")
      setCursorPos(0)
      setActiveMenuItemId(null)

      let focusEditor = true
      switch (command) {
        case "new":
          void createNewThread({ space: activeSpace })
          break
        case "clear":
          onExecuteClear()
          break
        case "model":
          setModelSelectorInitialQuery(args)
          setModelSelectorOpen(true)
          focusEditor = false
          break
        case "think":
          onExecuteThink(args)
          break
        case "rewind":
          onExecuteRewind()
          focusEditor = false
          break
        case "export":
          onExecuteExport()
          break
        case "help":
          setHelpDialogOpen(true)
          focusEditor = false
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
          focusEditor = false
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

      if (focusEditor) {
        requestAnimationFrame(() => promptEditorRef.current?.focus())
      }
    },
    [
      activeDraftKey,
      activeSpace,
      createNewThread,
      deepResearch,
      draftsByKeyRef,
      onBankIndicatorClick,
      onExecuteClear,
      onExecuteExport,
      onExecuteRewind,
      onExecuteThink,
      openSurface,
      promptEditorRef,
      setActiveMenuItemId,
      setCursorPos,
      setDeepResearch,
      setHelpDialogOpen,
      setInput,
      setModelSelectorInitialQuery,
      setModelSelectorOpen,
      setPermissionsOpen,
      setStashMenuOpen,
      setWebSearch,
      threadKey,
      webSearch,
    ]
  )

  const handleSelectCommandItem = useCallback(
    (item: ComposerCommandItem) => {
      if (item.type === "path") {
        if (!trigger) return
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

      if (item.type === "agent-slash-command" || item.command === "think" || item.command === "logout") {
        if (!trigger) return
        const token = item.type === "agent-slash-command" ? item.insertLabel || item.label : item.label
        const insertion = `${token} `
        const after = inputRef.current.slice(trigger.rangeEnd).trimStart()
        setInput(insertion + after)
        movePromptCursor(insertion.length)
        setActiveMenuItemId(null)
        return
      }

      executeLocalSlashCommand(item.command)
    },
    [executeLocalSlashCommand, inputRef, movePromptCursor, setActiveMenuItemId, setInput, trigger]
  )

  return { executeLocalSlashCommand, handleSelectCommandItem }
}
