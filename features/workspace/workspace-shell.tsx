"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { WorkspaceSidebar } from "@/features/navigation/workspace-sidebar"
import { ChatHeader } from "@/features/chat/chat-header"
import { MessageList } from "@/features/chat/messages/message-list"
import { ComposerCitationActions } from "@/features/chat/messages/citations/assistant-quote-navigation"
import { WelcomeScreen } from "@/features/chat/welcome-screen"
import { RightPanel } from "@/features/workspace/panel/right-panel"
import { CommandPalette } from "@/features/navigation/command-palette"
import { ProjectFilePicker } from "@/features/workspace/browsing/project-file-picker"
import { ChatCanvasFrame } from "@/features/threads/details/thread-details-panel"
import { SettingsModal } from "@/features/settings/settings-page"
import { useChat } from "@/features/chat/use-chat"
import { useActiveWorkspace } from "@/features/workspace/use-active-workspace"
import { ChatComposer, type ChatComposerHandle } from "@/features/chat/composer/chat-composer"
import { isPdfCitation, type AssistantQuote, type ComposerCitation } from "@/shared/chat/composer-citation"
import { getThreadPanelKey, useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { useSettingsModalStore } from "@/features/settings/settings-modal-store"
import { cn } from "@/lib/utils"

export default function WorkspaceShell() {
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [filePickerOpen, setFilePickerOpen] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [quoteRequest, setQuoteRequest] = useState<AssistantQuote | null>(null)
  const composerRef = useRef<ChatComposerHandle>(null)
  const timelineRef = useRef<HTMLDivElement>(null)
  const { activeSpace, currentThreadId, currentThreadEphemeral, hasMessages, isLoading, selectThread } =
    useChat((state) => ({
      activeSpace: state.activeSpace,
      currentThreadId: state.currentThread?.id,
      currentThreadEphemeral: state.currentThread?.ephemeral,
      hasMessages: Boolean(state.currentThread?.messages?.length),
      isLoading: state.isLoading,
      selectThread: state.selectThread,
    }))
  const { workspaceRoot, projectName } = useActiveWorkspace()
  const attachmentScope = useMemo(() => {
    if (!currentThreadId) return undefined
    return currentThreadEphemeral ? { draftId: currentThreadId } : { threadId: currentThreadId }
  }, [currentThreadEphemeral, currentThreadId])
  const isEmptyWelcome = !currentThreadId || !hasMessages

  const threadKey = getThreadPanelKey(currentThreadId, activeSpace)
  const toggleSurface = useRightPanelStore((s) => s.toggleSurface)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const openFile = useRightPanelStore((s) => s.openFile)
  const closeActiveSurface = useRightPanelStore((s) => s.closeActiveSurface)

  const toggleSidebar = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setMobileSidebarOpen((v) => !v)
    } else {
      setSidebarOpen((v) => !v)
    }
  }, [])
  const closeMobileSidebar = useCallback(() => setMobileSidebarOpen(false), [])

  // Keyboard shortcuts for Command Palette & Right Panel surfaces
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey
      if (mod && !e.shiftKey && !e.altKey && e.key === ",") {
        e.preventDefault()
        const modal = useSettingsModalStore.getState()
        if (modal.open) {
          modal.closeSettings()
        } else {
          modal.openSettings()
        }
        return
      }
      if (mod && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setCommandPaletteOpen((v) => !v)
        return
      }
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "p" && activeSpace === "code") {
        e.preventDefault()
        setFilePickerOpen((v) => !v)
        return
      }
      if (mod && e.shiftKey) {
        const key = e.key.toLowerCase()
        if (key === "e" && activeSpace === "code") {
          e.preventDefault()
          toggleSurface(threadKey, { id: "files", kind: "files" })
          return
        }
        if (key === "d" && activeSpace === "code") {
          e.preventDefault()
          toggleSurface(threadKey, { id: "diff", kind: "diff" })
          return
        }
        if (key === "b") {
          e.preventDefault()
          toggleSurface(threadKey, { id: "document-banks", kind: "document-banks" })
          return
        }
        if (key === "w") {
          e.preventDefault()
          closeActiveSurface(threadKey)
          return
        }
      }
      if (e.altKey && e.key.toLowerCase() === "w") {
        e.preventDefault()
        closeActiveSurface(threadKey)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [activeSpace, threadKey, toggleSurface, closeActiveSurface])

  // Listen for File Explorer "Add to chat" mentions & Quick Open triggers
  useEffect(() => {
    const onInsertMention = (e: Event) => {
      const mention = (e as CustomEvent<{ mention?: string }>).detail?.mention
      if (!mention) return
      composerRef.current?.appendMention(mention)
    }
    const onOpenPicker = () => {
      if (activeSpace === "code") setFilePickerOpen(true)
    }
    window.addEventListener("inflo:insert-chat-mention", onInsertMention)
    window.addEventListener("inflo:open-file-picker", onOpenPicker)
    return () => {
      window.removeEventListener("inflo:insert-chat-mention", onInsertMention)
      window.removeEventListener("inflo:open-file-picker", onOpenPicker)
    }
  }, [activeSpace])

  const handleSentenceClick = useCallback((sentence: string) => {
    composerRef.current?.setInput(sentence)
  }, [])
  const handleBankIndicatorClick = useCallback(() => {
    openSurface(threadKey, { id: "document-banks", kind: "document-banks" })
  }, [openSurface, threadKey])
  const handleOpenWorkspaceFile = useCallback(
    (relativePath: string) => openFile(threadKey, relativePath, { source: "workspace" }),
    [openFile, threadKey]
  )

  const insertCitation = useCallback((citation: ComposerCitation) => {
    const selection = document.getSelection()
    const anchor = selection?.anchorNode
    if (composerRef.current?.insertCitation(citation)) {
      if (selection?.anchorNode === anchor) selection?.removeAllRanges()
      return true
    }
    toast.info("The composer is temporarily unavailable.")
    return false
  }, [])

  const revealCitation = useCallback(
    async (quote: ComposerCitation) => {
      if (isPdfCitation(quote)) {
        if ("documentId" in quote) {
          openFile(threadKey, quote.relativePath, {
            source: "indexed",
            fileId: quote.documentId,
            page: quote.page,
            text: quote.text.slice(0, 180),
          })
          return
        }
        if (workspaceRoot !== quote.workspaceRoot) {
          toast.info("Open this citation in the PDF’s workspace.")
          return
        }
        openFile(threadKey, quote.relativePath, { page: quote.page, text: quote.text.slice(0, 180) })
        return
      }
      if (quote.threadId !== currentThreadId) {
        try {
          if (!(await selectThread(quote.threadId))) {
            toast.info("The thread containing this citation is unavailable.")
            return
          }
        } catch {
          toast.info("Could not open the cited thread.")
          return
        }
      }
      setQuoteRequest({ ...quote })
    },
    [currentThreadId, openFile, selectThread, threadKey, workspaceRoot]
  )

  const citationActions = useMemo(
    () => ({
      insert: insertCitation,
      appendExcerpt: (text: string) => {
        if (!composerRef.current) {
          toast.info("The composer is temporarily unavailable.")
          return
        }
        composerRef.current.appendMention(text)
        document.getSelection()?.removeAllRanges()
      },
      reveal: revealCitation,
      openDocument: (fileId: string, name: string) =>
        openFile(threadKey, name, { source: "indexed", fileId }),
    }),
    [insertCitation, revealCitation, openFile, threadKey]
  )

  useEffect(() => {
    setQuoteRequest((request) => (request?.threadId === currentThreadId ? request : null))
  }, [currentThreadId])

  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    setMounted(true)
  }, [])

  if (!mounted) {
    return <div className="flex h-screen w-screen bg-background" />
  }

  const layout = (
    <div
      data-workspace-shell=""
      data-sidebar-open={String(sidebarOpen)}
      className="flex w-screen h-screen overflow-hidden bg-background relative"
    >
      {/* Mobile backdrop */}
      {mobileSidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-background/60 backdrop-blur-xs md:hidden"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}

      {/* Left WorkspaceSidebar (collapsible on desktop, slide-over on mobile) */}
      <div
        className={cn(
          "fixed inset-y-0 left-0 z-50 w-64 bg-sidebar border-r border-[#1d1d1d] transform transition-all duration-200 ease-out md:static md:z-30 shrink-0",
          mobileSidebarOpen ? "translate-x-0" : "-translate-x-full",
          sidebarOpen
            ? "md:translate-x-0 md:w-[clamp(226px,18vw,254px)]"
            : "md:translate-x-0 md:w-0 md:overflow-hidden md:border-r-0"
        )}
      >
        <WorkspaceSidebar onClose={closeMobileSidebar} />
      </div>

      {/* Main Chat Canvas */}
      <div data-chat-column="" className="flex-1 flex flex-col min-w-0 relative z-10 bg-background">
        <ChatHeader toggleSidebar={toggleSidebar} sidebarOpen={sidebarOpen} />

        <ChatCanvasFrame isEmptyWelcome={isEmptyWelcome}>
          <div
            ref={timelineRef}
            className="messages-timeline-scroll topbar-scroll-fade flex-1 overflow-y-auto"
          >
            <div className="chat-content-lane min-h-full flex flex-col">
              {isEmptyWelcome ? (
                <WelcomeScreen onSentenceClick={handleSentenceClick} />
              ) : (
                <MessageList
                  key={currentThreadId}
                  threadId={currentThreadId}
                  attachmentScope={attachmentScope}
                  isLoading={isLoading || isSubmitting}
                  viewportRef={timelineRef}
                  quoteRequest={quoteRequest?.threadId === currentThreadId ? quoteRequest : null}
                />
              )}
            </div>
          </div>
        </ChatCanvasFrame>

        {/* Docked T3-style Composer lane */}
        <div className="chat-composer-lane pb-3.5 pt-2 shrink-0 bg-gradient-to-t from-background via-background/95 to-transparent">
          <div className="chat-content-lane">
            <ChatComposer
              ref={composerRef}
              isSubmitting={isSubmitting}
              setIsSubmitting={setIsSubmitting}
              onBankIndicatorClick={handleBankIndicatorClick}
            />
          </div>
        </div>
      </div>

      {/* Unified Tabbed Right Panel (Files, File Viewer, Diff, Document Banks, HTML Preview) */}
      <RightPanel />

      {/* Ctrl+K Command Palette & FTS5 Thread Search */}
      {commandPaletteOpen && (
        <CommandPalette open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen} />
      )}

      {/* Ctrl+P Quick Open File Picker (T3 Code ProjectFilePicker) */}
      {filePickerOpen && (
        <ProjectFilePicker
          open={filePickerOpen}
          onOpenChange={setFilePickerOpen}
          workspaceRoot={workspaceRoot}
          projectName={projectName}
          onOpenFile={handleOpenWorkspaceFile}
        />
      )}

      {/* Ctrl+, Floating Blurred Settings Modal */}
      <SettingsModal />
    </div>
  )
  return <ComposerCitationActions value={citationActions}>{layout}</ComposerCitationActions>
}
