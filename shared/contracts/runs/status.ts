export type RunStatus =
  | "starting"
  | "running"
  | "waiting_input"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back"

export type AgentStartupPhase = "launch" | "resume"

export interface ThreadGoal {
  agentId: string
  status: "active" | "paused"
  objective?: string
}

export interface ThreadRunStatusSummary {
  threadId: string
  runId: string | null
  status: RunStatus | "idle"
  agentId: string
  waitingForUser: boolean
  queuedCount: number
  queueHeld: boolean
  startupPhase?: AgentStartupPhase | null
  startupAgentName?: string | null
  goal?: ThreadGoal
}

export interface CheckpointSummary {
  id: string
  threadId: string
  runId: string
  runOrdinal: number
  filesChanged: string[]
  status: "pending" | "ready" | "skipped" | "failed" | "rolled_back"
  createdAt: string
}

export interface RunSummary {
  id: string
  threadId: string
  ordinal: number
  agentId: string
  provider: string
  model: string
  status: RunStatus
  userMessageId?: string | null
  assistantMessageId?: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  failedBeforeOutput?: boolean
  errorMessage?: string | null
  startedAt?: string | null
  completedAt?: string | null
  createdAt: string
}

export interface ThreadUsageTelemetry {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheHitRatio: number | null
  usedTokens?: number
  maxTokens?: number
}
