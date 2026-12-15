"use client"

import { CornerDownRight, Pencil, X } from "lucide-react"
import { ComposerBanner } from "@/features/chat/composer/actions/composer-surface"
import { citationsForPreview } from "@/shared/chat/composer-citation"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { QueuedSteerMessage } from "@/shared/contracts/runs/queue"

interface ComposerQueuedSteerBannerProps {
  items: ReadonlyArray<QueuedSteerMessage>
  onRecall: (steerId: string) => void
  onRemove: (steerId: string) => void
}

export function ComposerQueuedSteerBanner({ items, onRecall, onRemove }: ComposerQueuedSteerBannerProps) {
  if (!items.length) return null
  const single = items.length === 1

  return (
    <TooltipProvider delayDuration={300}>
      <ComposerBanner.Surface variant="info" data-composer-queued-steer-banner="true" className="px-3 pt-2">
        <div className={single ? "flex flex-wrap items-center gap-x-2 gap-y-1" : "space-y-1"}>
          <div className="flex shrink-0 items-center gap-1.5 font-medium text-info-foreground">
            <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
            Steering
            <span className="tabular-nums text-muted-foreground">
              {single ? "·" : `(${items.length} queued)`}
            </span>
          </div>
          <ul className="max-h-28 min-w-0 flex-1 basis-32 space-y-0.5 overflow-y-auto overscroll-contain">
            {items.map((item) => {
              const preview = citationsForPreview(item.content)
              return (
                <li key={item.id} className="flex items-center gap-1">
                  <span className="min-w-0 flex-1 truncate text-foreground/85" title={preview}>
                    {preview}
                  </span>
                  <SteerAction edit onClick={() => onRecall(item.id)} />
                  <SteerAction onClick={() => onRemove(item.id)} />
                </li>
              )
            })}
          </ul>
        </div>
      </ComposerBanner.Surface>
    </TooltipProvider>
  )
}

function SteerAction({ edit = false, onClick }: { edit?: boolean; onClick: () => void }) {
  const Icon = edit ? Pencil : X
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={edit ? "Edit queued steer message" : "Cancel queued steer message"}
          onPointerDown={(event) => event.preventDefault()}
          onClick={onClick}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
        >
          <Icon className="size-3" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">
        {edit ? "Edit in composer" : "Cancel"}
      </TooltipContent>
    </Tooltip>
  )
}
