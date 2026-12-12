import type { SteerInput, RunSteerHandlers } from "@/server/agent/runs/run-state"

import { getStore } from "@/server/agent/runs/run-state"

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
