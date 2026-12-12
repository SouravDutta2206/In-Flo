import type { ApprovalDecision } from "@/shared/contracts/agents/permissions"
import { type WorkSectionPart } from "@/features/chat/messages/activity/work-summary"

export type WorkPart = WorkSectionPart

export interface WorkingSectionProps {
  parts: WorkSectionPart[]
  isStreaming: boolean
  isMessageStreaming?: boolean
  startedAt?: string
  totalDurationMs?: number
  onApprove?: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}
