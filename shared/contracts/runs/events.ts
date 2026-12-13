import type { ApprovalDecision } from "@/shared/contracts/agents/permissions"
import type {
  SourceItem,
  PlanStep,
  ClarificationQuestionInput,
  AgentMessage,
} from "@/shared/contracts/chat/messages"

import type { AcpConfigOption, AgentSlashCommand } from "@/shared/contracts/agents/configuration"
import type { AgentStartupPhase, CheckpointSummary } from "@/shared/contracts/runs/status"
import type { QueuedTurn } from "@/shared/contracts/runs/queue"

export type RunEvent =
  | {
      type: "run_started"
      runId: string
      messageId: string
      model: string
      provider: string
      agentId?: string
      runOrdinal?: number
      steerable?: boolean
    }
  | { type: "assistant_turn_started"; messageId: string; model: string; provider: string }
  | { type: "steer_queued"; steerId: string; content: string; createdAt: string }
  | { type: "steer_removed"; steerId: string }
  | {
      type: "steer_delivered"
      steerId: string
      message: AgentMessage
      previousAssistantMessage?: AgentMessage
      discardEmptyAssistantId?: string
    }
  | { type: "thinking_delta"; delta: string }
  | { type: "thinking_done"; durationMs: number }
  | { type: "text_delta"; delta: string }
  | {
      type: "tool_start"
      callId: string
      name: string
      args: Record<string, unknown>
      summary?: string
    }
  | {
      type: "tool_approval_required"
      callId: string
      approvalId: string
      name: string
      args: Record<string, unknown>
      diff?: string
      summary?: string
    }
  | {
      type: "tool_approval_resolved"
      callId: string
      approvalId: string
      decision: ApprovalDecision
    }
  | {
      type: "tool_update"
      callId: string
      output: string
      append?: boolean
    }
  | {
      type: "tool_end"
      callId: string
      status: "done" | "error" | "denied"
      output: string
      diff?: string
      durationMs: number
      sources?: Record<string, SourceItem>
    }
  | { type: "plan_update"; steps: PlanStep[] }
  | { type: "ask_user"; requestId: string; questions: ClarificationQuestionInput[] }
  | { type: "ask_user_answered"; requestId: string; answers: string[] }
  | {
      type: "research_update"
      phase: "clarifying" | "planning" | "researching" | "writing" | "complete" | "error"
      statusMessage?: string
      planMd?: string
      notesMd?: string
    }
  | {
      type: "html_render"
      id: string
      title: string
      html: string
      height?: number
    }
  | { type: "sources"; sources: Record<string, SourceItem> }
  | {
      type: "handoff_applied"
      fromAgentName: string
      toAgentName: string
      strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
      coveredTurns: number
      omittedItems: number
    }
  | { type: "checkpoint_ready"; checkpoint: CheckpointSummary }
  | { type: "queue_updated"; queued: QueuedTurn[]; queueHeld: boolean }
  | {
      type: "session_phase"
      phase: AgentStartupPhase | null
      agentId: string
      agentName: string
    }
  | { type: "config_options_updated"; configOptions: AcpConfigOption[] }
  | { type: "available_commands_updated"; commands: AgentSlashCommand[] }
  | { type: "goal_updated"; status: "active" | "paused" | "cleared"; objective?: string }
  | { type: "auth_required"; agentId: string; message: string }
  | { type: "run_interrupted"; message?: AgentMessage }
  | { type: "run_complete"; message: AgentMessage }
  | { type: "run_error"; error: string }
