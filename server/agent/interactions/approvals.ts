import type { ApprovalDecision } from "@/shared/contracts/agents/permissions"
import { getStore } from "@/server/agent/runs/run-state"

export function isThreadAutoApproved(threadId: string): boolean {
  return getStore().threadAutoApproved.has(threadId)
}

export function setThreadAutoApproved(threadId: string): void {
  getStore().threadAutoApproved.add(threadId)
}

export function waitForApproval(
  approvalId: string,
  runId: string,
  signal?: AbortSignal
): Promise<ApprovalDecision> {
  const store = getStore()
  return new Promise<ApprovalDecision>((resolve) => {
    const onAbort = () => {
      store.pendingApprovals.delete(approvalId)
      resolve("deny")
    }
    if (signal?.aborted) {
      resolve("deny")
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    store.pendingApprovals.set(approvalId, {
      runId,
      resolve: (decision) => {
        signal?.removeEventListener("abort", onAbort)
        store.pendingApprovals.delete(approvalId)
        resolve(decision)
      },
    })
  })
}

export function resolveApproval(approvalId: string, decision: ApprovalDecision): boolean {
  const store = getStore()
  const pending = store.pendingApprovals.get(approvalId)
  if (!pending) return false
  pending.resolve(decision)
  return true
}
