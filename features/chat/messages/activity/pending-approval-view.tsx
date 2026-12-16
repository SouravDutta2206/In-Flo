import { useState } from "react"
import { Check, ShieldAlert, X } from "lucide-react"
import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"
import { extractCommandFromArgs, type ToolCallPart } from "@/features/chat/messages/activity/work-summary"
import { formatToolActionLabel } from "@/features/chat/messages/activity/tool-labels"

export function PendingApprovalBanner({
  part,
  onApprove,
}: {
  part: ToolCallPart
  onApprove: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}) {
  const [submitting, setSubmitting] = useState(false)
  const { verb, target } = formatToolActionLabel(part, false)

  const handleDecision = async (decision: ApprovalDecision) => {
    if (!part.approvalId || submitting) return
    setSubmitting(true)
    try {
      await onApprove(part.approvalId, decision)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="my-2 border p-3 text-sm rounded-[8px] border-warning/30 bg-card">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning-foreground" />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-baseline gap-1.5">
            <span className="font-medium text-foreground">Approval required</span>
            <span className="min-w-0 break-words text-xs text-muted-foreground">
              {verb} {target}
            </span>
          </div>

          {part.args && Object.keys(part.args).length > 0 && (
            <pre className="max-h-36 overflow-auto rounded-md border border-border/60 bg-background/80 p-2 font-mono text-xs text-foreground/90 whitespace-pre-wrap break-words">
              {extractCommandFromArgs(part.args) || JSON.stringify(part.args, null, 2)}
            </pre>
          )}

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleDecision("allow")}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              <Check className="h-3.5 w-3.5" />
              Allow Once
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleDecision("allow-thread")}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
            >
              Allow for Thread
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleDecision("deny")}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 text-xs font-medium text-error-foreground transition-colors hover:bg-destructive/20 disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" />
              Deny
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
