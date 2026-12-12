import type { QueuedTurn } from "./queue"

// A started run is streamed. Only these outcomes are returned as JSON.
export type DispatchResponse =
  | { status: "steered"; runId: string; steerId: string; createdAt: string }
  | { status: "queued"; queuedTurn: QueuedTurn; queuedCount: number }
  | { status: "command_handled"; message: string; command: string }
