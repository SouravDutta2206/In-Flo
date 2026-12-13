import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"
import { getStore, type RunSteerHandlers, type SteerInput } from "@/server/agent/runs/run-state"

// ── Generic pending waiter ───────────────────────────────────────────────────

function waitForPending<T>(
  map: Map<string, { runId: string; resolve: (value: T) => void }>,
  key: string,
  runId: string,
  abortedValue: T,
  signal?: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve) => {
    if (signal?.aborted) {
      resolve(abortedValue)
      return
    }
    const onAbort = () => {
      map.delete(key)
      resolve(abortedValue)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    map.set(key, {
      runId,
      resolve: (value) => {
        signal?.removeEventListener("abort", onAbort)
        map.delete(key)
        resolve(value)
      },
    })
  })
}

function resolvePending<T>(
  map: Map<string, { runId: string; resolve: (value: T) => void }>,
  key: string,
  value: T
): boolean {
  const pending = map.get(key)
  if (!pending) return false
  pending.resolve(value)
  return true
}

// ── Approvals ────────────────────────────────────────────────────────────────

export const isThreadAutoApproved = (threadId: string): boolean => getStore().threadAutoApproved.has(threadId)
export const setThreadAutoApproved = (threadId: string): void => {
  getStore().threadAutoApproved.add(threadId)
}

export const waitForApproval = (
  approvalId: string,
  runId: string,
  signal?: AbortSignal
): Promise<ApprovalDecision> => waitForPending(getStore().pendingApprovals, approvalId, runId, "deny", signal)

export const resolveApproval = (approvalId: string, decision: ApprovalDecision): boolean =>
  resolvePending(getStore().pendingApprovals, approvalId, decision)

// ── Clarifying questions ─────────────────────────────────────────────────────

export const waitForUserAnswers = (
  requestId: string,
  runId: string,
  signal?: AbortSignal
): Promise<string[]> => waitForPending(getStore().pendingQuestions, requestId, runId, [], signal)

export const resolveUserAnswers = (requestId: string, answers: string[]): boolean =>
  resolvePending(getStore().pendingQuestions, requestId, answers)

// ── Live steering ────────────────────────────────────────────────────────────

export function registerRunSteerHandlers(runId: string, handlers: RunSteerHandlers) {
  const active = getStore().activeRuns.get(runId)
  if (active) active.steerHandlers = handlers
}

export async function steerRun(
  runId: string,
  input: SteerInput
): Promise<
  | { status: "queued"; steerId: string; createdAt: string }
  | { status: "not_found" }
  | { status: "not_steerable" }
> {
  const active = getStore().activeRuns.get(runId)
  if (!active || active.abortController.signal.aborted) return { status: "not_found" }
  if (!active.steerHandlers) return { status: "not_steerable" }
  const result = await active.steerHandlers.steer(input)
  return { status: "queued", steerId: result.steerId, createdAt: result.createdAt }
}

export function removeSteerFromRun(
  runId: string,
  steerId: string
): "removed" | "not_found" | "not_steerable" {
  const active = getStore().activeRuns.get(runId)
  if (!active) return "not_found"
  if (!active.steerHandlers) return "not_steerable"
  return active.steerHandlers.removeSteer(steerId) ? "removed" : "not_found"
}
