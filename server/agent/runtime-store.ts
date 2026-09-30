import type { ApprovalDecision, SourceItem, UploadedFileContext } from "@/types/agent"

interface PendingApproval {
  runId: string
  resolve: (decision: ApprovalDecision) => void
}

interface PendingUserQuestion {
  runId: string
  resolve: (answers: string[]) => void
}

export interface SteerInput {
  steerId?: string
  content: string
  files?: UploadedFileContext[]
}

export interface SteerEnqueueResult {
  steerId: string
  createdAt: string
}

export interface RunSteerHandlers {
  steer: (input: SteerInput) => Promise<SteerEnqueueResult>
  removeSteer: (steerId: string) => boolean
  clearSteers: () => void
}

interface ActiveRun {
  runId: string
  threadId: string
  abortController: AbortController
  steerHandlers?: RunSteerHandlers
}

interface RuntimeStore {
  activeRuns: Map<string, ActiveRun>
  pendingApprovals: Map<string, PendingApproval>
  pendingQuestions: Map<string, PendingUserQuestion>
  threadAutoApproved: Set<string>
}

const globalForRuntime = globalThis as unknown as {
  __infloRuntime?: RuntimeStore
}

function getStore(): RuntimeStore {
  if (!globalForRuntime.__infloRuntime) {
    globalForRuntime.__infloRuntime = {
      activeRuns: new Map(),
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      threadAutoApproved: new Set(),
    }
  }
  return globalForRuntime.__infloRuntime
}

export function registerRun(runId: string, threadId: string, abortController: AbortController) {
  getStore().activeRuns.set(runId, { runId, threadId, abortController })
}

export function registerRunSteerHandlers(runId: string, handlers: RunSteerHandlers) {
  const active = getStore().activeRuns.get(runId)
  if (!active) return
  active.steerHandlers = handlers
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
  if (!active || active.abortController.signal.aborted) {
    return { status: "not_found" }
  }
  if (!active.steerHandlers) {
    return { status: "not_steerable" }
  }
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

export function unregisterRun(runId: string) {
  const store = getStore()
  const active = store.activeRuns.get(runId)
  if (active?.steerHandlers) {
    try {
      active.steerHandlers.clearSteers()
    } catch {
      // ignore cleanup errors
    }
  }
  store.activeRuns.delete(runId)
  // Resolve any dangling approvals/questions as denied/empty on run cleanup
  for (const [id, pending] of store.pendingApprovals.entries()) {
    if (pending.runId === runId) {
      pending.resolve("deny")
      store.pendingApprovals.delete(id)
    }
  }
  for (const [id, pending] of store.pendingQuestions.entries()) {
    if (pending.runId === runId) {
      pending.resolve([])
      store.pendingQuestions.delete(id)
    }
  }
}

export function cancelRun(runId: string): boolean {
  const store = getStore()
  const active = store.activeRuns.get(runId)
  if (!active) return false
  active.abortController.abort()
  unregisterRun(runId)
  return true
}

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

export function waitForUserAnswers(
  requestId: string,
  runId: string,
  signal?: AbortSignal
): Promise<string[]> {
  const store = getStore()
  return new Promise<string[]>((resolve) => {
    const onAbort = () => {
      store.pendingQuestions.delete(requestId)
      resolve([])
    }
    if (signal?.aborted) {
      resolve([])
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    store.pendingQuestions.set(requestId, {
      runId,
      resolve: (answers) => {
        signal?.removeEventListener("abort", onAbort)
        store.pendingQuestions.delete(requestId)
        resolve(answers)
      },
    })
  })
}

export function resolveUserAnswers(requestId: string, answers: string[]): boolean {
  const store = getStore()
  const pending = store.pendingQuestions.get(requestId)
  if (!pending) return false
  pending.resolve(answers)
  return true
}

/**
 * Per-run numbered Citation Registry ([1], [2], ...).
 * Deduplicates by URL so inline citations match SourcesFooter cards cleanly.
 */
export class CitationRegistry {
  private urlToId = new Map<string, string>()
  private sources: Record<string, SourceItem> = {}
  private counter = 0

  add(item: SourceItem): string {
    const existing = this.urlToId.get(item.url)
    if (existing) {
      // Keep higher score or fuller snippet if present
      const prev = this.sources[existing]
      if (item.snippet && (!prev.snippet || item.snippet.length > prev.snippet.length)) {
        prev.snippet = item.snippet
      }
      if (item.score !== undefined && (prev.score === undefined || item.score > prev.score)) {
        prev.score = item.score
      }
      return existing
    }
    this.counter += 1
    const id = String(this.counter)
    this.urlToId.set(item.url, id)
    this.sources[id] = item
    return id
  }

  getAll(): Record<string, SourceItem> {
    return { ...this.sources }
  }

  hasAny(): boolean {
    return this.counter > 0
  }
}
