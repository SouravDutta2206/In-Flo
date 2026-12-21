import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"
import type { UploadedFileContext } from "@/shared/contracts/documents"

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
  draftId?: string | null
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
  getPendingFileIds?: () => string[]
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

export function getStore(): RuntimeStore {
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

export function getActiveSteerAttachmentIds(): Set<string> {
  const ids = new Set<string>()
  for (const active of getStore().activeRuns.values()) {
    const pending = active.steerHandlers?.getPendingFileIds?.()
    if (!pending) continue
    for (const id of pending) {
      if (id) ids.add(id)
    }
  }
  return ids
}

export function cancelRun(runId: string): boolean {
  const store = getStore()
  const active = store.activeRuns.get(runId)
  if (!active) return false
  active.abortController.abort()
  unregisterRun(runId)
  return true
}
