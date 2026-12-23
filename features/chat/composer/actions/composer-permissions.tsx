"use client"

import * as React from "react"
import { Lock, PenLine, ShieldOff, type LucideIcon } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import {
  ComposerControl,
  ComposerControlIcon,
  type ComposerControlSize,
} from "@/features/chat/composer/actions/composer-control"
import { cn } from "@/lib/utils"
import type { ApprovalPolicy } from "@/shared/contracts/agents/configuration"

export interface PermissionModeOption {
  mode: ApprovalPolicy
  label: string
  description: string
  icon: LucideIcon
}

export const PERMISSION_MODE_OPTIONS: ReadonlyArray<PermissionModeOption> = [
  {
    mode: "ask",
    label: "Supervised",
    description: "Ask before commands and file changes.",
    icon: Lock,
  },
  {
    mode: "auto-edits",
    label: "Auto-accept edits",
    description: "Auto-approve edits, ask before other actions.",
    icon: PenLine,
  },
  {
    mode: "auto-all",
    label: "Full access",
    description: "Allow commands and edits without prompts.",
    icon: ShieldOff,
  },
]

export function getPermissionModeOption(mode: ApprovalPolicy): PermissionModeOption {
  return PERMISSION_MODE_OPTIONS.find((opt) => opt.mode === mode) ?? PERMISSION_MODE_OPTIONS[0]
}

/**
 * T3 Code ComposerPermissionsSection:
 * Horizontal segmented icon radio bar with live hover/focus mode name & 2-line description preview.
 */
export function ComposerPermissionsSection({
  policy,
  onPolicyChange,
  onSelectComplete,
}: {
  policy: ApprovalPolicy
  onPolicyChange: (policy: ApprovalPolicy) => void
  onSelectComplete?: () => void
}) {
  const [previewMode, setPreviewMode] = React.useState<ApprovalPolicy | null>(null)
  const shownMode = previewMode ?? policy
  const shown = getPermissionModeOption(shownMode)
  const descriptionId = React.useId()

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
    const index = items.findIndex((item) => item === document.activeElement)
    const next = items[index + (event.key === "ArrowRight" ? 1 : -1)]
    if (index < 0 || !next) return
    event.preventDefault()
    event.stopPropagation()
    next.focus()
  }

  return (
    <div data-composer-permissions="" className="grid w-72 max-w-[calc(100vw-2rem)] gap-1.5 px-2.5 py-2">
      <div className="text-xs font-medium text-muted-foreground">Permissions</div>
      <div
        role="radiogroup"
        aria-label="Permissions"
        onKeyDown={handleKeyDown}
        className="flex p-0.5 rounded-md bg-muted"
      >
        {PERMISSION_MODE_OPTIONS.map((option) => {
          const OptionIcon = option.icon
          const checked = option.mode === policy
          return (
            <button
              key={option.mode}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={option.label}
              aria-describedby={`${descriptionId}-${option.mode}`}
              onPointerEnter={() => setPreviewMode(option.mode)}
              onPointerLeave={() => setPreviewMode(null)}
              onFocus={() => setPreviewMode(option.mode)}
              onBlur={() => setPreviewMode(null)}
              onClick={() => {
                if (option.mode !== policy) {
                  onPolicyChange(option.mode)
                }
                onSelectComplete?.()
              }}
              className={cn(
                "flex flex-1 cursor-pointer items-center justify-center outline-none transition-colors h-[29px] rounded-[5px] text-[#aeaeae]",
                "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                checked
                  ? "bg-[#303030] text-[#f4f4f4] shadow-none"
                  : "hover:bg-accent/60 hover:text-foreground"
              )}
            >
              <OptionIcon aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          )
        })}
      </div>

      {PERMISSION_MODE_OPTIONS.map((option) => (
        <span key={option.mode} id={`${descriptionId}-${option.mode}`} className="sr-only">
          {option.description}
        </span>
      ))}

      <div className="grid gap-0.5" aria-hidden="true">
        <span
          className={cn(
            "text-sm font-medium leading-5",
            shownMode === policy ? "text-foreground" : "text-muted-foreground"
          )}
        >
          {shown.label}
        </span>
        {/* Two lines reserved so the popover never shifts height while previewing modes. */}
        <span className="min-h-8 text-xs leading-4 text-muted-foreground">{shown.description}</span>
      </div>
    </div>
  )
}

/**
 * T3 Code ComposerFooterModeControls / Permissions tab.
 * Single clean tab in Code mode showing current permission mode and opening the segmented picker.
 */
export function ComposerPermissionsTab({
  policy,
  onPolicyChange,
  open,
  onOpenChange,
  size = "sm",
  align = "end",
  className,
}: {
  policy: ApprovalPolicy
  onPolicyChange: (policy: ApprovalPolicy) => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  size?: ComposerControlSize
  align?: "start" | "center" | "end"
  className?: string
}) {
  const [internalOpen, setInternalOpen] = React.useState(false)
  const isOpen = open ?? internalOpen
  const setOpen = onOpenChange ?? setInternalOpen
  const contentRef = React.useRef<HTMLDivElement>(null)
  const current = getPermissionModeOption(policy)
  const emphasized = policy !== "ask"

  return (
    <Popover open={isOpen} onOpenChange={setOpen}>
      <TooltipProvider delayDuration={350}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <ComposerControl
                size={size}
                data-composer-permissions-trigger="true"
                aria-label={`Permissions: ${current.label}`}
                aria-expanded={isOpen}
                className={cn("ps-1.5", isOpen && "bg-[#303030] text-[#f4f4f4]", className)}
              >
                <ComposerControlIcon
                  icon={current.icon}
                  size={size}
                  className={emphasized ? "text-current" : undefined}
                />
                <span data-composer-control-label="">{current.label}</span>
              </ComposerControl>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-xs text-xs">
            Permissions: {current.label}. {current.description}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      <PopoverContent
        ref={contentRef}
        side="top"
        align={align}
        sideOffset={8}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const checked = contentRef.current?.querySelector<HTMLButtonElement>(
            '[role="radio"][aria-checked="true"]'
          )
          checked?.focus({ preventScroll: true })
        }}
        className="w-auto border bg-popover p-0 rounded-[8px] border-[#363636] shadow-none"
      >
        <ComposerPermissionsSection
          policy={policy}
          onPolicyChange={onPolicyChange}
          onSelectComplete={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  )
}
