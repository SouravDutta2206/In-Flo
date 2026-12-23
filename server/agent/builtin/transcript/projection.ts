import type { TranscriptEntryRecord } from "@/server/db"
import type { AssistantMessage, Message } from "@/server/llm/types"
import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"
import { expandComposerCitations } from "@/shared/chat/composer-citation"
import {
  formatImageOmittedPlaceholder,
  hydrateBuiltinTranscriptImages,
  reconstructImageRefsFromMessageParts,
} from "@/server/agent/builtin/builtin-attachments"

type PiMessage = Message
type ImageBudget = Omit<Parameters<typeof hydrateBuiltinTranscriptImages>[0], "canonicalMessages">
export const TEXT_ONLY_PROJECTION: ImageBudget = {
  modelSupportsImages: false,
  currentTurnImageCount: 0,
  currentTurnImageBytes: 0,
}
export const COMPACTED_SUMMARY_PREFIX = "[Compacted Conversation Summary]\n"

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}
function summarizeAssistantFallbackText(parts: MessagePart[] | undefined): string {
  if (!Array.isArray(parts) || parts.length === 0) return ""
  const toolCalls = parts.filter(
    (p): p is Extract<MessagePart, { type: "tool_call" }> => p.type === "tool_call"
  )
  if (toolCalls.length > 0) {
    return `[Executed tools: ${toolCalls.map((tc) => `${tc.name}${tc.summary ? `(${tc.summary})` : ""}${tc.status === "error" || tc.status === "denied" ? ` [${tc.status}]` : ""}`).join(", ")}]`
  }
  return parts.some(
    (p) => p.type === "thinking" || p.type === "plan" || p.type === "html_render" || p.type === "ask_user"
  )
    ? "[Work in progress before follow-up]"
    : ""
}

export function convertHistoryToPiMessages(
  history: AgentMessage[],
  attachmentThreadId?: string | null
): PiMessage[] {
  const out: PiMessage[] = []
  for (const m of history) {
    const ts = new Date(m.createdAt).getTime() || 0
    if (m.role === "user") {
      const images = Array.isArray(m.parts)
        ? m.parts.filter(
            (part): part is Extract<MessagePart, { type: "attachment" }> =>
              part?.type === "attachment" && part.kind === "image" && typeof part.name === "string"
          )
        : []
      if (images.length) {
        const refs =
          attachmentThreadId === null ? [] : reconstructImageRefsFromMessageParts(images, attachmentThreadId)
        const imageBlocks = images.map(
          (part) =>
            refs.find((ref) => ref.fileId === part.fileId) ?? {
              type: "text",
              text: formatImageOmittedPlaceholder(part),
            }
        )
        out.push({
          role: "user",
          content: [{ type: "text", text: expandComposerCitations(m.content) }, ...imageBlocks],
          timestamp: ts,
        } as unknown as PiMessage)
      } else if (m.content?.trim()) {
        out.push({ role: "user", content: expandComposerCitations(m.content), timestamp: ts })
      }
    } else if (m.role === "assistant") {
      const text = m.content?.trim() ? m.content : summarizeAssistantFallbackText(m.parts)
      if (text) {
        out.push({
          role: "assistant",
          content: [{ type: "text", text }],
          api: "openai-completions",
          provider: m.provider || "openrouter",
          model: m.model || "unknown",
          usage: ZERO_USAGE,
          stopReason: "stop",
          timestamp: ts,
        })
      }
    }
  }
  return out
}

function projectEntry(entry: TranscriptEntryRecord, replacement?: string): Message | undefined {
  const timestamp = Date.parse(entry.createdAt) || 0
  switch (entry.entryType) {
    case "system_baseline":
    case "system_patch": {
      const { content, sections, toolsAdded } = entry.content
      return {
        role: "system",
        content: replacement ?? content ?? "",
        sections,
        toolsAdded,
        toolsRemoved: entry.entryType === "system_patch" ? entry.content.toolsRemoved : undefined,
        timestamp,
      }
    }
    case "user_input": {
      const text = replacement ?? entry.content.renderedText
      const refs = entry.content.imageRefs ?? []
      const content = refs.length ? [{ type: "text", text }, ...refs] : text
      // Persisted refs live in canonical history until the provider projection hydrates them.
      return { role: "user", content, timestamp } as Message
    }
    case "synthetic_continuation":
      return { role: "user", content: replacement ?? entry.content.text, timestamp }
    case "assistant_message": {
      const { message } = entry.content
      if (replacement === undefined) {
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          const text = message.content
            .filter(
              (b): b is Extract<(typeof message.content)[number], { type: "text" }> => b.type === "text"
            )
            .map((b) => b.text)
            .join("")
            .trim()
          if (!text) return message
          const suffix =
            message.stopReason === "aborted"
              ? "\n\n[Interrupted: user stopped this response before completion]"
              : "\n\n[Interrupted: response stopped early due to an error before completion]"
          return {
            ...message,
            content: [{ type: "text", text: `${text}${suffix}` }],
            usage: ZERO_USAGE,
            stopReason: "stop",
            errorMessage: undefined,
          }
        }
        return message
      }
      const toolCalls = message.content.filter((block) => block.type === "toolCall")
      return { ...message, content: [{ type: "text", text: replacement }, ...toolCalls] }
    }
    case "tool_result":
      return replacement === undefined
        ? entry.content.message
        : { ...entry.content.message, content: [{ type: "text", text: replacement }] }
    case "research_result":
      return {
        role: "assistant",
        content: [{ type: "text", text: replacement ?? entry.content.reportText }],
        api: "openai-completions",
        provider: entry.content.provider ?? "openrouter",
        model: entry.content.model ?? "unknown",
        usage: ZERO_USAGE,
        stopReason: "stop",
        timestamp,
      } satisfies AssistantMessage
    case "compaction":
      return {
        role: "user",
        content: COMPACTED_SUMMARY_PREFIX + (replacement ?? entry.content.summaryText),
        timestamp,
      }
    case "context_edit":
      return undefined
  }
}

export function projectTranscriptEntries(
  entries: readonly TranscriptEntryRecord[],
  opts: ImageBudget & { contextClearedAfterOrdinal?: number }
) {
  const clear = opts.contextClearedAfterOrdinal ?? 0
  const ordered = entries
    .filter((entry) => clear === 0 || entry.runOrdinal > clear)
    .sort((a, b) => a.sequence - b.sequence)
  const systemEntryIds = new Set(
    ordered
      .filter((entry) => entry.entryType === "system_baseline" || entry.entryType === "system_patch")
      .map((entry) => entry.id)
  )
  const compaction = ordered.findLast((entry) => entry.entryType === "compaction")
  const retained = compaction
    ? ordered.filter((entry) =>
        entry.entryType === "compaction"
          ? entry.id === compaction.id
          : entry.sequence >= compaction.content.keepFromSequence ||
            entry.entryType === "system_baseline" ||
            entry.entryType === "system_patch" ||
            (entry.entryType === "context_edit" && systemEntryIds.has(entry.content.targetEntryId))
      )
    : ordered
  const edits = new Map(
    retained
      .filter((entry) => entry.entryType === "context_edit")
      .map((entry) => [entry.content.targetEntryId, entry.content])
  )
  const activeEntries = retained.filter(
    (entry) => entry.entryType !== "context_edit" && edits.get(entry.id)?.action !== "omit"
  )
  const baseline = activeEntries.findLast((entry) => entry.entryType === "system_baseline")
  const wireEntries = activeEntries.filter((entry) => entry.id !== compaction?.id)
  if (compaction && activeEntries.includes(compaction)) {
    const firstDialogue = wireEntries.findIndex((entry) => entry.role !== "system")
    wireEntries.splice(firstDialogue < 0 ? wireEntries.length : firstDialogue, 0, compaction)
  }
  // Earlier baselines stored the entire prompt as text. A full section upgrade supersedes it.
  const upgraded =
    baseline &&
    !baseline.content.sections &&
    wireEntries.some((entry) => entry.entryType === "system_patch" && entry.content.sections?.identity)
  const maxInvalidationSeq = retained.reduce(
    (max, entry) =>
      entry.entryType === "compaction" || entry.entryType === "context_edit"
        ? Math.max(max, entry.sequence)
        : max,
    0
  )
  const canonicalMessages: Message[] = []
  let minUsageIndex = 0
  for (const entry of wireEntries) {
    const message = projectEntry(
      entry,
      upgraded && entry.id === baseline?.id ? "" : edits.get(entry.id)?.replacementText
    )
    if (!message) continue
    const idx = canonicalMessages.length
    canonicalMessages.push(message)
    if (maxInvalidationSeq > 0 && entry.sequence <= maxInvalidationSeq) {
      minUsageIndex = idx + 1
    }
  }
  const replacements = new Map<string, string>()
  for (const [targetId, edit] of edits) {
    if (edit.action === "replace" && edit.replacementText !== undefined) {
      replacements.set(targetId, edit.replacementText)
    }
  }
  return {
    activeEntries,
    canonicalMessages,
    minUsageIndex,
    replacements,
    systemDate: baseline?.content.systemDate,
    ...hydrateBuiltinTranscriptImages({ ...opts, canonicalMessages }),
  }
}

export function projectEphemeralHistory(history: AgentMessage[], opts: ImageBudget) {
  const canonicalMessages = convertHistoryToPiMessages(
    history.filter((message) => !message.runFailedBeforeOutput),
    null
  )
  return {
    activeEntries: [],
    canonicalMessages,
    minUsageIndex: 0,
    replacements: new Map<string, string>(),
    systemDate: undefined,
    ...hydrateBuiltinTranscriptImages({ ...opts, canonicalMessages }),
  }
}
