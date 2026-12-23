import { v4 as uuidv4 } from "uuid"
import type { PersistedImageRefBlock } from "@/shared/contracts/attachments"
import type { AssistantMessage, Message, Tool, ToolResultMessage } from "@/shared/contracts/llm-transcript"
import { getDb } from "@/server/db/core/connection"
import { nowIso, runInTransaction, stmt } from "@/server/db/core/primitives"

export interface TranscriptEntryPayloads {
  system_baseline: {
    content: string
    sections?: Record<string, string | null>
    toolsAdded?: Tool[]
    systemDate: string
  }
  system_patch: {
    content?: string
    sections?: Record<string, string | null>
    toolsAdded?: Tool[]
    toolsRemoved?: { name: string }[]
  }
  user_input: {
    userText: string
    handoffContext?: string
    turnMeta?: string[]
    retrievedEvidence?: string
    imageRefs?: PersistedImageRefBlock[]
    isSteer?: boolean
    renderedText: string
  }
  synthetic_continuation: { text: string }
  assistant_message: { message: AssistantMessage }
  tool_result: { message: ToolResultMessage }
  research_result: {
    query: string
    clarifications?: string[]
    planTitle?: string
    reportText: string
    model?: string
    provider?: string
  }
  compaction: {
    summaryText: string
    keepFromSequence: number
    compactedThroughEntryId: string
    compactedThroughMessageId: string
    compactedThroughOrdinal: number
    trackedFiles?: { read: string[]; modified: string[] }
    estimatedTokens: number
  }
  context_edit: { targetEntryId: string; action: "omit" | "replace"; replacementText?: string }
}

const roles = {
  system_baseline: "system",
  system_patch: "system",
  user_input: "user",
  synthetic_continuation: "user",
  assistant_message: "assistant",
  tool_result: "toolResult",
  research_result: "assistant",
  compaction: "user",
  context_edit: "system",
} as const satisfies Record<keyof TranscriptEntryPayloads, Message["role"]>

type TranscriptEntryType = keyof TranscriptEntryPayloads
type TypedEntry = {
  [K in TranscriptEntryType]: { entryType: K; content: TranscriptEntryPayloads[K] }
}[TranscriptEntryType]

type AppendInput = TypedEntry & {
  threadId: string
  sessionId: string
  runId?: string | null
  runOrdinal?: number
  messageId?: string | null
}
export type TranscriptEntryRecord = TypedEntry & {
  id: string
  threadId: string
  sessionId: string
  runId: string | null
  runOrdinal: number
  messageId: string | null
  sequence: number
  role: Message["role"]
  createdAt: string
}

type TranscriptRow = Omit<TranscriptEntryRecord, "content"> & { contentJson: string }
const columns = `id, thread_id AS threadId, session_id AS sessionId, run_id AS runId,
  run_ordinal AS runOrdinal, message_id AS messageId, sequence, entry_type AS entryType,
  role, content_json AS contentJson, created_at AS createdAt`

export function appendTranscriptEntry(input: AppendInput): TranscriptEntryRecord {
  const db = getDb()
  return runInTransaction(db, () => {
    const row = stmt(
      db,
      `INSERT INTO agent_transcript_entries (
        id, thread_id, session_id, run_id, run_ordinal, message_id, sequence, entry_type, role,
        content_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, (
        SELECT COALESCE(MAX(sequence), 0) + 1 FROM agent_transcript_entries WHERE thread_id = ? AND session_id = ?
      ), ?, ?, ?, ?) RETURNING ${columns}`
    ).get(
      uuidv4(),
      input.threadId,
      input.sessionId,
      input.runId ?? null,
      input.runOrdinal ?? 0,
      input.messageId ?? null,
      input.threadId,
      input.sessionId,
      input.entryType,
      roles[input.entryType],
      JSON.stringify(input.content),
      nowIso()
    ) as TranscriptRow
    return mapEntry(row)
  })
}

function mapEntry({ contentJson, ...row }: TranscriptRow): TranscriptEntryRecord {
  return { ...row, content: JSON.parse(contentJson) } as TranscriptEntryRecord
}

export function listTranscriptEntries(threadId: string, sessionId: string): TranscriptEntryRecord[] {
  return (
    stmt(
      getDb(),
      `SELECT ${columns} FROM agent_transcript_entries WHERE thread_id = ? AND session_id = ? ORDER BY sequence`
    ).all(threadId, sessionId) as TranscriptRow[]
  ).map(mapEntry)
}

export function getLatestTranscriptSequence(threadId: string, sessionId: string): number {
  const row = stmt(
    getDb(),
    "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM agent_transcript_entries WHERE thread_id = ? AND session_id = ?"
  ).get(threadId, sessionId) as { sequence: number }
  return row.sequence
}

export function hasTranscriptEntries(threadId: string, sessionId: string): boolean {
  return getLatestTranscriptSequence(threadId, sessionId) > 0
}

export function deleteTranscriptEntriesAfterOrdinal(threadId: string, targetRunOrdinal: number): void {
  stmt(getDb(), "DELETE FROM agent_transcript_entries WHERE thread_id = ? AND run_ordinal > ?").run(
    threadId,
    targetRunOrdinal
  )
}

export function deleteTranscriptEntriesByRunIds(threadId: string, runIds: string[]): void {
  stmt(
    getDb(),
    "DELETE FROM agent_transcript_entries WHERE thread_id = ? AND run_id IN (SELECT value FROM json_each(?))"
  ).run(threadId, JSON.stringify(runIds))
}

export function deleteTranscriptEntriesForThread(threadId: string): void {
  stmt(getDb(), "DELETE FROM agent_transcript_entries WHERE thread_id = ?").run(threadId)
}
