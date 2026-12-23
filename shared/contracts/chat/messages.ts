export interface SourceItem {
  fileId?: string
  pdf?: import("@/shared/chat/composer-citation").PdfCitation
  selected?: boolean
  url: string
  title?: string
  score?: number
  snippet?: string
}

export interface PlanStep {
  id: string
  title: string
  status: "pending" | "in_progress" | "done" | "failed"
}

export interface ClarificationOption {
  label: string
  value?: string
  description?: string
}

export interface ClarificationQuestion {
  id: string
  header?: string
  question: string
  options?: ClarificationOption[]
  multiSelect?: boolean
  allowCustom?: boolean
}

export type ClarificationQuestionInput = string | ClarificationQuestion

export type MessagePart =
  | {
      type: "thinking"
      text: string
      durationMs?: number
    }
  | {
      type: "text"
      text: string
    }
  | {
      type: "tool_call"
      callId: string
      name: string
      kind?: string
      args: Record<string, unknown>
      status: "running" | "awaiting_approval" | "done" | "error" | "denied"
      output?: string
      diff?: string
      summary?: string
      durationMs?: number
      approvalId?: string
    }
  | {
      type: "plan"
      steps: PlanStep[]
    }
  | {
      type: "ask_user"
      requestId: string
      questions: ClarificationQuestionInput[]
      answers?: string[]
      status: "pending" | "answered"
    }
  | {
      type: "research"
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
  | {
      type: "handoff_divider"
      fromAgentName: string
      toAgentName: string
      strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
      coveredTurns: number
      omittedItems: number
    }
  | {
      type: "attachment"
      fileId: string
      kind: "document" | "image"
      name: string
      pageCount?: number
      mimeType?: string
      sizeBytes?: number
      width?: number
      height?: number
    }

export interface AgentMessage {
  id: string
  threadId: string
  role: "user" | "assistant" | "system"
  content: string
  parts: MessagePart[]
  sources?: Record<string, SourceItem>
  model?: string
  provider?: string
  runId?: string
  agentId?: string
  runFailedBeforeOutput?: boolean
  runOrdinal?: number
  durationMs?: number
  createdAt: string
}
