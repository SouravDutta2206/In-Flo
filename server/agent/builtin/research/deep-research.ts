import { v4 as uuidv4 } from "uuid"
import { Agent } from "@/server/agent/engine"
import { CitationRegistry } from "@/server/agent/turns/citation-registry"
import { waitForUserAnswers } from "@/server/agent/interactions/run-interactions"
import { compactTranscriptForContextWindow } from "@/server/agent/builtin/compaction/compaction"
import { extractToolText } from "@/server/agent/turns/turn-formatting"
import {
  buildPiModel,
  completeTextWithMetadata,
  createTrackedStream,
  resolveThinkingLevelForModel,
} from "@/server/llm/adapters/pi-adapter"
import type { StopReason, Usage } from "@/server/llm/types"
import { createDocumentTools } from "@/server/tools/documents/document-tools"
import { createWebTools } from "@/server/tools/web/web-tools"
import { normalizeClarificationQuestions } from "@/shared/chat/clarification"
import type { ClarificationQuestion, MessagePart, SourceItem } from "@/shared/contracts/chat/messages"
import type { RunEvent } from "@/shared/contracts/runs/events"
import type { SelectedDocumentBank, UploadedFileContext } from "@/shared/contracts/documents"
import type { ThinkingLevel } from "@/shared/contracts/models"

type ResearchPart = Extract<MessagePart, { type: "research" }>

const FALLBACK_QUESTIONS: ClarificationQuestion[] = [
  {
    id: "focus",
    header: "Focus",
    question: "What specific angle of this topic matters most to you?",
    allowCustom: true,
    options: [
      {
        label: "(Recommended) Comprehensive overview",
        value: "Comprehensive overview",
        description: "Balanced coverage of key concepts, trends, and trade-offs",
      },
      {
        label: "Technical deep dive",
        value: "Technical deep dive",
        description: "Architecture, implementation details, and benchmarks",
      },
      {
        label: "Practical comparison",
        value: "Practical comparison",
        description: "Actionable pros, cons, and decision matrix",
      },
    ],
  },
  {
    id: "depth",
    header: "Depth",
    question: "What depth and format should the final report target?",
    allowCustom: true,
    options: [
      {
        label: "(Recommended) Executive + detailed sections",
        value: "Executive summary with detailed sections",
        description: "Quick takeaways up front, thorough evidence below",
      },
      {
        label: "Concise briefing",
        value: "Concise briefing",
        description: "Short, high-signal bullets and summary tables",
      },
    ],
  },
]

const SOURCE_BADGE: Record<string, string> = { kb: "Knowledge Base", both: "Web + Knowledge Base" }

export function extractJsonLoose(raw: string): unknown {
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/)
  const text = (fence ? fence[1] : raw).trim()
  try {
    return JSON.parse(text)
  } catch {
    for (const re of [/\[[\s\S]*\]/, /\{[\s\S]*\}/]) {
      const m = text.match(re)
      if (m) {
        try {
          return JSON.parse(m[0])
        } catch {
          /* continue */
        }
      }
    }
  }
  return null
}

export async function runDeepResearchFlow(opts: {
  runId: string
  userContent: string
  model: ReturnType<typeof buildPiModel>["model"]
  apiKey: string
  tavilyKey: string
  selectedDocumentBanks: SelectedDocumentBank[]
  attachedFiles: UploadedFileContext[]
  getAttachedFiles?: () => UploadedFileContext[]
  citations: CitationRegistry
  messageParts: MessagePart[]
  appendText: (delta: string) => void
  emit: (event: RunEvent) => void
  signal: AbortSignal
  onRequest: (response: {
    usage: Usage
    model: string
    provider: string
    prefixHash?: string
    stopReason: StopReason
  }) => void
}) {
  const {
    runId,
    userContent,
    model,
    apiKey,
    tavilyKey,
    selectedDocumentBanks,
    attachedFiles,
    getAttachedFiles,
    citations,
    messageParts,
    appendText,
    emit,
    signal,
  } = opts

  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const trackRequest: typeof opts.onRequest = (response) => {
    usage.inputTokens += response.usage?.input ?? 0
    usage.outputTokens += response.usage?.output ?? 0
    usage.cacheReadTokens += response.usage?.cacheRead ?? 0
    usage.cacheWriteTokens += response.usage?.cacheWrite ?? 0
    opts.onRequest(response)
  }
  const completePhase = async (
    systemPrompt: string,
    userPrompt: string,
    extra?: { thinkingLevel?: ThinkingLevel; onTextDelta?: (d: string) => void; requireComplete?: boolean }
  ) => {
    const { requireComplete, ...rest } = extra ?? {}
    const result = await completeTextWithMetadata({
      model,
      apiKey,
      signal,
      systemPrompt,
      userPrompt,
      ...rest,
    })
    trackRequest(result)
    signal.throwIfAborted()
    if (result.stopReason === "error" || result.stopReason === "aborted")
      throw new Error(result.errorMessage || "Research model completion failed")
    if (requireComplete) {
      if (!result.text.trim()) throw new Error("Research report generation returned empty output.")
      if (result.stopReason === "length") {
        const continuation = await completeTextWithMetadata({
          model,
          apiKey,
          signal,
          systemPrompt,
          userPrompt: `${userPrompt}\n\n[Partial report written so far — continue directly from where it was cut off without repeating earlier sections]\n${result.text.slice(-6000)}`,
          ...rest,
        })
        trackRequest(continuation)
        signal.throwIfAborted()
        if (
          continuation.stopReason === "error" ||
          continuation.stopReason === "aborted" ||
          continuation.stopReason === "length" ||
          !continuation.text.trim()
        ) {
          throw new Error(
            continuation.errorMessage || "Research report was truncated by the output token limit."
          )
        }
        return `${result.text}${continuation.text}`
      }
    }
    return result.text
  }

  const updateResearchPart = (
    patch: Partial<Omit<ResearchPart, "type">> & { phase: ResearchPart["phase"] }
  ) => {
    const idx = messageParts.findIndex((p) => p.type === "research")
    if (idx >= 0) messageParts[idx] = { ...(messageParts[idx] as ResearchPart), ...patch }
    else messageParts.push({ type: "research", ...patch })
    emit({ type: "research_update", ...patch })
  }

  // Phase A: Clarify
  updateResearchPart({ phase: "clarifying", statusMessage: "Generating clarifying questions..." })
  const clarifyRaw = await completePhase(
    'You are a research coordinator. Generate 2 to 3 concise clarifying questions with multiple-choice options to narrow the scope of the user\'s research request.\nReturn ONLY a JSON array: [{ "id": "scope", "header": "Scope", "question": "...", "options": [{ "label": "(Recommended) ...", "description": "..." }] }]',
    `Research topic: ${userContent}`
  )
  const parsedQ = extractJsonLoose(clarifyRaw)
  const normalizedQ = Array.isArray(parsedQ) ? normalizeClarificationQuestions(parsedQ).slice(0, 3) : []
  const questions = normalizedQ.length > 0 ? normalizedQ : FALLBACK_QUESTIONS

  const requestId = uuidv4()
  messageParts.push({ type: "ask_user", requestId, questions, status: "pending" })
  emit({ type: "ask_user", requestId, questions })

  const answers = await waitForUserAnswers(requestId, runId, signal)
  signal.throwIfAborted()

  const askIdx = messageParts.findIndex((p) => p.type === "ask_user" && p.requestId === requestId)
  if (askIdx >= 0)
    messageParts[askIdx] = {
      ...(messageParts[askIdx] as Extract<MessagePart, { type: "ask_user" }>),
      answers,
      status: "answered",
    }
  emit({ type: "ask_user_answered", requestId, answers })

  const resolveAttachedFiles = () => (getAttachedFiles ? getAttachedFiles() : attachedFiles)
  const activeDocs = resolveAttachedFiles()

  // Phase B: Plan
  updateResearchPart({ phase: "planning", statusMessage: "Creating structured research plan..." })
  const hasDocs = selectedDocumentBanks.length > 0 || activeDocs.length > 0
  const qaText = questions.map((q, i) => `Q: ${q.question}\nA: ${answers[i] || "No preference"}`).join("\n")
  const activeDocSummary =
    activeDocs.length > 0
      ? `\n\nAttached thread documents:\n${activeDocs
          .map((d) => `- ${d.name} (file_id: ${d.id}, ${d.pageCount ?? d.chunks} pages)`)
          .join("\n")}`
      : ""

  const planRaw = await completePhase(
    `You are a senior research planner. Break the topic into 3 to 5 focused sub-questions.\nReturn ONLY valid JSON: { "title": "Concise title", "sub_questions": [{ "question": "Sub-question text", "source": "web" | "kb" | "both" }] }\n${hasDocs ? 'Use "kb" or "both" when internal documents may be relevant.' : 'Use "web" for all sub-questions.'}`,
    `Topic: ${userContent}\n\nUser clarifications:\n${qaText}${activeDocSummary}`
  )
  const parsedPlan = extractJsonLoose(planRaw) as {
    title?: string
    sub_questions?: Array<{ question: string; source?: string }>
  } | null
  const subQuestions = parsedPlan?.sub_questions?.length
    ? parsedPlan.sub_questions.slice(0, 5)
    : [{ question: userContent, source: hasDocs ? "both" : "web" }]

  const planTitle = parsedPlan?.title || userContent.slice(0, 80)
  const planMd =
    `# Research Plan: ${planTitle}\n\n` +
    subQuestions
      .map(
        (sq, i) =>
          `${i + 1}. **${sq.question}**  \n   _Source: ${SOURCE_BADGE[sq.source || ""] || "Web Search"}_`
      )
      .join("\n\n")
  updateResearchPart({
    phase: "researching",
    planMd,
    statusMessage: `Investigating 0/${subQuestions.length} sub-questions...`,
  })

  // Phase C: Iterative Sub-Agent Research
  const onSourcesUpdated = (sources: Record<string, SourceItem>) => emit({ type: "sources", sources })
  const webTools = createWebTools({ tavilyApiKey: tavilyKey, citations, onSourcesUpdated })
  const docTools = createDocumentTools({
    selectedBankIds: selectedDocumentBanks.map((b) => b.id),
    attachedFiles: activeDocs,
    getAttachedFiles: resolveAttachedFiles,
    citations,
    onSourcesUpdated,
  })

  const noteBlocks: string[] = []
  for (let i = 0; i < subQuestions.length; i++) {
    signal.throwIfAborted()
    const sq = subQuestions[i]
    updateResearchPart({
      phase: "researching",
      planMd,
      statusMessage: `Investigating (${i + 1}/${subQuestions.length}): ${sq.question.slice(0, 80)}`,
    })

    const subTools =
      sq.source === "kb" && hasDocs
        ? docTools
        : sq.source === "both" && hasDocs
          ? [...webTools, ...docTools]
          : webTools
    let subTurns = 0,
      finding = ""
    const collectedEvidence: string[] = []

    const tracked = createTrackedStream()
    const researcher = new Agent({
      sessionId: `${runId}:research:${i}`,
      streamFn: tracked.streamFn,
      getApiKey: () => apiKey,
      toolExecution: "sequential",
      transformContext: async (messages) => compactTranscriptForContextWindow(messages, model.contextWindow),
      initialState: {
        systemPrompt:
          "You are a thorough research analyst. Run 1-2 targeted tool calls (`web_search` / `web_fetch` / `search_documents` / `grep_document` / `get_document_outline` / `read_document`) to gather evidence for the assigned sub-question, then STOP calling tools and write a thorough, evidence-backed summary with **Sources consulted** and **Findings**, preserving exact numbered citation IDs [N] from the tool results.",
        model,
        thinkingLevel: resolveThinkingLevelForModel(model, "off"),
        tools: subTools,
      },
      finishTurn: (turn) => (++subTurns >= 3 && turn.toolResults.length > 0 ? { action: "end" } : undefined),
    })

    const onSubAbort = () => researcher.abort()
    signal.addEventListener("abort", onSubAbort, { once: true })
    researcher.subscribe((ev) => {
      if (ev.type === "turn_start") finding = ""
      else if (ev.type === "message_update" && ev.assistantMessageEvent.type === "text_delta")
        finding += ev.assistantMessageEvent.delta
      else if (ev.type === "message_end" && ev.message.role === "assistant") {
        trackRequest({
          ...ev.message,
          prefixHash: tracked.getPrefixHash(),
          model: ev.message.responseModel ?? ev.message.model,
        })
      } else if (ev.type === "tool_execution_end" && !ev.isError) {
        const text = extractToolText(ev.result)
        if (text.trim()) collectedEvidence.push(`--- Tool: ${ev.toolName} ---\n${text.slice(0, 6000)}`)
      }
    })

    try {
      const subDocHint =
        (sq.source === "kb" || sq.source === "both") && activeDocs.length > 0
          ? `\n\nAvailable attached documents:\n${activeDocs.map((d) => `- ${d.name} (file_id: ${d.id})`).join("\n")}`
          : ""
      await researcher.prompt(`Investigate this sub-question thoroughly:\n\n${sq.question}${subDocHint}`)
      await researcher.waitForIdle()
      if (!finding.trim()) {
        for (let m = researcher.state.messages.length - 1; m >= 0; m--) {
          const msg = researcher.state.messages[m]
          if (msg.role === "assistant" && Array.isArray(msg.content)) {
            const txt = msg.content
              .filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n")
              .trim()
            if (txt) {
              finding = txt
              break
            }
          }
        }
      }
      if (!finding.trim() && collectedEvidence.length > 0 && !signal.aborted) {
        updateResearchPart({
          phase: "researching",
          planMd,
          statusMessage: `Distilling findings (${i + 1}/${subQuestions.length}): ${sq.question.slice(0, 70)}`,
        })
        try {
          finding = await completePhase(
            "You are a research analyst. Distill the provided search results into a concise, thorough finding answering the sub-question. Preserve ALL relevant inline bracketed citations like [1], [2] exactly as numbered in the evidence.",
            `Sub-question: ${sq.question}\n\nCollected evidence:\n\n${collectedEvidence.join("\n\n").slice(0, 18_000)}`,
            { thinkingLevel: "off" }
          )
        } catch (synthErr) {
          console.warn("[In-Flo Research] Sub-question synthesis fallback error:", synthErr)
          finding = collectedEvidence.join("\n\n").slice(0, 4000)
        }
      }
    } catch (err) {
      finding =
        collectedEvidence.length > 0
          ? collectedEvidence.join("\n\n").slice(0, 4000)
          : `Investigation encountered an error: ${err instanceof Error ? err.message : String(err)}`
    } finally {
      signal.removeEventListener("abort", onSubAbort)
    }

    noteBlocks.push(`### ${i + 1}. ${sq.question}\n\n${finding.trim() || "No findings retrieved."}`)
  }

  // Phase D: Report Synthesis
  const notesMd = noteBlocks.join("\n\n---\n\n")
  updateResearchPart({ phase: "writing", planMd, notesMd, statusMessage: "Synthesizing final report..." })
  let streamedReport = false
  const reportText = await completePhase(
    "You are an expert technical report writer. Synthesize the research plan and investigation notes into a well-structured Markdown report with:\n- **Executive Summary**\n- **Detailed Findings** (organized by sub-topic)\n- **Caveats & Open Questions**\n\nCRITICAL: Preserve all inline bracketed citations like [1], [2] from the investigation notes accurately so the user's UI renders interactive source cards.",
    `Original query: ${userContent}\n\n## Research Plan\n${planMd}\n\n## Investigation Notes\n${notesMd}`,
    {
      requireComplete: true,
      onTextDelta: (delta) => {
        streamedReport = true
        appendText(delta)
      },
    }
  )
  if (!streamedReport && reportText) appendText(reportText)
  updateResearchPart({ phase: "complete", planMd, notesMd, statusMessage: "Research complete" })
  return { reportText, planTitle, clarifications: answers, usage }
}
