"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { ComposerPromptEditor } from "@/components/input-box/composer-prompt-editor"

interface EditMessageInputProps {
  initialContent: string
  messageId: string
  onSave: (messageId: string, newContent: string) => void
  onCancel: () => void
}

/**
 * EditMessageInput allows inline editing of a user message with keyboard shortcuts.
 */
export function EditMessageInput({
  initialContent,
  messageId,
  onSave,
  onCancel,
}: EditMessageInputProps) {
  const [editText, setEditText] = useState(initialContent)

  const handleSave = () => {
    const trimmed = editText.trim()
    if (!trimmed || trimmed === initialContent) return
    onSave(messageId, trimmed)
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      handleSave()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
    }
  }

  return (
    <div className="space-y-2 w-full">
      <ComposerPromptEditor
        value={editText}
        onChange={setEditText}
        onKeyDown={handleKeyDown}
        autoFocus="all"
        ariaLabel="Edit message"
        className="min-h-16 max-h-40 rounded-xl bg-muted p-2 text-sm"
      />
      <div className="flex justify-end space-x-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          variant="default"
          size="sm"
          onClick={handleSave}
          disabled={!editText.trim() || editText.trim() === initialContent}
        >
          Save & Submit
        </Button>
      </div>
    </div>
  )
}
