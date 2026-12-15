"use client"

import { KeyRound, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useSettingsModalStore } from "@/features/settings/settings-modal-store"

interface AgentAuthBannerProps {
  agentId: string
  agentName: string
  message: string
  onDismiss?: () => void
}

export function AgentAuthBanner({ agentId, agentName, message, onDismiss }: AgentAuthBannerProps) {
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border border-warning/35 px-3 py-2 text-xs text-foreground rounded-[8px] bg-card">
      <div className="flex min-w-0 flex-1 basis-40 items-start gap-2">
        <KeyRound className="mt-px h-3.5 w-3.5 shrink-0 text-warning-foreground" />
        <span className="min-w-0 break-words">
          <strong className="font-medium">{agentName}:</strong> {message}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-6 px-2.5 text-[11px]"
          onClick={() => useSettingsModalStore.getState().openSettings("providers", agentId)}
        >
          Sign in
        </Button>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss authentication notice"
            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  )
}
