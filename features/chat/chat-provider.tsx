"use client"

import { createStore } from "zustand/vanilla"
import { shallow } from "zustand/shallow"
import { ChatContext, ThreadContext } from "./use-chat"
import { useChatState } from "./use-chat-state"
import type React from "react"
import { useLayoutEffect, useState, useCallback } from "react"
import type { ChatContextType } from "@/features/chat/chat-contract"
import { useActiveRun } from "@/features/chat/streaming/use-active-run"
import { useAgentSelection } from "@/features/agents/selection/use-agent-selection"
import { useStreamLifecycle } from "@/features/chat/streaming/use-stream-lifecycle"
import { useBankCatalog } from "@/features/document-banks/catalog/use-bank-catalog"
import { useExternalAgents } from "@/features/agents/catalog/use-external-agents"
import { useBankSelection } from "@/features/document-banks/selection/use-bank-selection"
import { useRefreshSettings } from "@/features/settings/preferences/use-refresh-settings"
import { useLoadProjects } from "@/features/projects/listing/use-load-projects"
import { useLoadThreads } from "@/features/threads/listing/use-load-threads"
import { useRunStream } from "@/features/chat/streaming/use-run-stream"
import { useRunReconnection } from "@/features/chat/streaming/use-run-reconnection"
import { useRunStatusFeed } from "@/features/chat/streaming/use-run-status-feed"
import { useProjectActions } from "@/features/projects/management/use-project-actions"
import { usePreferences } from "@/features/settings/preferences/use-preferences"
import { useThreadSelection } from "@/features/threads/selection/use-thread-selection"
import { useCreateThread } from "@/features/threads/creation/use-create-thread"
import { useThreadActions } from "@/features/threads/management/use-thread-actions"
import { useStopRun } from "@/features/chat/interactions/use-stop-run"
import { useMessageQueue } from "@/features/chat/queue/use-message-queue"
import { useThreadRollback } from "@/features/threads/rollback/use-thread-rollback"
import { useRunInteractions } from "@/features/chat/interactions/use-run-interactions"
import { useSendMessage } from "@/features/chat/submission/use-send-message"
import { useMessageActions } from "@/features/chat/messages/actions/use-message-actions"

export function ChatProvider({ children }: { children: React.ReactNode }) {
  const state = useChatState()
  const {
    selectedAgentId,
    isGenerating,
    activeRunId,
    activeRunThreadId,
    canSteer,
    willQueue,
    queuedMessages,
    queueHeld,
    activeStartupStatus,
    isWaitingForUser,
    activeAgentConfigOptions,
  } = useActiveRun(state)

  const { setSelectedAgentId, setAgentConfigOverride, dismissAuthRequiredBanner } = useAgentSelection(state)

  const { detachCurrentStream } = useStreamLifecycle(state)

  const { fetchBanksCatalog } = useBankCatalog(state)

  const { refreshExternalAgents, discoverAgentCommands } = useExternalAgents(state)

  const { syncBanksFromThread, setSelectedDocumentBanks } = useBankSelection({ ...state, fetchBanksCatalog })

  const { refreshSettings } = useRefreshSettings(state)

  const { loadProjects } = useLoadProjects(state)

  const { loadThreads } = useLoadThreads({ ...state, syncBanksFromThread })

  const { consumeRunStream } = useRunStream({ ...state, refreshExternalAgents, loadThreads, loadProjects })

  const { attachToLiveRun } = useRunReconnection({ ...state, detachCurrentStream, consumeRunStream })

  useRunStatusFeed({ ...state, attachToLiveRun })

  const { addProject, deleteProjectById, togglePinProject } = useProjectActions(state)

  const { updatePreferences, toggleToolGroup, setApprovalPolicy } = usePreferences(state)

  const { selectThread, setActiveSpace } = useThreadSelection({
    ...state,
    fetchBanksCatalog,
    syncBanksFromThread,
    refreshExternalAgents,
    loadThreads,
    loadProjects,
    detachCurrentStream,
    attachToLiveRun,
    refreshSettings,
  })

  const { createNewThread, createEphemeralThread } = useCreateThread({ ...state, detachCurrentStream })

  const {
    unsettleThreadById,
    deleteThreadById,
    renameThreadById,
    togglePinThreadById,
    settleThreadById,
    deleteCurrentThread,
    updateThreadWorkspace,
  } = useThreadActions({ ...state, detachCurrentStream, updatePreferences, selectThread, addProject })

  const { stopRun } = useStopRun({ ...state, detachCurrentStream })

  const { removeQueuedSteer, removeQueuedMessage, editQueuedMessage, resumeQueue } = useMessageQueue(state)

  const { rollbackToTurn } = useThreadRollback({ ...state, loadProjects })

  const { refreshCurrentThreadFromServer, submitApproval, submitAnswers } = useRunInteractions(state)

  const { sendMessage } = useSendMessage({
    ...state,
    refreshExternalAgents,
    discoverAgentCommands,
    detachCurrentStream,
    consumeRunStream,
    refreshCurrentThreadFromServer,
    createNewThread,
  })

  const { editAndResendMessage, deleteMessagePair } = useMessageActions({ ...state, sendMessage })

  const {
    activeSpace,
    projects,
    threads,
    currentThread,
    settings,
    isLoading,
    webSearch,
    setWebSearch,
    deepResearch,
    setDeepResearch,
    enabledToolGroups,
    approvalPolicy,
    selectedDocumentBanks,
    threadRuns,
    queuedSteers,
    externalAgents,
    agentConfigOverrides,
    authRequiredBanner,
  } = state
  const refreshThreads = useCallback(() => loadThreads(false), [loadThreads])
  const value: ChatContextType = {
    activeSpace,
    setActiveSpace,
    projects,
    loadProjects,
    addProject,
    deleteProjectById,
    togglePinProject,
    threads,
    currentThread,
    settings,
    isLoading,
    isGenerating,
    canSteer,
    willQueue,
    queuedSteers,
    queuedMessages,
    queueHeld,
    threadRuns,
    activeRunId,
    activeRunThreadId,
    activeStartupStatus,
    isWaitingForUser,
    externalAgents,
    refreshExternalAgents,
    discoverAgentCommands,
    selectedAgentId,
    setSelectedAgentId,
    activeAgentConfigOptions,
    agentConfigOverrides,
    setAgentConfigOverride,
    authRequiredBanner,
    dismissAuthRequiredBanner,
    webSearch,
    setWebSearch,
    deepResearch,
    setDeepResearch,
    enabledToolGroups,
    toggleToolGroup,
    approvalPolicy,
    setApprovalPolicy,
    selectedDocumentBanks,
    setSelectedDocumentBanks,
    loadThreads: refreshThreads,
    selectThread,
    createNewThread,
    createEphemeralThread,
    renameThreadById,
    togglePinThreadById,
    settleThreadById,
    unsettleThreadById,
    deleteThreadById,
    deleteCurrentThread,
    updateThreadWorkspace,
    refreshSettings,
    updatePreferences,
    sendMessage,
    removeQueuedSteer,
    removeQueuedMessage,
    editQueuedMessage,
    resumeQueue,
    rollbackToTurn,
    editAndResendMessage,
    deleteMessagePair,
    stopRun,
    submitApproval,
    submitAnswers,
  }
  const [store] = useState(() => createStore<ChatContextType>(() => value))
  useLayoutEffect(() => {
    if (!shallow(store.getState(), value)) store.setState(value, true)
  })
  return (
    <ChatContext.Provider value={store}>
      <ThreadContext.Provider value={state.timeline}>{children}</ThreadContext.Provider>
    </ChatContext.Provider>
  )
}
