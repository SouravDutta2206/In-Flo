"use client"

import {
  useState,
  useEffect,
  useImperativeHandle,
  useRef,
  useMemo,
  useCallback,
  type FormEvent,
  type DragEvent,
  type Ref,
} from "react"
import { v4 as uuidv4 } from "uuid"
import { toast } from "sonner"
import {
  Globe,
  Library,
  Telescope,
  X,
} from "lucide-react"
import { useActiveWorkspace } from "@/hooks/use-active-workspace"
import { ModelSelector } from "@/components/input-box/model-selector/model-selector"
import { AgentAuthBanner } from "@/components/chat/agent-auth-banner"
import { ComposerQueuedTurnsStrip } from "@/components/input-box/composer-queued-turns-strip"
import { ComposerPendingUserInputPanel } from "@/components/input-box/composer-pending-user-input-panel"
import { ComposerPendingApprovalBanner } from "@/components/input-box/composer-pending-approval-banner"
import { ComposerQueuedSteerBanner } from "@/components/input-box/composer-queued-steer-banner"
import { ComposerSurface, ComposerBanner } from "@/components/input-box/composer-surface"
import { ComposerControl, ComposerControlIcon } from "@/components/input-box/composer-control"
import { ComposerPermissionsTab } from "@/components/input-box/composer-permissions"
import { ComposerPrimaryActions } from "@/components/input-box/composer-primary-actions"
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "@/components/input-box/composer-prompt-editor"
import {
  ACCEPTED_ATTACHMENT_TYPES,
  ComposerAttachButton,
  ComposerAttachmentFileList,
} from "@/components/input-box/composer-attachment-strip"
import {
  ComposerCommandMenu,
  buildSlashCommandItems,
  detectComposerTrigger,
  type ComposerCommandItem,
  type ComposerTrigger,
} from "@/components/input-box/composer-command-menu"
import {
  ComposerStashBadge,
  ComposerStashMenu,
  loadPromptStash,
  savePromptStash,
  type PromptStashEntry,
} from "@/components/input-box/composer-stash"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useChat } from "@/context/chat-context"
import type { ComposerCitation } from "@/lib/composer-citation"
import { getThreadPanelKey, useRightPanelStore } from "@/lib/right-panel-store"
import { cn, isSupportedDocFile } from "@/lib/utils"
import type { UploadedFileContext } from "@/types/agent"

interface ChatInputProps {
  ref?: Ref<ChatInputHandle>
  input: string
  setInput: (value: string) => void
  isSubmitting: boolean
  setIsSubmitting: (value: boolean) => void
  onBankIndicatorClick?: () => void
}

export interface ChatInputHandle {
  insertCitation: (citation: ComposerCitation) => boolean
}

interface WorkspaceTreeEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
}

interface ComposerFiles {
  files: UploadedFileContext[]
  uploadingNames: string[]
}

const EMPTY_FILES: ComposerFiles = { files: [], uploadingNames: [] }

function splitParentPath(relativePath: string): { basename: string; dir: string } {
  const normalized = relativePath.replace(/\\/g, "/")
  const idx = normalized.lastIndexOf("/")
  if (idx < 0) return { basename: normalized, dir: "" }
  return { basename: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}

export function ChatInput({
  ref,
  input,
  setInput,
  isSubmitting,
  setIsSubmitting,
  onBankIndicatorClick,
}: ChatInputProps) {
  const {
    activeSpace,
    projects,
    settings,
    sendMessage,
    currentThread,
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
    submitApproval,
    submitAnswers,
  } = useChat()

  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const openFile = useRightPanelStore((s) => s.openFile)

  const promptEditorRef = useRef<ComposerPromptEditorHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const draftsByKeyRef = useRef<Map<string, string>>(new Map())
  const activeDraftKey = currentThread?.id ?? `draft:${activeSpace}`
  const prevDraftKeyRef = useRef<string>(activeDraftKey)
  const inputRef = useRef(input)
  inputRef.current = input

  // Prompt history state
  const [historyIndex, setHistoryIndex] = useState<number>(-1)
  const [originalInput, setOriginalInput] = useState<string | null>(null)

  // File attachment state
  const [filesByDraft, setFilesByDraft] = useState<Record<string, ComposerFiles>>({})
  const { files, uploadingNames } = filesByDraft[activeDraftKey] ?? EMPTY_FILES
  const draftIds = useRef(new Map<string, string>())
  // Async upload and removal callbacks always update the originating composer.
  const updateFiles = useCallback((update: (prev: ComposerFiles) => ComposerFiles) => {
    setFilesByDraft(prev => ({ ...prev, [activeDraftKey]: update(prev[activeDraftKey] ?? EMPTY_FILES) }))
  }, [activeDraftKey])
  const [isDragOver, setIsDragOver] = useState(false)
  const dragDepthRef = useRef(0)

  // Permissions popover control (also openable via /permissions)
  const [permissionsOpen, setPermissionsOpen] = useState(false)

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
    if (prevDraftKeyRef.current === activeDraftKey) return
    draftsByKeyRef.current.set(prevDraftKeyRef.current, inputRef.current)
    prevDraftKeyRef.current = activeDraftKey
    const restored = draftsByKeyRef.current.get(activeDraftKey) ?? ""
    setInput(restored)
    setHistoryIndex(-1)
    setOriginalInput(null)
    setValidationMessage(null)
    setMenuDismissedKey(null)
  }, [activeDraftKey, setInput])

  // Active project & workspace git summary (Code space ContextStrip)
  const { workspaceRoot } = useActiveWorkspace()

  // Pending clarification & approval detection from latest assistant message
  const lastMessage = currentThread?.messages?.[currentThread.messages.length - 1]
  const pendingAskUser = lastMessage?.parts?.find(
    (p): p is Extract<NonNullable<typeof lastMessage>["parts"][number], { type: "ask_user" }> =>
      p.type === "ask_user" && p.status === "pending"
  )
  const pendingApproval = lastMessage?.parts?.find(
    (p): p is Extract<NonNullable<typeof lastMessage>["parts"][number], { type: "tool_call" }> =>
      p.type === "tool_call" && p.status === "awaiting_approval" && Boolean(p.approvalId)
  )
  const hasPendingQuestions = Boolean(pendingAskUser)

  useImperativeHandle(ref, () => ({
    insertCitation(citation) {
      if (prevDraftKeyRef.current !== activeDraftKey || !promptEditorRef.current?.insertCitation(citation)) return false

      setStashMenuOpen(false)
      return true
    },
  }), [activeDraftKey])

  const userMessages = useMemo(
    () => (currentThread?.messages?.filter((m) => m.role === "user").reverse() ?? []),
    [currentThread?.messages]
  )

  const isCurrentThreadGenerating =
    isGenerating && (!activeRunThreadId || activeRunThreadId === currentThread?.id)
  const visibleQueuedSteers =
    currentThread?.id && activeRunThreadId === currentThread.id ? queuedSteers : []

  // Detect active @ or / trigger (stays enabled while steering or queueing an active run)
  const trigger: ComposerTrigger | null = useMemo(() => {
    if (hasPendingQuestions || (isCurrentThreadGenerating && !canSteer && !willQueue)) return null
    return detectComposerTrigger(input, cursorPos, activeSpace)
  }, [activeSpace, canSteer, cursorPos, hasPendingQuestions, input, isCurrentThreadGenerating, willQueue])

  const triggerDismissKey = trigger ? `${trigger.kind}:${trigger.rangeStart}:${trigger.query}` : null
  const commandMenuVisible = Boolean(trigger && menuDismissedKey !== triggerDismissKey)

  // Reset dismissed key once trigger disappears
  useEffect(() => {
    if (!trigger && menuDismissedKey !== null) {
      setMenuDismissedKey(null)
    }
  }, [trigger, menuDismissedKey])

  // Fetch workspace files for `@` mentions in Code space
  useEffect(() => {
    if (!commandMenuVisible || trigger?.kind !== "path" || !workspaceRoot) {
      setPathItems([])
      setPathLoading(false)
      return
    }

    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      setPathLoading(true)
      try {
        const params = new URLSearchParams({
          root: workspaceRoot,
          limit: "30",
        })
        if (trigger.query.trim()) {
          params.set("q", trigger.query.trim())
        } else {
          params.set("mode", "index")
        }
        const res = await fetch(`/api/workspace/tree?${params.toString()}`, {
          signal: controller.signal,
        })
        if (!res.ok) {
          setPathItems([])
          return
        }
        const data = (await res.json()) as { entries?: WorkspaceTreeEntry[] }
        const entries = Array.isArray(data.entries) ? data.entries : []
        const mapped: ComposerCommandItem[] = entries.map((entry) => {
          const { basename, dir } = splitParentPath(entry.relativePath)
          return {
            id: `path:${entry.relativePath}`,
            type: "path",
            path: entry.relativePath,
            pathKind: entry.type,
            label: basename,
            description: dir || ".",
          }
        })
        setPathItems(mapped)
      } catch (err) {
        if (!(err instanceof Error && err.name === "AbortError")) {
          setPathItems([])
        }
      } finally {
        if (!controller.signal.aborted) setPathLoading(false)
      }
    }, 100)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [commandMenuVisible, trigger?.kind, trigger?.query, workspaceRoot])

  const commandMenuItems = useMemo<ComposerCommandItem[]>(() => {
    if (!commandMenuVisible || !trigger) return []
    if (trigger.kind === "path") return pathItems
    return buildSlashCommandItems({
      space: activeSpace,
      query: trigger.query,
      webSearch,
      deepResearch,
    })
  }, [activeSpace, commandMenuVisible, deepResearch, pathItems, trigger, webSearch])

  const resolvedActiveMenuItem = useMemo(() => {
    if (commandMenuItems.length === 0) return null
    return (
      commandMenuItems.find((item) => item.id === activeMenuItemId) ?? commandMenuItems[0]
    )
  }, [activeMenuItemId, commandMenuItems])

  // Upload & index files via /api/files/process
  const uploadSelectedFiles = useCallback(
    async (fileList: File[]) => {
      if (fileList.length === 0) return

      const supported: File[] = []
      const existingNames = new Set(files.map((f) => f.name.toLowerCase()))

      for (const file of fileList) {
        if (!isSupportedDocFile(file)) {
          toast.error(`Unsupported file type: ${file.name}`)
          continue
        }
        if (existingNames.has(file.name.toLowerCase())) continue
        existingNames.add(file.name.toLowerCase())
        supported.push(file)
      }

      if (supported.length === 0) return
      updateFiles(prev => ({ ...prev, uploadingNames: [...prev.uploadingNames, ...supported.map(f => f.name)] }))

      const added: UploadedFileContext[] = []
      try {
        for (const file of supported) {
          const formData = new FormData()
          formData.append("file", file)
          if (currentThread?.id && !currentThread.ephemeral) {
            formData.append("threadId", currentThread.id)
          } else {
            const draftId = draftIds.current.get(activeDraftKey) ?? uuidv4()
            draftIds.current.set(activeDraftKey, draftId)
            formData.append("draftId", draftId)
          }

          const response = await fetch("/api/files/process", {
            method: "POST",
            body: formData,
          })

          if (!response.ok) {
            const error = await response.json().catch(() => ({}))
            toast.error(`Failed to index ${file.name}: ${error.error || response.statusText}`)
            continue
          }

          const indexed = (await response.json()) as UploadedFileContext
          added.push(indexed)
        }

        if (added.length > 0) {
          updateFiles(prev => ({ ...prev, files: [...prev.files, ...added] }))
          toast.success(`Indexed ${added.length} document${added.length > 1 ? "s" : ""}`)
        }
      } catch (err) {
        console.error("Error uploading files:", err)
        toast.error("Failed to upload file")
      } finally {
        const doneNames = new Set(supported.map((f) => f.name))
        updateFiles(prev => ({ ...prev, uploadingNames: prev.uploadingNames.filter(name => !doneNames.has(name)) }))
      }
    },
    [activeDraftKey, currentThread?.ephemeral, currentThread?.id, files, updateFiles]
  )

  const handleRemoveFile = useCallback(async (file: UploadedFileContext) => {
    try {
      await fetch(`/api/files/clear?fileId=${encodeURIComponent(file.id)}`, {
        method: "DELETE",
      })
    } catch {
      // ignore
    }
    updateFiles(prev => ({ ...prev, files: prev.files.filter(f => f.id !== file.id) }))
  }, [updateFiles])

  const handleClearAllFiles = useCallback(async () => {
    try {
      const qs =
        currentThread?.id && !currentThread.ephemeral
          ? `?threadId=${encodeURIComponent(currentThread.id)}`
          : ""
      const res = await fetch(`/api/files/clear${qs}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: files.map(f => f.id) }),
      })
      if (!res.ok) throw new Error("Unable to clear attachments")
      const removed = new Set(files.map(f => f.id))
      updateFiles(prev => ({ ...prev, files: prev.files.filter(f => !removed.has(f.id)) }))
    } catch {
      toast.error("Unable to clear attachments")
    }
  }, [currentThread?.ephemeral, currentThread?.id, files, updateFiles])

  // Prompt Stash actions
  const stashCurrentPrompt = useCallback(() => {
    const trimmed = inputRef.current.trim()
    if (!trimmed) {
      if (stashEntries.length > 0) {
        setStashMenuOpen((v) => !v)
      } else {
        toast("Nothing to stash — type a prompt first.")
      }
      return
    }
    const entry: PromptStashEntry = {
      id: uuidv4(),
      prompt: inputRef.current,
      createdAt: new Date().toISOString(),
    }
    setStashEntries((prev) => {
      const next = [entry, ...prev].slice(0, 20)
      savePromptStash(next)
      return next
    })
    setInput("")
    setCursorPos(0)
    setStashPulseKey((k) => k + 1)
    setStashMenuOpen(false)
    promptEditorRef.current?.focus()
  }, [setInput, stashEntries.length])

  const handleRestoreStash = useCallback(
    (entry: PromptStashEntry) => {
      const currentDraft = inputRef.current.trim()
      setStashEntries((prev) => {
        const remaining = prev.filter((e) => e.id !== entry.id)
        const next = currentDraft
          ? [
              { id: uuidv4(), prompt: inputRef.current, createdAt: new Date().toISOString() },
              ...remaining,
            ].slice(0, 20)
          : remaining
        savePromptStash(next)
        return next
      })
      setInput(entry.prompt)
      movePromptCursor(entry.prompt.length)
      setStashMenuOpen(false)
    },
    [movePromptCursor, setInput]
  )

  const handleDeleteStash = useCallback((entry: PromptStashEntry) => {
    setStashEntries((prev) => {
      const next = prev.filter((e) => e.id !== entry.id)
      savePromptStash(next)
      if (next.length === 0) setStashMenuOpen(false)
      return next
    })
  }, [])

  // Handle selecting an item from @ or / command menu
  const handleSelectCommandItem = useCallback(
    (item: ComposerCommandItem) => {
      if (!trigger) return

      if (item.type === "path") {
        const before = inputRef.current.slice(0, trigger.rangeStart)
        const after = inputRef.current.slice(trigger.rangeEnd)
        const insertion = `@${item.path} `
        const nextValue = `${before}${insertion}${after.replace(/^\s+/, "")}`
        const nextCursor = before.length + insertion.length
        setInput(nextValue)
        movePromptCursor(nextCursor)
        setActiveMenuItemId(null)
        return
      }

      // Slash command execution
      setInput("")
      setCursorPos(0)
      setActiveMenuItemId(null)

      switch (item.command) {
        case "new":
          void createNewThread({ space: activeSpace })
          break
        case "clear":
          draftsByKeyRef.current.set(activeDraftKey, "")
          break
        case "stash":
          setStashMenuOpen((v) => !v)
          break
        case "files":
          openSurface(threadKey, { id: "files", kind: "files" })
          break
        case "diff":
          openSurface(threadKey, { id: "diff", kind: "diff" })
          break
        case "permissions":
          setPermissionsOpen(true)
          break
        case "search":
          setWebSearch(!webSearch)
          break
        case "research":
          setDeepResearch(!deepResearch)
          break
        case "banks":
          onBankIndicatorClick?.()
          break
      }

      requestAnimationFrame(() => promptEditorRef.current?.focus())
    },
    [
      activeDraftKey,
      activeSpace,
      createNewThread,
      deepResearch,
      movePromptCursor,
      onBankIndicatorClick,
      openSurface,
      setDeepResearch,
      setInput,
      setWebSearch,
      threadKey,
      trigger,
      webSearch,
    ]
  )

  const handleRecallQueuedSteer = useCallback(
    async (steerId: string) => {
      const recalled = await removeQueuedSteer(steerId)
      if (!recalled) return
      const currentDraft = inputRef.current.trim()
      const nextValue = currentDraft ? `${recalled}\n${inputRef.current}` : recalled
      setInput(nextValue)
      movePromptCursor(nextValue.length)
    },
    [movePromptCursor, removeQueuedSteer, setInput]
  )

  const handleSubmit = async (e?: FormEvent) => {
    if (e) {
      e.preventDefault()
      e.stopPropagation()
    }
    const trimmed = input.trim()
    if (!trimmed || hasPendingQuestions || uploadingNames.length) return

    if (canSteer || willQueue) {
      if (isSteering) return
      setValidationMessage(null)
      setInput("")
      draftsByKeyRef.current.set(activeDraftKey, "")
      setCursorPos(0)
      setHistoryIndex(-1)
      setOriginalInput(null)
      setStashMenuOpen(false)
      setIsSteering(true)
      try {
        await sendMessage(trimmed, files, willQueue ? { forceQueue: true } : undefined)
      } catch (error) {
        console.error("Error steering/queueing message:", error)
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

    setValidationMessage(null)
    setInput("")
    draftsByKeyRef.current.set(activeDraftKey, "")
    setCursorPos(0)
    setIsSubmitting(true)
    setHistoryIndex(-1)
    setOriginalInput(null)
    setStashMenuOpen(false)

    try {
      await sendMessage(trimmed, files, {
        onThreadCreated(threadId) {
          draftIds.current.delete(activeDraftKey)
          setFilesByDraft(prev => {
            if (!prev[activeDraftKey]) return prev
            const next = { ...prev, [threadId]: prev[activeDraftKey] }
            delete next[activeDraftKey]
            return next
          })
        },
      })
    } catch (error) {
      console.error("Error sending message:", error)
    } finally {
      setIsSubmitting(false)
    }
  }

  const stepHistoryBackward = () => {
    if (userMessages.length === 0) return false
    if (historyIndex === -1) setOriginalInput(input)
    const nextIndex = Math.min(historyIndex + 1, userMessages.length - 1)
    if (nextIndex >= 0) {
      const recalled = userMessages[nextIndex].content
      setInput(recalled)
      setHistoryIndex(nextIndex)
      movePromptCursor(recalled.length, false)
      return true
    }
    return false
  }

  const stepHistoryForward = () => {
    if (historyIndex <= -1) return false
    const nextIndex = historyIndex - 1
    if (nextIndex >= 0) {
      const recalled = userMessages[nextIndex].content
      setInput(recalled)
      setHistoryIndex(nextIndex)
      movePromptCursor(recalled.length, false)
    } else {
      const restored = originalInput ?? ""
      setInput(restored)
      setHistoryIndex(-1)
      setOriginalInput(null)
      movePromptCursor(restored.length, false)
    }
    return true
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return
    if (hasPendingQuestions) return

    // Ctrl+Shift+S / Cmd+Shift+S -> Stash prompt (T3 Code composer.stash)
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "s") {
      e.preventDefault()
      stashCurrentPrompt()
      return
    }

    // Active @ or / command menu navigation
    if (commandMenuVisible && commandMenuItems.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const idx = commandMenuItems.findIndex((i) => i.id === resolvedActiveMenuItem?.id)
        const delta = e.key === "ArrowDown" ? 1 : -1
        const nextIdx = (idx + delta + commandMenuItems.length) % commandMenuItems.length
        setActiveMenuItemId(commandMenuItems[nextIdx]?.id ?? null)
        return
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        if (resolvedActiveMenuItem) {
          e.preventDefault()
          handleSelectCommandItem(resolvedActiveMenuItem)
          return
        }
      }
      if (e.key === "Escape") {
        e.preventDefault()
        setMenuDismissedKey(triggerDismissKey)
        return
      }
    }

    // Explicit Alt+ArrowUp / Alt+ArrowDown history recall
    if (e.altKey && e.key === "ArrowUp") {
      e.preventDefault()
      stepHistoryBackward()
      return
    }
    if (e.altKey && e.key === "ArrowDown") {
      e.preventDefault()
      stepHistoryForward()
      return
    }

    // T3 Code natural ArrowUp / ArrowDown history recall when prompt is empty or currently browsing history
    if (
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key === "ArrowUp" &&
      (input.length === 0 || historyIndex > -1) &&
      !input.slice(0, cursorPos).includes("\n")
    ) {
      if (stepHistoryBackward()) {
        e.preventDefault()
      }
      return
    }

    if (
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key === "ArrowDown" &&
      historyIndex > -1 &&
      !input.slice(cursorPos).includes("\n")
    ) {
      if (stepHistoryForward()) {
        e.preventDefault()
      }
      return
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
    }
  }

  const handleInputChange = (value: string, cursor: number) => {
    setInput(value)
    setCursorPos(cursor)
    if (validationMessage) setValidationMessage(null)
    if (historyIndex !== -1) {
      setHistoryIndex(-1)
      setOriginalInput(null)
    }
  }

  const handlePaste = (e: ClipboardEvent) => {
    const pastedFiles = Array.from(e.clipboardData?.files ?? [])
    if (pastedFiles.length > 0) {
      e.preventDefault()
      void uploadSelectedFiles(pastedFiles)
    }
  }

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "copy"
  }

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDragOver(false)
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDragOver(false)
    const dropped = Array.from(e.dataTransfer.files ?? [])
    if (dropped.length > 0) {
      void uploadSelectedFiles(dropped)
    }
  }

  const isChatSpace = activeSpace === "chat"
  const isCodeSpace = activeSpace === "code"
  const isExternalAgent = isCodeSpace && selectedAgentId !== "builtin"
  const selectedExternalAgent = isExternalAgent
    ? externalAgents.find((a) => a.id === selectedAgentId && a.enabled) ?? null
    : null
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
        accept={ACCEPTED_ATTACHMENT_TYPES}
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
          <div className="relative">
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
                isLoading={pathLoading}
                triggerKind={trigger.kind}
                activeItemId={resolvedActiveMenuItem?.id ?? null}
                onHighlightedItemChange={setActiveMenuItemId}
                onSelect={handleSelectCommandItem}
              />
            )}

            {/* Main Composer Glass Card */}
            <div
              data-chat-composer-surface="true"
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={cn(
                "composer-surface relative z-10 rounded-2xl transition-[background-color,box-shadow,border-color] duration-200",
                isDragOver && "bg-accent/45 ring-1 ring-inset ring-primary/70",
                isChatSpace && deepResearch && "ring-1 ring-inset ring-primary/45"
              )}
            >
              {/* Prompt Editor Body */}
              <div data-chat-composer-body="true" className="relative px-4 pt-3.5 pb-2 sm:pt-4">
                <ComposerAttachmentFileList
                  files={files}
                  uploadingNames={uploadingNames}
                  onOpen={(file) => openFile(threadKey, file.name, { source: "indexed", fileId: file.id })}
                  onRemove={(file) => void handleRemoveFile(file)}
                  onClearAll={() => void handleClearAllFiles()}
                />

                <ComposerPromptEditor
                  key={activeDraftKey}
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

              {/* T3 Code Footer Bar: Left Attach (+ Chat-only toggles) | Right Model + Permissions + Circular Send/Stop */}
              <div
                data-chat-composer-footer="true"
                className="flex min-w-0 flex-nowrap items-center justify-between gap-2 px-2 pb-2"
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
                          className="group inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[var(--control-radius)] bg-primary/12 px-2 text-xs font-medium text-primary transition-colors hover:bg-primary/18"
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

                {/* Right actions: Unified Model Selector (built-in + enabled ACP agents) + Circular Send/Stop */}
                <div
                  data-chat-composer-actions="right"
                  className="flex min-w-0 shrink-0 flex-nowrap items-center justify-end gap-1.5"
                >
                  <ModelSelector align="end" />

                  <ComposerPrimaryActions
                    isGenerating={isCurrentThreadGenerating}
                    isSubmitting={isSubmitting}
                    canSteer={canSteer}
                    willQueue={willQueue}
                    isSteering={isSteering}
                    hasSendableContent={Boolean(input.trim())}
                    disabled={hasPendingQuestions}
                    submitTooltip={submitTooltip}
                    onStop={() => void stopRun()}
                  />
                </div>
              </div>
            </div>
          </div>
        </ComposerSurface.Host>
      </form>
    </ComposerSurface.Shell>
  )
}
