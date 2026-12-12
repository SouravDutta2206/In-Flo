"use client"

import type React from "react"
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { v4 as uuidv4 } from "uuid"
import { toast } from "sonner"
import { streamSSE } from "@/lib/sse"
import { threadTitleFromPrompt } from "@/lib/composer-citation"
import { useRightPanelStore } from "@/lib/right-panel-store"
import type {
  AcpConfigOption,
  AgentMessage,
  AgentStartupPhase,
  ApprovalDecision,
  ApprovalPolicy,
  AppSettingsClient,
  CacheRetention,
  DocumentBank,
  ExternalAgentConfig,
  MessagePart,
  Project,
  QueuedSteerMessage,
  QueuedTurn,
  RunEvent,
  SelectedDocumentBank,
  ThinkingLevel,
  Thread,
  ThreadRunStatusSummary,
  ToolGroup,
  UploadedFileContext,
  WorkspaceSpace,
} from "@/types/agent"

export interface ExtendedSettings extends AppSettingsClient {
  ollamaBaseUrl: string
  ollamaNumCtx: number
}

const ACTIVE_SPACE_STORAGE_KEY = "inflo:active-space"
const BUILTIN_AGENT_ID = "builtin"

interface SendOptions {
  forceQueue?: boolean
  onThreadCreated?: (threadId: string) => void
}

interface ChatContextType {
  activeSpace: WorkspaceSpace
  setActiveSpace: (space: WorkspaceSpace) => void
  projects: Project[]
  loadProjects: () => Promise<void>
  addProject: (
    rootPath: string,
    name?: string,
    options?: { createIfMissing?: boolean }
  ) => Promise<Project | null>
  deleteProjectById: (id: string) => Promise<void>
  togglePinProject: (id: string) => Promise<void>
  threads: Thread[]
  currentThread: Thread | null
  settings: ExtendedSettings
  isLoading: boolean
  isGenerating: boolean
  canSteer: boolean
  willQueue: boolean
  queuedSteers: QueuedSteerMessage[]
  queuedMessages: QueuedTurn[]
  queueHeld: boolean
  threadRuns: Record<string, ThreadRunStatusSummary>
  activeRunId: string | null
  activeRunThreadId: string | null
  activeStartupStatus: {
    phase: AgentStartupPhase
    agentId: string
    agentName: string
  } | null
  isWaitingForUser: boolean
  externalAgents: ExternalAgentConfig[]
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  selectedAgentId: string
  setSelectedAgentId: (agentId: string, initialOverrides?: Record<string, string>) => void
  activeAgentConfigOptions: AcpConfigOption[]
  agentConfigOverrides: Record<string, string>
  setAgentConfigOverride: (configId: string, value: string) => void
  authRequiredBanner: { agentId: string; message: string } | null
  dismissAuthRequiredBanner: () => void
  webSearch: boolean
  setWebSearch: (value: boolean) => void
  deepResearch: boolean
  setDeepResearch: (value: boolean) => void
  enabledToolGroups: ToolGroup[]
  toggleToolGroup: (group: ToolGroup) => void
  approvalPolicy: ApprovalPolicy
  setApprovalPolicy: (policy: ApprovalPolicy) => void
  selectedDocumentBanks: SelectedDocumentBank[]
  setSelectedDocumentBanks: React.Dispatch<React.SetStateAction<SelectedDocumentBank[]>>
  loadThreads: () => Promise<void>
  selectThread: (id: string) => Promise<Thread | null>
  createNewThread: (opts?: {
    space?: WorkspaceSpace
    projectId?: string | null
  }) => Promise<Thread | null>
  createEphemeralThread: () => Thread
  renameThreadById: (id: string, title: string) => Promise<void>
  togglePinThreadById: (id: string) => Promise<void>
  settleThreadById: (id: string) => Promise<void>
  unsettleThreadById: (id: string) => Promise<void>
  deleteThreadById: (id: string) => Promise<void>
  deleteCurrentThread: () => Promise<void>
  updateThreadWorkspace: (workspacePath: string) => Promise<void>
  refreshSettings: () => Promise<void>
  updatePreferences: (patch: {
    activeModel?: string
    activeProvider?: string
    thinkingLevel?: ThinkingLevel
    geminiFreeTier?: boolean
    nvidiaRateLimit?: boolean
    defaultWorkspace?: string
    approvalPolicy?: ApprovalPolicy
    enabledToolGroups?: ToolGroup[]
    cacheRetention?: CacheRetention
    idleCompactionEnabled?: boolean
    ollamaBaseUrl?: string
    ollamaNumCtx?: number
  }) => Promise<void>
  sendMessage: (
    content: string,
    files?: UploadedFileContext[],
    opts?: SendOptions
  ) => Promise<void>
  removeQueuedSteer: (steerId: string) => Promise<string | null>
  removeQueuedMessage: (queuedId: string) => Promise<void>
  editQueuedMessage: (queuedId: string, content: string) => Promise<void>
  resumeQueue: () => Promise<void>
  rollbackToTurn: (targetRunOrdinal: number) => Promise<boolean>
  editAndResendMessage: (messageId: string, newContent: string) => Promise<void>
  deleteMessagePair: (messageId: string) => Promise<void>
  stopRun: () => Promise<void>
  submitApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  submitAnswers: (requestId: string, answers: string[]) => Promise<void>
}

const DEFAULT_SETTINGS: ExtendedSettings = {
  providers: [],
  activeModel: "",
  activeProvider: "",
  thinkingLevel: "medium",
  geminiFreeTier: false,
  nvidiaRateLimit: false,
  defaultWorkspace: "",
  approvalPolicy: "ask",
  enabledToolGroups: ["web", "documents", "coding"],
  cacheRetention: "short",
  idleCompactionEnabled: false,
  ollamaBaseUrl: "http://127.0.0.1:11434",
  ollamaNumCtx: 32768,
}

const ChatContext = createContext<ChatContextType | undefined>(undefined)

function isActiveRunStatus(status?: string): boolean {
  return status === "starting" || status === "running" || status === "waiting_input"
}

export function ChatProvider({ children }: { children: React.ReactNode }) {
  const [activeSpace, setActiveSpaceState] = useState<WorkspaceSpace>("chat")
  const [projects, setProjects] = useState<Project[]>([])
  const [threads, setThreads] = useState<Thread[]>([])
  const [currentThread, setCurrentThread] = useState<Thread | null>(null)
  const [settings, setSettings] = useState<ExtendedSettings>(DEFAULT_SETTINGS)
  const [isLoading, setIsLoading] = useState(true)
  const [webSearch, setWebSearch] = useState(false)
  const [deepResearch, setDeepResearch] = useState(false)
  const [enabledToolGroups, setEnabledToolGroups] = useState<ToolGroup[]>([
    "web",
    "documents",
    "coding",
  ])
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
  const sentFileIdsInRunRef = useRef<Set<string>>(new Set())
  const currentThreadRef = useRef<Thread | null>(null)
  currentThreadRef.current = currentThread
  const activeSpaceRef = useRef<WorkspaceSpace>(activeSpace)
  activeSpaceRef.current = activeSpace
  const threadsRef = useRef<Thread[]>(threads)
  threadsRef.current = threads
  const banksCatalogRef = useRef<DocumentBank[]>([])
  const externalAgentsRef = useRef<ExternalAgentConfig[]>([])
  externalAgentsRef.current = externalAgents
  const selectedAgentIdRef = useRef<string>(BUILTIN_AGENT_ID)
  const attachToLiveRunRef = useRef<((threadId: string, runId: string) => Promise<void>) | null>(
    null
  )

  // Effective selectedAgentId: Chat space ALWAYS uses built-in agent
  const selectedAgentId =
    activeSpace === "code" && !currentThread?.ephemeral ? selectedAgentIdState : BUILTIN_AGENT_ID
  selectedAgentIdRef.current = selectedAgentId

  const selectedExternalAgent = useMemo(
    () => externalAgents.find((a) => a.id === selectedAgentId && a.enabled) ?? null,
    [externalAgents, selectedAgentId]
  )

  const activeAgentConfigOptions = useMemo<AcpConfigOption[]>(() => {
    if (selectedAgentId === BUILTIN_AGENT_ID) return []
    if (liveConfigOptions.length > 0) return liveConfigOptions
    return selectedExternalAgent?.advertisedConfigOptions || []
  }, [liveConfigOptions, selectedAgentId, selectedExternalAgent])

  const currentThreadRun = currentThread ? threadRuns[currentThread.id] ?? null : null
  const isGenerating = Boolean(
    currentThread &&
      ((currentThreadRun && isActiveRunStatus(currentThreadRun.status)) ||
        (attachedThreadId === currentThread.id && attachedRunId !== null))
  )

  const activeRunId =
    (currentThreadRun && isActiveRunStatus(currentThreadRun.status)
      ? currentThreadRun.runId
      : null) ||
    (attachedThreadId === currentThread?.id ? attachedRunId : null)

  const activeRunThreadId = isGenerating ? (currentThread?.id ?? null) : null
  activeRunIdRef.current = activeRunId
  activeRunThreadIdRef.current = activeRunThreadId

  const activeStartupStatus = useMemo<{
    phase: AgentStartupPhase
    agentId: string
    agentName: string
  } | null>(() => {
    if (!currentThread || !isGenerating) return null
    if (liveStartupStatus && liveStartupStatus.threadId === currentThread.id) {
      return {
        phase: liveStartupStatus.phase,
        agentId: liveStartupStatus.agentId,
        agentName: liveStartupStatus.agentName,
      }
    }
    if (currentThreadRun?.startupPhase && currentThreadRun.startupAgentName) {
      return {
        phase: currentThreadRun.startupPhase,
        agentId: currentThreadRun.agentId,
        agentName: currentThreadRun.startupAgentName,
      }
    }
    return null
  }, [currentThread, isGenerating, liveStartupStatus, currentThreadRun])

  const activeRunningAgentId = currentThreadRun?.agentId || selectedAgentId
  const canSteer = Boolean(
    isGenerating &&
      isRunSteerable &&
      !(activeSpace === "chat" && deepResearch) &&
      activeRunId &&
      currentThread &&
      activeRunningAgentId === selectedAgentId
  )
  const willQueue = Boolean(isGenerating && !canSteer)

  const queuedMessages = currentThread?.queuedMessages || []
  const queueHeld = Boolean(currentThreadRun?.queueHeld ?? currentThread?.queueHeld)

  const isWaitingForUser = useMemo(() => {
    if (currentThreadRun?.waitingForUser) return true
    const lastMsg = currentThread?.messages?.[currentThread.messages.length - 1]
    if (!lastMsg?.parts) return false
    return lastMsg.parts.some(
      (p) =>
        (p.type === "ask_user" && p.status === "pending") ||
        (p.type === "tool_call" && p.status === "awaiting_approval")
    )
  }, [currentThread, currentThreadRun?.waitingForUser])

  const setSelectedAgentId = useCallback(
    (agentId: string, initialOverrides?: Record<string, string>) => {
      const switchingAgent = agentId !== selectedAgentIdRef.current
      setSelectedAgentIdState(agentId)
      if (switchingAgent) {
        setLiveConfigOptions([])
        setAgentConfigOverrides(initialOverrides ? { ...initialOverrides } : {})
        setAuthRequiredBanner(null)
      } else if (initialOverrides) {
        setAgentConfigOverrides((prev) => ({ ...prev, ...initialOverrides }))
      }
      const cur = currentThreadRef.current
      if (switchingAgent && cur && !cur.ephemeral && cur.space === "code") {
        setCurrentThread((prev) =>
          prev && prev.id === cur.id ? { ...prev, activeAgentId: agentId } : prev
        )
        void fetch(`/api/threads/${cur.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ activeAgentId: agentId }),
        }).catch(() => {})
      }
    },
    []
  )

  const setAgentConfigOverride = useCallback((configId: string, value: string) => {
    setAgentConfigOverrides((prev) => ({ ...prev, [configId]: value }))
  }, [])

  const dismissAuthRequiredBanner = useCallback(() => setAuthRequiredBanner(null), [])

  // Detach only the client SSE reader (NEVER cancels the server-side background run)
  const detachCurrentStream = useCallback(() => {
    if (attachedStreamRef.current) {
      attachedStreamRef.current.controller.abort()
      attachedStreamRef.current = null
    }
    setAttachedRunId(null)
    setAttachedThreadId(null)
    setLiveStartupStatus(null)
    setQueuedSteers([])
  }, [])

  // Load initial active space from localStorage
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY)
      if (saved === "chat" || saved === "code") {
        setActiveSpaceState(saved)
        activeSpaceRef.current = saved
      }
    } catch {
      // ignore storage errors
    }
  }, [])

  const fetchBanksCatalog = useCallback(async (): Promise<DocumentBank[]> => {
    try {
      const res = await fetch("/api/document-banks")
      if (!res.ok) return banksCatalogRef.current
      const data = await res.json()
      const banks: DocumentBank[] = Array.isArray(data) ? data : data.banks || []
      banksCatalogRef.current = banks
      return banks
    } catch {
      return banksCatalogRef.current
    }
  }, [])

  const refreshExternalAgents = useCallback(async (probePassive = false) => {
    try {
      const url = probePassive ? "/api/agents?probe=passive" : "/api/agents"
      const res = await fetch(url, { cache: "no-store" })
      if (!res.ok) return
      const data = (await res.json()) as { agents?: ExternalAgentConfig[] }
      if (Array.isArray(data.agents)) {
        const agents = data.agents
        setExternalAgents(agents)
        // Clear cached live session options so newly probed/refreshed advertised models show immediately
        setLiveConfigOptions([])
        // Dismiss stale auth-required banner once its agent becomes authenticated
        setAuthRequiredBanner((prev) => {
          if (!prev) return null
          const match = agents.find((a) => a.id === prev.agentId)
          return match?.authStatus?.status === "authenticated" ? null : prev
        })
        // If the currently selected external agent was disabled, fall back cleanly to built-in
        const curAgentId = selectedAgentIdRef.current
        if (curAgentId !== BUILTIN_AGENT_ID) {
          const curExt = agents.find((a) => a.id === curAgentId)
          if (!curExt || !curExt.enabled) {
            setSelectedAgentIdState(BUILTIN_AGENT_ID)
            setAgentConfigOverrides({})
          }
        }
      }
    } catch (err) {
      console.error("Failed to load external agents:", err)
    }
  }, [])

  const syncBanksFromThread = useCallback(
    async (thread: Thread | null) => {
      if (!thread || !thread.selectedBankIds || thread.selectedBankIds.length === 0) {
        setSelectedDocumentBanksState([])
        return
      }
      const catalog =
        banksCatalogRef.current.length > 0 ? banksCatalogRef.current : await fetchBanksCatalog()
      const byId = new Map(catalog.map((b) => [b.id, b]))
      const resolved: SelectedDocumentBank[] = thread.selectedBankIds
        .map((id) => byId.get(id))
        .filter((b): b is DocumentBank => Boolean(b))
        .map((b) => ({ id: b.id, name: b.name }))
      setSelectedDocumentBanksState(resolved)
    },
    [fetchBanksCatalog]
  )

  const setSelectedDocumentBanks: React.Dispatch<React.SetStateAction<SelectedDocumentBank[]>> =
    useCallback((action) => {
      setSelectedDocumentBanksState((prev) => {
        const next = typeof action === "function" ? action(prev) : action
        const cur = currentThreadRef.current
        if (cur && !cur.ephemeral) {
          const ids = next.map((b) => b.id)
          void fetch(`/api/threads/${cur.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ selectedBankIds: ids }),
          }).catch(() => {})
        }
        return next
      })
    }, [])

  const refreshSettings = useCallback(async () => {
    try {
      const res = await fetch("/api/settings")
      if (!res.ok) return
      const data = (await res.json()) as ExtendedSettings
      setSettings(data)
      if (data.approvalPolicy) setApprovalPolicyState(data.approvalPolicy)
      if (Array.isArray(data.enabledToolGroups)) setEnabledToolGroups(data.enabledToolGroups)
    } catch (err) {
      console.error("Failed to load settings:", err)
    }
  }, [])

  const loadProjects = useCallback(async () => {
    try {
      const res = await fetch("/api/projects")
      if (!res.ok) return
      const data = (await res.json()) as { projects: Project[] }
      setProjects(data.projects || [])
    } catch (err) {
      console.error("Failed to load projects:", err)
    }
  }, [])

  const loadThreads = useCallback(
    async (selectFirst = false) => {
      setIsLoading(true)
      try {
        const res = await fetch("/api/threads?archived=1")
        if (!res.ok) return
        const data = (await res.json()) as { threads: Thread[] }
        const list = data.threads || []
        setThreads(list)
        if (selectFirst && list.length > 0) {
          const targetSpace = activeSpaceRef.current
          const preferred =
            list.find((t) => t.space === targetSpace && !t.archived) ||
            list.find((t) => !t.archived) ||
            list[0]
          const detailRes = await fetch(`/api/threads/${preferred.id}`)
          if (detailRes.ok) {
            const full = (await detailRes.json()) as Thread
            setCurrentThread(full)
            setActiveSpaceState(full.space)
            activeSpaceRef.current = full.space
            setAgentConfigOverrides({})
            if (full.space === "code" && full.activeAgentId) {
              const ext = externalAgentsRef.current.find((a) => a.id === full.activeAgentId)
              const canUse =
                full.activeAgentId === BUILTIN_AGENT_ID || !ext || ext.enabled
              setSelectedAgentIdState(canUse ? full.activeAgentId : BUILTIN_AGENT_ID)
            }
            await syncBanksFromThread(full)
            // Reattach live run if /api/runs/status snapshot arrived before initial thread loaded
            const liveStatus = threadRunsRef.current[full.id]
            if (liveStatus?.runId && isActiveRunStatus(liveStatus.status)) {
              void attachToLiveRunRef.current?.(full.id, liveStatus.runId)
            }
          }
        }
      } finally {
        setIsLoading(false)
      }
    },
    [syncBanksFromThread]
  )

  // Shared SSE consumer for both newly dispatched runs AND reattached background runs
  const consumeRunStream = useCallback(
    async (opts: {
      res: Response
      threadId: string
      isEphemeral: boolean
      initialAssistantId: string
      controller: AbortController
    }) => {
      const { res, threadId, isEphemeral, controller } = opts
      let activeAssistantId = opts.initialAssistantId
      let thinkingStart: number | null = null
      const toolNamesByCallId = new Map<string, string>()

      const settleOpenAssistantParts = (
        parts: MessagePart[],
        fallbackStatus: "done" | "error"
      ): MessagePart[] => {
        let changed = false
        const next = parts.map((p): MessagePart => {
          if (
            p.type === "tool_call" &&
            (p.status === "running" || p.status === "awaiting_approval")
          ) {
            changed = true
            return { ...p, status: fallbackStatus, approvalId: undefined }
          }
          if (p.type === "ask_user" && p.status === "pending") {
            changed = true
            return { ...p, status: "answered", answers: p.answers ?? [] }
          }
          return p
        })
        return changed ? next : parts
      }

      const updateAssistant = (updater: (msg: AgentMessage) => AgentMessage) => {
        const currentId = activeAssistantId
        if (!currentId) return
        setCurrentThread((prev) => {
          if (!prev || prev.id !== threadId) return prev
          const msgs = prev.messages || []
          const exists = msgs.some((m) => m.id === currentId)
          if (!exists) {
            const placeholder: AgentMessage = {
              id: currentId,
              threadId,
              role: "assistant",
              content: "",
              parts: [],
              createdAt: new Date().toISOString(),
            }
            return { ...prev, messages: [...msgs, updater(placeholder)] }
          }
          return {
            ...prev,
            messages: msgs.map((m) => (m.id === currentId ? updater(m) : m)),
          }
        })
      }

      try {
        await streamSSE<RunEvent>(res, (event) => {
          if (controller.signal.aborted) return

          switch (event.type) {
            case "run_started": {
              if (attachedStreamRef.current?.controller === controller) {
                attachedStreamRef.current.runId = event.runId
              }
              setAttachedRunId(event.runId)
              setAttachedThreadId(threadId)
              const steerable = event.steerable !== false
              isRunSteerableRef.current = steerable
              setIsRunSteerable(steerable)
              if (event.messageId && event.messageId !== activeAssistantId) {
                const prevId = activeAssistantId
                activeAssistantId = event.messageId
                setCurrentThread((prev) => {
                  if (!prev || prev.id !== threadId) return prev
                  const msgs = prev.messages || []
                  if (msgs.some((m) => m.id === event.messageId)) {
                    // Reattach from afterSeq=0: reset content/parts so replayed deltas are idempotent
                    return {
                      ...prev,
                      messages: msgs
                        .filter((m) => !prevId || m.id !== prevId || m.id === event.messageId)
                        .map((m) =>
                          m.id === event.messageId
                            ? {
                                ...m,
                                content: "",
                                parts: [],
                                model: event.model || m.model,
                                provider: event.provider || m.provider,
                                agentId: event.agentId || m.agentId,
                                runOrdinal: event.runOrdinal ?? m.runOrdinal,
                              }
                            : m
                        ),
                    }
                  }
                  if (prevId && msgs.some((m) => m.id === prevId)) {
                    return {
                      ...prev,
                      messages: msgs.map((m) =>
                        m.id === prevId
                          ? {
                              ...m,
                              id: event.messageId,
                              model: event.model,
                              provider: event.provider,
                              agentId: event.agentId,
                              runOrdinal: event.runOrdinal,
                            }
                          : m
                      ),
                    }
                  }
                  const freshPlaceholder: AgentMessage = {
                    id: event.messageId,
                    threadId,
                    role: "assistant",
                    content: "",
                    parts: [],
                    model: event.model,
                    provider: event.provider,
                    runId: event.runId,
                    agentId: event.agentId,
                    runOrdinal: event.runOrdinal,
                    createdAt: new Date().toISOString(),
                  }
                  return { ...prev, messages: [...msgs, freshPlaceholder] }
                })
              }
              break
            }

            case "handoff_applied":
              updateAssistant((m) => {
                if (m.parts.some((p) => p.type === "handoff_divider")) return m
                return {
                  ...m,
                  parts: [
                    {
                      type: "handoff_divider",
                      fromAgentName: event.fromAgentName,
                      toAgentName: event.toAgentName,
                      strategy: event.strategy,
                      coveredTurns: event.coveredTurns,
                      omittedItems: event.omittedItems,
                    },
                    ...m.parts,
                  ],
                }
              })
              break

            case "session_phase":
              setLiveStartupStatus(
                event.phase
                  ? {
                      threadId,
                      phase: event.phase,
                      agentId: event.agentId,
                      agentName: event.agentName,
                    }
                  : null
              )
              break

            case "config_options_updated":
              setLiveConfigOptions(event.configOptions)
              break

            case "queue_updated":
              setCurrentThread((prev) =>
                prev && prev.id === threadId
                  ? { ...prev, queuedMessages: event.queued, queueHeld: event.queueHeld }
                  : prev
              )
              break

            case "checkpoint_ready":
              setCurrentThread((prev) => {
                if (!prev || prev.id !== threadId) return prev
                const existing = prev.checkpoints || []
                const filtered = existing.filter((c) => c.id !== event.checkpoint.id)
                return { ...prev, checkpoints: [...filtered, event.checkpoint] }
              })
              break

            case "auth_required":
              setAuthRequiredBanner({ agentId: event.agentId, message: event.message })
              void refreshExternalAgents(false)
              break

            case "steer_queued":
              setQueuedSteers((prev) =>
                prev.some((q) => q.id === event.steerId)
                  ? prev
                  : [...prev, { id: event.steerId, content: event.content, createdAt: event.createdAt }]
              )
              break

            case "steer_removed":
              setQueuedSteers((prev) => prev.filter((q) => q.id !== event.steerId))
              break

            case "steer_delivered": {
              setQueuedSteers((prev) => prev.filter((q) => q.id !== event.steerId))
              const prevActiveId = activeAssistantId
              activeAssistantId = ""
              thinkingStart = null
              setCurrentThread((prev) => {
                if (!prev || prev.id !== threadId) return prev
                let nextMsgs = [...(prev.messages || [])]
                if (event.previousAssistantMessage) {
                  const idx = nextMsgs.findIndex(
                    (m) => m.id === prevActiveId || m.id === event.previousAssistantMessage!.id
                  )
                  if (idx >= 0) nextMsgs[idx] = event.previousAssistantMessage
                  else nextMsgs.push(event.previousAssistantMessage)
                } else if (event.discardEmptyAssistantId) {
                  nextMsgs = nextMsgs.filter(
                    (m) => m.id !== event.discardEmptyAssistantId && m.id !== prevActiveId
                  )
                }
                if (!nextMsgs.some((m) => m.id === event.message.id)) {
                  nextMsgs.push(event.message)
                }
                return { ...prev, messages: nextMsgs }
              })
              break
            }

            case "assistant_turn_started":
              activeAssistantId = event.messageId
              thinkingStart = null
              setCurrentThread((prev) => {
                if (!prev || prev.id !== threadId) return prev
                const msgs = prev.messages || []
                if (msgs.some((m) => m.id === event.messageId)) return prev
                const nextPlaceholder: AgentMessage = {
                  id: event.messageId,
                  threadId,
                  role: "assistant",
                  content: "",
                  parts: [],
                  model: event.model,
                  provider: event.provider,
                  createdAt: new Date().toISOString(),
                }
                return { ...prev, messages: [...msgs, nextPlaceholder] }
              })
              break

            case "thinking_delta":
              setLiveStartupStatus((prev) => (prev?.threadId === threadId ? null : prev))
              if (thinkingStart === null) thinkingStart = Date.now()
              updateAssistant((m) => {
                const parts = [...m.parts]
                const last = parts[parts.length - 1]
                if (last && last.type === "thinking") {
                  parts[parts.length - 1] = {
                    ...last,
                    text: last.text + event.delta,
                    durationMs: Math.max(100, Date.now() - (thinkingStart || Date.now())),
                  }
                } else {
                  parts.push({ type: "thinking", text: event.delta, durationMs: 0 })
                }
                return { ...m, parts }
              })
              break

            case "thinking_done":
              thinkingStart = null
              updateAssistant((m) => {
                const parts = [...m.parts]
                for (let i = parts.length - 1; i >= 0; i--) {
                  if (parts[i].type === "thinking") {
                    parts[i] = { ...parts[i], durationMs: event.durationMs } as MessagePart
                    break
                  }
                }
                return { ...m, parts }
              })
              break

            case "text_delta":
              thinkingStart = null
              setLiveStartupStatus((prev) => (prev?.threadId === threadId ? null : prev))
              updateAssistant((m) => {
                const parts = [...m.parts]
                const last = parts[parts.length - 1]
                if (last && last.type === "text") {
                  parts[parts.length - 1] = { ...last, text: last.text + event.delta }
                } else {
                  parts.push({ type: "text", text: event.delta })
                }
                return { ...m, content: m.content + event.delta, parts }
              })
              break

            case "tool_start":
              thinkingStart = null
              setLiveStartupStatus((prev) => (prev?.threadId === threadId ? null : prev))
              toolNamesByCallId.set(event.callId, event.name)
              updateAssistant((m) => {
                const parts = [...m.parts]
                const idx = parts.findIndex(
                  (p) => p.type === "tool_call" && p.callId === event.callId
                )
                const prevTool =
                  idx >= 0 && parts[idx].type === "tool_call"
                    ? (parts[idx] as Extract<MessagePart, { type: "tool_call" }>)
                    : null
                // Never overwrite an active approval prompt or an already settled tool back to "running"
                const preservedStatus =
                  prevTool &&
                  (prevTool.status === "awaiting_approval" ||
                    prevTool.status === "done" ||
                    prevTool.status === "error" ||
                    prevTool.status === "denied")
                    ? prevTool.status
                    : "running"
                const nextPart: MessagePart = {
                  type: "tool_call",
                  callId: event.callId,
                  name: event.name,
                  args: event.args,
                  status: preservedStatus,
                  approvalId:
                    preservedStatus === "awaiting_approval" ? prevTool?.approvalId : undefined,
                  summary: event.summary ?? prevTool?.summary,
                  diff: prevTool?.diff,
                  output: prevTool?.output,
                  durationMs: prevTool?.durationMs,
                }
                if (idx >= 0) parts[idx] = nextPart
                else parts.push(nextPart)
                return { ...m, parts }
              })
              break

            case "tool_approval_required":
              thinkingStart = null
              setLiveStartupStatus((prev) => (prev?.threadId === threadId ? null : prev))
              toolNamesByCallId.set(event.callId, event.name)
              updateAssistant((m) => {
                const parts = [...m.parts]
                const idx = parts.findIndex(
                  (p) => p.type === "tool_call" && p.callId === event.callId
                )
                const nextPart: MessagePart = {
                  type: "tool_call",
                  callId: event.callId,
                  name: event.name,
                  args: event.args,
                  status: "awaiting_approval",
                  diff: event.diff,
                  summary: event.summary,
                  approvalId: event.approvalId,
                }
                if (idx >= 0) parts[idx] = nextPart
                else parts.push(nextPart)
                return { ...m, parts }
              })
              break

            case "tool_approval_resolved":
              updateAssistant((m) => ({
                ...m,
                parts: m.parts.map((p) =>
                  p.type === "tool_call" && p.callId === event.callId
                    ? {
                        ...p,
                        status: event.decision === "deny" ? "denied" : "running",
                        approvalId: undefined,
                      }
                    : p
                ),
              }))
              break

            case "tool_update":
              updateAssistant((m) => ({
                ...m,
                parts: m.parts.map((p) =>
                  p.type === "tool_call" && p.callId === event.callId
                    ? { ...p, output: event.append ? (p.output ?? "") + event.output : event.output }
                    : p
                ),
              }))
              break

            case "tool_end": {
              const endedToolName = toolNamesByCallId.get(event.callId)
              updateAssistant((m) => ({
                ...m,
                sources: event.sources ? { ...(m.sources || {}), ...event.sources } : m.sources,
                parts: m.parts.map((p) =>
                  p.type === "tool_call" && p.callId === event.callId
                    ? {
                        ...p,
                        status: event.status,
                        output: event.output,
                        diff: event.diff ?? p.diff,
                        durationMs: event.durationMs,
                        approvalId: undefined,
                      }
                    : p
                ),
              }))
              if (
                !endedToolName ||
                endedToolName === "write_file" ||
                endedToolName === "edit_file" ||
                endedToolName === "run_command" ||
                endedToolName === "save_to_document_bank"
              ) {
                useRightPanelStore.getState().bumpRefreshTick()
              }
              break
            }

            case "plan_update":
              thinkingStart = null
              setLiveStartupStatus((prev) => (prev?.threadId === threadId ? null : prev))
              updateAssistant((m) => {
                const parts = [...m.parts]
                const idx = parts.findIndex((p) => p.type === "plan")
                if (idx >= 0) parts[idx] = { type: "plan", steps: event.steps }
                else parts.push({ type: "plan", steps: event.steps })
                return { ...m, parts }
              })
              break

            case "ask_user":
              thinkingStart = null
              setLiveStartupStatus((prev) => (prev?.threadId === threadId ? null : prev))
              updateAssistant((m) => ({
                ...m,
                parts: [
                  ...m.parts,
                  {
                    type: "ask_user",
                    requestId: event.requestId,
                    questions: event.questions,
                    status: "pending",
                  },
                ],
              }))
              break

            case "ask_user_answered":
              updateAssistant((m) => ({
                ...m,
                parts: m.parts.map((p) =>
                  p.type === "ask_user" && p.requestId === event.requestId
                    ? { ...p, answers: event.answers, status: "answered" }
                    : p
                ),
              }))
              break

            case "research_update":
              updateAssistant((m) => {
                const parts = [...m.parts]
                const idx = parts.findIndex((p) => p.type === "research")
                if (idx >= 0 && parts[idx].type === "research") {
                  const prev = parts[idx] as Extract<MessagePart, { type: "research" }>
                  parts[idx] = {
                    ...prev,
                    phase: event.phase,
                    statusMessage: event.statusMessage ?? prev.statusMessage,
                    planMd: event.planMd ?? prev.planMd,
                    notesMd: event.notesMd ?? prev.notesMd,
                  }
                } else {
                  parts.push({
                    type: "research",
                    phase: event.phase,
                    statusMessage: event.statusMessage,
                    planMd: event.planMd,
                    notesMd: event.notesMd,
                  })
                }
                return { ...m, parts }
              })
              break

            case "html_render":
              updateAssistant((m) => ({
                ...m,
                parts: [
                  ...m.parts,
                  {
                    type: "html_render",
                    id: event.id,
                    title: event.title,
                    html: event.html,
                    height: event.height,
                  },
                ],
              }))
              break

            case "sources":
              updateAssistant((m) => ({
                ...m,
                sources: { ...(m.sources || {}), ...event.sources },
              }))
              break

            case "run_complete":
            case "run_interrupted": {
              thinkingStart = null
              const fallbackStatus = event.type === "run_interrupted" ? "error" : "done"
              const rawFinal = event.message
              const finalMsg = rawFinal
                ? {
                    ...rawFinal,
                    parts: settleOpenAssistantParts(rawFinal.parts || [], fallbackStatus),
                  }
                : undefined
              if (finalMsg) {
                setCurrentThread((prev) => {
                  if (!prev || prev.id !== threadId) return prev
                  const msgs = prev.messages || []
                  const idx = msgs.findIndex(
                    (m) => m.id === activeAssistantId || m.id === finalMsg.id
                  )
                  if (idx >= 0) {
                    const next = [...msgs]
                    next[idx] = finalMsg
                    return { ...prev, messages: next }
                  }
                  return { ...prev, messages: [...msgs, finalMsg] }
                })
              } else {
                updateAssistant((m) => ({
                  ...m,
                  parts: settleOpenAssistantParts(m.parts, fallbackStatus),
                }))
              }
              break
            }

            case "run_error":
              thinkingStart = null
              toast.error(event.error)
              updateAssistant((m) => ({
                ...m,
                content: m.content || `Error: ${event.error}`,
                parts:
                  m.parts.length > 0
                    ? settleOpenAssistantParts(m.parts, "error")
                    : [{ type: "text", text: `**Error:** ${event.error}` }],
              }))
              break
          }
        })

        // Refresh persisted thread & sidebar metadata if we stayed on this thread
        if (!isEphemeral && !controller.signal.aborted) {
          void loadThreads(false)
          if (currentThreadRef.current?.space === "code") {
            void loadProjects()
            useRightPanelStore.getState().bumpRefreshTick()
          }
          if (currentThreadRef.current?.id === threadId) {
            const synced = await fetch(`/api/threads/${threadId}`)
            if (synced.ok && currentThreadRef.current?.id === threadId) {
              setCurrentThread((await synced.json()) as Thread)
            }
          }
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          // Detached cleanly when switching threads
        } else {
          const msg = err instanceof Error ? err.message : "Stream disconnected"
          toast.error(msg)
          updateAssistant((m) => ({
            ...m,
            parts: settleOpenAssistantParts(m.parts, "error"),
          }))
        }
      } finally {
        if (attachedStreamRef.current?.controller === controller) {
          attachedStreamRef.current = null
          setAttachedRunId(null)
          setAttachedThreadId(null)
          setLiveStartupStatus(null)
          setIsRunSteerable(false)
          isRunSteerableRef.current = false
          setQueuedSteers([])
          sentFileIdsInRunRef.current.clear()
        }
      }
    },
    [loadProjects, loadThreads, refreshExternalAgents]
  )

  // Losslessly attach to a live background run on the currently viewed thread
  const attachToLiveRun = useCallback(
    async (threadId: string, runId: string) => {
      if (
        attachedStreamRef.current &&
        attachedStreamRef.current.threadId === threadId &&
        attachedStreamRef.current.runId === runId
      ) {
        return
      }
      detachCurrentStream()
      const controller = new AbortController()
      attachedStreamRef.current = { threadId, runId, controller }
      setAttachedRunId(runId)
      setAttachedThreadId(threadId)

      try {
        // Sync thread messages & queue strip first so auto-drained queued turns show their user message
        void fetch(`/api/threads/${threadId}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((fresh: Thread | null) => {
            if (!fresh || currentThreadRef.current?.id !== threadId) return
            setCurrentThread((prev) => {
              if (!prev || prev.id !== threadId) return prev
              const prevMsgs = prev.messages || []
              const existingIds = new Set(prevMsgs.map((m) => m.id))
              const missingUsers = (fresh.messages || []).filter(
                (m) => m.role === "user" && !existingIds.has(m.id)
              )
              let nextMsgs = prevMsgs
              if (missingUsers.length > 0) {
                // Insert missing user messages BEFORE the live run's assistant message so order is preserved
                const runAssistantIdx = prevMsgs.findIndex(
                  (m) => m.role === "assistant" && m.runId === runId
                )
                nextMsgs =
                  runAssistantIdx >= 0
                    ? [
                        ...prevMsgs.slice(0, runAssistantIdx),
                        ...missingUsers,
                        ...prevMsgs.slice(runAssistantIdx),
                      ]
                    : [...prevMsgs, ...missingUsers]
              }
              return {
                ...prev,
                queuedMessages: fresh.queuedMessages || [],
                queueHeld: fresh.queueHeld,
                messages: nextMsgs,
              }
            })
          })
          .catch(() => {})

        const res = await fetch(
          `/api/threads/${threadId}/runs/stream?runId=${encodeURIComponent(runId)}&afterSeq=0`,
          { signal: controller.signal }
        )
        if (!res.ok) {
          if (attachedStreamRef.current?.controller === controller) {
            detachCurrentStream()
          }
          return
        }
        const headerRunId = res.headers.get("x-inflo-run-id")
        if (headerRunId && attachedStreamRef.current?.controller === controller) {
          attachedStreamRef.current.runId = headerRunId
          setAttachedRunId(headerRunId)
        }

        await consumeRunStream({
          res,
          threadId,
          isEphemeral: false,
          initialAssistantId: "",
          controller,
        })
      } catch {
        if (attachedStreamRef.current?.controller === controller) {
          detachCurrentStream()
        }
      }
    },
    [consumeRunStream, detachCurrentStream]
  )
  attachToLiveRunRef.current = attachToLiveRun

  // Global SSE subscription for simultaneous multi-thread status badges & auto-reattach
  useEffect(() => {
    const es = new EventSource("/api/runs/status")

    const applyStatus = (summary: ThreadRunStatusSummary) => {
      setThreadRuns((prev) => {
        if (!isActiveRunStatus(summary.status) && summary.queuedCount === 0) {
          if (!(summary.threadId in prev)) return prev
          const copy = { ...prev }
          delete copy[summary.threadId]
          return copy
        }
        return { ...prev, [summary.threadId]: summary }
      })

      // Auto-attach if a background or auto-drained queued run starts on the currently viewed thread
      const viewed = currentThreadRef.current
      if (
        viewed &&
        viewed.id === summary.threadId &&
        summary.runId &&
        isActiveRunStatus(summary.status)
      ) {
        const attached = attachedStreamRef.current
        const alreadyHandlingSameThread = Boolean(
          attached &&
            attached.threadId === summary.threadId &&
            (attached.runId === summary.runId || attached.runId === null)
        )
        if (!alreadyHandlingSameThread) {
          void attachToLiveRun(summary.threadId, summary.runId)
        }
      }

      // Refresh thread if a background run settled while we weren't streaming it directly
      if (viewed && viewed.id === summary.threadId && !isActiveRunStatus(summary.status)) {
        if (!attachedStreamRef.current || attachedStreamRef.current.threadId !== summary.threadId) {
          void fetch(`/api/threads/${summary.threadId}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((fresh) => {
              if (fresh && currentThreadRef.current?.id === summary.threadId) {
                setCurrentThread(fresh as Thread)
              }
            })
            .catch(() => {})
        }
      }
    }

    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as
          | { type: "snapshot"; threads: ThreadRunStatusSummary[] }
          | { type: "update"; thread: ThreadRunStatusSummary }
        if (msg.type === "snapshot" && Array.isArray(msg.threads)) {
          const next: Record<string, ThreadRunStatusSummary> = {}
          for (const t of msg.threads) {
            if (isActiveRunStatus(t.status) || t.queuedCount > 0) {
              next[t.threadId] = t
            }
          }
          setThreadRuns(next)
          // Reattach on page reload if the initially viewed thread has an active run!
          const viewed = currentThreadRef.current
          if (viewed && next[viewed.id]?.runId && isActiveRunStatus(next[viewed.id].status)) {
            void attachToLiveRun(viewed.id, next[viewed.id].runId!)
          }
        } else if (msg.type === "update" && msg.thread) {
          applyStatus(msg.thread)
        }
      } catch {
        // ignore parse errors
      }
    }

    return () => {
      es.close()
    }
  }, [attachToLiveRun])

  const addProject = useCallback(
    async (
      rootPath: string,
      name?: string,
      options?: { createIfMissing?: boolean }
    ): Promise<Project | null> => {
      try {
        const res = await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rootPath,
            name,
            ...(options?.createIfMissing ? { createIfMissing: true } : {}),
          }),
        })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        toast.error(err.error || "Failed to add project folder")
        return null
      }
      const created = (await res.json()) as Project
      setProjects((prev) => {
        const filtered = prev.filter((p) => p.id !== created.id)
        return [created, ...filtered]
      })
      toast.success(`Added project "${created.name}"`)
      return created
    } catch (err) {
      console.error("Failed to add project:", err)
      return null
    }
  }, [])

  const deleteProjectById = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/projects/${id}`, { method: "DELETE" })
      if (!res.ok) return
      setProjects((prev) => prev.filter((p) => p.id !== id))
    } catch (err) {
      console.error("Failed to delete project:", err)
    }
  }, [])

  const togglePinProject = useCallback(async (id: string) => {
    setProjects((prev) => {
      const target = prev.find((p) => p.id === id)
      if (!target) return prev
      const nextPinned = !target.pinned
      void fetch(`/api/projects/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: nextPinned }),
      }).catch(() => {})
      return prev
        .map((p) => (p.id === id ? { ...p, pinned: nextPinned } : p))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned))
    })
  }, [])

  const updatePreferences = useCallback(
    async (patch: {
      activeModel?: string
      activeProvider?: string
      thinkingLevel?: ThinkingLevel
      geminiFreeTier?: boolean
      nvidiaRateLimit?: boolean
      defaultWorkspace?: string
      approvalPolicy?: ApprovalPolicy
      enabledToolGroups?: ToolGroup[]
      cacheRetention?: CacheRetention
      idleCompactionEnabled?: boolean
      ollamaBaseUrl?: string
      ollamaNumCtx?: number
    }) => {
      try {
        const res = await fetch("/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        })
        if (!res.ok) return
        const data = (await res.json()) as ExtendedSettings
        setSettings(data)
        if (data.approvalPolicy) setApprovalPolicyState(data.approvalPolicy)
        if (Array.isArray(data.enabledToolGroups)) setEnabledToolGroups(data.enabledToolGroups)
      } catch (err) {
        console.error("Failed to update preferences:", err)
      }
    },
    []
  )

  const toggleToolGroup = useCallback(
    (group: ToolGroup) => {
      setEnabledToolGroups((prev) => {
        const next = prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]
        void updatePreferences({ enabledToolGroups: next })
        return next
      })
    },
    [updatePreferences]
  )

  const setApprovalPolicy = useCallback(
    (policy: ApprovalPolicy) => {
      setApprovalPolicyState(policy)
      void updatePreferences({ approvalPolicy: policy })
    },
    [updatePreferences]
  )

  const selectThread = useCallback(
    async (id: string): Promise<Thread | null> => {
      // Detach ONLY the old thread's SSE reader — background runs keep executing!
      if (attachedStreamRef.current && attachedStreamRef.current.threadId !== id) {
        detachCurrentStream()
      }
      setAuthRequiredBanner(null)
      setLiveConfigOptions([])
      setAgentConfigOverrides({})
      setIsLoading(true)
      try {
        const res = await fetch(`/api/threads/${id}`)
        if (!res.ok) return null
        const data = (await res.json()) as Thread
        setCurrentThread(data)
        if (data.space === "chat" || data.space === "code") {
          setActiveSpaceState(data.space)
          activeSpaceRef.current = data.space
          try {
            window.localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, data.space)
          } catch {
            // ignore
          }
        }
        const rawThreadAgentId =
          data.space === "code" ? data.activeAgentId || BUILTIN_AGENT_ID : BUILTIN_AGENT_ID
        const threadExtAgent =
          rawThreadAgentId !== BUILTIN_AGENT_ID
            ? externalAgentsRef.current.find((a) => a.id === rawThreadAgentId)
            : null
        const resolvedThreadAgentId =
          rawThreadAgentId === BUILTIN_AGENT_ID || !threadExtAgent || threadExtAgent.enabled
            ? rawThreadAgentId
            : BUILTIN_AGENT_ID
        setSelectedAgentIdState(resolvedThreadAgentId)
        await syncBanksFromThread(data)

        // Automatically reattach to live stream if this thread is running in the background
        const liveStatus = threadRunsRef.current[id]
        if (liveStatus?.runId && isActiveRunStatus(liveStatus.status)) {
          void attachToLiveRun(id, liveStatus.runId)
        }
        return data
      } finally {
        setIsLoading(false)
      }
    },
    [attachToLiveRun, detachCurrentStream, syncBanksFromThread]
  )

  const setActiveSpace = useCallback(
    (space: WorkspaceSpace) => {
      if (space === activeSpaceRef.current) return
      setActiveSpaceState(space)
      activeSpaceRef.current = space
      try {
        window.localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, space)
      } catch {
        // ignore
      }
      if (space === "chat") {
        setSelectedAgentIdState(BUILTIN_AGENT_ID)
      }
      if (
        currentThreadRef.current &&
        !currentThreadRef.current.ephemeral &&
        currentThreadRef.current.space !== space
      ) {
        const match = threadsRef.current.find((t) => t.space === space && !t.archived)
        if (match) {
          void selectThread(match.id)
        } else {
          detachCurrentStream()
          setCurrentThread(null)
          setSelectedDocumentBanksState([])
        }
      }
    },
    [detachCurrentStream, selectThread]
  )

  useEffect(() => {
    void refreshSettings()
    void refreshExternalAgents(false)
    void loadProjects()
    void fetchBanksCatalog()
    void loadThreads(true)
  }, [refreshSettings, refreshExternalAgents, loadProjects, fetchBanksCatalog, loadThreads])

  const createNewThread = useCallback(
    async (opts?: { space?: WorkspaceSpace; projectId?: string | null }): Promise<Thread | null> => {
      const targetSpace = opts?.space ?? activeSpaceRef.current
      let projectId: string | null = opts?.projectId ?? null
      let workspacePath: string | undefined

      if (targetSpace === "code") {
        const chosenProject = projectId
          ? projects.find((p) => p.id === projectId)
          : projects[0]
        if (chosenProject) {
          projectId = chosenProject.id
          workspacePath = chosenProject.rootPath
        } else if (settings.defaultWorkspace) {
          workspacePath = settings.defaultWorkspace
        }
      }

      const creatingFromDraft = !currentThreadRef.current && activeSpaceRef.current === targetSpace &&
        (targetSpace === "chat" || workspacePath === (projects[0]?.rootPath || settings.defaultWorkspace || undefined))
      try {
        const res = await fetch("/api/threads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            space: targetSpace,
            projectId,
            workspacePath,
            selectedBankIds: selectedDocumentBanks.map((b) => b.id),
            model: settings.activeModel || undefined,
            provider: settings.activeProvider || undefined,
          }),
        })
        if (!res.ok) return null
        const created = (await res.json()) as Thread
        if (creatingFromDraft && !currentThreadRef.current && activeSpaceRef.current === created.space) {
          useRightPanelStore.getState().moveDraftPanelToThread(created.space, created.id)
        }
        detachCurrentStream()
        setThreads((prev) => [created, ...prev])
        setCurrentThread(created)
        setActiveSpaceState(created.space)
        activeSpaceRef.current = created.space
        try {
          window.localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, created.space)
        } catch {
          // ignore
        }
        return created
      } catch (err) {
        console.error("Failed to create thread:", err)
        return null
      }
    },
    [
      detachCurrentStream,
      projects,
      selectedDocumentBanks,
      settings.activeModel,
      settings.activeProvider,
      settings.defaultWorkspace,
    ]
  )

  const createEphemeralThread = useCallback((): Thread => {
    detachCurrentStream()
    const now = new Date().toISOString()
    const ephemeralThread: Thread = {
      id: `ephemeral-${uuidv4()}`,
      title: "New Thread",
      space: "chat",
      projectId: null,
      workspacePath: null,
      selectedBankIds: [],
      pinned: false,
      archived: false,
      ephemeral: true,
      model: settings.activeModel || null,
      provider: settings.activeProvider || null,
      activeAgentId: BUILTIN_AGENT_ID,
      lastEditedBranch: null,
      lastMessageAt: null,
      messages: [],
      createdAt: now,
      updatedAt: now,
    }
    setCurrentThread(ephemeralThread)
    currentThreadRef.current = ephemeralThread
    setSelectedDocumentBanksState([])
    return ephemeralThread
  }, [detachCurrentStream, settings.activeModel, settings.activeProvider])

  const renameThreadById = useCallback(async (id: string, title: string) => {
    const trimmed = title.trim()
    if (!trimmed) return
    try {
      const res = await fetch(`/api/threads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: trimmed }),
      })
      if (!res.ok) return
      setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, title: trimmed } : t)))
      setCurrentThread((prev) => (prev && prev.id === id ? { ...prev, title: trimmed } : prev))
    } catch (err) {
      console.error("Failed to rename thread:", err)
    }
  }, [])

  const togglePinThreadById = useCallback(async (id: string) => {
    const target = threadsRef.current.find((t) => t.id === id)
    if (!target) return
    const nextPinned = !target.pinned
    try {
      const res = await fetch(`/api/threads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pinned: nextPinned }),
      })
      if (!res.ok) return
      setThreads((prev) =>
        prev
          .map((t) => (t.id === id ? { ...t, pinned: nextPinned } : t))
          .sort((a, b) => {
            if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned)
            return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
          })
      )
      setCurrentThread((prev) => (prev && prev.id === id ? { ...prev, pinned: nextPinned } : prev))
    } catch (err) {
      console.error("Failed to pin thread:", err)
    }
  }, [])

  const unsettleThreadById = useCallback(async (id: string) => {
    setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, archived: false } : t)))
    setCurrentThread((prev) => (prev && prev.id === id ? { ...prev, archived: false } : prev))
    try {
      await fetch(`/api/threads/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: false }),
      })
    } catch (err) {
      console.error("Failed to unsettle thread:", err)
    }
  }, [])

  const settleThreadById = useCallback(
    async (id: string) => {
      const target = threadsRef.current.find((t) => t.id === id)
      const shouldSwitch = currentThreadRef.current?.id === id
      const nextActive = shouldSwitch
        ? threadsRef.current.find(
            (t) => t.id !== id && !t.archived && t.space === activeSpaceRef.current
          )
        : undefined

      setThreads((prev) =>
        prev.map((t) => (t.id === id ? { ...t, archived: true, pinned: false } : t))
      )

      if (shouldSwitch) {
        if (nextActive) {
          void selectThread(nextActive.id)
        } else {
          detachCurrentStream()
          setCurrentThread(null)
          setSelectedDocumentBanksState([])
        }
      }

      try {
        await fetch(`/api/threads/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ archived: true, pinned: false }),
        })
        toast(target ? `Settled "${target.title}"` : "Thread settled", {
          action: {
            label: "Undo",
            onClick: () => {
              void unsettleThreadById(id)
            },
          },
        })
      } catch (err) {
        console.error("Failed to settle thread:", err)
      }
    },
    [detachCurrentStream, selectThread, unsettleThreadById]
  )

  const deleteThreadById = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/threads/${id}`, { method: "DELETE" })
        if (!res.ok && res.status !== 404) throw new Error(`Delete returned ${res.status}`)
        useRightPanelStore.getState().removeThreadPanel(id)
        const shouldSwitch = currentThreadRef.current?.id === id
        const nextInSpace = shouldSwitch
          ? threadsRef.current.find(
              (t) => t.id !== id && t.space === activeSpaceRef.current && !t.archived
            )
          : undefined

        setThreads((prev) => prev.filter((t) => t.id !== id))

        if (shouldSwitch) {
          if (nextInSpace) {
            void selectThread(nextInSpace.id)
          } else {
            detachCurrentStream()
            setCurrentThread(null)
            setSelectedDocumentBanksState([])
          }
        }
      } catch (err) {
        console.error("Failed to delete thread:", err)
        toast.error("Failed to delete the conversation")
      }
    },
    [detachCurrentStream, selectThread]
  )

  const deleteCurrentThread = useCallback(async () => {
    const cur = currentThreadRef.current
    if (!cur) return
    if (cur.ephemeral) {
      useRightPanelStore.getState().removeThreadPanel(cur.id)
      const nextInSpace = threadsRef.current.find(
        (t) => t.space === activeSpaceRef.current && !t.archived
      )
      if (nextInSpace) {
        await selectThread(nextInSpace.id)
      } else {
        detachCurrentStream()
        setCurrentThread(null)
        setSelectedDocumentBanksState([])
      }
      return
    }
    await deleteThreadById(cur.id)
  }, [deleteThreadById, detachCurrentStream, selectThread])

  const updateThreadWorkspace = useCallback(
    async (workspacePath: string) => {
      await updatePreferences({ defaultWorkspace: workspacePath })
      const proj = await addProject(workspacePath)
      const cur = currentThreadRef.current
      if (!cur) return
      const res = await fetch(`/api/threads/${cur.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspacePath,
          projectId: proj?.id ?? cur.projectId,
        }),
      })
      if (res.ok) {
        const updated = (await res.json()) as Thread
        setCurrentThread(updated)
        setThreads((prev) =>
          prev.map((t) =>
            t.id === updated.id
              ? { ...t, workspacePath: updated.workspacePath, projectId: updated.projectId }
              : t
          )
        )
      }
    },
    [addProject, updatePreferences]
  )

  const stopRun = useCallback(async () => {
    const curThreadId = currentThreadRef.current?.id
    const rawRunId =
      (activeRunIdRef.current && activeRunIdRef.current !== "starting"
        ? activeRunIdRef.current
        : null) || (curThreadId ? threadRunsRef.current[curThreadId]?.runId : null)
    const cancelTarget = rawRunId || "starting"
    if (curThreadId) {
      setThreadRuns((prev) => {
        if (!(curThreadId in prev)) return prev
        const copy = { ...prev }
        delete copy[curThreadId]
        return copy
      })
    }
    detachCurrentStream()
    sentFileIdsInRunRef.current.clear()
    if (rawRunId || curThreadId) {
      await fetch(`/api/runs/${encodeURIComponent(cancelTarget)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: curThreadId || undefined }),
      }).catch(() => {})
    }
  }, [detachCurrentStream])

  const removeQueuedSteer = useCallback(async (steerId: string): Promise<string | null> => {
    const runId = activeRunIdRef.current
    const existing = queuedSteersRef.current.find((item) => item.id === steerId)
    if (!runId) {
      setQueuedSteers((prev) => prev.filter((item) => item.id !== steerId))
      return existing?.content ?? null
    }
    try {
      const res = await fetch(
        `/api/runs/${runId}/steer?steerId=${encodeURIComponent(steerId)}`,
        { method: "DELETE" }
      )
      if (res.ok) {
        setQueuedSteers((prev) => prev.filter((item) => item.id !== steerId))
        return existing?.content ?? null
      }
      if (res.status === 404) {
        setQueuedSteers((prev) => prev.filter((item) => item.id !== steerId))
        return null
      }
    } catch {
      // ignore
    }
    return null
  }, [])

  const removeQueuedMessage = useCallback(async (queuedId: string) => {
    const cur = currentThreadRef.current
    if (!cur || cur.ephemeral) return
    const res = await fetch(`/api/threads/${cur.id}/queue/${encodeURIComponent(queuedId)}`, {
      method: "DELETE",
    })
    if (res.ok) {
      const data = (await res.json()) as { queued?: QueuedTurn[]; queueHeld?: boolean }
      setCurrentThread((prev) =>
        prev && prev.id === cur.id
          ? { ...prev, queuedMessages: data.queued || [], queueHeld: Boolean(data.queueHeld) }
          : prev
      )
    }
  }, [])

  const editQueuedMessage = useCallback(async (queuedId: string, content: string) => {
    const cur = currentThreadRef.current
    if (!cur || cur.ephemeral || !content.trim()) return
    const res = await fetch(`/api/threads/${cur.id}/queue/${encodeURIComponent(queuedId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: content.trim() }),
    })
    if (res.ok) {
      const data = (await res.json()) as { queued?: QueuedTurn[]; queueHeld?: boolean }
      setCurrentThread((prev) =>
        prev && prev.id === cur.id
          ? { ...prev, queuedMessages: data.queued || [], queueHeld: Boolean(data.queueHeld) }
          : prev
      )
    }
  }, [])

  const resumeQueue = useCallback(async () => {
    const cur = currentThreadRef.current
    if (!cur || cur.ephemeral) return
    const res = await fetch(`/api/threads/${cur.id}/queue/resume`, { method: "POST" })
    if (res.ok) {
      const data = (await res.json()) as { queued?: QueuedTurn[]; queueHeld?: boolean }
      setCurrentThread((prev) =>
        prev && prev.id === cur.id
          ? { ...prev, queuedMessages: data.queued || [], queueHeld: Boolean(data.queueHeld) }
          : prev
      )
    }
  }, [])

  const rollbackToTurn = useCallback(
    async (targetRunOrdinal: number): Promise<boolean> => {
      const cur = currentThreadRef.current
      if (!cur || cur.ephemeral) return false
      const res = await fetch(`/api/threads/${cur.id}/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetRunOrdinal }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.error || "Failed to revert to checkpoint")
        return false
      }
      if (data.thread) {
        setCurrentThread(data.thread as Thread)
      }
      useRightPanelStore.getState().bumpRefreshTick()
      void loadProjects()
      toast.success(
        targetRunOrdinal === 0
          ? "Reverted workspace to before Turn 1"
          : `Reverted workspace and thread to Turn ${targetRunOrdinal}`
      )
      return true
    },
    [loadProjects]
  )

  const refreshCurrentThreadFromServer = useCallback(async () => {
    const cur = currentThreadRef.current
    if (!cur || cur.ephemeral) return
    try {
      const synced = await fetch(`/api/threads/${cur.id}`)
      if (synced.ok && currentThreadRef.current?.id === cur.id) {
        setCurrentThread((await synced.json()) as Thread)
      }
    } catch {
      // ignore
    }
  }, [])

  const submitApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      const curId = currentThreadRef.current?.id
      const runId =
        (activeRunIdRef.current && activeRunIdRef.current !== "starting"
          ? activeRunIdRef.current
          : null) || (curId ? threadRunsRef.current[curId]?.runId : null)
      if (!runId) {
        toast.error("This approval request is no longer active.")
        await refreshCurrentThreadFromServer()
        return
      }
      const res = await fetch(`/api/runs/${runId}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approvalId, decision }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        toast.error(data.error || "Approval request expired or could not be submitted.")
        await refreshCurrentThreadFromServer()
      }
    },
    [refreshCurrentThreadFromServer]
  )

  const submitAnswers = useCallback(
    async (requestId: string, answers: string[]) => {
      const curId = currentThreadRef.current?.id
      const runId =
        (activeRunIdRef.current && activeRunIdRef.current !== "starting"
          ? activeRunIdRef.current
          : null) || (curId ? threadRunsRef.current[curId]?.runId : null)
      if (!runId) {
        toast.error("This question is no longer active.")
        await refreshCurrentThreadFromServer()
        return
      }
      const res = await fetch(`/api/runs/${runId}/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, answers }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        toast.error(data.error || "Question expired or could not be submitted.")
        await refreshCurrentThreadFromServer()
      }
    },
    [refreshCurrentThreadFromServer]
  )

  const sendMessage = useCallback(
    async (content: string, files?: UploadedFileContext[], opts?: SendOptions) => {
      const trimmed = content.trim()
      if (!trimmed) return

      const agentId = selectedAgentIdRef.current
      const isBuiltin = agentId === BUILTIN_AGENT_ID

      if (isBuiltin && (!settings.activeModel || !settings.activeProvider)) {
        toast.error("Please select a model first.")
        return
      }

      const curThread = currentThreadRef.current
      const activeRunIdNow = activeRunIdRef.current
      const curRunSummary = curThread ? threadRunsRef.current[curThread.id] : null
      const currentThreadBusy = Boolean(
        curThread &&
          ((curRunSummary && isActiveRunStatus(curRunSummary.status)) ||
            (attachedStreamRef.current?.threadId === curThread.id && activeRunIdNow))
      )

      // 1. Mid-turn steer (same steerable run — built-in or external ACP — normal message, not force-queued)
      const isSlash = /^\s*\/[^\s/]+(?:\s|$)/.test(trimmed)
      const activeRunningAgentIdNow = curRunSummary?.agentId || selectedAgentIdRef.current
      if (
        currentThreadBusy &&
        activeRunIdNow &&
        activeRunIdNow !== "starting" &&
        isRunSteerableRef.current &&
        !(activeSpaceRef.current === "chat" && deepResearch) &&
        !opts?.forceQueue &&
        !isSlash &&
        activeRunningAgentIdNow === agentId
      ) {
        const steerId = uuidv4()
        const optimisticCreatedAt = new Date().toISOString()
        const newlyAttachedFiles = (files || []).filter(
          (f) => f.id && (isBuiltin || !sentFileIdsInRunRef.current.has(f.id))
        )

        setQueuedSteers((prev) =>
          prev.some((q) => q.id === steerId)
            ? prev
            : [...prev, { id: steerId, content: trimmed, createdAt: optimisticCreatedAt }]
        )

        try {
          const steerRes = await fetch(`/api/runs/${activeRunIdNow}/steer`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              steerId,
              content: trimmed,
              files: newlyAttachedFiles,
            }),
          })

          if (steerRes.ok) {
            for (const f of newlyAttachedFiles) {
              if (f.id) sentFileIdsInRunRef.current.add(f.id)
            }
            return
          }
          setQueuedSteers((prev) => prev.filter((q) => q.id !== steerId))
          if (steerRes.status === 409) {
            // Fall through to post-turn queue
          }
        } catch {
          setQueuedSteers((prev) => prev.filter((q) => q.id !== steerId))
        }
      }

      const isCodeSpace = activeSpaceRef.current === "code"
      const useDeepResearch = !isCodeSpace && deepResearch
      if (useDeepResearch) {
        setDeepResearch(false)
      }

      let targetThread = currentThreadRef.current
      const isEphemeral = Boolean(targetThread?.ephemeral)
      if (!isEphemeral && (!targetThread || targetThread.space !== activeSpaceRef.current)) {
        targetThread = await createNewThread({ space: activeSpaceRef.current })
        if (targetThread) opts?.onThreadCreated?.(targetThread.id)
      }
      if (!targetThread) {
        toast.error("Failed to create conversation")
        return
      }

      const extAgent = !isBuiltin
        ? externalAgentsRef.current.find((a) => a.id === agentId && a.enabled)
        : null
      if (!isBuiltin && !extAgent) {
        toast.error("The selected ACP agent is disabled. Enable it in Settings → Providers or choose another model.")
        return
      }
      const extModelOpt = !isBuiltin
        ? (liveConfigOptions.length > 0
            ? liveConfigOptions
            : extAgent?.advertisedConfigOptions || []
          ).find((o) => o.category === "model" || o.id === "model")
        : null
      const savedDefault = extAgent?.defaultModel
      const savedDefaultValid = Boolean(
        savedDefault &&
          (!extModelOpt ||
            extModelOpt.options.length === 0 ||
            extModelOpt.options.some((o) => o.value === savedDefault))
      )
      const resolvedModel = isBuiltin
        ? settings.activeModel
        : (extModelOpt ? agentConfigOverrides[extModelOpt.id] : undefined) ||
          agentConfigOverrides.model ||
          (savedDefaultValid ? savedDefault : null) ||
          extModelOpt?.currentValue ||
          savedDefault ||
          ""
      const resolvedProvider = isBuiltin ? settings.activeProvider : "acp"

      const buildRunPayload = (extra?: Record<string, unknown>) => ({
        ephemeral: isEphemeral,
        history: isEphemeral ? [...(targetThread!.messages || [])] : undefined,
        content: trimmed,
        agentId,
        model: resolvedModel,
        provider: resolvedProvider,
        thinkingLevel: settings.thinkingLevel,
        space: isEphemeral ? "chat" : targetThread!.space,
        deepResearch: useDeepResearch,
        webSearch: targetThread!.space === "code" ? true : webSearch,
        enabledToolGroups:
          targetThread!.space === "code" ? ["web", "documents", "coding"] : enabledToolGroups,
        approvalPolicy,
        workspacePath:
          !isEphemeral && targetThread!.space === "code"
            ? targetThread!.workspacePath || settings.defaultWorkspace || undefined
            : null,
        documentBanks: targetThread!.space === "code" || !isBuiltin ? [] : selectedDocumentBanks,
        files: files || [],
        configOverrides: !isBuiltin ? agentConfigOverrides : undefined,
        sentByPerson: true,
        ...extra,
      })

      // 2. If THIS thread is busy (switching agents, slash cmd, forceQueue, or runId still starting), dispatch to RunManager!
      //    If the active run settled just before our POST arrived, the server starts a live SSE stream;
      //    consume THAT stream directly instead of falling through and double-dispatching the message.
      if (currentThreadBusy && !isEphemeral && targetThread.id === curThread?.id) {
        const raceController = new AbortController()
        const res = await fetch(`/api/threads/${targetThread.id}/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildRunPayload({ forceQueue: Boolean(opts?.forceQueue) })),
          signal: raceController.signal,
        })
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}))
          toast.error(errData.error || `Failed to queue message (${res.status})`)
          return
        }
        const ct = res.headers.get("content-type") || ""
        if (ct.includes("application/json")) {
          const data = await res.json().catch(() => ({}))
          if (data.status === "steered" && data.steerId) {
            setQueuedSteers((prev) =>
              prev.some((q) => q.id === data.steerId)
                ? prev
                : [
                    ...prev,
                    {
                      id: data.steerId,
                      content: trimmed,
                      createdAt: data.createdAt || new Date().toISOString(),
                    },
                  ]
            )
          } else if (data.status === "queued" && data.queuedTurn) {
            setCurrentThread((prev) =>
              prev && prev.id === targetThread!.id
                ? { ...prev, queuedMessages: [...(prev.queuedMessages || []), data.queuedTurn] }
                : prev
            )
            toast.success("Message queued for after the current turn")
          } else if (data.status === "command_handled") {
            toast.success(data.message || `${data.command} completed`)
            if (data.command === "/logout") void refreshExternalAgents(true)
            await refreshCurrentThreadFromServer()
          }
          return
        }
        // Prior run finished right as we posted — attach directly to the newly started SSE stream
        detachCurrentStream()
        const headerRunId = res.headers.get("x-inflo-run-id")
        attachedStreamRef.current = {
          threadId: targetThread.id,
          runId: headerRunId,
          controller: raceController,
        }
        setAttachedThreadId(targetThread.id)
        setAttachedRunId(headerRunId || "starting")
        await refreshCurrentThreadFromServer()
        await consumeRunStream({
          res,
          threadId: targetThread.id,
          isEphemeral: false,
          initialAssistantId: "",
          controller: raceController,
        })
        return
      }

      // 3. Start fresh turn on idle thread (NEVER cancels background runs on OTHER threads!)
      const isClearOrLogout = trimmed === "/clear" || trimmed === "/logout"

      const now = new Date().toISOString()
      const tempAssistantId = uuidv4()
      if (!isClearOrLogout) {
        const optimisticUser: AgentMessage = {
          id: uuidv4(),
          threadId: targetThread.id,
          role: "user",
          content: trimmed,
          parts: [{ type: "text", text: trimmed }],
          agentId,
          createdAt: now,
        }
        const optimisticAssistant: AgentMessage = {
          id: tempAssistantId,
          threadId: targetThread.id,
          role: "assistant",
          content: "",
          parts: [],
          model: resolvedModel || extAgent?.name,
          provider: resolvedProvider,
          agentId,
          createdAt: now,
        }
        setCurrentThread((prev) => {
          const base = prev && prev.id === targetThread!.id ? prev : targetThread!
          return {
            ...base,
            title: threadTitleFromPrompt(base.title, trimmed),
            messages: [...(base.messages || []), optimisticUser, optimisticAssistant],
          }
        })
      }

      detachCurrentStream()
      const controller = new AbortController()
      attachedStreamRef.current = { threadId: targetThread.id, runId: null, controller }
      setAttachedThreadId(targetThread.id)
      setAttachedRunId("starting")
      isRunSteerableRef.current = !useDeepResearch
      setIsRunSteerable(!useDeepResearch)
      sentFileIdsInRunRef.current = new Set((files || []).map((f) => f.id).filter(Boolean))
      setQueuedSteers([])
      setAuthRequiredBanner(null)

      try {
        const endpoint = isEphemeral
          ? "/api/threads/ephemeral/runs"
          : `/api/threads/${targetThread.id}/runs`
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildRunPayload()),
          signal: controller.signal,
        })

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}))
          throw new Error(errData.error || `Request failed (${res.status})`)
        }

        const contentType = res.headers.get("content-type") || ""
        if (contentType.includes("application/json")) {
          const data = await res.json()
          detachCurrentStream()
          if (data.status === "command_handled") {
            toast.success(data.message || `${data.command} completed`)
            if (data.command === "/logout") {
              void refreshExternalAgents(true)
            }
            if (!isEphemeral) {
              const synced = await fetch(`/api/threads/${targetThread.id}`)
              if (synced.ok) setCurrentThread((await synced.json()) as Thread)
            }
          } else if (data.status === "steered" && data.steerId) {
            setQueuedSteers((prev) =>
              prev.some((q) => q.id === data.steerId)
                ? prev
                : [
                    ...prev,
                    {
                      id: data.steerId,
                      content: trimmed,
                      createdAt: data.createdAt || new Date().toISOString(),
                    },
                  ]
            )
          } else if (data.status === "queued" && data.queuedTurn) {
            setCurrentThread((prev) =>
              prev && prev.id === targetThread!.id
                ? { ...prev, queuedMessages: [...(prev.queuedMessages || []), data.queuedTurn] }
                : prev
            )
            toast.success("Message queued")
          }
          return
        }

        const headerRunId = res.headers.get("x-inflo-run-id")
        if (headerRunId && attachedStreamRef.current?.controller === controller) {
          attachedStreamRef.current.runId = headerRunId
          setAttachedRunId(headerRunId)
        }

        await consumeRunStream({
          res,
          threadId: targetThread.id,
          isEphemeral,
          initialAssistantId: tempAssistantId,
          controller,
        })
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          // Detached cleanly
        } else {
          const msg = err instanceof Error ? err.message : "Failed to run agent"
          toast.error(msg)
          setCurrentThread((prev) => {
            if (!prev || prev.id !== targetThread!.id) return prev
            return {
              ...prev,
              messages: (prev.messages || []).map((m) =>
                m.id === tempAssistantId
                  ? {
                      ...m,
                      content: m.content || `Error: ${msg}`,
                      parts:
                        m.parts.length > 0
                          ? m.parts
                          : [{ type: "text", text: `**Error:** ${msg}` }],
                    }
                  : m
              ),
            }
          })
          detachCurrentStream()
        }
      }
    },
    [
      agentConfigOverrides,
      approvalPolicy,
      consumeRunStream,
      createNewThread,
      deepResearch,
      detachCurrentStream,
      enabledToolGroups,
      liveConfigOptions,
      refreshCurrentThreadFromServer,
      refreshExternalAgents,
      selectedDocumentBanks,
      settings.activeModel,
      settings.activeProvider,
      settings.defaultWorkspace,
      settings.thinkingLevel,
      webSearch,
    ]
  )

  const editAndResendMessage = useCallback(
    async (messageId: string, newContent: string) => {
      const cur = currentThreadRef.current
      if (!cur || !newContent.trim()) return
      if (cur.ephemeral) {
        const msgs = cur.messages || []
        const idx = msgs.findIndex((m) => m.id === messageId)
        const truncated = idx >= 0 ? msgs.slice(0, idx) : msgs
        const nextThread: Thread = { ...cur, messages: truncated }
        setCurrentThread(nextThread)
        currentThreadRef.current = nextThread
        await sendMessage(newContent)
        return
      }
      const res = await fetch(
        `/api/threads/${cur.id}/messages?messageId=${encodeURIComponent(messageId)}&action=truncate`,
        { method: "DELETE" }
      )
      if (res.ok) {
        const updated = (await res.json()) as Thread
        setCurrentThread(updated)
        currentThreadRef.current = updated
        await sendMessage(newContent)
      }
    },
    [sendMessage]
  )

  const deleteMessagePair = useCallback(async (messageId: string) => {
    const cur = currentThreadRef.current
    if (!cur) return
    if (cur.ephemeral) {
      const msgs = cur.messages || []
      const idx = msgs.findIndex((m) => m.id === messageId)
      if (idx < 0) return
      const nextMsgs = [...msgs]
      if (msgs[idx].role === "user" && msgs[idx + 1]?.role === "assistant") {
        nextMsgs.splice(idx, 2)
      } else if (msgs[idx].role === "assistant" && idx > 0 && msgs[idx - 1]?.role === "user") {
        nextMsgs.splice(idx - 1, 2)
      } else {
        nextMsgs.splice(idx, 1)
      }
      const nextThread: Thread = { ...cur, messages: nextMsgs }
      setCurrentThread(nextThread)
      currentThreadRef.current = nextThread
      return
    }
    const res = await fetch(
      `/api/threads/${cur.id}/messages?messageId=${encodeURIComponent(messageId)}&action=pair`,
      { method: "DELETE" }
    )
    if (res.ok) {
      const updated = (await res.json()) as Thread
      setCurrentThread(updated)
    }
  }, [])

  return (
    <ChatContext.Provider
      value={{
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
        loadThreads: () => loadThreads(false),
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
      }}
    >
      {children}
    </ChatContext.Provider>
  )
}

export function useChat() {
  const ctx = useContext(ChatContext)
  if (!ctx) throw new Error("useChat must be used within a ChatProvider")
  return ctx
}
