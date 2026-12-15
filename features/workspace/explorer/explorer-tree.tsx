"use client"

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import {
  computeFuzzyMatchIndices,
  formatFileSize,
  isPreviewableTogglePath,
  joinWorkspacePath,
  type ContextMenuState,
  type FlattenedRow,
  type TreeEntry,
} from "@/features/workspace/explorer/explorer-model"
import {
  EditorBrandIcon,
  openPathInEditor,
  useOpenInEditors,
} from "@/features/workspace/external-editors/open-in-picker"
import { cn } from "@/lib/utils"

const PANE_MIN_WIDTH = 170
const PANE_MAX_WIDTH = 520
const FILE_CONTENT_MIN_WIDTH = 240
const PANE_DEFAULT_WIDTH = 248
const PANE_STORAGE_KEY = "inflo:file-explorer-width"

function readStoredPaneWidth(storageKey: string): number {
  if (typeof window === "undefined") return PANE_DEFAULT_WIDTH
  try {
    const raw = Number.parseInt(window.localStorage.getItem(storageKey) || "", 10)
    if (Number.isFinite(raw)) return Math.min(Math.max(raw, PANE_MIN_WIDTH), PANE_MAX_WIDTH)
  } catch {
    // ignore
  }
  return PANE_DEFAULT_WIDTH
}

interface HighlightedFuzzyTextProps {
  value: string
  query: string
  mutedClass?: string
}

export const HighlightedFuzzyText = memo(function HighlightedFuzzyText({
  value,
  query,
  mutedClass,
}: HighlightedFuzzyTextProps) {
  const runs = useMemo(() => {
    if (!query.trim()) return null
    const indices = computeFuzzyMatchIndices(value, query)
    if (indices.length === 0) return null
    const parts: Array<{ text: string; hit: boolean; start: number }> = []
    let cursor = 0
    let i = 0
    while (i < indices.length) {
      const start = indices[i]
      if (start > cursor) parts.push({ text: value.slice(cursor, start), hit: false, start: cursor })
      let end = start + 1
      while (i + 1 < indices.length && indices[i + 1] === end) {
        i++
        end++
      }
      parts.push({ text: value.slice(start, end), hit: true, start })
      cursor = end
      i++
    }
    if (cursor < value.length) parts.push({ text: value.slice(cursor), hit: false, start: cursor })
    return parts
  }, [value, query])

  if (!runs) return <>{value}</>

  const content = runs.map((run) =>
    run.hit ? (
      <strong key={run.start} className="font-semibold text-foreground">
        {run.text}
      </strong>
    ) : (
      <span key={run.start}>{run.text}</span>
    )
  )

  return mutedClass ? <span className={mutedClass}>{content}</span> : <>{content}</>
})

interface FileExplorerPaneProps {
  resizable: boolean
  storageKey?: string
  ariaLabel?: string
  resizeLabel?: string
  className?: string
  children: ReactNode
}

export function FileExplorerPane({
  resizable,
  storageKey = PANE_STORAGE_KEY,
  ariaLabel = "File explorer",
  resizeLabel = "Resize file explorer",
  className,
  children,
}: FileExplorerPaneProps) {
  const asideRef = useRef<HTMLElement>(null)
  const handleRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number>(PANE_DEFAULT_WIDTH)
  const widthRef = useRef<number>(PANE_DEFAULT_WIDTH)

  useEffect(() => {
    const stored = readStoredPaneWidth(storageKey)
    setWidth(stored)
    widthRef.current = stored
  }, [storageKey])

  const persistWidth = useCallback(
    (next: number) => {
      const clamped = Math.min(Math.max(Math.round(next), PANE_MIN_WIDTH), PANE_MAX_WIDTH)
      widthRef.current = clamped
      setWidth(clamped)
      try {
        window.localStorage.setItem(storageKey, String(clamped))
      } catch {
        // ignore
      }
    },
    [storageKey]
  )

  // Clamp width when parent container narrows
  useEffect(() => {
    if (!resizable) return
    const row = asideRef.current?.parentElement
    if (!row) return

    const syncBounds = () => {
      const available = Math.max(PANE_MIN_WIDTH, row.clientWidth - FILE_CONTENT_MIN_WIDTH)
      const effectiveMax = Math.min(PANE_MAX_WIDTH, available)
      if (widthRef.current > effectiveMax && asideRef.current) {
        asideRef.current.style.width = `${effectiveMax}px`
      } else if (asideRef.current) {
        asideRef.current.style.width = `${Math.min(widthRef.current, effectiveMax)}px`
      }
    }

    syncBounds()
    const ro = new ResizeObserver(syncBounds)
    ro.observe(row)
    return () => ro.disconnect()
  }, [resizable, width])

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const aside = asideRef.current
      const row = aside?.parentElement
      if (!aside || !row) return

      const startX = e.clientX
      const startWidth = aside.getBoundingClientRect().width || widthRef.current
      const maxAllowed = Math.min(
        PANE_MAX_WIDTH,
        Math.max(PANE_MIN_WIDTH, row.clientWidth - FILE_CONTENT_MIN_WIDTH)
      )
      let latest = startWidth
      let rafId: number | null = null

      document.body.style.cursor = "col-resize"
      document.body.style.userSelect = "none"
      handleRef.current?.setAttribute("data-dragging", "true")

      const onMove = (ev: PointerEvent) => {
        latest = Math.min(
          Math.max(Math.round(startWidth + (startX - ev.clientX)), PANE_MIN_WIDTH),
          maxAllowed
        )
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null
            if (asideRef.current) asideRef.current.style.width = `${latest}px`
          })
        }
      }

      const onUp = () => {
        if (rafId !== null) cancelAnimationFrame(rafId)
        document.body.style.cursor = ""
        document.body.style.userSelect = ""
        handleRef.current?.removeAttribute("data-dragging")
        if (asideRef.current) asideRef.current.style.width = `${latest}px`
        persistWidth(latest)
        window.removeEventListener("pointermove", onMove)
        window.removeEventListener("pointerup", onUp)
        window.removeEventListener("pointercancel", onUp)
      }

      window.addEventListener("pointermove", onMove, { passive: true })
      window.addEventListener("pointerup", onUp)
      window.addEventListener("pointercancel", onUp)
    },
    [persistWidth]
  )

  return (
    <aside
      ref={asideRef}
      aria-label={ariaLabel}
      style={resizable ? { width: `${width}px` } : undefined}
      className={cn(
        "relative flex min-h-0 min-w-0 shrink-0 flex-col bg-[#141414]",
        resizable ? "border-l border-[#292929]" : "flex-1",
        className
      )}
    >
      {resizable && (
        <div
          ref={handleRef}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={resizeLabel}
          aria-valuenow={width}
          aria-valuemin={PANE_MIN_WIDTH}
          aria-valuemax={PANE_MAX_WIDTH}
          onPointerDown={handlePointerDown}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return
            let next: number | null = null
            if (e.key === "ArrowLeft") next = widthRef.current + 16
            else if (e.key === "ArrowRight") next = widthRef.current - 16
            else if (e.key === "Home") next = PANE_MIN_WIDTH
            else if (e.key === "End") next = PANE_MAX_WIDTH
            if (next === null) return
            e.preventDefault()
            e.stopPropagation()
            persistWidth(next)
          }}
          className="absolute inset-y-0 -left-1 w-2 cursor-col-resize z-20 transition-colors hover:bg-primary/35 focus-visible:bg-primary/45 focus-visible:outline-none data-[dragging=true]:bg-primary/60"
        />
      )}
      {children}
    </aside>
  )
}

interface ExplorerTreeViewProps {
  workspaceRoot: string
  treeLabel: string
  searchLabel: string
  refreshLabel?: string
  emptyLabel: string
  query: string
  activeQuery: string
  onQueryChange: (value: string) => void
  rows: FlattenedRow[]
  expandedDirs: Record<string, boolean>
  loadingDirs?: Record<string, boolean>
  isLoadingToolbar?: boolean
  isInitialLoading?: boolean
  errorMessage?: string | null
  searchResults: TreeEntry[]
  searchPending?: boolean
  searchTruncated?: boolean
  selectedPath: string | null
  focusedPath: string | null
  setFocusedPath: React.Dispatch<React.SetStateAction<string | null>>
  rowRefs: RefObject<Map<string, HTMLButtonElement>>
  showToggleAll: boolean
  allExpanded: boolean
  onToggleAll: () => void
  onRefresh: () => void
  onToggleDirectory: (chainPaths: string[]) => void
  onSelectFile: (relativePath: string) => void
  onSelectSearchDir: (relativePath: string) => void
  onOpenFileInTab?: (relativePath: string) => void
  onOpenFilePreview?: (relativePath: string) => void
  renderMarker?: (path: string, type: TreeEntry["type"]) => ReactNode
  renderLabelClassName?: (path: string, type: TreeEntry["type"]) => string | undefined
  toolbarActions?: ReactNode
}

export function ExplorerTreeView({
  workspaceRoot,
  treeLabel,
  searchLabel,
  refreshLabel = "Refresh workspace files",
  emptyLabel,
  query,
  activeQuery,
  onQueryChange,
  rows,
  expandedDirs,
  loadingDirs,
  isLoadingToolbar = false,
  isInitialLoading = false,
  errorMessage,
  searchResults,
  searchPending = false,
  searchTruncated = false,
  selectedPath,
  focusedPath,
  setFocusedPath,
  rowRefs,
  showToggleAll,
  allExpanded,
  onToggleAll,
  onRefresh,
  onToggleDirectory,
  onSelectFile,
  onSelectSearchDir,
  onOpenFileInTab,
  onOpenFilePreview,
  renderMarker,
  renderLabelClassName,
  toolbarActions,
}: ExplorerTreeViewProps) {
  const searchInputRef = useRef<HTMLInputElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)

  useEffect(() => {
    if (!contextMenu) return
    const dismissOutside = (e: PointerEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null)
      }
    }
    const dismiss = () => setContextMenu(null)
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null)
    }
    window.addEventListener("pointerdown", dismissOutside, true)
    window.addEventListener("keydown", onKey)
    window.addEventListener("blur", dismiss)
    return () => {
      window.removeEventListener("pointerdown", dismissOutside, true)
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("blur", dismiss)
    }
  }, [contextMenu])

  const openContextMenu = useCallback((e: MouseEvent, path: string, type: "dir" | "file") => {
    e.preventDefault()
    e.stopPropagation()
    const menuW = 212
    const menuH = type === "file" ? 270 : 180
    const x = Math.min(e.clientX, window.innerWidth - menuW - 8)
    const y = Math.min(e.clientY, window.innerHeight - menuH - 8)
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), path, type })
  }, [])

  const handlePanelKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mod = e.ctrlKey || e.metaKey
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
  }

  const handleTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (activeQuery || rows.length === 0) return

    const curIdx = rows.findIndex((r) => r.path === focusedPath)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      const next = rows[Math.min(rows.length - 1, curIdx + 1)]
      if (next) {
        setFocusedPath(next.path)
        rowRefs.current.get(next.path)?.focus()
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      const prev = rows[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)]
      if (prev) {
        setFocusedPath(prev.path)
        rowRefs.current.get(prev.path)?.focus()
      }
    } else if (e.key === "ArrowRight" && curIdx >= 0) {
      const row = rows[curIdx]
      if (row.type === "dir") {
        e.preventDefault()
        if (!expandedDirs[row.path]) {
          onToggleDirectory(row.chainPaths)
        } else if (rows[curIdx + 1] && rows[curIdx + 1].depth > row.depth) {
          setFocusedPath(rows[curIdx + 1].path)
          rowRefs.current.get(rows[curIdx + 1].path)?.focus()
        }
      }
    } else if (e.key === "ArrowLeft" && curIdx >= 0) {
      const row = rows[curIdx]
      e.preventDefault()
      if (row.type === "dir" && expandedDirs[row.path]) {
        onToggleDirectory(row.chainPaths)
      } else if (row.parentPath) {
        const parentRow = rows.find(
          (r) => r.type === "dir" && (r.path === row.parentPath || r.chainPaths.includes(row.parentPath))
        )
        if (parentRow) {
          setFocusedPath(parentRow.path)
          rowRefs.current.get(parentRow.path)?.focus()
        }
      }
    } else if (e.key === "Enter" && curIdx >= 0) {
      const row = rows[curIdx]
      e.preventDefault()
      if (row.type === "dir") onToggleDirectory(row.chainPaths)
      else onSelectFile(row.path)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[#141414] select-none" onKeyDown={handlePanelKeyDown}>
      <div className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-[#292929] bg-[#141414] px-2">
        <button
          type="button"
          onClick={onRefresh}
          title={isLoadingToolbar ? "Refreshing…" : "Refresh files"}
          aria-label={refreshLabel}
          className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", isLoadingToolbar && "animate-spin")} />
        </button>

        <div className="relative flex-1 min-w-0">
          <Search className="h-3 w-3 text-muted-foreground/70 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="text"
            role="searchbox"
            spellCheck={false}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                if (query) onQueryChange("")
                else e.currentTarget.blur()
              }
            }}
            aria-label={searchLabel}
            title="Search by name, path, or extension (e.g. .ts, *.json, ext:pdf)"
            placeholder="Search files"
            className="w-full h-7 pl-6 pr-6 rounded-md bg-transparent hover:bg-muted/50 focus:bg-muted/60 text-xs text-foreground placeholder:text-muted-foreground/70 outline-none focus:ring-1 focus:ring-ring transition-colors"
          />
          {query && (
            <button
              type="button"
              onClick={() => onQueryChange("")}
              aria-label="Clear search"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {toolbarActions}

        {showToggleAll && (
          <button
            type="button"
            onClick={onToggleAll}
            title={allExpanded ? "Collapse all folders" : "Expand all folders"}
            aria-label={allExpanded ? "Collapse all folders" : "Expand all folders"}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0"
          >
            {allExpanded ? (
              <ChevronsDownUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronsUpDown className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>

      {errorMessage && (
        <button
          type="button"
          onClick={onRefresh}
          className="px-3 py-2.5 text-left text-xs text-destructive hover:bg-destructive/5 transition-colors"
        >
          {errorMessage} Click to retry.
        </button>
      )}

      {activeQuery && searchTruncated && !searchPending && (
        <div className="px-3 py-1 text-2xs text-muted-foreground border-b border-border/50 bg-muted/20">
          More matches available. Refine your search.
        </div>
      )}

      <div
        role="tree"
        aria-label={treeLabel}
        onKeyDown={handleTreeKeyDown}
        className="flex-1 min-h-0 overflow-y-auto px-1.5 py-1"
      >
        {activeQuery ? (
          searchPending && searchResults.length === 0 ? (
            <div className="flex items-center gap-2 px-2.5 py-4 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Searching files…</span>
            </div>
          ) : searchResults.length === 0 ? (
            <div role="status" className="px-2.5 py-6 text-center text-xs text-muted-foreground">
              No matching files.
            </div>
          ) : (
            <div className="space-y-px">
              {searchResults.map((entry) => (
                <ExplorerSearchResultRow
                  key={entry.relativePath}
                  entry={entry}
                  query={activeQuery}
                  isSelected={selectedPath === entry.relativePath}
                  labelClassName={renderLabelClassName?.(entry.relativePath, entry.type)}
                  marker={renderMarker?.(entry.relativePath, entry.type)}
                  onClick={() =>
                    entry.type === "dir"
                      ? onSelectSearchDir(entry.relativePath)
                      : onSelectFile(entry.relativePath)
                  }
                  onContextMenu={(e) => openContextMenu(e, entry.relativePath, entry.type)}
                />
              ))}
            </div>
          )
        ) : isInitialLoading ? (
          <div className="flex items-center gap-2 px-2.5 py-4 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Loading files…</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="px-2.5 py-6 text-center text-xs text-muted-foreground">{emptyLabel}</div>
        ) : (
          <div className="space-y-px">
            {rows.map((row) => {
              const isExpanded = row.type === "dir" && Boolean(expandedDirs[row.path])
              const isLoading = row.type === "dir" && Boolean(loadingDirs?.[row.path])
              const isSelected = row.type === "file" && selectedPath === row.path

              return (
                <ExplorerTreeRow
                  key={row.path}
                  row={row}
                  isExpanded={isExpanded}
                  isLoading={isLoading}
                  isSelected={isSelected}
                  labelClassName={renderLabelClassName?.(row.path, row.type)}
                  marker={renderMarker?.(row.path, row.type)}
                  registerRef={(el) => {
                    if (el) rowRefs.current.set(row.path, el)
                    else rowRefs.current.delete(row.path)
                  }}
                  onFocus={() => setFocusedPath(row.path)}
                  onClick={() => {
                    setFocusedPath(row.path)
                    if (row.type === "dir") onToggleDirectory(row.chainPaths)
                    else onSelectFile(row.path)
                  }}
                  onContextMenu={(e) => openContextMenu(e, row.path, row.type)}
                />
              )
            })}
          </div>
        )}
      </div>

      <ExplorerContextMenu
        menuRef={contextMenuRef}
        contextMenu={contextMenu}
        workspaceRoot={workspaceRoot}
        onClose={() => setContextMenu(null)}
        onOpenFileInTab={onOpenFileInTab}
        onOpenFilePreview={onOpenFilePreview}
      />
    </div>
  )
}

function ExplorerTreeRow({
  row,
  isExpanded,
  isLoading,
  isSelected,
  labelClassName,
  marker,
  registerRef,
  onFocus,
  onClick,
  onContextMenu,
}: {
  row: FlattenedRow
  isExpanded: boolean
  isLoading: boolean
  isSelected: boolean
  labelClassName?: string
  marker?: ReactNode
  registerRef: (el: HTMLButtonElement | null) => void
  onFocus: () => void
  onClick: () => void
  onContextMenu: (e: MouseEvent) => void
}) {
  return (
    <button
      ref={registerRef}
      type="button"
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={row.type === "dir" ? isExpanded : undefined}
      aria-selected={isSelected}
      style={{ paddingLeft: `${6 + row.depth * 12}px` }}
      title={
        row.type === "file" && row.size !== undefined ? `${row.path} (${formatFileSize(row.size)})` : row.path
      }
      onFocus={onFocus}
      onClick={onClick}
      onContextMenu={onContextMenu}
      className={cn(
        "group w-full flex items-center gap-1.5 pr-2 h-[26px] rounded-[5px] text-xs text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
        isSelected
          ? "bg-[#252525] text-foreground font-medium"
          : "text-foreground/85 hover:bg-accent/55 hover:text-foreground",
        row.ignored && !isSelected && "text-muted-foreground/60 hover:text-muted-foreground"
      )}
    >
      {row.type === "dir" ? (
        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted-foreground/70">
          {isLoading ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : isExpanded ? (
            <ChevronDown className="h-3 w-3" />
          ) : (
            <ChevronRight className="h-3 w-3" />
          )}
        </span>
      ) : (
        <span className="w-3.5 shrink-0" aria-hidden />
      )}

      <FileEntryIcon pathValue={row.path} kind={row.type} expanded={isExpanded} ignored={row.ignored} />

      <span className={cn("min-w-0 flex-1 truncate", labelClassName)}>{row.label}</span>
      {marker}
    </button>
  )
}

function ExplorerSearchResultRow({
  entry,
  query,
  isSelected,
  labelClassName,
  marker,
  onClick,
  onContextMenu,
}: {
  entry: TreeEntry
  query: string
  isSelected: boolean
  labelClassName?: string
  marker?: ReactNode
  onClick: () => void
  onContextMenu: (e: MouseEvent) => void
}) {
  const dirPart = entry.relativePath.includes("/")
    ? entry.relativePath.slice(0, entry.relativePath.lastIndexOf("/"))
    : ""

  return (
    <button
      type="button"
      role="treeitem"
      aria-selected={isSelected}
      title={entry.relativePath}
      onClick={onClick}
      onContextMenu={onContextMenu}
      className={cn(
        "w-full flex items-center gap-1.5 px-2 h-[26px] rounded-[5px] text-xs text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
        isSelected
          ? "bg-[#252525] text-foreground font-medium"
          : "text-foreground/85 hover:bg-accent/55 hover:text-foreground",
        entry.ignored && !isSelected && "text-muted-foreground/60 hover:text-muted-foreground"
      )}
    >
      <FileEntryIcon pathValue={entry.relativePath} kind={entry.type} ignored={entry.ignored} />
      <div className="min-w-0 flex-1 flex items-baseline gap-1.5">
        <span className={cn("truncate text-muted-foreground", labelClassName)}>
          <HighlightedFuzzyText value={entry.name} query={query} />
        </span>
        {dirPart && (
          <span className="truncate text-3xs text-muted-foreground/60">
            {query.includes("/") || query.includes(" ") ? (
              <HighlightedFuzzyText value={dirPart} query={query} />
            ) : (
              dirPart
            )}
          </span>
        )}
      </div>
      {marker}
    </button>
  )
}

function ExplorerContextMenu({
  menuRef,
  contextMenu,
  workspaceRoot,
  onClose,
  onOpenFileInTab,
  onOpenFilePreview,
}: {
  menuRef: RefObject<HTMLDivElement | null>
  contextMenu: ContextMenuState | null
  workspaceRoot: string
  onClose: () => void
  onOpenFileInTab?: (relativePath: string) => void
  onOpenFilePreview?: (relativePath: string) => void
}) {
  const { editors, primaryEditor } = useOpenInEditors()

  const orderedEditors = useMemo(() => {
    const codeEditors = editors.filter((e) => e.id !== "explorer")
    const primary = codeEditors.find((e) => e.id === primaryEditor.id)
    if (!primary) return codeEditors
    return [primary, ...codeEditors.filter((e) => e.id !== primary.id)]
  }, [editors, primaryEditor.id])

  if (!contextMenu || typeof document === "undefined") return null

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(label)
    } catch {
      toast.error("Failed to copy to clipboard")
    }
  }

  const addToChat = (relativePath: string) => {
    window.dispatchEvent(
      new CustomEvent("inflo:insert-chat-mention", { detail: { mention: `@${relativePath}` } })
    )
    toast.success(`Added @${relativePath} to chat`)
  }

  const menuItemClass = "w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{ left: contextMenu.x, top: contextMenu.y }}
      className="fixed z-50 w-52 rounded-lg border border-[#363636] bg-popover p-1 text-xs text-popover-foreground"
    >
      {contextMenu.type === "file" && onOpenFileInTab && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onOpenFileInTab(contextMenu.path)
            onClose()
          }}
          className={menuItemClass}
        >
          <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
          Open file
        </button>
      )}

      {contextMenu.type === "file" && onOpenFilePreview && isPreviewableTogglePath(contextMenu.path) && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onOpenFilePreview(contextMenu.path)
            onClose()
          }}
          className={menuItemClass}
        >
          <Eye className="h-3.5 w-3.5 text-muted-foreground" />
          Open preview
        </button>
      )}

      {orderedEditors.map((ed) => (
        <button
          key={ed.id}
          type="button"
          role="menuitem"
          onClick={() => {
            void openPathInEditor({
              root: workspaceRoot,
              path: contextMenu.path,
              editor: ed.id,
              remember: true,
            })
            onClose()
          }}
          className={menuItemClass}
        >
          <EditorBrandIcon editorId={ed.id} className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">Open in {ed.label}</span>
        </button>
      ))}

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void openPathInEditor({
            root: workspaceRoot,
            path: contextMenu.path,
            editor: "explorer",
            reveal: contextMenu.type === "file",
            remember: false,
          })
          onClose()
        }}
        className={menuItemClass}
      >
        <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" />
        {contextMenu.type === "file" ? "Reveal in File Explorer" : "Open in File Explorer"}
      </button>

      {contextMenu.type === "file" && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            const url = `/api/workspace/file?root=${encodeURIComponent(workspaceRoot)}&path=${encodeURIComponent(contextMenu.path)}&raw=1&download=1`
            const a = document.createElement("a")
            a.href = url
            a.download = contextMenu.path.split("/").pop() || "download"
            a.click()
            onClose()
          }}
          className={menuItemClass}
        >
          <Download className="h-3.5 w-3.5 text-muted-foreground" />
          Download
        </button>
      )}

      <div className="my-1 h-px bg-border/70" />

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void copyText(contextMenu.path, "Copied relative path")
          onClose()
        }}
        className={menuItemClass}
      >
        <Copy className="h-3.5 w-3.5 text-muted-foreground" />
        Copy relative path
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void copyText(joinWorkspacePath(workspaceRoot, contextMenu.path), "Copied full path")
          onClose()
        }}
        className={menuItemClass}
      >
        <Copy className="h-3.5 w-3.5 text-muted-foreground" />
        Copy full path
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void copyText(`@${contextMenu.path}`, "Copied mention")
          onClose()
        }}
        className={menuItemClass}
      >
        <Copy className="h-3.5 w-3.5 text-muted-foreground" />
        Copy mention
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          addToChat(contextMenu.path)
          onClose()
        }}
        className={menuItemClass}
      >
        <MessageSquarePlus className="h-3.5 w-3.5 text-muted-foreground" />
        Add to chat
      </button>
    </div>,
    document.body
  )
}
