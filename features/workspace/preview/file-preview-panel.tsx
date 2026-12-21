"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileWarning,
  FolderTree,
  Loader2,
  RefreshCw,
  Search,
  Table2,
  WrapText,
} from "lucide-react"
import { LargeTextViewer } from "./viewers/large-text-viewer"
import { toast } from "sonner"
import type { FilePreviewPayload, ToggleablePreviewMode } from "@/shared/contracts/workspace/file-preview"
import {
  getDefaultRenderedPreference,
  getFileFormatDescriptor,
  getToggleablePreviewMode,
  isBinaryPreviewKind,
  isEditablePreviewKind,
  RENDER_PREF_STORAGE_KEYS,
} from "@/shared/files/file-preview-formats"
import { useRightPanelStore, type RightPanelSurface } from "@/features/workspace/panel/right-panel-store"
import {
  acquireFileSaveSession,
  flushFileSave,
  getUnconfirmedFileDraft,
  queueFileSave,
  syncFileBaseMtime,
} from "@/features/workspace/preview/editing/file-save-coordinator"
import { FileBreadcrumbs } from "@/features/workspace/explorer/file-breadcrumbs"
import { FileBrowserPanel } from "@/features/workspace/explorer/file-browser-panel"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { FileExplorerPane } from "@/features/workspace/explorer/explorer-tree"
import { OpenInPicker as OpenInFilePicker } from "@/features/workspace/external-editors/open-in-picker"
import { renderRegisteredFileViewer } from "@/features/workspace/preview/file-viewer-registry"
import { ToolbarIconButton } from "@/features/workspace/preview/viewer-chrome"
import { CodeFileViewer } from "@/features/workspace/preview/viewers/code-file-viewer"
import { retainedBreadcrumbTrail } from "@/features/workspace/explorer/explorer-model"
import { cn } from "@/lib/utils"

const EXPLORER_OPEN_KEY = "inflo:file-explorer-open"
const WORD_WRAP_KEY = "inflo:file-word-wrap"

const ALL_TOGGLEABLE_MODES = Object.keys(RENDER_PREF_STORAGE_KEYS) as ToggleablePreviewMode[]

function createDefaultRenderPrefs(): Record<ToggleablePreviewMode, boolean> {
  const prefs = {} as Record<ToggleablePreviewMode, boolean>
  for (const mode of ALL_TOGGLEABLE_MODES) {
    prefs[mode] = getDefaultRenderedPreference(mode)
  }
  return prefs
}

function readBoolPref(key: string, fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === "1" || raw === "true") return true
    if (raw === "0" || raw === "false") return false
  } catch {
    // ignore
  }
  return fallback
}

function writeBoolPref(key: string, value: boolean) {
  try {
    window.localStorage.setItem(key, value ? "1" : "0")
  } catch {
    // ignore
  }
}

type FileSurface = Extract<RightPanelSurface, { kind: "file" | "files" }>

interface FilePreviewPanelProps {
  surface: FileSurface
  workspaceRoot: string | null
  projectName: string
  onOpenFile: (relativePath: string) => void
  onRetargetFile?: (resolvedRelativePath: string) => void
  onNavigateFolder: (relativePath: string, folderTrail: string, keepSource: boolean) => void
}

export function FilePreviewPanel({
  surface,
  workspaceRoot,
  projectName,
  onOpenFile,
  onRetargetFile,
  onNavigateFolder,
}: FilePreviewPanelProps) {
  const { id: surfaceId, folderTrail } = surface
  const {
    relativePath = null,
    revealLine = null,
    revealPage,
    revealText,
    revealRequestId = 0,
    source = "workspace",
    bankId,
    filename,
    fileId,
    attachmentThreadId,
    attachmentDraftId,
  } = surface.kind === "file" ? surface : {}
  const refreshTick = useRightPanelStore((s) => s.refreshTick)
  const setSurfaceDirty = useRightPanelStore((s) => s.setSurfaceDirty)

  const [file, setFile] = useState<FilePreviewPayload | null>(null)
  const [isFolder, setIsFolder] = useState(false)
  const [loading, setLoading] = useState(false)
  const [largeUrl, setLargeUrl] = useState<string>()
  const [loadingFull, setLoadingFull] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [fileRefreshNonce, setFileRefreshNonce] = useState(0)

  const [explorerOpen, setExplorerOpen] = useState(true)
  const [wordWrap, setWordWrap] = useState(false)
  const [renderPrefs, setRenderPrefs] =
    useState<Record<ToggleablePreviewMode, boolean>>(createDefaultRenderPrefs)

  const [dismissedReveal, setDismissedReveal] = useState<{ path: string; id: number } | null>(null)

  const breadcrumbScrollRef = useRef<HTMLDivElement>(null)
  const pendingSaveRef = useRef(false)

  // Hydrate persisted preferences on mount
  useEffect(() => {
    setExplorerOpen(readBoolPref(EXPLORER_OPEN_KEY, true))
    setWordWrap(readBoolPref(WORD_WRAP_KEY, false))
    setRenderPrefs(() => {
      const next = createDefaultRenderPrefs()
      for (const mode of ALL_TOGGLEABLE_MODES) {
        next[mode] = readBoolPref(RENDER_PREF_STORAGE_KEYS[mode], getDefaultRenderedPreference(mode))
      }
      return next
    })
  }, [])

  // Reset transient find state when switching files
  useEffect(() => {
    setFindOpen(false)
  }, [surfaceId, relativePath])

  const isIndexedFile = source !== "workspace"
  const loadRequestRef = useRef<{ id: number; controller: AbortController } | null>(null)
  const loadRequestCounterRef = useRef(0)

  // Acquire per-file autosave session (T3 Code useFileSaveSession parity):
  // flushes pending edits cleanly on tab switch / unmount and keeps the tab dirty dot synced.
  useEffect(() => {
    if (isIndexedFile || !workspaceRoot || !relativePath) {
      pendingSaveRef.current = false
      return
    }
    return acquireFileSaveSession(
      { workspaceRoot, relativePath },
      {
        onPendingChange: (pending) => {
          pendingSaveRef.current = pending
          setSurfaceDirty(surfaceId, pending)
        },
        onConfirmed: (confirmedContents, meta) => {
          setFile((prev) => {
            if (!prev || prev.relativePath !== relativePath) return prev
            return {
              ...prev,
              content: prev.content ?? confirmedContents,
              size: meta?.size ?? prev.size,
              mtimeMs: meta?.mtimeMs ?? prev.mtimeMs,
            }
          })
        },
      }
    )
  }, [isIndexedFile, workspaceRoot, relativePath, surfaceId, setSurfaceDirty])

  // A draft becoming a thread changes the retarget destination, but the file stays open.
  const retargetFile = useRef(onRetargetFile)
  useLayoutEffect(() => {
    retargetFile.current = onRetargetFile
  }, [onRetargetFile])

  const loadFile = useCallback(
    async (loadFull = false) => {
      loadRequestRef.current?.controller.abort()
      const requestId = ++loadRequestCounterRef.current
      if (relativePath === null) {
        loadRequestRef.current = null
        setFile(null)
        setIsFolder(false)
        setError(null)
        setLoading(false)
        setLoadingFull(false)
        return
      }

      const controller = new AbortController()
      loadRequestRef.current = { id: requestId, controller }
      const isStale = () => loadRequestRef.current?.id !== requestId || controller.signal.aborted

      if (loadFull) setLoadingFull(true)
      else setLoading(true)
      setError(null)

      try {
        let url = ""
        if (source === "indexed" && fileId) {
          const scope = new URLSearchParams()
          if (attachmentThreadId) scope.set("threadId", attachmentThreadId)
          else if (attachmentDraftId) scope.set("draftId", attachmentDraftId)
          url = `/api/files/${encodeURIComponent(fileId)}${scope.size > 0 ? `?${scope}` : ""}`
        } else if (source === "bank" && bankId && filename) {
          url = `/api/document-banks/${encodeURIComponent(bankId)}/files/${encodeURIComponent(filename)}`
        } else if (workspaceRoot) {
          const params = new URLSearchParams({
            root: workspaceRoot,
            path: relativePath,
          })
          if (loadFull) params.set("full", "1")
          url = `/api/workspace/file?${params.toString()}`
        } else {
          if (isStale()) return
          setError("No workspace selected")
          setFile(null)
          return
        }

        const res = await fetch(url, { signal: controller.signal })
        const data = await res.json().catch(() => ({}))
        if (isStale()) return
        if (!res.ok) {
          if (data.isDirectory) {
            if (!isIndexedFile && data.relativePath && data.relativePath !== relativePath) {
              retargetFile.current?.(data.relativePath)
            }
            setIsFolder(true)
            setFile(null)
            setError(null)
          } else {
            setIsFolder(false)
            setError(data.error || "Failed to load file")
            setFile(null)
          }
        } else {
          setIsFolder(false)
          const payload = data as FilePreviewPayload
          if (!isIndexedFile && payload.relativePath && payload.relativePath !== relativePath) {
            retargetFile.current?.(payload.relativePath)
          }
          // Preserve an unconfirmed in-flight autosave draft if reopening mid-flush
          const canonicalPath = payload.relativePath || relativePath
          if (!isIndexedFile && workspaceRoot && payload.content !== undefined && !payload.truncated) {
            const target = { workspaceRoot, relativePath: canonicalPath }
            const unconfirmed = getUnconfirmedFileDraft(target)
            if (unconfirmed !== null) {
              payload.content = unconfirmed
            } else {
              syncFileBaseMtime(target, payload.mtimeMs)
            }
          }
          setFile(payload)
        }
      } catch (err) {
        if (isStale()) return
        setIsFolder(false)
        setError(err instanceof Error ? err.message : "Failed to load file")
      } finally {
        if (loadRequestRef.current?.id === requestId) {
          setLoading(false)
          setLoadingFull(false)
        }
      }
    },
    [
      workspaceRoot,
      relativePath,
      source,
      bankId,
      filename,
      fileId,
      attachmentThreadId,
      attachmentDraftId,
      isIndexedFile,
    ]
  )

  // Initial load and manual refresh
  useEffect(() => {
    void loadFile(false)
    return () => {
      loadRequestRef.current?.controller.abort()
    }
  }, [loadFile, fileRefreshNonce])

  // Workspace mutation refresh (e.g. agent edited file) — skip while user has unsaved edits in flight
  useEffect(() => {
    if (refreshTick === 0 || pendingSaveRef.current) return
    void loadFile(false)
  }, [refreshTick, loadFile])

  const previewPath = isFolder ? null : relativePath
  const showExplorer = !isIndexedFile && Boolean(workspaceRoot) && (explorerOpen || previewPath === null)

  const breadcrumbPath = isIndexedFile ? null : (relativePath ?? (folderTrail !== undefined ? "" : null))
  const breadcrumbTrail =
    breadcrumbPath === null ? null : retainedBreadcrumbTrail(folderTrail, breadcrumbPath)
  const showsHeader = isIndexedFile || (breadcrumbPath !== null && breadcrumbTrail !== null)

  // Auto-scroll active breadcrumb into view
  useEffect(() => {
    const container = breadcrumbScrollRef.current
    if (!container) return
    const current = container.querySelector<HTMLElement>('[data-current-file-crumb="true"]')
    const allCrumbs = container.querySelectorAll<HTMLElement>("[data-file-crumb]")
    allCrumbs[allCrumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" })
    current?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [breadcrumbPath, breadcrumbTrail])

  const revealHandled =
    revealLine === null || (dismissedReveal?.path === relativePath && dismissedReveal.id === revealRequestId)

  const toggleableMode = file ? getToggleablePreviewMode(file.kind) : null
  const isRendered = Boolean(toggleableMode && revealHandled && renderPrefs[toggleableMode])

  const toggleRendered = () => {
    if (!toggleableMode) return
    const next = !isRendered
    setRenderPrefs((prev) => ({ ...prev, [toggleableMode]: next }))
    writeBoolPref(RENDER_PREF_STORAGE_KEYS[toggleableMode], next)
    if (next && relativePath) {
      setDismissedReveal({ path: relativePath, id: revealRequestId })
    }
  }

  const showsRawText =
    previewPath !== null &&
    file !== null &&
    file.content !== undefined &&
    !isRendered &&
    !isBinaryPreviewKind(file.kind) &&
    file.kind !== "ipynb"

  const isEditable =
    !isIndexedFile &&
    Boolean(workspaceRoot) &&
    previewPath !== null &&
    file !== null &&
    file.content !== undefined &&
    !file.truncated &&
    isEditablePreviewKind(file.kind)

  const handleEditChange = useCallback(
    (nextContent: string) => {
      if (!workspaceRoot || !relativePath || isIndexedFile) return
      setFile((prev) => (prev ? { ...prev, content: nextContent } : prev))
      queueFileSave({ workspaceRoot, relativePath }, nextContent)
    },
    [workspaceRoot, relativePath, isIndexedFile]
  )

  const handleFlushSave = useCallback(() => {
    if (!workspaceRoot || !relativePath || isIndexedFile) return
    flushFileSave({ workspaceRoot, relativePath })
  }, [workspaceRoot, relativePath, isIndexedFile])

  const handleOpenFilePreview = useCallback(
    (path: string) => {
      setRenderPrefs(() => {
        const next = {} as Record<ToggleablePreviewMode, boolean>
        for (const mode of ALL_TOGGLEABLE_MODES) {
          next[mode] = true
          writeBoolPref(RENDER_PREF_STORAGE_KEYS[mode], true)
        }
        return next
      })
      onOpenFile(path)
    },
    [onOpenFile]
  )

  const handleRefreshSelectedFile = useCallback(() => {
    setFileRefreshNonce((n) => n + 1)
  }, [])

  const handleCopy = async () => {
    if (!file?.content) return
    try {
      await navigator.clipboard.writeText(file.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error("Failed to copy contents")
    }
  }

  const handleDownload = useCallback(() => {
    if (!file?.downloadUrl) return
    const a = document.createElement("a")
    a.href = file.downloadUrl
    a.download = file.name
    a.click()
  }, [file?.downloadUrl, file?.name])

  const handleToggleExplorer = () => {
    setExplorerOpen((prev) => {
      const next = !prev
      writeBoolPref(EXPLORER_OPEN_KEY, next)
      return next
    })
  }

  const handleToggleWordWrap = () => {
    setWordWrap((prev) => {
      const next = !prev
      writeBoolPref(WORD_WRAP_KEY, next)
      return next
    })
  }

  const handleNavigateCrumbFolder = (crumbPath: string) => {
    const trail = retainedBreadcrumbTrail(breadcrumbTrail ?? undefined, crumbPath)
    onNavigateFolder(crumbPath, trail, !isFolder)
  }

  if (!isIndexedFile && !workspaceRoot) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center text-xs text-muted-foreground">
        Select a project folder in Code space to browse files.
      </div>
    )
  }

  const descriptor = file ? getFileFormatDescriptor(file.kind) : null
  const renderedToggleTitle = toggleableMode
    ? isRendered
      ? (descriptor?.sourceLabel ?? "Show source")
      : (descriptor?.renderLabel ?? "Show rendered view")
    : ""

  const cacheBustedRawUrl = file?.rawUrl ? `${file.rawUrl}&v=${file.mtimeMs ?? fileRefreshNonce}` : undefined

  const registeredViewer =
    file && previewPath
      ? renderRegisteredFileViewer({
          file,
          cacheBustedRawUrl,
          workspaceRoot,
          isIndexedFile,
          isEditable,
          isRendered,
          revealPage,
          revealText,
          revealRequestId,
          onOpenFile,
          onEditChange: handleEditChange,
          onDownload: handleDownload,
        })
      : null

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[#141414]">
      {/* Single-row h-10 FilePreviewPanel Subheader */}
      {showsHeader && (
        <div className="flex h-10 min-h-10 shrink-0 items-center gap-1.5 border-b px-3 select-none border-[#292929] bg-[#141414]">
          {/* Left: Interactive Breadcrumbs (or bank file label) */}
          <div
            ref={breadcrumbScrollRef}
            className="no-scrollbar flex h-full min-w-0 flex-1 items-center overflow-x-auto"
          >
            {isIndexedFile ? (
              <div className="flex min-w-0 items-center gap-1.5 text-xs">
                <FileEntryIcon pathValue={relativePath || ""} kind="file" />
                <span className="truncate font-medium text-foreground" title={relativePath || ""}>
                  {relativePath}
                </span>
              </div>
            ) : workspaceRoot && breadcrumbPath !== null && breadcrumbTrail !== null ? (
              <FileBreadcrumbs
                workspaceRoot={workspaceRoot}
                projectName={projectName}
                relativePath={breadcrumbPath}
                trail={breadcrumbTrail}
                onNavigateFolder={handleNavigateCrumbFolder}
                onOpenFile={onOpenFile}
              />
            ) : null}
          </div>

          {/* Right: Compact action strip */}
          <div className="flex shrink-0 items-center gap-0.5">
            {!isIndexedFile && workspaceRoot && (
              <OpenInFilePicker
                workspaceRoot={workspaceRoot}
                relativePath={relativePath}
                isFile={!isFolder && Boolean(relativePath)}
                revealLine={revealLine}
              />
            )}

            {showsRawText && (
              <ToolbarIconButton
                label={wordWrap ? "Disable word wrap" : "Enable word wrap"}
                pressed={wordWrap}
                onClick={handleToggleWordWrap}
              >
                <WrapText className="h-3.5 w-3.5" />
              </ToolbarIconButton>
            )}

            {showsRawText && (
              <ToolbarIconButton
                label="Find in file (Ctrl+F)"
                pressed={findOpen}
                onClick={() => setFindOpen((v) => !v)}
              >
                <Search className="h-3.5 w-3.5" />
              </ToolbarIconButton>
            )}

            {toggleableMode && previewPath && (
              <ToolbarIconButton label={renderedToggleTitle} pressed={isRendered} onClick={toggleRendered}>
                {isRendered ? (
                  <Code2 className="h-3.5 w-3.5" />
                ) : toggleableMode === "table" ? (
                  <Table2 className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
              </ToolbarIconButton>
            )}

            {file?.content !== undefined && file.content.length > 0 && (
              <ToolbarIconButton
                label={copied ? "Copied" : "Copy contents"}
                onClick={() => void handleCopy()}
              >
                {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
              </ToolbarIconButton>
            )}

            {file?.downloadUrl && (
              <ToolbarIconButton label="Download file" onClick={handleDownload}>
                <Download className="h-3.5 w-3.5" />
              </ToolbarIconButton>
            )}

            {previewPath && (
              <ToolbarIconButton label="Reload file" onClick={() => setFileRefreshNonce((n) => n + 1)}>
                <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
              </ToolbarIconButton>
            )}

            {!isIndexedFile && previewPath !== null && (
              <ToolbarIconButton
                label={explorerOpen ? "Hide file explorer" : "Show file explorer"}
                pressed={explorerOpen}
                onClick={handleToggleExplorer}
              >
                <FolderTree className="h-3.5 w-3.5" />
              </ToolbarIconButton>
            )}
          </div>
        </div>
      )}

      {file?.notice && (
        <p className="shrink-0 border-b px-3 py-2 text-xs text-muted-foreground border-[#292929]">
          {file.notice}
        </p>
      )}

      {/* Main Split Body: File Content (left) + Docked Resizable FileExplorerPane (right) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* File viewer body (hidden when browsing standalone Files or folder) */}
        <div className={cn("min-w-0 flex-1 flex-col overflow-hidden", previewPath ? "flex" : "hidden")}>
          {file?.truncated && file.canLoadFull && isRendered && (
            <div className="flex justify-between border-b px-3 py-2 text-xs border-[#292929]">
              Partial preview
              <button
                className="underline"
                disabled={loadingFull || loading}
                onClick={() => void loadFile(true)}
              >
                {loadingFull ? "Loading…" : "Load full file"}
              </button>
            </div>
          )}
          {file?.truncated &&
            !file.canLoadFull &&
            cacheBustedRawUrl &&
            file.size !== undefined &&
            file.size <= 128 * 1024 * 1024 && (
              <button
                className="border-b p-2 text-xs underline border-[#292929]"
                onClick={() => setLargeUrl(largeUrl === cacheBustedRawUrl ? undefined : cacheBustedRawUrl)}
              >
                {largeUrl === cacheBustedRawUrl
                  ? "Return to preview"
                  : "Read full source in pages (read-only)"}
              </button>
            )}
          {loading && !file ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : error ? (
            <div
              role="alert"
              className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs"
            >
              <FileWarning className="h-6 w-6 text-muted-foreground" />
              <p className="text-destructive">{error}</p>
              {relativePath && (
                <code className="break-all font-mono text-2xs text-muted-foreground select-all">
                  {relativePath}
                </code>
              )}
              <button
                type="button"
                onClick={() => void loadFile(false)}
                className="rounded-md border px-2.5 py-1 text-foreground transition-colors border-[#303030] bg-[#141414] hover:bg-[#252525]"
              >
                Try again
              </button>
            </div>
          ) : !file || !previewPath ? null : file.truncated && largeUrl && largeUrl === cacheBustedRawUrl ? (
            <LargeTextViewer key={largeUrl} src={largeUrl} />
          ) : registeredViewer !== null ? (
            registeredViewer
          ) : (
            <CodeFileViewer
              key={`${workspaceRoot ?? "bank"}:${file.relativePath}`}
              relativePath={file.relativePath}
              content={file.content || ""}
              language={file.language}
              wordWrap={wordWrap}
              editable={isEditable}
              revealLine={revealLine}
              revealRequestId={revealRequestId}
              findOpen={findOpen}
              onFindOpenChange={setFindOpen}
              onChange={isEditable ? handleEditChange : undefined}
              onFlushSave={isEditable ? handleFlushSave : undefined}
              truncated={file.truncated}
              byteLength={file.byteLength}
              canLoadFull={file.canLoadFull}
              loadingFull={loadingFull}
              onLoadFull={() => void loadFile(true)}
            />
          )}
        </div>

        {/* Right Docked Resizable FileExplorerPane (full width when standalone Files tab) */}
        {showExplorer && workspaceRoot && (
          <FileExplorerPane resizable={Boolean(previewPath)}>
            <FileBrowserPanel
              workspaceRoot={workspaceRoot}
              projectName={projectName}
              selectedPath={relativePath}
              selectedPathRevealId={revealRequestId}
              onOpenFile={onOpenFile}
              onOpenFilePreview={handleOpenFilePreview}
              onRefreshSelectedFile={previewPath ? handleRefreshSelectedFile : undefined}
            />
          </FileExplorerPane>
        )}
      </div>
    </div>
  )
}
