"use client"

import * as React from "react"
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

/**
 * T3 Code ComposerPrimaryActions:
 * Signature circular Send/Steer (primary accent + custom up arrow) and Stop (destructive + rounded square) buttons.
 * While generating on a steerable run, both Interrupt (Stop) and Steer (Send) are available so subsequent
 * messages steer the active Pi agent without aborting it.
 */
export function ComposerPrimaryActions({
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
  if (isGenerating) {
    const canSendWhileRunning = canSteer || willQueue
    const steerDisabled = disabled || isSteering || !hasSendableContent

    return (
      <TooltipProvider delayDuration={300}>
        <div className="flex items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={onStop}
                aria-label="Stop generation"
                className="composer-action-highlight flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white transition-colors duration-150 hover:bg-destructive active:scale-95 [&_svg]:pointer-events-none"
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

          {canSendWhileRunning && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex">
                  <button
                    type="submit"
                    disabled={steerDisabled}
                    aria-label={isSteering ? "Queueing message" : submitTooltip}
                    aria-busy={isSteering || undefined}
                    className={cn(
                      "relative isolate flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full transition-all duration-150 [&_svg]:pointer-events-none",
                      "enabled:composer-action-highlight enabled:cursor-pointer enabled:bg-message-action enabled:text-message-action-foreground enabled:hover:scale-105 enabled:hover:bg-message-action/90 enabled:active:scale-95",
                      "disabled:pointer-events-none disabled:bg-foreground/10 disabled:text-muted-foreground disabled:shadow-none"
                    )}
                  >
                    {isSteering ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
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
  }

  const isDisabled = disabled || isSubmitting || !hasSendableContent

  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <button
              type="submit"
              disabled={isDisabled}
              aria-label={isSubmitting ? "Submitting message" : submitTooltip}
              aria-busy={isSubmitting || undefined}
              className={cn(
                "relative isolate flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full transition-all duration-150 [&_svg]:pointer-events-none",
                "enabled:composer-action-highlight enabled:cursor-pointer enabled:bg-message-action enabled:text-message-action-foreground enabled:hover:scale-105 enabled:hover:bg-message-action/90 enabled:active:scale-95",
                "disabled:pointer-events-none disabled:bg-foreground/10 disabled:text-muted-foreground disabled:shadow-none"
              )}
            >
              {isSubmitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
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
    </TooltipProvider>
  )
}
