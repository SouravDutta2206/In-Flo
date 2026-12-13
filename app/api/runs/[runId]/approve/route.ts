import { NextRequest, NextResponse } from "next/server"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { resolveApproval } from "@/server/agent/interactions/run-interactions"
import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"

export const runtime = "nodejs"

export async function POST(req: NextRequest, context: { params: Promise<{ runId: string }> }) {
  const { runId } = await context.params
  const body = await req.json().catch(() => ({}))
  const approvalId = typeof body.approvalId === "string" ? body.approvalId : ""
  const decision = body.decision as ApprovalDecision

  if (!approvalId || !["allow", "allow-thread", "deny"].includes(decision)) {
    return NextResponse.json({ error: "Invalid approval payload" }, { status: 400 })
  }

  const ok = resolveApproval(approvalId, decision)
  if (!ok) {
    return NextResponse.json({ error: "Approval request not found or expired" }, { status: 404 })
  }

  getRunManager().notifyWaitingForUser(runId, false)
  return NextResponse.json({ status: "resolved", approvalId, decision })
}
