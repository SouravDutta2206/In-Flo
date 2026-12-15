"use client"

import * as React from "react"
import { Check, CheckCheck, ShieldAlert, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ComposerBanner } from "@/features/chat/composer/actions/composer-surface"
import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"

interface ComposerPendingApprovalBannerProps {
  approvalId: string
  toolName: string
  summary?: string
  onDecide: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}

/**
 * T3 Code attached ComposerBanner for pending tool approval requests.
 * Sits tucked directly into the top edge of the composer so the user can approve/deny without scrolling.
 */
export function ComposerPendingApprovalBanner({
  approvalId,
  toolName,
  summary,
  onDecide,
}: ComposerPendingApprovalBannerProps) {
  const [submitting, setSubmitting] = React.useState(false)

  const handleDecision = async (decision: ApprovalDecision) => {
    if (submitting) return
    setSubmitting(true)
    try {
      await onDecide(approvalId, decision)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ComposerBanner.Surface variant="warning" className="px-3 pt-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 basis-48 items-start gap-2">
          <ShieldAlert className="mt-px h-4 w-4 shrink-0 text-warning-foreground" aria-hidden="true" />
          <div className="min-w-0 flex-1 break-words text-xs text-foreground">
            <span className="font-medium">Permission required:</span>{" "}
            <span className="font-mono text-2xs text-foreground/90">{toolName}</span>
            {summary && <span className="ml-1.5 text-muted-foreground">· {summary}</span>}
          </div>
        </div>

        <div className="flex max-w-full flex-wrap items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={submitting}
            onClick={() => void handleDecision("deny")}
            className="h-6 gap-1 rounded-md px-2 text-2xs hover:bg-destructive/15 hover:text-destructive text-error-foreground"
          >
            <X className="h-3 w-3" />
            <span>Deny</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={submitting}
            onClick={() => void handleDecision("allow-thread")}
            className="h-6 gap-1 rounded-md px-2 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground"
            title="Auto-approve tool calls for the rest of this thread"
          >
            <CheckCheck className="h-3 w-3" />
            <span>Allow thread</span>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={submitting}
            onClick={() => void handleDecision("allow")}
            className="h-6 gap-1 rounded-md bg-message-action px-2.5 text-2xs text-message-action-foreground hover:bg-message-action/90"
          >
            <Check className="h-3 w-3" />
            <span>Approve</span>
          </Button>
        </div>
      </div>
    </ComposerBanner.Surface>
  )
}
