"use client"

import { memo } from "react"
import { Loader2 } from "lucide-react"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

interface ComposerPrimaryActionsProps {
  isGenerating: boolean
  isSubmitting: boolean
  canSteer?: boolean
  willQueue?: boolean
  isSteering?: boolean
  hasSendableContent: boolean
  disabled?: boolean
  submitTooltip: string
  onStop: () => void
}

export const ComposerPrimaryActions = memo(function ComposerPrimaryActions({
  isGenerating,
  isSubmitting,
  canSteer = false,
  willQueue = false,
  isSteering = false,
  hasSendableContent,
  disabled = false,
  submitTooltip,
  onStop,
}: ComposerPrimaryActionsProps) {
  const showSubmit = !isGenerating || canSteer || willQueue
  const isBusy = isGenerating ? isSteering : isSubmitting
  const submitDisabled = disabled || isBusy || !hasSendableContent

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex items-center gap-1.5">
        {isGenerating && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onStop}
                aria-label="Stop generation"
                className="flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[6px] bg-destructive/15 text-error-foreground transition-colors duration-150 hover:bg-destructive/25 [&_svg]:pointer-events-none"
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                  <rect x="2" y="2" width="8" height="8" rx="1.5" />
                </svg>
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" className="text-xs">
              Interrupt
            </TooltipContent>
          </Tooltip>
        )}

        {showSubmit && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="inline-flex">
                <button
                  type="submit"
                  disabled={submitDisabled}
                  aria-label={
                    isBusy ? (isGenerating ? "Queueing message" : "Submitting message") : submitTooltip
                  }
                  aria-busy={isBusy || undefined}
                  className={cn(
                    "relative isolate flex h-[30px] w-[30px] shrink-0 items-center justify-center overflow-hidden rounded-[6px] transition-all duration-150 [&_svg]:pointer-events-none",
                    "enabled:cursor-pointer enabled:bg-message-action enabled:text-message-action-foreground enabled:hover:bg-message-action/90",
                    "disabled:pointer-events-none disabled:bg-[#303030] disabled:text-[#aaa]"
                  )}
                >
                  {isBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 14 14"
                      fill="none"
                      aria-hidden="true"
                      className="h-4 w-4"
                    >
                      <path
                        d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" className="text-xs">
              {submitTooltip}
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </TooltipProvider>
  )
})
