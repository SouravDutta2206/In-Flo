"use client"

import {
  useState,
  useEffect,
  useImperativeHandle,
  useRef,
  useMemo,
  useCallback,
  type FormEvent,
  type Ref,
} from "react"
import { Globe, Library, Telescope, X } from "lucide-react"
import { toast } from "sonner"
import { useActiveWorkspace } from "@/features/workspace/use-active-workspace"
import { ModelSelector } from "@/features/chat/composer/model-selector/model-selector"
import { useActiveBuiltinModel } from "@/features/chat/composer/model-selector/catalog/use-model-fetcher"
import { GoalStatusBanner } from "@/features/chat/composer/goal-status-banner"
import { AgentAuthBanner } from "@/features/agents/authentication/agent-auth-banner"
import { ComposerQueuedTurnsStrip } from "@/features/chat/queue/queued-turns-strip"
import { ComposerPendingUserInputPanel } from "@/features/chat/interactions/question-panel"
import { ComposerPendingApprovalBanner } from "@/features/chat/interactions/approval-banner"
import { ComposerQueuedSteerBanner } from "@/features/chat/queue/queued-steer-banner"
import { ComposerSurface, ComposerBanner } from "@/features/chat/composer/actions/composer-surface"
import { ComposerControl, ComposerControlIcon } from "@/features/chat/composer/actions/composer-control"
import { ComposerPermissionsTab } from "@/features/chat/composer/actions/composer-permissions"
import { ComposerPrimaryActions } from "@/features/chat/composer/actions/composer-primary-actions"
import {
  ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "@/features/chat/composer/editor/composer-prompt-editor"
import {
  ComposerAttachButton,
  ComposerAttachmentFileList,
} from "@/features/chat/composer/attachments/composer-attachment-strip"
import {
  buildSlashCommandItems,
  ComposerCommandMenu,
  type ComposerCommandItem,
} from "@/features/chat/composer/editor/composer-command-menu"
import { exportThreadMarkdown } from "@/features/chat/composer/editor/export-thread-markdown"
import { SlashHelpDialog } from "@/features/chat/composer/editor/slash-help-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { parseSlashCommand } from "@/shared/chat/slash-commands"
import {
  findAcpThoughtOption,
  THINKING_LEVEL_LABELS,
  toThinkingLevel,
} from "@/features/chat/composer/model-selector/selection/thinking-level"
import {
  ComposerStashBadge,
  ComposerStashMenu,
  loadPromptStash,
  type PromptStashEntry,
} from "@/features/chat/composer/editor/composer-stash"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useChat } from "@/features/chat/use-chat"
import type { ComposerCitation } from "@/shared/chat/composer-citation"
import { getThreadPanelKey, useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { cn } from "@/lib/utils"
import { getAcceptedChatAttachmentTypes, isImageAttachment } from "@/shared/documents/chat-attachment-policy"
import { rawAttachmentUrl, type AttachmentScope } from "@/features/chat/composer/attachments/attachment-url"
import {
  EMPTY_FILES,
  promoteDraftFiles,
  updateDraftFiles,
  useAttachments,
  useFileDrop,
  type ComposerFiles,
  type StagedAttachment,
} from "@/features/chat/composer/attachments/use-attachments"
import { useCommandMenu } from "@/features/chat/composer/editor/use-command-menu"
import { usePromptStash } from "@/features/chat/composer/editor/use-prompt-stash"
import { useCommandSelection } from "@/features/chat/composer/editor/use-command-selection"
import { useEditorShortcuts } from "@/features/chat/composer/editor/use-editor-shortcuts"

import type { QueuedSteerMessage } from "@/shared/contracts/runs/queue"

const EMPTY_STEERS: QueuedSteerMessage[] = []

interface ChatComposerProps {
  ref?: Ref<ChatComposerHandle>
  isSubmitting: boolean
  setIsSubmitting: (value: boolean) => void
  onBankIndicatorClick?: () => void
}

export interface ChatComposerHandle {
  insertCitation: (citation: ComposerCitation) => boolean
  setInput: (value: string) => void
  appendMention: (mention: string) => void
}

export function ChatComposer({
  ref,
  isSubmitting,
  setIsSubmitting,
  onBankIndicatorClick,
}: ChatComposerProps) {
  const [input, setInput] = useState("")
  const {
    activeSpace,
    settings,
    sendMessage,
    currentThread,
    goal,
    createNewThread,
    stopRun,
    isGenerating,
    canSteer,
    willQueue,
    queuedSteers,
    queuedMessages,
    queueHeld,
    activeRunThreadId,
    removeQueuedSteer,
    removeQueuedMessage,
    editQueuedMessage,
    resumeQueue,
    selectedAgentId,
    externalAgents,
    discoverAgentCommands,
    activeAgentConfigOptions,
    agentConfigOverrides,
    setAgentConfigOverride,
    updatePreferences,
    rollbackToTurn,
    authRequiredBanner,
    dismissAuthRequiredBanner,
    webSearch,
    setWebSearch,
    deepResearch,
    setDeepResearch,
    approvalPolicy,
    setApprovalPolicy,
    selectedDocumentBanks,
    setSelectedDocumentBanks,
    activeThreadAttachments: threadAttachments,
    releaseThreadAttachment,
    submitApproval,
    submitAnswers,
  } = useChat((state) => ({
    activeSpace: state.activeSpace,
    settings: state.settings,
    sendMessage: state.sendMessage,
    currentThread: state.currentThread,
    goal: state.currentThread ? state.threadRuns[state.currentThread.id]?.goal : undefined,
    createNewThread: state.createNewThread,
    stopRun: state.stopRun,
    isGenerating: state.isGenerating,
    canSteer: state.canSteer,
    willQueue: state.willQueue,
    queuedSteers: state.queuedSteers,
    queuedMessages: state.queuedMessages,
    queueHeld: state.queueHeld,
    activeRunThreadId: state.activeRunThreadId,
    removeQueuedSteer: state.removeQueuedSteer,
    removeQueuedMessage: state.removeQueuedMessage,
    editQueuedMessage: state.editQueuedMessage,
    resumeQueue: state.resumeQueue,
    selectedAgentId: state.selectedAgentId,
    externalAgents: state.externalAgents,
    discoverAgentCommands: state.discoverAgentCommands,
    activeAgentConfigOptions: state.activeAgentConfigOptions,
    agentConfigOverrides: state.agentConfigOverrides,
    setAgentConfigOverride: state.setAgentConfigOverride,
    updatePreferences: state.updatePreferences,
    rollbackToTurn: state.rollbackToTurn,
    authRequiredBanner: state.authRequiredBanner,
    dismissAuthRequiredBanner: state.dismissAuthRequiredBanner,
    webSearch: state.webSearch,
    setWebSearch: state.setWebSearch,
    deepResearch: state.deepResearch,
    setDeepResearch: state.setDeepResearch,
    approvalPolicy: state.approvalPolicy,
    setApprovalPolicy: state.setApprovalPolicy,
    selectedDocumentBanks: state.selectedDocumentBanks,
    setSelectedDocumentBanks: state.setSelectedDocumentBanks,
    activeThreadAttachments: state.activeThreadAttachments,
    releaseThreadAttachment: state.releaseThreadAttachment,
    submitApproval: state.submitApproval,
    submitAnswers: state.submitAnswers,
  }))

  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const openFile = useRightPanelStore((s) => s.openFile)

  const promptEditorRef = useRef<ComposerPromptEditorHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const draftsByKeyRef = useRef<Map<string, string>>(new Map())
  const [draftKeys, setDraftKeys] = useState({ chat: "draft:chat", code: "draft:code" })
  const activeDraftKey = currentThread?.id ?? draftKeys[activeSpace]
  const promotedDraftKeysRef = useRef(new Map<string, string>())
  const activeDraftKeyRef = useRef(activeDraftKey)
  activeDraftKeyRef.current = activeDraftKey
  const prevDraftKeyRef = useRef<string>(activeDraftKey)
  const promotedThreadIdRef = useRef<string | null>(null)
  const [editorSessionKey, setEditorSessionKey] = useState(0)
  const inputRef = useRef(input)
  inputRef.current = input

  // Prompt history state
  const [historyIndex, setHistoryIndex] = useState<number>(-1)
  const [originalInput, setOriginalInput] = useState<string | null>(null)

  // File attachment state
  const [filesByDraft, setFilesByDraft] = useState<Record<string, ComposerFiles>>({})
  const { files, uploadingNames, uploadingItems } = filesByDraft[activeDraftKey] ?? EMPTY_FILES
  const activeThreadAttachments = useMemo(
    () => threadAttachments.filter((file) => !isImageAttachment(file)),
    [threadAttachments]
  )
  const activeAttachmentIds = useMemo(
    () => new Set(activeThreadAttachments.map((f) => f.id)),
    [activeThreadAttachments]
  )
  const displayedFiles = useMemo(() => {
    if (activeThreadAttachments.length === 0) return files
    if (files.length === 0) return activeThreadAttachments
    return [...activeThreadAttachments, ...files.filter((f) => !activeAttachmentIds.has(f.id))]
  }, [activeAttachmentIds, activeThreadAttachments, files])
  const draftIds = useRef(new Map<string, string>())
  const getAttachmentScope = (file: StagedAttachment): AttachmentScope => {
    if (file.ownerScope) return file.ownerScope
    if (currentThread?.ephemeral) return { draftId: currentThread.id }
    if (currentThread) return { threadId: currentThread.id }
    return { draftId: draftIds.current.get(activeDraftKey) }
  }
  // Async upload and removal callbacks always update the originating composer.
  const updateFiles = useCallback(
    (update: (prev: ComposerFiles) => ComposerFiles) => {
      setFilesByDraft((prev) => updateDraftFiles(prev, activeDraftKey, promotedDraftKeysRef.current, update))
    },
    [activeDraftKey]
  )
  const [isDragOver, setIsDragOver] = useState(false)
  const dragDepthRef = useRef(0)
  const composerHostRef = useRef<HTMLDivElement>(null)

  // Popover & modal controls (also openable via slash commands)
  const [permissionsOpen, setPermissionsOpen] = useState(false)
  const [modelSelectorOpen, setModelSelectorOpen] = useState(false)
  const [modelSelectorInitialQuery, setModelSelectorInitialQuery] = useState("")
  const [helpDialogOpen, setHelpDialogOpen] = useState(false)
  const [rewind, setRewind] = useState<{ threadId: string; target: number; latest: number } | null>(null)
  const [isRewinding, setIsRewinding] = useState(false)
  const latestTurn = useMemo(
    () => currentThread?.messages?.reduce((max, m) => Math.max(max, m.runOrdinal ?? 0), 0) ?? 0,
    [currentThread?.messages]
  )
  const rewindTargetOrdinal =
    rewind && rewind.threadId === currentThread?.id && rewind.latest === latestTurn ? rewind.target : null

  // Validation error message (T3 Code ComposerPromptLengthValidation)
  const [validationMessage, setValidationMessage] = useState<string | null>(null)

  // Prompt Stash state
  const [stashEntries, setStashEntries] = useState<PromptStashEntry[]>([])
  const [stashMenuOpen, setStashMenuOpen] = useState(false)
  const [stashPulseKey, setStashPulseKey] = useState(0)
  const [isSteering, setIsSteering] = useState(false)

  // Command / Mention menu state (`@` in Code space, `/` in both spaces)
  const [cursorPos, setCursorPos] = useState<number>(0)
  const [menuDismissedKey, setMenuDismissedKey] = useState<string | null>(null)
  const [pathItems, setPathItems] = useState<ComposerCommandItem[]>([])
  const [pathLoading, setPathLoading] = useState(false)
  const [activeMenuItemId, setActiveMenuItemId] = useState<string | null>(null)

  const movePromptCursor = useCallback((offset: number, focus = true) => {
    setCursorPos(offset)
    requestAnimationFrame(() => {
      const editor = promptEditorRef.current
      editor?.setCursor(offset)
      if (focus) editor?.focus()
    })
  }, [])

  // Load persisted prompt stash on mount
  useEffect(() => {
    setStashEntries(loadPromptStash())
  }, [])

  // Per-thread draft persistence when switching threads/spaces
  useEffect(() => {
    const prevDraftKey = prevDraftKeyRef.current
    if (prevDraftKey === activeDraftKey) return
    const wasPromotedDraft =
      prevDraftKey.startsWith("draft:") && promotedThreadIdRef.current === activeDraftKey
    promotedThreadIdRef.current = null
    draftsByKeyRef.current.set(prevDraftKey, inputRef.current)
    prevDraftKeyRef.current = activeDraftKey
    if (wasPromotedDraft) {
      setDraftKeys((prev) =>
        prev[activeSpace] === prevDraftKey
          ? { ...prev, [activeSpace]: `draft:${activeSpace}:${activeDraftKey}` }
          : prev
      )
    } else {
      setEditorSessionKey((n) => n + 1)
    }
    const restored = draftsByKeyRef.current.get(activeDraftKey) ?? ""
    setInput(restored)
    setHistoryIndex(-1)
    setOriginalInput(null)
    setValidationMessage(null)
    setMenuDismissedKey(null)
  }, [activeDraftKey, activeSpace, setInput])

  // Active project & workspace git summary (Code space ContextStrip)
  const { workspaceRoot } = useActiveWorkspace()

  // Pending clarification & approval detection from latest assistant message
  const lastMessage = currentThread?.messages?.[currentThread.messages.length - 1]
  const pendingAskUser = useMemo(
    () =>
      lastMessage?.parts?.find(
        (p): p is Extract<NonNullable<typeof lastMessage>["parts"][number], { type: "ask_user" }> =>
          p.type === "ask_user" && p.status === "pending"
      ),
    [lastMessage?.parts]
  )
  const pendingApproval = useMemo(
    () =>
      lastMessage?.parts?.find(
        (p): p is Extract<NonNullable<typeof lastMessage>["parts"][number], { type: "tool_call" }> =>
          p.type === "tool_call" && p.status === "awaiting_approval" && Boolean(p.approvalId)
      ),
    [lastMessage?.parts]
  )
  const hasPendingQuestions = Boolean(pendingAskUser)

  useImperativeHandle(
    ref,
    () => ({
      insertCitation(citation) {
        if (prevDraftKeyRef.current !== activeDraftKey || !promptEditorRef.current?.insertCitation(citation))
          return false

        setStashMenuOpen(false)
        return true
      },
      setInput(value) {
        setInput(value)
      },
      appendMention(mention) {
        setInput((prev) => {
          const prefix = prev.length > 0 && !/\s$/.test(prev) ? `${prev} ` : prev
          return `${prefix}${mention} `
        })
      },
    }),
    [activeDraftKey]
  )

  const userMessages = useMemo(
    () => currentThread?.messages?.filter((m) => m.role === "user").reverse() ?? [],
    [currentThread?.messages]
  )

  const isCurrentThreadGenerating =
    isGenerating && (!activeRunThreadId || activeRunThreadId === currentThread?.id)
  const visibleQueuedSteers =
    currentThread?.id && activeRunThreadId === currentThread.id ? queuedSteers : EMPTY_STEERS
  const handleModelSelectorOpenChange = useCallback((next: boolean) => {
    setModelSelectorOpen(next)
    if (!next) setModelSelectorInitialQuery("")
  }, [])
  const handleStopRun = useCallback(() => {
    void stopRun()
  }, [stopRun])

  const isChatSpace = activeSpace === "chat"
  const isCodeSpace = activeSpace === "code"
  const isExternalAgent = isCodeSpace && selectedAgentId !== "builtin"
  const selectedExternalAgent = isExternalAgent
    ? (externalAgents.find((a) => a.id === selectedAgentId && a.enabled) ?? null)
    : null
  const activeBuiltinModel = useActiveBuiltinModel(settings.activeProvider, settings.activeModel)
  const allowImages =
    isExternalAgent ||
    (Boolean(activeBuiltinModel?.capabilities.input.includes("image")) && !(isChatSpace && deepResearch))
  const modelOpt = activeAgentConfigOptions.find(
    (option) => option.category === "model" || option.id === "model"
  )
  const activeAcpModelValue = modelOpt
    ? agentConfigOverrides[modelOpt.id] || modelOpt.currentValue || selectedExternalAgent?.defaultModel || ""
    : ""
  const activeAcpModelSupportsImage = modelOpt?.options.find(
    (option) => option.value === activeAcpModelValue
  )?.supportsImage
  const stagedImages = useMemo(() => files.filter(isImageAttachment), [files])
  const builtinImageBlocked = !isExternalAgent && stagedImages.length > 0 && !allowImages
  const builtinImageBlockMessage = !builtinImageBlocked
    ? null
    : isChatSpace && deepResearch
      ? "Image attachments are not supported during Deep Research. Turn off Deep Research or remove the image."
      : "This model doesn't support images. Switch to a vision-capable model or remove the image."
  const acpImageWarning =
    isExternalAgent && stagedImages.length > 0 && activeAcpModelSupportsImage === false
      ? "This model may not support image input — sending file path only."
      : null
  const hasConversationHistory = Boolean(currentThread?.messages?.length)

  const currentThinkingLabel = useMemo(() => {
    if (isExternalAgent) {
      const thoughtOpt = findAcpThoughtOption(activeAgentConfigOptions)
      if (!thoughtOpt || thoughtOpt.options.length === 0) return null
      const currentVal = agentConfigOverrides[thoughtOpt.id] || thoughtOpt.currentValue
      return thoughtOpt.options.find((o) => o.value === currentVal)?.name || currentVal || null
    }
    return THINKING_LEVEL_LABELS[settings.thinkingLevel || "medium"]
  }, [activeAgentConfigOptions, agentConfigOverrides, isExternalAgent, settings.thinkingLevel])

  const discoveryAgentId =
    selectedExternalAgent &&
    !selectedExternalAgent.advertisedSlashCommands?.length &&
    selectedExternalAgent.authStatus?.status !== "unauthenticated"
      ? selectedExternalAgent.id
      : null
  const [discoveringCommands, setDiscoveringCommands] = useState(false)
  useEffect(() => {
    if (!discoveryAgentId) {
      setDiscoveringCommands(false)
      return
    }
    let active = true
    setDiscoveringCommands(true)
    void discoverAgentCommands(discoveryAgentId, { workspacePath: workspaceRoot }).finally(() => {
      if (active) setDiscoveringCommands(false)
    })
    return () => {
      active = false
    }
  }, [discoverAgentCommands, discoveryAgentId, workspaceRoot])
  const agentNotice =
    discoveringCommands && selectedExternalAgent && !selectedExternalAgent.advertisedSlashCommands?.length
      ? `Loading ${selectedExternalAgent.name} commands…`
      : null

  const { trigger, triggerDismissKey, commandMenuVisible, commandMenuItems, resolvedActiveMenuItem } =
    useCommandMenu({
      activeSpace,
      input,
      setMenuDismissedKey,
      hasPendingQuestions,
      isCurrentThreadGenerating,
      canSteer,
      willQueue,
      cursorPos,
      menuDismissedKey,
      workspaceRoot,
      setPathItems,
      setPathLoading,
      pathItems,
      webSearch,
      deepResearch,
      selectedAgentId,
      activeExternalAgent: selectedExternalAgent,
      hasConversationHistory,
      currentThinkingLabel,
      activeMenuItemId,
    })

  useEffect(() => {
    if (!commandMenuVisible || !triggerDismissKey) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && composerHostRef.current?.contains(target)) return
      setMenuDismissedKey(triggerDismissKey)
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    return () => document.removeEventListener("pointerdown", onPointerDown, true)
  }, [commandMenuVisible, triggerDismissKey])

  const helpDialogCommands = useMemo(
    () =>
      buildSlashCommandItems({
        space: activeSpace,
        query: "",
        webSearch,
        deepResearch,
        selectedAgentId,
        activeExternalAgent: selectedExternalAgent,
        hasConversationHistory,
        currentThinkingLabel,
      }),
    [
      activeSpace,
      currentThinkingLabel,
      deepResearch,
      hasConversationHistory,
      selectedAgentId,
      selectedExternalAgent,
      webSearch,
    ]
  )

  const { uploadSelectedFiles, handleRemoveFile, handleClearAllFiles } = useAttachments({
    currentThread,
    activeDraftKey,
    files,
    allowImages,
    updateFiles,
    draftIds,
  })

  const handleExecuteClear = useCallback(async () => {
    const staged = files.length > 0 ? handleClearAllFiles() : null
    if (!currentThread || currentThread.ephemeral) {
      const releases = activeThreadAttachments.map((file) => releaseThreadAttachment(file.id))
      if (!staged && !releases.length) {
        toast.info("Nothing to clear in this conversation yet.")
        return
      }
      const results = await Promise.all(staged ? [staged, ...releases] : releases)
      if (results.every(Boolean)) toast.info("Cleared attached files.")
      return
    }
    void sendMessage("/clear", [])
  }, [
    activeThreadAttachments,
    currentThread,
    files.length,
    handleClearAllFiles,
    releaseThreadAttachment,
    sendMessage,
  ])

  const handleExecuteExport = useCallback(() => {
    if (!currentThread?.messages?.length) {
      toast.info("No messages to export in this thread.")
      return
    }
    void exportThreadMarkdown(currentThread)
      .then(({ method, filename }) => {
        toast.success(
          method === "download" ? `Exported ${filename}` : "Copied Markdown transcript to clipboard"
        )
      })
      .catch(() => toast.error("Failed to export thread transcript."))
  }, [currentThread])

  const handleExecuteRewind = useCallback(() => {
    if (activeSpace !== "code") {
      toast.info("/rewind is only available in Code space.")
      return
    }
    if (isCurrentThreadGenerating) {
      toast.warning("Stop the active run before rewinding.")
      return
    }
    const checkpoints = currentThread?.checkpoints ?? []
    if (!currentThread || currentThread.ephemeral || checkpoints.length === 0) {
      toast.info("No checkpoints available to rewind in this thread.")
      return
    }
    const target =
      currentThread.messages?.reduce(
        (max, m) => (m.runOrdinal && m.runOrdinal < latestTurn ? Math.max(max, m.runOrdinal) : max),
        0
      ) ?? 0
    if (
      !latestTurn ||
      !checkpoints.some((c) => c.runOrdinal === (target || latestTurn) && c.status === "ready")
    ) {
      toast.info("No ready checkpoint for the previous turn.")
      return
    }
    setRewind({ threadId: currentThread.id, target, latest: latestTurn })
  }, [activeSpace, currentThread, isCurrentThreadGenerating, latestTurn])

  const handleExecuteThink = useCallback(
    (rawArg: string) => {
      const arg = rawArg.trim().toLowerCase()
      if (isExternalAgent) {
        const thoughtOpt = findAcpThoughtOption(activeAgentConfigOptions)
        if (!thoughtOpt || thoughtOpt.options.length === 0) {
          toast.info(
            `${selectedExternalAgent?.name || "This agent"} does not expose a thinking effort setting.`
          )
          return
        }
        if (!arg) {
          const available = thoughtOpt.options.map((o) => o.value).join(", ")
          toast.info(
            `Current effort: ${agentConfigOverrides[thoughtOpt.id] || thoughtOpt.currentValue}. Available: ${available}`
          )
          return
        }
        const match = thoughtOpt.options.find(
          (o) => o.value.toLowerCase() === arg || o.name.toLowerCase() === arg
        )
        if (!match) {
          toast.error(
            `Unknown effort "${rawArg.trim()}". Choose one of: ${thoughtOpt.options.map((o) => o.value).join(", ")}`
          )
          return
        }
        setAgentConfigOverride(thoughtOpt.id, match.value)
        toast.success(
          `Thinking effort set to ${match.name || match.value}${isCurrentThreadGenerating ? " (applies to next turn)" : ""}`
        )
        return
      }

      if (!arg) {
        const current = settings.thinkingLevel || "medium"
        toast.info(
          `Current thinking effort: ${THINKING_LEVEL_LABELS[current]}. Use /think off|low|medium|high`
        )
        return
      }
      const normalized = toThinkingLevel(arg)
      if (!normalized) {
        toast.error(`Unknown thinking effort "${rawArg.trim()}". Use: off, low, medium, or high`)
        return
      }
      void updatePreferences({ thinkingLevel: normalized }).then((saved) => {
        if (!saved) return toast.error("Failed to save thinking effort.")
        toast.success(`Thinking effort set to ${THINKING_LEVEL_LABELS[normalized]}`)
      })
    },
    [
      activeAgentConfigOptions,
      agentConfigOverrides,
      isCurrentThreadGenerating,
      isExternalAgent,
      selectedExternalAgent?.name,
      setAgentConfigOverride,
      settings.thinkingLevel,
      updatePreferences,
    ]
  )

  const { stashCurrentPrompt, handleRestoreStash, handleDeleteStash } = usePromptStash({
    inputRef,
    setCursorPos,
    promptEditorRef,
    setStashEntries,
    setInput,
    setStashMenuOpen,
    stashEntries,
    setStashPulseKey,
    movePromptCursor,
  })

  const { executeLocalSlashCommand, handleSelectCommandItem } = useCommandSelection({
    activeSpace,
    activeDraftKey,
    inputRef,
    setCursorPos,
    promptEditorRef,
    draftsByKeyRef,
    setInput,
    setStashMenuOpen,
    trigger,
    webSearch,
    deepResearch,
    movePromptCursor,
    setActiveMenuItemId,
    createNewThread,
    openSurface,
    threadKey,
    setPermissionsOpen,
    setModelSelectorOpen,
    setModelSelectorInitialQuery,
    setHelpDialogOpen,
    setWebSearch,
    setDeepResearch,
    onBankIndicatorClick,
    onExecuteClear: () => void handleExecuteClear(),
    onExecuteExport: handleExecuteExport,
    onExecuteRewind: handleExecuteRewind,
    onExecuteThink: handleExecuteThink,
  })

  const handleRecallQueuedSteer = useCallback(
    async (steerId: string) => {
      const originDraftKey = activeDraftKeyRef.current
      const steer = await removeQueuedSteer(steerId)
      if (!steer) return
      const recalled = steer.content
      const recalledFiles = steer.files ?? []
      if (recalledFiles.length) {
        updateFiles((prev) => {
          const ids = new Set(prev.files.map((f) => f.id))
          return { ...prev, files: [...recalledFiles.filter((f) => !ids.has(f.id)), ...prev.files] }
        })
      }
      if (activeDraftKeyRef.current !== originDraftKey) {
        const existingDraft = draftsByKeyRef.current.get(originDraftKey) || ""
        draftsByKeyRef.current.set(
          originDraftKey,
          existingDraft.trim() ? `${recalled}\n${existingDraft}` : recalled
        )
        return
      }
      const currentDraft = inputRef.current.trim()
      const nextValue = currentDraft ? `${recalled}\n${inputRef.current}` : recalled
      setInput(nextValue)
      movePromptCursor(nextValue.length)
    },
    [movePromptCursor, removeQueuedSteer, setInput, updateFiles]
  )

  const handleSubmit = async (e?: FormEvent) => {
    if (e) {
      e.preventDefault()
      e.stopPropagation()
    }
    const trimmed = input.trim()
    if (!trimmed || hasPendingQuestions || builtinImageBlocked || uploadingNames.length) return

    const parsed = parseSlashCommand(trimmed)
    if (parsed) {
      const normalizedName =
        parsed.name === "models"
          ? "model"
          : parsed.name === "effort"
            ? "think"
            : parsed.name === "undo"
              ? "rewind"
              : parsed.name
      const localItem = helpDialogCommands.find(
        (item): item is Extract<ComposerCommandItem, { type: "slash-command" }> =>
          item.type === "slash-command" && item.command === normalizedName
      )
      if (localItem && localItem.command !== "logout") {
        const acceptsArgs = localItem.command === "model" || localItem.command === "think"
        if (!acceptsArgs && parsed.args) {
          setValidationMessage("This command does not take arguments.")
          return
        }
        setValidationMessage(null)
        setHistoryIndex(-1)
        setOriginalInput(null)
        setStashMenuOpen(false)
        executeLocalSlashCommand(localItem.command, parsed.args)
        return
      }
      if (normalizedName === "compact" && !hasConversationHistory) {
        setValidationMessage("Send a message before compacting this conversation.")
        return
      }
      if (
        selectedExternalAgent?.advertisedSlashCommands?.some(
          (c) => c.name.toLowerCase() === normalizedName
        ) &&
        !helpDialogCommands.some((item) => item.label.toLowerCase() === `/${normalizedName}`)
      ) {
        setValidationMessage("This agent command is unavailable in In-Flo.")
        return
      }
    }

    const restoreDraftIfEmpty = (originKey: string, originalText: string) => {
      if (activeDraftKeyRef.current === originKey) {
        if (!inputRef.current.trim()) {
          setInput(originalText)
          draftsByKeyRef.current.set(originKey, originalText)
          movePromptCursor(originalText.length)
        }
      } else if (!(draftsByKeyRef.current.get(originKey) || "").trim()) {
        draftsByKeyRef.current.set(originKey, originalText)
      }
    }

    const clearSubmittedFilesFromDraft = (draftKey: string, ids: Set<string>) => {
      if (ids.size === 0) return
      setFilesByDraft((prev) => {
        const entry = prev[draftKey]
        if (!entry) return prev
        return {
          ...prev,
          [draftKey]: {
            ...entry,
            files: entry.files.filter((f) => !ids.has(f.id)),
          },
        }
      })
    }

    const restoreSubmittedFilesToDraft = (draftKey: string, originalFiles: typeof files) => {
      if (originalFiles.length === 0) return
      setFilesByDraft((prev) => {
        const entry = prev[draftKey] ?? EMPTY_FILES
        const existingIds = new Set(entry.files.map((f) => f.id))
        const toRestore = originalFiles.filter((f) => !existingIds.has(f.id))
        if (toRestore.length === 0) return prev
        return {
          ...prev,
          [draftKey]: {
            ...entry,
            files: [...toRestore, ...entry.files],
          },
        }
      })
    }

    if (canSteer || willQueue) {
      if (isSteering) return
      const originDraftKey = activeDraftKey
      const originDraftId = draftIds.current.get(originDraftKey)
      const submittedText = input
      const submittedFiles = files
      const submittedFileIds = new Set(submittedFiles.map((f) => f.id))
      setValidationMessage(null)
      setInput("")
      draftsByKeyRef.current.set(originDraftKey, "")
      clearSubmittedFilesFromDraft(originDraftKey, submittedFileIds)
      setCursorPos(0)
      setHistoryIndex(-1)
      setOriginalInput(null)
      setStashMenuOpen(false)
      setIsSteering(true)
      try {
        const accepted = await sendMessage(trimmed, submittedFiles, {
          ...(willQueue ? { forceQueue: true } : {}),
          ...(originDraftId ? { draftId: originDraftId } : {}),
        })
        if (!accepted) {
          restoreDraftIfEmpty(originDraftKey, submittedText)
          restoreSubmittedFilesToDraft(originDraftKey, submittedFiles)
        }
      } catch (error) {
        console.error("Error steering/queueing message:", error)
        restoreDraftIfEmpty(originDraftKey, submittedText)
        restoreSubmittedFilesToDraft(originDraftKey, submittedFiles)
      } finally {
        setIsSteering(false)
        requestAnimationFrame(() => promptEditorRef.current?.focus())
      }
      return
    }

    if (isSubmitting || isCurrentThreadGenerating) return

    if (selectedAgentId === "builtin" && (!settings.activeModel || !settings.activeProvider)) {
      setValidationMessage("Select a model before sending a message.")
      return
    }

    const originDraftKey = activeDraftKey
    const originDraftId = draftIds.current.get(originDraftKey)
    let restoreKey = originDraftKey
    const submittedText = input
    const submittedFiles = files
    const submittedFileIds = new Set(submittedFiles.map((f) => f.id))
    setValidationMessage(null)
    setInput("")
    draftsByKeyRef.current.set(originDraftKey, "")
    clearSubmittedFilesFromDraft(originDraftKey, submittedFileIds)
    setCursorPos(0)
    setIsSubmitting(true)
    setHistoryIndex(-1)
    setOriginalInput(null)
    setStashMenuOpen(false)

    try {
      const accepted = await sendMessage(trimmed, submittedFiles, {
        ...(originDraftId ? { draftId: originDraftId } : {}),
        onThreadCreated(threadId) {
          promotedThreadIdRef.current = threadId
          restoreKey = threadId
          promotedDraftKeysRef.current.set(originDraftKey, threadId)
          const draftId = draftIds.current.get(originDraftKey)
          if (draftId) draftIds.current.set(threadId, draftId)
          draftIds.current.delete(originDraftKey)
          setFilesByDraft((prev) => promoteDraftFiles(prev, originDraftKey, threadId))
        },
      })
      // Late uploads can still be draft-owned after the first send succeeds.
      if (!accepted) {
        restoreDraftIfEmpty(restoreKey, submittedText)
        restoreSubmittedFilesToDraft(restoreKey, submittedFiles)
      }
    } catch (error) {
      console.error("Error sending message:", error)
      restoreDraftIfEmpty(restoreKey, submittedText)
      restoreSubmittedFilesToDraft(restoreKey, submittedFiles)
    } finally {
      setIsSubmitting(false)
    }
  }

  const { handleKeyDown } = useEditorShortcuts({
    input,
    setInput,
    setHistoryIndex,
    setOriginalInput,
    setMenuDismissedKey,
    hasPendingQuestions,
    cursorPos,
    triggerDismissKey,
    commandMenuVisible,
    commandMenuItems,
    movePromptCursor,
    setActiveMenuItemId,
    userMessages,
    historyIndex,
    originalInput,
    stashCurrentPrompt,
    resolvedActiveMenuItem,
    handleSelectCommandItem,
    handleSubmit,
  })

  const handleInputChange = (value: string, cursor: number) => {
    setInput(value)
    setCursorPos(cursor)
    if (validationMessage) setValidationMessage(null)
    if (historyIndex !== -1) {
      setHistoryIndex(-1)
      setOriginalInput(null)
    }
  }

  const { handleDragEnter, handleDragOver, handleDragLeave, handleDrop, handlePaste } = useFileDrop({
    uploadSelectedFiles,
    dragDepthRef,
    setIsDragOver,
  })

  const [dismissedUnauthKey, setDismissedUnauthKey] = useState<string | null>(null)
  const unauthNoticeKey =
    selectedExternalAgent?.authStatus?.status === "unauthenticated"
      ? `${selectedExternalAgent.id}:${selectedExternalAgent.authStatus.checkedAt || ""}`
      : null
  const showRuntimeAuthBanner = Boolean(
    authRequiredBanner &&
    authRequiredBanner.agentId === selectedAgentId &&
    selectedExternalAgent?.authStatus?.status !== "authenticated"
  )
  const activeAuthNotice = showRuntimeAuthBanner
    ? authRequiredBanner
    : unauthNoticeKey && dismissedUnauthKey !== unauthNoticeKey && selectedExternalAgent
      ? {
          agentId: selectedExternalAgent.id,
          message: selectedExternalAgent.authStatus?.label || "Sign in to use this agent.",
        }
      : null
  const isUploading = uploadingNames.length > 0

  const placeholder = hasPendingQuestions
    ? "Answer the clarifying questions above to continue..."
    : canSteer
      ? isCodeSpace
        ? "Steer the agent... Use @ for files, / for commands"
        : "Send a message to steer the response..."
      : willQueue
        ? "Queue a follow-up message for after this turn..."
        : isCurrentThreadGenerating
          ? "Working... wait for completion or interrupt to send"
          : isChatSpace && deepResearch
            ? "Enter a topic for 4-phase Deep Research (Clarify → Plan → Investigate → Report)..."
            : isCodeSpace
              ? "Ask anything... Use @ for files, / for commands"
              : "Ask anything..."

  const submitTooltip = canSteer
    ? "Steer active run"
    : willQueue
      ? "Queue follow-up message"
      : isChatSpace && deepResearch
        ? "Start Deep Research"
        : "Submit message"

  return (
    <ComposerSurface.Shell>
      {/* Hidden file picker outside footer so it always delivers change events */}
      <input
        ref={fileInputRef}
        type="file"
        accept={getAcceptedChatAttachmentTypes({ allowImages })}
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files ?? [])
          e.currentTarget.value = ""
          if (picked.length > 0) void uploadSelectedFiles(picked)
        }}
      />

      <form onSubmit={handleSubmit} className="w-full min-w-0" data-chat-composer-form="true">
        {/* T3 Code ComposerBanner.Dock: tucked banners + Stash shoulder tab */}
        <ComposerBanner.Dock>
          <ComposerBanner.Column>
            {goal && selectedExternalAgent?.id === goal.agentId && (
              <GoalStatusBanner goal={goal} onCommand={(action) => void sendMessage(`/goal ${action}`, [])} />
            )}
            {activeAuthNotice && selectedExternalAgent && (
              <AgentAuthBanner
                agentId={activeAuthNotice.agentId}
                agentName={selectedExternalAgent.name}
                message={activeAuthNotice.message}
                onDismiss={() => {
                  if (showRuntimeAuthBanner) dismissAuthRequiredBanner()
                  if (unauthNoticeKey) setDismissedUnauthKey(unauthNoticeKey)
                }}
              />
            )}
            {queuedMessages.length > 0 && (
              <ComposerQueuedTurnsStrip
                queued={queuedMessages}
                queueHeld={queueHeld}
                onEdit={editQueuedMessage}
                onRemove={removeQueuedMessage}
                onResume={resumeQueue}
              />
            )}
            {visibleQueuedSteers.length > 0 && (
              <ComposerQueuedSteerBanner
                items={visibleQueuedSteers}
                onRecall={(steerId) => void handleRecallQueuedSteer(steerId)}
                onRemove={(steerId) => void removeQueuedSteer(steerId)}
              />
            )}
            {pendingApproval && pendingApproval.approvalId && (
              <ComposerPendingApprovalBanner
                approvalId={pendingApproval.approvalId}
                toolName={pendingApproval.name}
                summary={pendingApproval.summary}
                onDecide={submitApproval}
              />
            )}
            {pendingAskUser && (
              <ComposerPendingUserInputPanel
                requestId={pendingAskUser.requestId}
                questions={pendingAskUser.questions}
                onSubmit={submitAnswers}
              />
            )}
          </ComposerBanner.Column>

          <ComposerStashBadge
            count={stashEntries.length}
            menuOpen={stashMenuOpen}
            pulseKey={stashPulseKey}
            onToggleMenu={() => setStashMenuOpen((v) => !v)}
          />
        </ComposerBanner.Dock>

        {/* T3 Code ComposerSurface.Host */}
        <ComposerSurface.Host>
          <div ref={composerHostRef} className="relative">
            {/* Floating Stash Drawer */}
            {stashMenuOpen && !commandMenuVisible && (
              <ComposerStashMenu
                entries={stashEntries}
                onRestore={handleRestoreStash}
                onDelete={handleDeleteStash}
                onClose={() => setStashMenuOpen(false)}
              />
            )}

            {/* Floating @ / Command Menu Drawer */}
            {commandMenuVisible && trigger && (
              <ComposerCommandMenu
                items={commandMenuItems}
                agentNotice={agentNotice}
                isLoading={pathLoading}
                triggerKind={trigger.kind}
                activeItemId={resolvedActiveMenuItem?.id ?? null}
                onHighlightedItemChange={setActiveMenuItemId}
                onSelect={handleSelectCommandItem}
              />
            )}

            <div
              data-chat-composer-surface="true"
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={cn(
                "composer-surface relative z-10 transition-[background-color,box-shadow,border-color] duration-200 rounded-[10px] border-[#323232] focus-within:border-[#494949]",
                isChatSpace && deepResearch && "ring-1 ring-inset ring-info/35",
                isDragOver &&
                  "bg-accent/45 ring-inset ring-primary/70 border-[#507885] ring-0 focus-within:border-[#507885]"
              )}
            >
              {/* Prompt Editor Body */}
              <div data-chat-composer-body="true" className="relative px-4 pt-3.5 pb-2 sm:pt-4">
                <ComposerAttachmentFileList
                  files={displayedFiles}
                  uploadingNames={uploadingNames}
                  uploadingItems={uploadingItems}
                  getImageThumbUrl={(file) => rawAttachmentUrl(file.id, getAttachmentScope(file))}
                  onOpen={(file) => {
                    const { threadId: attachmentThreadId, draftId: attachmentDraftId } =
                      getAttachmentScope(file)
                    openFile(threadKey, file.name, {
                      source: "indexed",
                      fileId: file.id,
                      attachmentThreadId,
                      attachmentDraftId,
                    })
                  }}
                  onRemove={(file) => {
                    if (activeAttachmentIds.has(file.id)) {
                      void releaseThreadAttachment(file.id)
                    } else {
                      void handleRemoveFile(file)
                    }
                  }}
                  onClearAll={() => {
                    if (files.length > 0) void handleClearAllFiles()
                    for (const active of activeThreadAttachments) {
                      void releaseThreadAttachment(active.id)
                    }
                  }}
                />

                <ComposerPromptEditor
                  key={editorSessionKey}
                  ref={promptEditorRef}
                  value={input}
                  onChange={handleInputChange}
                  onCursorChange={setCursorPos}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  placeholder={placeholder}
                  disabled={hasPendingQuestions}
                  ariaLabel="Message"
                  className="min-h-[52px] max-h-[208px] text-sm leading-relaxed"
                />
              </div>

              {/* Inline validation error (T3 Code ComposerPromptLengthValidation) */}
              {validationMessage && (
                <p
                  role="alert"
                  className="px-4 pb-2 text-xs text-destructive"
                  data-chat-composer-validation="true"
                >
                  {validationMessage}
                </p>
              )}
              {builtinImageBlockMessage ? (
                <p
                  role="alert"
                  data-image-capability-banner="blocked"
                  className="px-4 pb-2 text-xs text-destructive"
                >
                  {builtinImageBlockMessage}
                </p>
              ) : acpImageWarning ? (
                <p
                  role="status"
                  data-image-capability-banner="warning"
                  className="px-4 pb-2 text-xs text-amber-400"
                >
                  {acpImageWarning}
                </p>
              ) : null}

              {/* Composer toolbar */}
              <div
                data-chat-composer-footer="true"
                className="flex min-w-0 items-center justify-between gap-2 px-2 pb-2 flex-wrap"
              >
                {/* Left actions */}
                <div className="flex min-w-0 items-center gap-1">
                  <ComposerAttachButton
                    isUploading={isUploading}
                    disabled={hasPendingQuestions || (isCurrentThreadGenerating && !canSteer && !willQueue)}
                    onClick={() => fileInputRef.current?.click()}
                  />

                  {/* Code space ONLY: Permissions tab right beside the attachment button */}
                  {isCodeSpace && (
                    <ComposerPermissionsTab
                      policy={approvalPolicy}
                      onPolicyChange={setApprovalPolicy}
                      open={permissionsOpen}
                      onOpenChange={setPermissionsOpen}
                      align="start"
                    />
                  )}

                  {/* Chat space ONLY: Web Search, Deep Research, and Document Banks */}
                  {isChatSpace && (
                    <>
                      <TooltipProvider delayDuration={350}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <ComposerControl
                              aria-pressed={webSearch}
                              onClick={() => setWebSearch(!webSearch)}
                              className={cn(
                                webSearch &&
                                  "bg-primary/12 text-primary hover:bg-primary/18 hover:text-primary [&_svg]:text-primary"
                              )}
                            >
                              <ComposerControlIcon icon={Globe} />
                              <span className="hidden sm:inline">Search</span>
                            </ComposerControl>
                          </TooltipTrigger>
                          <TooltipContent side="top" className="text-xs">
                            Search the web for up-to-date information
                          </TooltipContent>
                        </Tooltip>
                      </TooltipProvider>

                      <TooltipProvider delayDuration={350}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <ComposerControl
                              aria-pressed={deepResearch}
                              onClick={() => setDeepResearch(!deepResearch)}
                              className={cn(
                                deepResearch &&
                                  "bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary [&_svg]:text-primary"
                              )}
                            >
                              <ComposerControlIcon icon={Telescope} />
                              <span className="hidden sm:inline">Deep Research</span>
                            </ComposerControl>
                          </TooltipTrigger>
                          <TooltipContent side="top" className="text-xs">
                            Toggle 4-phase Deep Research for the next message
                          </TooltipContent>
                        </Tooltip>
                      </TooltipProvider>

                      {selectedDocumentBanks.length > 0 ? (
                        <div
                          onClick={onBankIndicatorClick}
                          className="group inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2 text-xs font-medium transition-colors h-[29px] rounded-[5px] bg-[#303030] text-[#f4f4f4] hover:bg-accent"
                        >
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedDocumentBanks([])
                            }}
                            className="group/bank-icon flex items-center justify-center"
                            title="Clear all selected banks"
                          >
                            <Library className="h-3.5 w-3.5 shrink-0 group-hover/bank-icon:hidden" />
                            <X className="hidden h-3.5 w-3.5 shrink-0 text-destructive group-hover/bank-icon:block" />
                          </button>
                          <span>
                            {selectedDocumentBanks.length} bank
                            {selectedDocumentBanks.length !== 1 ? "s" : ""}
                          </span>
                        </div>
                      ) : (
                        <TooltipProvider delayDuration={350}>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <ComposerControl onClick={onBankIndicatorClick}>
                                <ComposerControlIcon icon={Library} />
                                <span className="hidden md:inline">Banks</span>
                              </ComposerControl>
                            </TooltipTrigger>
                            <TooltipContent side="top" className="text-xs">
                              Select Document Banks for RAG context
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      )}
                    </>
                  )}
                </div>

                {/* Model selector and primary actions */}
                <div
                  data-chat-composer-actions="right"
                  className="flex min-w-0 shrink-0 flex-nowrap items-center justify-end gap-1.5 ml-auto max-w-full"
                >
                  <ModelSelector
                    align="end"
                    open={modelSelectorOpen}
                    onOpenChange={handleModelSelectorOpenChange}
                    initialSearchQuery={modelSelectorInitialQuery}
                  />

                  <ComposerPrimaryActions
                    isGenerating={isCurrentThreadGenerating}
                    isSubmitting={isSubmitting}
                    canSteer={canSteer}
                    willQueue={willQueue}
                    isSteering={isSteering}
                    hasSendableContent={Boolean(input.trim())}
                    disabled={hasPendingQuestions || builtinImageBlocked}
                    submitTooltip={submitTooltip}
                    onStop={handleStopRun}
                  />
                </div>
              </div>
            </div>
          </div>
        </ComposerSurface.Host>
      </form>

      <SlashHelpDialog
        open={helpDialogOpen}
        onOpenChange={setHelpDialogOpen}
        agentLabel={selectedExternalAgent?.name || "Built-in Agent"}
        agentNotice={agentNotice}
        commands={helpDialogCommands}
      />

      <Dialog
        open={rewindTargetOrdinal !== null}
        onOpenChange={(next) => {
          if (!next && !isRewinding) setRewind(null)
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Rewind to previous turn?</DialogTitle>
            <DialogDescription>
              {rewindTargetOrdinal === 0
                ? "This will restore the workspace files to their state before the first turn and remove all messages."
                : `This will restore workspace files and conversation history to Turn ${rewindTargetOrdinal}. Later messages and file edits will be discarded.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={isRewinding} onClick={() => setRewind(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={isRewinding || isCurrentThreadGenerating}
              onClick={async () => {
                if (rewindTargetOrdinal === null || isCurrentThreadGenerating) return
                setIsRewinding(true)
                try {
                  const ok = await rollbackToTurn(rewindTargetOrdinal)
                  if (ok) setRewind(null)
                } finally {
                  setIsRewinding(false)
                }
              }}
            >
              {isRewinding ? "Rewinding..." : "Rewind"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ComposerSurface.Shell>
  )
}
