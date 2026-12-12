import type { AgentMessage } from "@/shared/contracts/chat/messages"
import { type FormEvent } from "react"
import { type ComposerCommandItem } from "@/features/chat/composer/editor/composer-command-menu"

interface EditorShortcutsOptions {
  input: string
  setInput: (value: string) => void
  setHistoryIndex: React.Dispatch<React.SetStateAction<number>>
  setOriginalInput: React.Dispatch<React.SetStateAction<string | null>>
  setMenuDismissedKey: React.Dispatch<React.SetStateAction<string | null>>
  hasPendingQuestions: boolean
  cursorPos: number
  triggerDismissKey: string | null
  commandMenuVisible: boolean
  commandMenuItems: ComposerCommandItem[]
  movePromptCursor: (offset: number, focus?: boolean) => void
  setActiveMenuItemId: React.Dispatch<React.SetStateAction<string | null>>
  userMessages: AgentMessage[]
  historyIndex: number
  originalInput: string | null
  stashCurrentPrompt: () => void
  resolvedActiveMenuItem: ComposerCommandItem | null
  handleSelectCommandItem: (item: ComposerCommandItem) => void
  handleSubmit: (e?: FormEvent) => Promise<void>
}

export function useEditorShortcuts({
  input,
  setInput,
  setHistoryIndex,
  setOriginalInput,
  setMenuDismissedKey,
  hasPendingQuestions,
  cursorPos,
  triggerDismissKey,
  commandMenuVisible,
  commandMenuItems,
  movePromptCursor,
  setActiveMenuItemId,
  userMessages,
  historyIndex,
  originalInput,
  stashCurrentPrompt,
  resolvedActiveMenuItem,
  handleSelectCommandItem,
  handleSubmit,
}: EditorShortcutsOptions) {
  const stepHistoryBackward = () => {
    if (userMessages.length === 0) return false
    if (historyIndex === -1) setOriginalInput(input)
    const nextIndex = Math.min(historyIndex + 1, userMessages.length - 1)
    if (nextIndex >= 0) {
      const recalled = userMessages[nextIndex].content
      setInput(recalled)
      setHistoryIndex(nextIndex)
      movePromptCursor(recalled.length, false)
      return true
    }
    return false
  }

  const stepHistoryForward = () => {
    if (historyIndex <= -1) return false
    const nextIndex = historyIndex - 1
    if (nextIndex >= 0) {
      const recalled = userMessages[nextIndex].content
      setInput(recalled)
      setHistoryIndex(nextIndex)
      movePromptCursor(recalled.length, false)
    } else {
      const restored = originalInput ?? ""
      setInput(restored)
      setHistoryIndex(-1)
      setOriginalInput(null)
      movePromptCursor(restored.length, false)
    }
    return true
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return
    if (hasPendingQuestions) return

    // Ctrl+Shift+S / Cmd+Shift+S -> Stash prompt (T3 Code composer.stash)
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "s") {
      e.preventDefault()
      stashCurrentPrompt()
      return
    }

    // Active @ or / command menu navigation
    if (commandMenuVisible && commandMenuItems.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const idx = commandMenuItems.findIndex((i) => i.id === resolvedActiveMenuItem?.id)
        const delta = e.key === "ArrowDown" ? 1 : -1
        const nextIdx = (idx + delta + commandMenuItems.length) % commandMenuItems.length
        setActiveMenuItemId(commandMenuItems[nextIdx]?.id ?? null)
        return
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        if (resolvedActiveMenuItem) {
          e.preventDefault()
          handleSelectCommandItem(resolvedActiveMenuItem)
          return
        }
      }
      if (e.key === "Escape") {
        e.preventDefault()
        setMenuDismissedKey(triggerDismissKey)
        return
      }
    }

    // Explicit Alt+ArrowUp / Alt+ArrowDown history recall
    if (e.altKey && e.key === "ArrowUp") {
      e.preventDefault()
      stepHistoryBackward()
      return
    }
    if (e.altKey && e.key === "ArrowDown") {
      e.preventDefault()
      stepHistoryForward()
      return
    }

    // T3 Code natural ArrowUp / ArrowDown history recall when prompt is empty or currently browsing history
    if (
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key === "ArrowUp" &&
      (input.length === 0 || historyIndex > -1) &&
      !input.slice(0, cursorPos).includes("\n")
    ) {
      if (stepHistoryBackward()) {
        e.preventDefault()
      }
      return
    }

    if (
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key === "ArrowDown" &&
      historyIndex > -1 &&
      !input.slice(cursorPos).includes("\n")
    ) {
      if (stepHistoryForward()) {
        e.preventDefault()
      }
      return
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
    }
  }
  return { handleKeyDown }
}
