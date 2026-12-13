"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileWarning,
  FolderTree,
  Loader2,
  RefreshCw,
  Search,
  Table2,
  WrapText,
} from "lucide-react"
import { toast } from "sonner"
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
import { FileExplorerPane } from "@/features/workspace/explorer/file-explorer-pane"
import {
  OpenInPicker as OpenInFilePicker,
  openPathInEditor,
} from "@/features/workspace/external-editors/open-in-picker"
import { CodeFileViewer } from "@/features/workspace/preview/viewers/code-file-viewer"
import { ImageFileViewer } from "@/features/workspace/preview/viewers/image-file-viewer"
import { TableFileViewer } from "@/features/workspace/preview/viewers/table-file-viewer"
import { MarkdownFileViewer } from "@/features/workspace/preview/viewers/markdown-file-viewer"
import { PdfFileViewer } from "@/features/workspace/preview/viewers/pdf-file-viewer"
import { formatFileSize, retainedBreadcrumbTrail } from "@/features/workspace/explorer/file-path"
import { cn } from "@/lib/utils"

const EXPLORER_OPEN_KEY = "inflo:file-explorer-open"
const WORD_WRAP_KEY = "inflo:file-word-wrap"
const RENDER_MARKDOWN_KEY = "inflo:render-markdown"
const RENDER_TABLE_KEY = "inflo:render-table"
const RENDER_HTML_KEY = "inflo:render-html"
const RENDER_SVG_KEY = "inflo:render-svg"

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
import { ToolbarIconButton } from "@/features/workspace/preview/toolbar-icon-button"

interface FilePayload {
  kind: "code" | "markdown" | "csv" | "html" | "svg" | "image" | "video" | "audio" | "pdf" | "binary"
  name: string
  relativePath: string
  documentId?: string
  size?: number
  byteLength?: number
  mtimeMs?: number
  ext?: string
  language?: string
  content?: string
  truncated?: boolean
  canLoadFull?: boolean
  rawUrl?: string
  downloadUrl?: string
  reason?: string
  notice?: string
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
  } = surface.kind === "file" ? surface : {}
  const refreshTick = useRightPanelStore((s) => s.refreshTick)
  const setSurfaceDirty = useRightPanelStore((s) => s.setSurfaceDirty)

  const [file, setFile] = useState<FilePayload | null>(null)
  const [isFolder, setIsFolder] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingFull, setLoadingFull] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [fileRefreshNonce, setFileRefreshNonce] = useState(0)

  const [explorerOpen, setExplorerOpen] = useState(true)
  const [wordWrap, setWordWrap] = useState(false)
  // Match T3 Code defaults: markdown defaults to editable source (false), table/html/svg default to rendered (true)
  const [renderMarkdownPref, setRenderMarkdownPref] = useState(false)
  const [renderTablePref, setRenderTablePref] = useState(true)
  const [renderHtmlPref, setRenderHtmlPref] = useState(true)
  const [renderSvgPref, setRenderSvgPref] = useState(true)

  const [dismissedReveal, setDismissedReveal] = useState<{ path: string; id: number } | null>(null)

  const breadcrumbScrollRef = useRef<HTMLDivElement>(null)
  const pendingSaveRef = useRef(false)

  // Hydrate persisted preferences on mount
  useEffect(() => {
    setExplorerOpen(readBoolPref(EXPLORER_OPEN_KEY, true))
    setWordWrap(readBoolPref(WORD_WRAP_KEY, false))
    setRenderMarkdownPref(readBoolPref(RENDER_MARKDOWN_KEY, false))
    setRenderTablePref(readBoolPref(RENDER_TABLE_KEY, true))
    setRenderHtmlPref(readBoolPref(RENDER_HTML_KEY, true))
    setRenderSvgPref(readBoolPref(RENDER_SVG_KEY, true))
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
          url = `/api/files/${encodeURIComponent(fileId)}`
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
          const payload = data as FilePayload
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
    [workspaceRoot, relativePath, source, bankId, filename, fileId, isIndexedFile]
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

  const toggleableMode =
    file?.kind === "markdown"
      ? ("markdown" as const)
      : file?.kind === "csv"
        ? ("table" as const)
        : file?.kind === "html"
          ? ("html" as const)
          : file?.kind === "svg"
            ? ("svg" as const)
            : null

  const isRendered =
    revealHandled &&
    ((toggleableMode === "markdown" && renderMarkdownPref) ||
      (toggleableMode === "table" && renderTablePref) ||
      (toggleableMode === "html" && renderHtmlPref) ||
      (toggleableMode === "svg" && renderSvgPref))

  const toggleRendered = () => {
    if (!toggleableMode) return
    const next = !isRendered
    if (toggleableMode === "markdown") {
      setRenderMarkdownPref(next)
      writeBoolPref(RENDER_MARKDOWN_KEY, next)
    } else if (toggleableMode === "table") {
      setRenderTablePref(next)
      writeBoolPref(RENDER_TABLE_KEY, next)
    } else if (toggleableMode === "html") {
      setRenderHtmlPref(next)
      writeBoolPref(RENDER_HTML_KEY, next)
    } else if (toggleableMode === "svg") {
      setRenderSvgPref(next)
      writeBoolPref(RENDER_SVG_KEY, next)
    }
    if (next && relativePath) {
      setDismissedReveal({ path: relativePath, id: revealRequestId })
    }
  }

  const showsRawText =
    previewPath !== null &&
    file !== null &&
    file.content !== undefined &&
    !isRendered &&
    file.kind !== "image" &&
    file.kind !== "video" &&
    file.kind !== "audio" &&
    file.kind !== "pdf" &&
    file.kind !== "binary"

  const isEditable =
    !isIndexedFile &&
    Boolean(workspaceRoot) &&
    previewPath !== null &&
    file !== null &&
    file.content !== undefined &&
    !file.truncated &&
    (file.kind === "code" ||
      file.kind === "markdown" ||
      file.kind === "csv" ||
      file.kind === "html" ||
      file.kind === "svg")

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
      setRenderMarkdownPref(true)
      writeBoolPref(RENDER_MARKDOWN_KEY, true)
      setRenderTablePref(true)
      writeBoolPref(RENDER_TABLE_KEY, true)
      setRenderHtmlPref(true)
      writeBoolPref(RENDER_HTML_KEY, true)
      setRenderSvgPref(true)
      writeBoolPref(RENDER_SVG_KEY, true)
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

  const handleDownload = () => {
    if (!file?.downloadUrl) return
    const a = document.createElement("a")
    a.href = file.downloadUrl
    a.download = file.name
    a.click()
  }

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
      <div className="flex flex-col items-center justify-center h-full px-6 text-center text-xs text-muted-foreground">
        Select a project folder in Code space to browse files.
      </div>
    )
  }

  const renderedToggleTitle =
    toggleableMode === "markdown"
      ? isRendered
        ? "Show markdown source"
        : "Show rendered markdown"
      : toggleableMode === "table"
        ? isRendered
          ? "Show raw source"
          : "Show table"
        : toggleableMode === "html"
          ? isRendered
            ? "Show HTML source"
            : "Show rendered page"
          : toggleableMode === "svg"
            ? isRendered
              ? "Show SVG source"
              : "Show rendered SVG"
            : ""

  const cacheBustedRawUrl = file?.rawUrl ? `${file.rawUrl}&v=${file.mtimeMs ?? fileRefreshNonce}` : undefined
  const pdfSource = !file
    ? null
    : file.documentId
      ? { documentId: file.documentId, relativePath: file.relativePath }
      : workspaceRoot
        ? { workspaceRoot, relativePath: file.relativePath }
        : null

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* T3 Code single-row h-10 FilePreviewPanel Subheader */}
      {showsHeader && (
        <div className="flex h-10 min-h-10 shrink-0 items-center gap-1.5 border-b border-border/60 bg-background px-3 select-none">
          {/* Left: Interactive Breadcrumbs (or bank file label) */}
          <div
            ref={breadcrumbScrollRef}
            className="min-w-0 flex-1 overflow-x-auto no-scrollbar flex items-center h-full"
          >
            {isIndexedFile ? (
              <div className="flex items-center gap-1.5 text-xs min-w-0">
                <FileEntryIcon pathValue={relativePath || ""} kind="file" />
                <span className="font-medium text-foreground truncate" title={relativePath || ""}>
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

          {/* Right: Compact T3 Code action strip (no Edit toggle — files are directly editable with autosave) */}
          <div className="flex items-center gap-0.5 shrink-0">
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
        <p className="shrink-0 border-b px-3 py-2 text-xs text-muted-foreground">{file.notice}</p>
      )}

      {/* Main Split Body: File Content (left) + Docked Resizable FileExplorerPane (right) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* File viewer body (hidden when browsing standalone Files or folder) */}
        <div className={cn("min-w-0 flex-1 flex-col overflow-hidden", previewPath ? "flex" : "hidden")}>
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
                <code className="font-mono text-2xs text-muted-foreground break-all select-all">
                  {relativePath}
                </code>
              )}
              <button
                type="button"
                onClick={() => void loadFile(false)}
                className="px-2.5 py-1 rounded-md border border-border bg-background hover:bg-accent text-foreground transition-colors"
              >
                Try again
              </button>
            </div>
          ) : !file || !previewPath ? null : file.kind === "image" && cacheBustedRawUrl ? (
            <ImageFileViewer
              key={cacheBustedRawUrl}
              src={cacheBustedRawUrl}
              name={file.name}
              size={file.size}
            />
          ) : file.kind === "svg" && isRendered && cacheBustedRawUrl ? (
            <ImageFileViewer
              key={cacheBustedRawUrl}
              src={cacheBustedRawUrl}
              name={file.name}
              size={file.size}
            />
          ) : file.kind === "video" && cacheBustedRawUrl ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-4 bg-muted/15">
              <video
                key={cacheBustedRawUrl}
                src={cacheBustedRawUrl}
                controls
                preload="metadata"
                className="max-h-full max-w-full rounded-md border border-border shadow-sm"
              />
            </div>
          ) : file.kind === "audio" && cacheBustedRawUrl ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
              <div className="flex items-center gap-2.5 text-sm font-medium text-foreground">
                <FileEntryIcon pathValue={file.relativePath} kind="file" className="h-5 w-5" />
                <span>{file.name}</span>
                {file.size !== undefined && (
                  <span className="text-xs font-mono text-muted-foreground">
                    ({formatFileSize(file.size)})
                  </span>
                )}
              </div>
              <audio
                key={cacheBustedRawUrl}
                src={cacheBustedRawUrl}
                controls
                preload="metadata"
                className="w-full max-w-md"
              />
            </div>
          ) : file.kind === "pdf" && cacheBustedRawUrl && pdfSource ? (
            <PdfFileViewer
              key={cacheBustedRawUrl}
              url={cacheBustedRawUrl}
              name={file.name}
              source={pdfSource}
              revealPage={revealPage}
              revealText={revealText}
              revealRequestId={revealRequestId}
            />
          ) : file.kind === "html" && isRendered ? (
            <iframe
              title={file.name}
              sandbox="allow-scripts"
              srcDoc={file.content || ""}
              className="w-full h-full border-0 bg-white"
            />
          ) : file.kind === "binary" ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <FileEntryIcon pathValue={file.relativePath} kind="file" className="h-8 w-8" />
              <div className="space-y-1">
                <p className="text-xs font-medium text-foreground">{file.name}</p>
                <p className="text-xs text-muted-foreground">
                  {file.reason || "Binary file cannot be displayed as text."}
                </p>
                {file.size !== undefined && (
                  <p className="text-2xs font-mono text-muted-foreground/80">{formatFileSize(file.size)}</p>
                )}
              </div>
              <div className="flex items-center gap-2 pt-1">
                {file.downloadUrl && (
                  <button
                    type="button"
                    onClick={handleDownload}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-background hover:bg-accent text-xs text-foreground transition-colors"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </button>
                )}
                {workspaceRoot && (
                  <button
                    type="button"
                    onClick={() =>
                      void openPathInEditor({
                        root: workspaceRoot,
                        path: file.relativePath,
                        editor: "explorer",
                        reveal: true,
                      })
                    }
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-background hover:bg-accent text-xs text-foreground transition-colors"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Reveal in Explorer
                  </button>
                )}
              </div>
            </div>
          ) : file.kind === "markdown" && isRendered ? (
            <MarkdownFileViewer
              relativePath={file.relativePath}
              content={file.content || ""}
              readOnly={isIndexedFile || Boolean(file.truncated)}
              onOpenFile={isIndexedFile ? undefined : onOpenFile}
              onUpdateContent={
                isIndexedFile
                  ? undefined
                  : async (nextContent) => {
                      handleEditChange(nextContent)
                    }
              }
            />
          ) : file.kind === "csv" && isRendered ? (
            <TableFileViewer
              name={file.name}
              content={file.content || ""}
              delimiter={file.ext === "tsv" ? "\t" : ","}
              truncated={file.truncated}
            />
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
