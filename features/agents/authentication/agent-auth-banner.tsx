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
    <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
      <div className="flex min-w-0 items-center gap-2">
        <KeyRound className="h-3.5 w-3.5 shrink-0 text-amber-500" />
        <span className="truncate">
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
