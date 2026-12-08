import { Type } from "typebox"
import { v4 as uuidv4 } from "uuid"
import type { AgentTool } from "@/server/agent/engine"
import type { ClarificationQuestion, PlanStep } from "@/types/agent"
import { normalizeClarificationQuestions } from "@/lib/clarification"
import { waitForUserAnswers } from "@/server/agent/runtime-store"

const ClarificationOptionSchema = Type.Union([
  Type.String(),
  Type.Object({
    label: Type.String({ description: "Short option label (prefix recommended choice with '(Recommended)')." }),
    value: Type.Optional(Type.String()),
    description: Type.Optional(Type.String({ description: "Optional concise description of this option." })),
  }),
])

const ClarificationQuestionSchema = Type.Union([
  Type.String(),
  Type.Object({
    id: Type.Optional(Type.String()),
    header: Type.Optional(Type.String({ description: "Short 1-2 word chip label, e.g. 'Scope', 'Format'." })),
    question: Type.String({ description: "The clarifying question to ask the user." }),
    options: Type.Optional(
      Type.Array(ClarificationOptionSchema, {
        description: "2-5 multiple-choice options. Put the recommended choice first.",
      })
    ),
    multiSelect: Type.Optional(Type.Boolean({ description: "Set true if the user can pick multiple options." })),
    allowCustom: Type.Optional(Type.Boolean({ description: "Defaults to true; allows typing a custom answer." })),
  }),
])

function normalizePlanStepStatus(raw: unknown): PlanStep["status"] {
  const s = typeof raw === "string" ? raw.trim().toLowerCase().replace(/[\s-]+/g, "_") : ""
  if (s === "done" || s === "completed" || s === "complete" || s === "finished") return "done"
  if (s === "in_progress" || s === "running" || s === "active" || s === "working") return "in_progress"
  if (s === "failed" || s === "error" || s === "cancelled" || s === "canceled") return "failed"
  return "pending"
}

export function createMetaTools(opts: {
  runId: string
  includePlan?: boolean
  onPlanUpdate: (steps: PlanStep[]) => void
  onAskUser: (requestId: string, questions: ClarificationQuestion[]) => void
  onAskUserAnswered: (requestId: string, answers: string[]) => void
}): AgentTool<any>[] {
  const tools: AgentTool<any>[] = []

  if (opts.includePlan !== false) {
    const updatePlanTool: AgentTool<any> = {
      name: "update_plan",
      label: "Update Plan",
      description:
        "Publish or update a visible step-by-step task checklist for complex multi-step work.",
      parameters: Type.Object({
        steps: Type.Array(
          Type.Object({
            id: Type.String(),
            title: Type.String(),
            status: Type.String({
              description: 'Step status: "pending", "in_progress", "done", or "failed".',
            }),
          })
        ),
      }),
      async execute(_toolCallId, params) {
        const rawSteps: Array<{ id?: unknown; title?: unknown; status?: unknown }> = Array.isArray(
          params.steps
        )
          ? params.steps
          : []
        const steps: PlanStep[] = rawSteps.map((s, idx) => ({
          id: typeof s.id === "string" && s.id.trim() ? s.id : String(idx + 1),
          title: typeof s.title === "string" ? s.title : "",
          status: normalizePlanStepStatus(s.status),
        }))
        opts.onPlanUpdate(steps)
        return {
          content: [{ type: "text", text: `Plan updated (${steps.length} steps).` }],
          details: { steps },
        }
      },
    }
    tools.push(updatePlanTool)
  }

  const askUserTool: AgentTool<any> = {
    name: "ask_user",
    label: "Ask User",
    description:
      "Pause execution and ask the user 1-4 concise clarifying questions when requirements are ambiguous. Prefer structured questions with 2-4 concrete multiple-choice options (with the recommended choice first). Returns the user's answers.",
    executionMode: "sequential",
    parameters: Type.Object({
      questions: Type.Array(ClarificationQuestionSchema, {
        description:
          "List of 1-4 structured clarifying questions (each with header, question, and optional multiple-choice options).",
      }),
    }),
    async execute(_toolCallId, params, signal) {
      const questions = normalizeClarificationQuestions(params.questions).slice(0, 4)
      if (questions.length === 0) {
        return {
          content: [{ type: "text", text: "No questions provided." }],
          details: {},
        }
      }

      const requestId = uuidv4()
      opts.onAskUser(requestId, questions)
      const answers = await waitForUserAnswers(requestId, opts.runId, signal)
      opts.onAskUserAnswered(requestId, answers)

      if (answers.length === 0) {
        return {
          content: [{ type: "text", text: "User skipped or cancelled the clarifying questions." }],
          details: { requestId, questions, answers: [] },
        }
      }

      const formatted = questions
        .map((q, i) => `Q: ${q.question}\nA: ${answers[i] || "(no answer)"}`)
        .join("\n\n")
      return {
        content: [{ type: "text", text: `User answers:\n\n${formatted}` }],
        details: { requestId, questions, answers },
      }
    },
  }
  tools.push(askUserTool)

  return tools
}
