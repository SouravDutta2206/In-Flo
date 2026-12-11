"use client"

import { useState } from "react"
import { Clock, Pause, Pencil, Play, Trash2, Check, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ComposerPromptEditor } from "@/components/input-box/composer-prompt-editor"
import { assistantQuotesForPreview } from "@/lib/assistant-quote"
import type { QueuedTurn } from "@/types/agent"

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

  return (
    <div className="mb-2 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 text-xs">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
          {queueHeld ? (
            <Pause className="h-3 w-3 text-amber-500" />
          ) : (
            <Clock className="h-3 w-3 text-info" />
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

      <div className="space-y-1">
        {queued.map((item, idx) => {
          const isEditing = editingId === item.id
          return (
            <div
              key={item.id}
              className="flex items-center gap-2 rounded-lg bg-background/70 px-2.5 py-1.5"
            >
              <span className="text-[10px] font-mono text-muted-foreground">{idx + 1}.</span>
              {isEditing ? (
                <div className="flex flex-1 items-center gap-1">
                  <ComposerPromptEditor
                    autoFocus="end"
                    ariaLabel="Edit queued message"
                    value={draft}
                    onChange={setDraft}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault()
                        if (draft.trim()) {
                          void onEdit(item.id, draft.trim())
                          setEditingId(null)
                        }
                      } else if (e.key === "Escape") {
                        setEditingId(null)
                      }
                    }}
                    className="min-w-0 max-h-24 flex-1 rounded border border-border bg-background px-1.5 py-0.5 text-xs focus-within:ring-1 focus-within:ring-ring"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (draft.trim()) {
                        void onEdit(item.id, draft.trim())
                        setEditingId(null)
                      }
                    }}
                    className="rounded p-1 text-emerald-500 hover:bg-accent"
                  >
                    <Check className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="rounded p-1 text-muted-foreground hover:bg-accent"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <>
                  <span className="min-w-0 flex-1 truncate text-foreground">{assistantQuotesForPreview(item.content)}</span>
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
