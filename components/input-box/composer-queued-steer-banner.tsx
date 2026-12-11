"use client"

import * as React from "react"
import { CornerDownRight, Pencil, X } from "lucide-react"
import { ComposerBanner } from "./composer-surface"
import { assistantQuotesForPreview } from "@/lib/assistant-quote"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { QueuedSteerMessage } from "@/types/agent"

interface ComposerQueuedSteerBannerProps {
  items: ReadonlyArray<QueuedSteerMessage>
  onRecall: (steerId: string) => void
  onRemove: (steerId: string) => void
}

function formatSteerPreview(content: string): string {
  const compact = assistantQuotesForPreview(content).trim().replace(/\s+/g, " ")
  if (compact.length <= 120) return compact
  return `${compact.slice(0, 120).trimEnd()}…`
}

/**
 * T3 Code attached ComposerBanner for queued steering messages.
 * Displays messages queued for Pi's steering loop while the current turn/tool finishes,
 * with quick Edit (recall to composer) and Cancel actions.
 */
export function ComposerQueuedSteerBanner({
  items,
  onRecall,
  onRemove,
}: ComposerQueuedSteerBannerProps) {
  if (items.length === 0) return null

  return (
    <TooltipProvider delayDuration={300}>
      <ComposerBanner.Surface
        variant="info"
        data-composer-queued-steer-banner="true"
        className="px-3 pt-2"
      >
        {items.length === 1 ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <CornerDownRight
                className="h-3.5 w-3.5 shrink-0 text-primary"
                aria-hidden="true"
              />
              <span className="shrink-0 font-medium text-primary">Steering</span>
              <span aria-hidden="true" className="text-muted-foreground/50">
                ·
              </span>
              <span
                className="min-w-0 flex-1 truncate text-foreground/85"
                title={items[0].content}
              >
                {formatSteerPreview(items[0].content)}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="Edit queued steer message"
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={() => onRecall(items[0].id)}
                    className="inline-flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="text-xs">
                  Edit in composer
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="Cancel queued steer message"
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={() => onRemove(items[0].id)}
                    className="inline-flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="text-xs">
                  Remove from queue
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 text-2xs font-medium text-primary">
              <CornerDownRight className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>Steering</span>
              <span className="tabular-nums text-muted-foreground">({items.length} queued)</span>
            </div>

            <ul role="list" className="max-h-28 space-y-0.5 overflow-y-auto">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-md py-0.5"
                >
                  <span
                    className="min-w-0 flex-1 truncate text-foreground/85"
                    title={assistantQuotesForPreview(item.content)}
                  >
                    {formatSteerPreview(item.content)}
                  </span>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label="Edit queued steer message"
                          onPointerDown={(e) => e.preventDefault()}
                          onClick={() => onRecall(item.id)}
                          className="inline-flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="text-xs">
                        Edit in composer
                      </TooltipContent>
                    </Tooltip>

                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label="Cancel queued steer message"
                          onPointerDown={(e) => e.preventDefault()}
                          onClick={() => onRemove(item.id)}
                          className="inline-flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="text-xs">
                        Remove from queue
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </ComposerBanner.Surface>
    </TooltipProvider>
  )
}
