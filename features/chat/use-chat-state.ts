"use client"

import { useRef, useState } from "react"
import type {
  AcpConfigOption,
  ExternalAgentConfig,
  ApprovalPolicy,
} from "@/shared/contracts/agents/configuration"
import type { AgentStartupPhase, ThreadRunStatusSummary } from "@/shared/contracts/runs/status"
import type { ToolGroup } from "@/shared/contracts/settings"
import type { DocumentBank, SelectedDocumentBank } from "@/shared/contracts/documents"
import type { Project, WorkspaceSpace } from "@/shared/contracts/projects"
import type { QueuedSteerMessage } from "@/shared/contracts/runs/queue"
import { useStore } from "zustand"
import { createAttachmentReleaseTracker, createThreadStore } from "./streaming/thread-store"
import type { Thread } from "@/shared/contracts/threads"
import type { ExtendedSettings } from "@/features/chat/chat-contract"
import { BUILTIN_AGENT_ID, DEFAULT_SETTINGS } from "@/features/chat/chat-defaults"

export function useChatState() {
  const [activeSpace, setActiveSpaceState] = useState<WorkspaceSpace>("chat")
  const [projects, setProjects] = useState<Project[]>([])
  const [projectsLoaded, setProjectsLoaded] = useState(false)
  const [threads, setThreads] = useState<Thread[]>([])
  const [{ store: threadStore, timeline, currentThreadRef, setCurrentThread, updateLiveThread }] =
    useState(createThreadStore)
  const currentThread = useStore(threadStore, (state) => state.snapshot)
  const [settings, setSettings] = useState<ExtendedSettings>(DEFAULT_SETTINGS)
  const [isLoading, setIsLoading] = useState(true)
  const [webSearch, setWebSearch] = useState(false)
  const [deepResearch, setDeepResearch] = useState(false)
  const [enabledToolGroups, setEnabledToolGroups] = useState<ToolGroup[]>(["web", "documents", "coding"])
  const [approvalPolicy, setApprovalPolicyState] = useState<ApprovalPolicy>("ask")
  const [selectedDocumentBanks, setSelectedDocumentBanksState] = useState<SelectedDocumentBank[]>([])

  // Multi-thread background run state
  const [threadRuns, setThreadRuns] = useState<Record<string, ThreadRunStatusSummary>>({})
  const [attachedRunId, setAttachedRunId] = useState<string | null>(null)
  const [attachedThreadId, setAttachedThreadId] = useState<string | null>(null)
  const [liveStartupStatus, setLiveStartupStatus] = useState<{
    threadId: string
    phase: AgentStartupPhase
    agentId: string
    agentName: string
  } | null>(null)
  const [isRunSteerable, setIsRunSteerable] = useState(false)
  const [queuedSteers, setQueuedSteers] = useState<QueuedSteerMessage[]>([])

  // External ACP agents state
  const [externalAgents, setExternalAgents] = useState<ExternalAgentConfig[]>([])
  const [selectedAgentIdState, setSelectedAgentIdState] = useState<string>(BUILTIN_AGENT_ID)
  const [agentConfigOverrides, setAgentConfigOverrides] = useState<Record<string, string>>({})
  const [liveConfigOptions, setLiveConfigOptions] = useState<AcpConfigOption[]>([])
  const [authRequiredBanner, setAuthRequiredBanner] = useState<{
    agentId: string
    message: string
  } | null>(null)

  const attachedStreamRef = useRef<{
    threadId: string
    runId: string | null
    controller: AbortController
  } | null>(null)
  const threadRunsRef = useRef<Record<string, ThreadRunStatusSummary>>({})
  threadRunsRef.current = threadRuns
  const activeRunIdRef = useRef<string | null>(null)
  const activeRunThreadIdRef = useRef<string | null>(null)
  const isRunSteerableRef = useRef(false)
  const queuedSteersRef = useRef<QueuedSteerMessage[]>([])
  queuedSteersRef.current = queuedSteers
  const [attachmentReleases] = useState(createAttachmentReleaseTracker)
  const sentFileIdsInRunRef = useRef<Set<string>>(new Set())
  const activeSpaceRef = useRef<WorkspaceSpace>(activeSpace)
  activeSpaceRef.current = activeSpace
  // Only the latest navigation may replace the active thread after awaiting I/O.
  const navigationRef = useRef(0)
  const threadsRef = useRef<Thread[]>(threads)
  threadsRef.current = threads
  const banksCatalogRef = useRef<DocumentBank[]>([])
  const externalAgentsRef = useRef<ExternalAgentConfig[]>([])
  externalAgentsRef.current = externalAgents
  const selectedAgentIdRef = useRef<string>(BUILTIN_AGENT_ID)
  const attachToLiveRunRef = useRef<((threadId: string, runId: string) => Promise<void>) | null>(null)

  return {
    timeline,
    updateLiveThread,
    navigationRef,
    activeSpace,
    setActiveSpaceState,
    projects,
    setProjects,
    projectsLoaded,
    setProjectsLoaded,
    threads,
    setThreads,
    currentThread,
    setCurrentThread,
    settings,
    setSettings,
    isLoading,
    setIsLoading,
    webSearch,
    setWebSearch,
    deepResearch,
    setDeepResearch,
    enabledToolGroups,
    setEnabledToolGroups,
    approvalPolicy,
    setApprovalPolicyState,
    selectedDocumentBanks,
    setSelectedDocumentBanksState,
    threadRuns,
    setThreadRuns,
    attachedRunId,
    setAttachedRunId,
    attachedThreadId,
    setAttachedThreadId,
    liveStartupStatus,
    setLiveStartupStatus,
    isRunSteerable,
    setIsRunSteerable,
    queuedSteers,
    setQueuedSteers,
    externalAgents,
    setExternalAgents,
    selectedAgentIdState,
    setSelectedAgentIdState,
    agentConfigOverrides,
    setAgentConfigOverrides,
    liveConfigOptions,
    setLiveConfigOptions,
    authRequiredBanner,
    setAuthRequiredBanner,
    attachedStreamRef,
    threadRunsRef,
    activeRunIdRef,
    activeRunThreadIdRef,
    isRunSteerableRef,
    queuedSteersRef,
    sentFileIdsInRunRef,
    attachmentReleases,
    currentThreadRef,
    activeSpaceRef,
    threadsRef,
    banksCatalogRef,
    externalAgentsRef,
    selectedAgentIdRef,
    attachToLiveRunRef,
  }
}
export type ChatState = ReturnType<typeof useChatState>
