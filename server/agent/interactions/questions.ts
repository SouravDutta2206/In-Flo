import { getStore } from "@/server/agent/runs/run-state"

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
