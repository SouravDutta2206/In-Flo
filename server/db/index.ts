export {
  type SqlParam,
  type ColSpec,
  stmt,
  dynamicUpdate,
  DATA_DIR,
  getDataDir,
  getDefaultWorkspaceFallback,
  nowIso,
  toInt,
  toJson,
  toOptJson,
  safeJsonParse,
  normalizeProviderId,
  runInTransaction,
} from "@/server/db/core/primitives"
export { getDb } from "@/server/db/core/connection"
export {
  KNOWN_PROVIDERS,
  getProviderApiKey,
  getAllProvidersRaw,
  updateProviderSettings,
} from "@/server/db/settings/providers"
export {
  getSettingValue,
  setSettingValue,
  getClientSettings,
  updateAppPreferences,
} from "@/server/db/settings/preferences"
export {
  listProjects,
  getProject,
  getProjectByPath,
  createProject,
  updateProject,
  deleteProject,
} from "@/server/db/projects/projects"
export {
  type ThreadMetadataUpdates,
  listThreads,
  getThreadById,
  getThreadRecentMessages,
  getThreadWithMessages,
  createThread,
  updateThreadMetadata,
  updateThread,
  deleteThread,
} from "@/server/db/conversations/threads"
export { searchThreadsFts } from "@/server/db/conversations/message-search"
export {
  addMessage,
  updateMessage,
  deleteMessageById,
  truncateThreadFromMessage,
  truncateThreadFromMessageWithMeta,
  deleteMessagePair,
  deleteMessagePairWithMeta,
} from "@/server/db/conversations/messages"
export {
  listDocumentBanks,
  getDocumentBank,
  attachDraftFiles,
  getBankFileId,
  createDocumentBank,
  renameDocumentBank,
  deleteDocumentBank,
} from "@/server/db/documents/document-banks"
export {
  type ChatDocumentMetaRecord,
  chatDocumentMetaToAttachment,
  buildAttachmentMessageParts,
  saveChatDocumentMeta,
  saveChatImageMeta,
  getChatAttachmentMeta,
  resolveThreadAttachments,
  listActiveThreadAttachments,
  listThreadAttachmentIds,
  bindDraftAttachmentsToThread,
  promoteChatAttachments,
  setThreadAttachmentState,
  releaseAllThreadAttachments,
  deleteStagedChatAttachments,
  pruneAbandonedStagedAttachments,
} from "@/server/db/documents/chat-attachments"
export { listExternalAgents, getExternalAgent, updateExternalAgent } from "@/server/db/agents/external-agents"
export {
  type AgentSessionRecord,
  type PersistedSessionAttachments,
  getAgentSession,
  listAgentSessionsForThread,
  getOrCreateAgentSession,
  updateAgentSession,
  resetAgentSessionsForThread,
} from "@/server/db/agents/sessions"
export {
  getNextRunOrdinal,
  getCurrentActiveMaxOrdinal,
  createRun,
  getRun,
  listRunsForThread,
  updateRun,
  computeThreadUsageTelemetry,
} from "@/server/db/runs/runs"
export {
  type ContextHandoffRecord,
  createContextHandoff,
  updateContextHandoff,
  getPendingHandoffForSession,
  supersedePendingHandoffs,
} from "@/server/db/recovery/handoff"
export {
  listQueuedMessages,
  enqueueMessage,
  updateQueuedMessage,
  removeQueuedMessage,
  popNextQueuedMessage,
  markQueuedMessageDispatched,
  requeueDispatchingMessage,
  setThreadQueueHeld,
  isThreadQueueHeld,
  countQueuedMessages,
  listThreadsWithQueuedMessages,
} from "@/server/db/runs/queue"
export {
  type CheckpointRecord,
  createCheckpoint,
  updateCheckpoint,
  listCheckpointsForThread,
  listFullCheckpointsForThread,
  getCheckpointForOrdinal,
  getEarliestActiveCheckpoint,
} from "@/server/db/recovery/checkpoints"
export {
  type ThreadCompactionRecord,
  getLatestCompaction,
  saveThreadCompaction,
} from "@/server/db/runs/compaction"
export { commitRollbackTransaction } from "@/server/db/recovery/rollback-transaction"
export { initializeDatabase } from "@/server/db/schema/initialize"

export {
  appendTranscriptEntry,
  deleteTranscriptEntriesAfterOrdinal,
  deleteTranscriptEntriesByRunIds,
  deleteTranscriptEntriesForThread,
  getLatestTranscriptSequence,
  hasTranscriptEntries,
  listTranscriptEntries,
  type TranscriptEntryPayloads,
  type TranscriptEntryRecord,
} from "@/server/db/agents/transcript-entries"
export {
  listRequestUsageForRun,
  listRequestUsageForThread,
  recordRequestUsage,
  type RequestUsageRecord,
} from "@/server/db/runs/request-usage"
