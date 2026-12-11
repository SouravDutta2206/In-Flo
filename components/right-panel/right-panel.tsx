"use client"

import { useCallback, useEffect, useRef } from "react"
import { useTheme } from "next-themes"
import { useChat } from "@/context/chat-context"
import { buildThemedHtmlSrcDoc } from "@/lib/html-render-document"
import { useActiveWorkspace } from "@/hooks/use-active-workspace"
import {
  getThreadPanelKey,
  useRightPanelStore,
  type RightPanelSurface,
} from "@/lib/right-panel-store"
import { RightPanelTabs } from "@/components/right-panel/right-panel-tabs"
import { FilePreviewPanel } from "@/components/right-panel/files/file-preview-panel"
import { DiffSurface } from "@/components/right-panel/surfaces/diff-surface"
import { DocumentBanksSurface } from "@/components/right-panel/surfaces/document-banks-surface"
import { BankDetailSurface } from "@/components/right-panel/surfaces/bank-detail-surface"
import type { DocumentBank, DocumentBankFile } from "@/types/agent"

const MIN_PANEL_WIDTH = 340
const MAX_PANEL_WIDTH = 1120

export function RightPanel() {
  const { resolvedTheme } = useTheme()
  const { activeSpace, currentThread } = useChat()
  const { workspaceRoot, projectName } = useActiveWorkspace()
  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)

  const panel = useRightPanelStore((s) => s.byThread[threadKey])
  const panelWidth = useRightPanelStore((s) => s.panelWidth)
  const dirtySurfaceIds = useRightPanelStore((s) => s.dirtySurfaceIds)
  const activateSurface = useRightPanelStore((s) => s.activateSurface)
  const closeSurface = useRightPanelStore((s) => s.closeSurface)
  const closeOtherSurfaces = useRightPanelStore((s) => s.closeOtherSurfaces)
  const closeSurfacesToRight = useRightPanelStore((s) => s.closeSurfacesToRight)
  const closeAllSurfaces = useRightPanelStore((s) => s.closeAllSurfaces)
  const reorderSurfaces = useRightPanelStore((s) => s.reorderSurfaces)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const openFile = useRightPanelStore((s) => s.openFile)
  const retargetFileSurface = useRightPanelStore((s) => s.retargetFileSurface)
  const navigateFolder = useRightPanelStore((s) => s.navigateFolder)
  const setOpen = useRightPanelStore((s) => s.setOpen)
  const setPanelWidth = useRightPanelStore((s) => s.setPanelWidth)

  const asideRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<HTMLDivElement>(null)
  const widthRef = useRef(panelWidth)

  // Keep DOM width synced with persisted store width when not actively dragging
  useEffect(() => {
    widthRef.current = panelWidth
    if (asideRef.current) {
      asideRef.current.style.width = `${panelWidth}px`
    }
  }, [panelWidth])

  const handleOpenWorkspaceFile = useCallback(
    (relativePath: string) => {
      openFile(threadKey, relativePath, { source: "workspace" })
    },
    [openFile, threadKey]
  )

  const handleOpenBankFile = useCallback(
    (file: DocumentBankFile) => {
      openFile(threadKey, file.name, { source: "indexed", fileId: file.id })
    },
    [openFile, threadKey]
  )

  const handleOpenBank = useCallback(
    (bank: DocumentBank) => {
      openSurface(threadKey, {
        id: `bank:${bank.id}`,
        kind: "bank",
        bankId: bank.id,
        bankName: bank.name,
      })
    },
    [openSurface, threadKey]
  )

  const handleActivate = useCallback(
    (id: string) => activateSurface(threadKey, id),
    [activateSurface, threadKey]
  )

  const handleClose = useCallback(
    (id: string) => closeSurface(threadKey, id),
    [closeSurface, threadKey]
  )

  const handleCloseOthers = useCallback(
    (id: string) => closeOtherSurfaces(threadKey, id),
    [closeOtherSurfaces, threadKey]
  )

  const handleCloseToRight = useCallback(
    (id: string) => closeSurfacesToRight(threadKey, id),
    [closeSurfacesToRight, threadKey]
  )

  const handleCloseAll = useCallback(
    () => closeAllSurfaces(threadKey),
    [closeAllSurfaces, threadKey]
  )

  const handleReorder = useCallback(
    (from: number, to: number) => reorderSurfaces(threadKey, from, to),
    [reorderSurfaces, threadKey]
  )

  const handleOpenSurfaceTab = useCallback(
    (surface: RightPanelSurface) => openSurface(threadKey, surface),
    [openSurface, threadKey]
  )

  const handleCollapse = useCallback(
    () => setOpen(threadKey, false),
    [setOpen, threadKey]
  )

  const handleQuickOpenFile = useCallback(() => {
    window.dispatchEvent(new CustomEvent("inflo:open-file-picker"))
  }, [])

  // 60fps DOM-direct resize: mutates aside width in rAF with ZERO React re-renders or localStorage writes during drag
  const handleResizePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const aside = asideRef.current
      if (!aside) return

      const startX = e.clientX
      const startWidth = aside.getBoundingClientRect().width || widthRef.current
      const maxAllowed = Math.min(MAX_PANEL_WIDTH, Math.floor(window.innerWidth * 0.78))
      let latestWidth = startWidth
      let rafId: number | null = null

      document.body.style.cursor = "col-resize"
      document.body.style.userSelect = "none"
      if (bodyRef.current) bodyRef.current.style.pointerEvents = "none"
      handleRef.current?.setAttribute("data-dragging", "true")

      const applyWidth = () => {
        rafId = null
        if (asideRef.current) {
          asideRef.current.style.width = `${latestWidth}px`
        }
      }

      const onMove = (ev: PointerEvent) => {
        const delta = startX - ev.clientX
        latestWidth = Math.min(Math.max(Math.round(startWidth + delta), MIN_PANEL_WIDTH), maxAllowed)
        if (rafId === null) {
          rafId = requestAnimationFrame(applyWidth)
        }
      }

      const onUp = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId)
          rafId = null
        }
        document.body.style.cursor = ""
        document.body.style.userSelect = ""
        if (bodyRef.current) bodyRef.current.style.pointerEvents = ""
        handleRef.current?.removeAttribute("data-dragging")

        if (asideRef.current) {
          asideRef.current.style.width = `${latestWidth}px`
        }
        widthRef.current = latestWidth
        setPanelWidth(latestWidth)

        window.removeEventListener("pointermove", onMove)
        window.removeEventListener("pointerup", onUp)
        window.removeEventListener("pointercancel", onUp)
      }

      window.addEventListener("pointermove", onMove, { passive: true })
      window.addEventListener("pointerup", onUp)
      window.addEventListener("pointercancel", onUp)
    },
    [setPanelWidth]
  )

  const activeSurface: RightPanelSurface | undefined =
    panel?.surfaces.find((s) => s.id === panel.activeSurfaceId) || panel?.surfaces[0]
  const activeSurfaceId = activeSurface?.id
  const handleRetargetFile = useCallback((path: string) => {
    if (activeSurfaceId) retargetFileSurface(threadKey, activeSurfaceId, path)
  }, [activeSurfaceId, retargetFileSurface, threadKey])

  if (!panel || !panel.open || panel.surfaces.length === 0) {
    return null
  }

  const isFilesOrFile = activeSurface?.kind === "files" || activeSurface?.kind === "file"

  return (
    <aside
      ref={asideRef}
      style={{ width: `${panelWidth}px` }}
      className="relative flex flex-col h-full shrink-0 border-l border-border bg-background z-20 max-w-[78vw] [contain:layout_style]"
    >
      {/* Left 60fps resizable split handle */}
      <div
        ref={handleRef}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize right panel"
        onPointerDown={handleResizePointerDown}
        className="absolute inset-y-0 -left-1 w-2 cursor-col-resize z-30 transition-colors hover:bg-primary/35 data-[dragging=true]:bg-primary/60"
      />

      {/* Tab strip */}
      <RightPanelTabs
        space={activeSpace}
        surfaces={panel.surfaces}
        activeSurfaceId={activeSurface?.id ?? null}
        dirtySurfaceIds={dirtySurfaceIds}
        onActivate={handleActivate}
        onCloseSurface={handleClose}
        onCloseOtherSurfaces={handleCloseOthers}
        onCloseSurfacesToRight={handleCloseToRight}
        onCloseAllSurfaces={handleCloseAll}
        onReorder={handleReorder}
        onOpenSurface={handleOpenSurfaceTab}
        onCollapsePanel={handleCollapse}
        onQuickOpenFile={activeSpace === "code" ? handleQuickOpenFile : undefined}
      />

      {/* Active Surface Body */}
      <div ref={bodyRef} className="flex-1 min-h-0 overflow-hidden [contain:strict]">
        {isFilesOrFile && activeSurface && (
          <FilePreviewPanel
            key={
              activeSurface.kind === "file" && activeSurface.source && activeSurface.source !== "workspace"
                ? activeSurface.id
                : `workspace:${workspaceRoot ?? "none"}`
            }
            surfaceId={activeSurface.id}
            workspaceRoot={workspaceRoot}
            projectName={projectName}
            relativePath={activeSurface.kind === "file" ? activeSurface.relativePath : null}
            folderTrail={activeSurface.folderTrail}
            revealLine={activeSurface.kind === "file" ? (activeSurface.revealLine ?? null) : null}
            revealPage={activeSurface.kind === "file" ? activeSurface.revealPage : undefined}
            revealRequestId={
              activeSurface.kind === "file" ? (activeSurface.revealRequestId ?? 0) : 0
            }
            source={activeSurface.kind === "file" ? activeSurface.source : "workspace"}
            bankId={activeSurface.kind === "file" ? activeSurface.bankId : undefined}
            filename={activeSurface.kind === "file" ? activeSurface.filename : undefined}
            fileId={activeSurface.kind === "file" ? activeSurface.fileId : undefined}
            onOpenFile={handleOpenWorkspaceFile}
            onRetargetFile={handleRetargetFile}
            onNavigateFolder={(relPath, trail, keepSource) =>
              navigateFolder(threadKey, activeSurface.id, relPath, trail, keepSource)
            }
          />
        )}

        {activeSurface?.kind === "diff" && (
          <DiffSurface
            workspaceRoot={workspaceRoot}
            onOpenFile={handleOpenWorkspaceFile}
          />
        )}

        {activeSurface?.kind === "document-banks" && (
          <DocumentBanksSurface onOpenBank={handleOpenBank} />
        )}

        {activeSurface?.kind === "bank" && (
          <BankDetailSurface
            bankId={activeSurface.bankId}
            onPreviewFile={handleOpenBankFile}
          />
        )}

        {activeSurface?.kind === "html-preview" && (
          <iframe
            title={activeSurface.title}
            sandbox="allow-scripts"
            srcDoc={buildThemedHtmlSrcDoc(activeSurface.html, {
              theme: resolvedTheme === "light" ? "light" : "dark",
              autoHeight: false,
              gutterPx: 16,
            })}
            className="w-full h-full border-0 bg-background"
          />
        )}
      </div>
    </aside>
  )
}
