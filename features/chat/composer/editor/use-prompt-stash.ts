import { useCallback } from "react"
import { v4 as uuidv4 } from "uuid"
import { toast } from "sonner"
import { type ComposerPromptEditorHandle } from "@/features/chat/composer/editor/composer-prompt-editor"
import { savePromptStash, type PromptStashEntry } from "@/features/chat/composer/editor/composer-stash"

interface PromptStashOptions {
  inputRef: React.RefObject<string>
  setCursorPos: React.Dispatch<React.SetStateAction<number>>
  promptEditorRef: React.RefObject<ComposerPromptEditorHandle | null>
  setStashEntries: React.Dispatch<React.SetStateAction<PromptStashEntry[]>>
  setInput: (value: string) => void
  setStashMenuOpen: React.Dispatch<React.SetStateAction<boolean>>
  stashEntries: PromptStashEntry[]
  setStashPulseKey: React.Dispatch<React.SetStateAction<number>>
  movePromptCursor: (offset: number, focus?: boolean) => void
}

export function usePromptStash({
  inputRef,
  setCursorPos,
  promptEditorRef,
  setStashEntries,
  setInput,
  setStashMenuOpen,
  stashEntries,
  setStashPulseKey,
  movePromptCursor,
}: PromptStashOptions) {
  // Prompt Stash actions
  const stashCurrentPrompt = useCallback(() => {
    const trimmed = inputRef.current.trim()
    if (!trimmed) {
      if (stashEntries.length > 0) {
        setStashMenuOpen((v) => !v)
      } else {
        toast("Nothing to stash — type a prompt first.")
      }
      return
    }
    const entry: PromptStashEntry = {
      id: uuidv4(),
      prompt: inputRef.current,
      createdAt: new Date().toISOString(),
    }
    setStashEntries((prev) => {
      const next = [entry, ...prev].slice(0, 20)
      savePromptStash(next)
      return next
    })
    setInput("")
    setCursorPos(0)
    setStashPulseKey((k) => k + 1)
    setStashMenuOpen(false)
    promptEditorRef.current?.focus()
  }, [
    inputRef,
    promptEditorRef,
    setCursorPos,
    setInput,
    setStashEntries,
    setStashMenuOpen,
    setStashPulseKey,
    stashEntries.length,
  ])

  const handleRestoreStash = useCallback(
    (entry: PromptStashEntry) => {
      const currentDraft = inputRef.current.trim()
      setStashEntries((prev) => {
        const remaining = prev.filter((e) => e.id !== entry.id)
        const next = currentDraft
          ? [
              { id: uuidv4(), prompt: inputRef.current, createdAt: new Date().toISOString() },
              ...remaining,
            ].slice(0, 20)
          : remaining
        savePromptStash(next)
        return next
      })
      setInput(entry.prompt)
      movePromptCursor(entry.prompt.length)
      setStashMenuOpen(false)
    },
    [inputRef, movePromptCursor, setInput, setStashEntries, setStashMenuOpen]
  )

  const handleDeleteStash = useCallback(
    (entry: PromptStashEntry) => {
      setStashEntries((prev) => {
        const next = prev.filter((e) => e.id !== entry.id)
        savePromptStash(next)
        if (next.length === 0) setStashMenuOpen(false)
        return next
      })
    },
    [setStashEntries, setStashMenuOpen]
  )
  return { stashCurrentPrompt, handleRestoreStash, handleDeleteStash }
}
