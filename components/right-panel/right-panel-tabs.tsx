"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core"
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers"
import {
  SortableContext,
  horizontalListSortingStrategy,
  useSortable,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import {
  Files,
  FileDiff,
  Library,
  Database,
  Code2,
  Plus,
  X,
  PanelRightClose,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderSearch,
} from "lucide-react"
import { toast } from "sonner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  getSurfaceLabel,
  type RightPanelSurface,
} from "@/lib/right-panel-store"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"
import { cn } from "@/lib/utils"
import type { WorkspaceSpace } from "@/types/agent"

function SurfaceIcon({ surface }: { surface: RightPanelSurface }) {
  switch (surface.kind) {
    case "files":
      return <Files className="h-3 w-3 shrink-0" />
    case "diff":
      return <FileDiff className="h-3 w-3 shrink-0" />
    case "document-banks":
      return <Library className="h-3 w-3 shrink-0" />
    case "bank":
      return <Database className="h-3 w-3 shrink-0" />
    case "file":
      return (
        <FileEntryIcon
          pathValue={surface.relativePath}
          kind="file"
          className="h-3 w-3 shrink-0"
        />
      )
    case "html-preview":
      return <Code2 className="h-3 w-3 shrink-0" />
  }
}

interface SortableTabProps {
  surface: RightPanelSurface
  active: boolean
  dirty: boolean
  onActivate: () => void
  onClose: () => void
  onContextMenu: (e: React.MouseEvent, surface: RightPanelSurface) => void
}

function SortableTab({
  surface,
  active,
  dirty,
  onActivate,
  onClose,
  onContextMenu,
}: SortableTabProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: surface.id })

  const style = {
    transform: CSS.Translate.toString(transform),
    transition,
  }

  const label = getSurfaceLabel(surface)
  const tooltip = surface.kind === "file" ? surface.relativePath : label

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      role="tab"
      aria-selected={active}
      data-active-tab={active}
      title={tooltip}
      onClick={onActivate}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault()
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault()
          onClose()
        }
      }}
      onContextMenu={(e) => onContextMenu(e, surface)}
      className={cn(
        "group/tab relative isolate flex items-center gap-1 h-7 pl-1.5 pr-2 rounded-md text-xs font-medium select-none cursor-pointer shrink-0 max-w-[164px] transition-colors",
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:text-foreground hover:bg-accent/60",
        isDragging && "opacity-75 z-30"
      )}
    >
      {/* T3 Code PanelTabCloseButton: icon swaps to X on tab hover or focus */}
      <button
        type="button"
        aria-label={`Close ${label}`}
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
        onPointerDown={(e) => e.stopPropagation()}
        className="group/close relative flex h-4 w-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted/90 transition-colors"
      >
        <span className="relative flex h-3 w-3 items-center justify-center group-hover/tab:hidden group-focus-visible/close:hidden">
          <SurfaceIcon surface={surface} />
          {dirty && (
            <span
              aria-label="Unsaved changes"
              className="absolute -right-0.5 -bottom-0.5 h-1.5 w-1.5 rounded-full bg-primary"
            />
          )}
        </span>
        <X className="hidden h-3 w-3 text-muted-foreground group-hover/close:text-foreground group-hover/tab:block group-focus-visible/close:block" />
      </button>

      <span className="truncate">{label}</span>
    </div>
  )
}

interface TabContextMenuState {
  x: number
  y: number
  surface: RightPanelSurface
}

interface RightPanelTabsProps {
  space: WorkspaceSpace
  surfaces: RightPanelSurface[]
  activeSurfaceId: string | null
  dirtySurfaceIds: Record<string, boolean>
  onActivate: (surfaceId: string) => void
  onCloseSurface: (surfaceId: string) => void
  onCloseOtherSurfaces: (surfaceId: string) => void
  onCloseSurfacesToRight: (surfaceId: string) => void
  onCloseAllSurfaces: () => void
  onReorder: (fromIndex: number, toIndex: number) => void
  onOpenSurface: (surface: RightPanelSurface) => void
  onCollapsePanel: () => void
  onQuickOpenFile?: () => void
}

export function RightPanelTabs({
  space,
  surfaces,
  activeSurfaceId,
  dirtySurfaceIds,
  onActivate,
  onCloseSurface,
  onCloseOtherSurfaces,
  onCloseSurfacesToRight,
  onCloseAllSurfaces,
  onReorder,
  onOpenSurface,
  onCollapsePanel,
  onQuickOpenFile,
}: RightPanelTabsProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    })
  )

  const stripRef = useRef<HTMLDivElement>(null)
  const [scrollState, setScrollState] = useState({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  })
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(null)

  const ids = useMemo(() => surfaces.map((s) => s.id), [surfaces])

  const updateScrollState = useCallback(() => {
    const el = stripRef.current
    if (!el) return
    const hasOverflow = el.scrollWidth - el.clientWidth > 2
    const canScrollLeft = hasOverflow && el.scrollLeft > 2
    const canScrollRight = hasOverflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setScrollState((prev) =>
      prev.hasOverflow === hasOverflow &&
      prev.canScrollLeft === canScrollLeft &&
      prev.canScrollRight === canScrollRight
        ? prev
        : { hasOverflow, canScrollLeft, canScrollRight }
    )
  }, [])

  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    updateScrollState()
    const ro = new ResizeObserver(updateScrollState)
    ro.observe(el)
    return () => ro.disconnect()
  }, [updateScrollState, surfaces.length])

  // Auto-scroll active tab into view when switched
  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    const activeEl = el.querySelector<HTMLElement>('[data-active-tab="true"]')
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" })
    updateScrollState()
  }, [activeSurfaceId, updateScrollState])

  // Dismiss custom right-click menu on outside click / Escape
  useEffect(() => {
    if (!contextMenu) return
    const dismiss = () => setContextMenu(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null)
    }
    window.addEventListener("pointerdown", dismiss)
    window.addEventListener("keydown", onKey)
    window.addEventListener("blur", dismiss)
    return () => {
      window.removeEventListener("pointerdown", dismiss)
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("blur", dismiss)
    }
  }, [contextMenu])

  const scrollTabs = (dir: -1 | 1) => {
    const el = stripRef.current
    if (!el) return
    el.scrollBy({ left: dir * Math.max(120, el.clientWidth * 0.7), behavior: "smooth" })
  }

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIdx = surfaces.findIndex((s) => s.id === active.id)
    const newIdx = surfaces.findIndex((s) => s.id === over.id)
    if (oldIdx !== -1 && newIdx !== -1) {
      onReorder(oldIdx, newIdx)
    }
  }

  const handleTabContextMenu = useCallback(
    (e: React.MouseEvent, surface: RightPanelSurface) => {
      e.preventDefault()
      e.stopPropagation()
      const menuW = 192
      const menuH = 196
      const x = Math.min(e.clientX, window.innerWidth - menuW - 8)
      const y = Math.min(e.clientY, window.innerHeight - menuH - 8)
      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), surface })
    },
    []
  )

  const ctxIdx = contextMenu ? surfaces.findIndex((s) => s.id === contextMenu.surface.id) : -1
  const hasOthers = surfaces.length > 1
  const hasToRight = ctxIdx !== -1 && ctxIdx < surfaces.length - 1

  return (
    <div className="h-12 flex items-center justify-between gap-1 px-2 border-b border-border/80 bg-background shrink-0 select-none">
      {/* Left overflow scroll chevron */}
      {scrollState.hasOverflow && (
        <button
          type="button"
          onClick={() => scrollTabs(-1)}
          disabled={!scrollState.canScrollLeft}
          aria-label="Scroll tabs left"
          className="h-6 w-5 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-30 shrink-0"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      )}

      {/* Draggable tab strip */}
      <div
        ref={stripRef}
        onScroll={updateScrollState}
        onWheel={(e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && stripRef.current) {
            stripRef.current.scrollLeft += e.deltaY
          }
        }}
        role="tablist"
        className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto no-scrollbar py-1"
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToHorizontalAxis]}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={ids} strategy={horizontalListSortingStrategy}>
            {surfaces.map((surface) => (
              <SortableTab
                key={surface.id}
                surface={surface}
                active={surface.id === activeSurfaceId}
                dirty={Boolean(dirtySurfaceIds[surface.id])}
                onActivate={() => onActivate(surface.id)}
                onClose={() => onCloseSurface(surface.id)}
                onContextMenu={handleTabContextMenu}
              />
            ))}
          </SortableContext>
        </DndContext>
      </div>

      {/* Right overflow scroll chevron */}
      {scrollState.hasOverflow && (
        <button
          type="button"
          onClick={() => scrollTabs(1)}
          disabled={!scrollState.canScrollRight}
          aria-label="Scroll tabs right"
          className="h-6 w-5 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-30 shrink-0"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      )}

      {/* Right actions: + launcher & collapse */}
      <div className="flex items-center gap-0.5 shrink-0 pl-1 border-l border-border/60">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title="Open surface tab"
              aria-label="Open surface tab"
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52 bg-popover border-border">
            {space === "code" && (
              <>
                <DropdownMenuItem
                  onClick={() => onOpenSurface({ id: "files", kind: "files" })}
                  className="text-xs gap-2 cursor-pointer"
                >
                  <Files className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="flex-1">Files</span>
                  <span className="text-3xs font-mono text-muted-foreground">Ctrl+Shift+E</span>
                </DropdownMenuItem>
                {onQuickOpenFile && (
                  <DropdownMenuItem
                    onClick={onQuickOpenFile}
                    className="text-xs gap-2 cursor-pointer"
                  >
                    <FolderSearch className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="flex-1">Quick Open File…</span>
                    <span className="text-3xs font-mono text-muted-foreground">Ctrl+P</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={() => onOpenSurface({ id: "diff", kind: "diff" })}
                  className="text-xs gap-2 cursor-pointer"
                >
                  <FileDiff className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="flex-1">Diff</span>
                  <span className="text-3xs font-mono text-muted-foreground">Ctrl+Shift+D</span>
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem
              onClick={() =>
                onOpenSurface({ id: "document-banks", kind: "document-banks" })
              }
              className="text-xs gap-2 cursor-pointer"
            >
              <Library className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="flex-1">Document Banks</span>
              <span className="text-3xs font-mono text-muted-foreground">Ctrl+Shift+B</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <button
          type="button"
          onClick={onCollapsePanel}
          title="Collapse panel"
          aria-label="Collapse panel"
          className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
        >
          <PanelRightClose className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Tab Right-Click Context Menu */}
      {contextMenu && (
        <div
          role="menu"
          onPointerDown={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-50 w-48 rounded-lg border border-border bg-popover p-1 shadow-xl text-xs text-popover-foreground"
        >
          {contextMenu.surface.kind === "file" && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const p = contextMenu.surface.kind === "file" ? contextMenu.surface.relativePath : ""
                  void navigator.clipboard.writeText(p).then(() => toast.success("Copied path"))
                  setContextMenu(null)
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
              >
                <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                Copy path
              </button>
              <div className="my-1 h-px bg-border/70" />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onCloseSurface(contextMenu.surface.id)
              setContextMenu(null)
            }}
            className="w-full flex items-center justify-between px-2 py-1.5 rounded-md hover:bg-accent text-left"
          >
            <span>Close</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!hasOthers}
            onClick={() => {
              onCloseOtherSurfaces(contextMenu.surface.id)
              setContextMenu(null)
            }}
            className="w-full flex items-center justify-between px-2 py-1.5 rounded-md hover:bg-accent text-left disabled:opacity-40 disabled:pointer-events-none"
          >
            <span>Close others</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!hasToRight}
            onClick={() => {
              onCloseSurfacesToRight(contextMenu.surface.id)
              setContextMenu(null)
            }}
            className="w-full flex items-center justify-between px-2 py-1.5 rounded-md hover:bg-accent text-left disabled:opacity-40 disabled:pointer-events-none"
          >
            <span>Close to the right</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onCloseAllSurfaces()
              setContextMenu(null)
            }}
            className="w-full flex items-center justify-between px-2 py-1.5 rounded-md hover:bg-accent text-left text-destructive hover:text-destructive"
          >
            <span>Close all</span>
          </button>
        </div>
      )}
    </div>
  )
}
