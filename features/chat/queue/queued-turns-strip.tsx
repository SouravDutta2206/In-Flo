"use client"

import { useState } from "react"
import { Clock, Pause, Pencil, Play, Trash2, Check, ImageIcon, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { ComposerPromptEditor } from "@/features/chat/composer/editor/composer-prompt-editor"
import { citationsForPreview } from "@/shared/chat/composer-citation"
import { isImageAttachment } from "@/shared/documents/chat-attachment-policy"
import type { QueuedTurn } from "@/shared/contracts/runs/queue"

interface ComposerQueuedTurnsStripProps {
  queued: QueuedTurn[]
  queueHeld: boolean
  onEdit: (queuedId: string, content: string) => Promise<void>
  onRemove: (queuedId: string) => Promise<void>
  onResume: () => Promise<void>
}

export function ComposerQueuedTurnsStrip({
  queued,
  queueHeld,
  onEdit,
  onRemove,
  onResume,
}: ComposerQueuedTurnsStripProps) {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState("")

  if (queued.length === 0) return null

  const save = () => {
    if (!editingId || !draft.trim()) return
    void onEdit(editingId, draft.trim())
    setEditingId(null)
  }

  return (
    <div className="mb-2 border px-3 py-2 text-xs rounded-[8px] border-[#323232] bg-card">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground">
          {queueHeld ? (
            <Pause className="h-3 w-3 shrink-0 text-warning-foreground" />
          ) : (
            <Clock className="h-3 w-3 shrink-0 text-info-foreground" />
          )}
          <span>
            {queued.length} queued message{queued.length > 1 ? "s" : ""}
            {queueHeld ? " (paused)" : " — will run after current turn"}
          </span>
        </div>
        {queueHeld && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => void onResume()}
          >
            <Play className="h-2.5 w-2.5" />
            Resume Queue
          </Button>
        )}
      </div>

      <div className="max-h-36 space-y-1 overflow-y-auto overscroll-contain">
        {queued.map((item, idx) => {
          const isEditing = editingId === item.id
          return (
            <div key={item.id} className="flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-background">
              <span className="text-[10px] font-mono text-muted-foreground">{idx + 1}.</span>
              {isEditing ? (
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  <ComposerPromptEditor
                    autoFocus="end"
                    ariaLabel="Edit queued message"
                    value={draft}
                    onChange={setDraft}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault()
                        save()
                      } else if (e.key === "Escape") {
                        setEditingId(null)
                      }
                    }}
                    className="min-w-0 max-h-24 flex-1 rounded border bg-background px-1.5 py-0.5 text-xs focus-within:ring-1 focus-within:ring-ring border-[#323232]"
                  />
                  <button
                    type="button"
                    aria-label="Save queued message edit"
                    onClick={save}
                    className="shrink-0 rounded p-1 text-success-foreground hover:bg-accent"
                  >
                    <Check className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    aria-label="Cancel queued message edit"
                    onClick={() => setEditingId(null)}
                    className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-foreground">{citationsForPreview(item.content)}</p>
                    {item.files && item.files.length > 0 && (
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {item.files.map((file) => (
                          <span
                            key={file.id}
                            title={file.name}
                            className="inline-flex max-w-full items-center gap-1 rounded border border-border px-1.5 text-[10px] text-muted-foreground"
                          >
                            {isImageAttachment(file) ? (
                              <ImageIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                            ) : (
                              <FileEntryIcon kind="file" pathValue={file.name} className="h-3 w-3 shrink-0" />
                            )}
                            <span className="truncate">{file.name}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      aria-label="Edit queued message"
                      onClick={() => {
                        setEditingId(item.id)
                        setDraft(item.content)
                      }}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="Remove queued message"
                      onClick={() => void onRemove(item.id)}
                      className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
