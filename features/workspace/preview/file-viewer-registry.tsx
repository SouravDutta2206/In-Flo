"use client"

import { Component, lazy, Suspense, type ReactNode } from "react"
import { Download, ExternalLink } from "lucide-react"
import type { FilePreviewPayload } from "@/shared/contracts/workspace/file-preview"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { formatFileSize } from "@/features/workspace/explorer/explorer-model"
import { openPathInEditor } from "@/features/workspace/external-editors/open-in-picker"
import { ViewerError, ViewerLoading, ViewerNotice } from "@/features/workspace/preview/viewer-chrome"
import { ImageFileViewer } from "@/features/workspace/preview/viewers/image-file-viewer"
import { MarkdownFileViewer } from "@/features/workspace/preview/viewers/markdown-file-viewer"
import { PdfFileViewer } from "@/features/workspace/preview/viewers/pdf-file-viewer"
import { TableFileViewer } from "@/features/workspace/preview/viewers/table-file-viewer"

const WordFileViewer = lazy(() => import("@/features/workspace/preview/viewers/office/word-file-viewer"))
const SpreadsheetFileViewer = lazy(
  () => import("@/features/workspace/preview/viewers/office/spreadsheet-file-viewer")
)
const PresentationFileViewer = lazy(
  () => import("@/features/workspace/preview/viewers/office/presentation-file-viewer")
)
const OpenDocumentFileViewer = lazy(
  () => import("@/features/workspace/preview/viewers/office/opendocument-file-viewer")
)
const LogFileViewer = lazy(() => import("@/features/workspace/preview/viewers/log-file-viewer"))
const NotebookFileViewer = lazy(() => import("@/features/workspace/preview/viewers/notebook-file-viewer"))
const MermaidDiagram = lazy(() => import("@/components/files/mermaid-diagram"))
const DrawioFileViewer = lazy(() => import("@/features/workspace/preview/viewers/drawio-file-viewer"))
const DiffFileViewer = lazy(() => import("@/features/workspace/preview/viewers/diff-file-viewer"))
const SqliteFileViewer = lazy(() => import("@/features/workspace/preview/viewers/sqlite-file-viewer"))
const FontFileViewer = lazy(() => import("@/features/workspace/preview/viewers/font-file-viewer"))

class ViewerErrorBoundary extends Component<
  {
    resetKey: string
    name: string
    downloadUrl?: string
    children: ReactNode
  },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return (
        <ViewerError
          message={this.state.error.message || "Unexpected error rendering file preview."}
          downloadUrl={this.props.downloadUrl}
          fileName={this.props.name}
          onRetry={() => this.setState({ error: null })}
        />
      )
    }
    return this.props.children
  }
}

export interface RenderedViewerContext {
  file: FilePreviewPayload
  cacheBustedRawUrl?: string
  workspaceRoot: string | null
  isIndexedFile: boolean
  isEditable: boolean
  isRendered: boolean
  revealPage?: number | null
  revealText?: string
  revealRequestId: number
  onOpenFile: (relativePath: string) => void
  onEditChange: (nextContent: string) => void
  onDownload: () => void
}

/**
 * Returns the specialized rendered viewer element for the given file,
 * or `null` when the panel should fall back to `CodeFileViewer` (raw/editable source).
 */
export function renderRegisteredFileViewer(ctx: RenderedViewerContext): ReactNode | null {
  const {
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
    onEditChange,
    onDownload,
  } = ctx

  const resetKey = `${file.relativePath}:${file.mtimeMs ?? 0}:${file.kind}:${isRendered ? "r" : "s"}`

  const wrapLazy = (node: ReactNode, label?: string) => (
    <ViewerErrorBoundary resetKey={resetKey} name={file.name} downloadUrl={file.downloadUrl}>
      <Suspense fallback={<ViewerLoading label={label} />}>{node}</Suspense>
    </ViewerErrorBoundary>
  )

  const mimeType = file.mimeType?.toLowerCase()
  if (
    (file.kind === "image" || (mimeType?.startsWith("image/") && !mimeType.startsWith("image/svg"))) &&
    cacheBustedRawUrl
  ) {
    return (
      <ImageFileViewer key={cacheBustedRawUrl} src={cacheBustedRawUrl} name={file.name} size={file.size} />
    )
  }

  if (file.kind === "svg" && isRendered && cacheBustedRawUrl) {
    return (
      <ImageFileViewer key={cacheBustedRawUrl} src={cacheBustedRawUrl} name={file.name} size={file.size} />
    )
  }

  if (file.kind === "video" && cacheBustedRawUrl) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/15 p-4">
        <video
          key={cacheBustedRawUrl}
          src={cacheBustedRawUrl}
          controls
          preload="metadata"
          className="max-h-full max-w-full rounded-md border border-border shadow-sm"
        />
      </div>
    )
  }

  if (file.kind === "audio" && cacheBustedRawUrl) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
        <div className="flex items-center gap-2.5 text-sm font-medium text-foreground">
          <FileEntryIcon pathValue={file.relativePath} kind="file" className="h-5 w-5" />
          <span>{file.name}</span>
          {file.size !== undefined && (
            <span className="font-mono text-xs text-muted-foreground">({formatFileSize(file.size)})</span>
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
    )
  }

  if (file.kind === "pdf" && cacheBustedRawUrl) {
    const pdfSource = file.documentId
      ? { documentId: file.documentId, relativePath: file.relativePath }
      : workspaceRoot
        ? { workspaceRoot, relativePath: file.relativePath }
        : null
    if (pdfSource) {
      return (
        <PdfFileViewer
          key={cacheBustedRawUrl}
          url={cacheBustedRawUrl}
          name={file.name}
          source={pdfSource}
          revealPage={revealPage}
          revealText={revealText}
          revealRequestId={revealRequestId}
        />
      )
    }
  }

  if (file.kind === "docx" && cacheBustedRawUrl) {
    return wrapLazy(
      <WordFileViewer
        key={cacheBustedRawUrl}
        src={cacheBustedRawUrl}
        name={file.name}
        size={file.size}
        downloadUrl={file.downloadUrl}
      />,
      "Loading Word document…"
    )
  }

  if (file.kind === "xlsx" && cacheBustedRawUrl) {
    return wrapLazy(
      <SpreadsheetFileViewer
        key={cacheBustedRawUrl}
        src={cacheBustedRawUrl}
        name={file.name}
        size={file.size}
        downloadUrl={file.downloadUrl}
      />,
      "Loading spreadsheet…"
    )
  }

  if (file.kind === "pptx" && cacheBustedRawUrl) {
    return wrapLazy(
      <PresentationFileViewer
        key={cacheBustedRawUrl}
        src={cacheBustedRawUrl}
        name={file.name}
        size={file.size}
        downloadUrl={file.downloadUrl}
      />,
      "Loading presentation…"
    )
  }

  if ((file.kind === "odt" || file.kind === "ods" || file.kind === "odp") && cacheBustedRawUrl) {
    return wrapLazy(
      <OpenDocumentFileViewer
        key={cacheBustedRawUrl}
        src={cacheBustedRawUrl}
        name={file.name}
        kind={file.kind}
        size={file.size}
        downloadUrl={file.downloadUrl}
      />,
      "Loading OpenDocument…"
    )
  }

  if (file.kind === "sqlite" && cacheBustedRawUrl) {
    return wrapLazy(
      <SqliteFileViewer
        key={cacheBustedRawUrl}
        src={cacheBustedRawUrl}
        name={file.name}
        size={file.size}
        downloadUrl={file.downloadUrl}
      />,
      "Opening SQLite database…"
    )
  }

  if (file.kind === "font" && cacheBustedRawUrl) {
    return wrapLazy(
      <FontFileViewer
        key={cacheBustedRawUrl}
        src={cacheBustedRawUrl}
        name={file.name}
        size={file.size}
        downloadUrl={file.downloadUrl}
      />,
      "Loading font preview…"
    )
  }

  if (file.kind === "binary") {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <FileEntryIcon pathValue={file.relativePath} kind="file" className="h-8 w-8" />
        <div className="space-y-1">
          <p className="text-xs font-medium text-foreground">{file.name}</p>
          <p className="text-xs text-muted-foreground">
            {file.reason || "Binary file cannot be displayed as text."}
          </p>
          {file.size !== undefined && (
            <p className="font-mono text-2xs text-muted-foreground/80">{formatFileSize(file.size)}</p>
          )}
        </div>
        <div className="flex items-center gap-2 pt-1">
          {file.downloadUrl && (
            <button
              type="button"
              onClick={onDownload}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent"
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
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Reveal in Explorer
            </button>
          )}
        </div>
      </div>
    )
  }

  if (file.kind === "ipynb") {
    return wrapLazy(
      <NotebookFileViewer
        key={file.relativePath}
        name={file.name}
        content={file.content || ""}
        size={file.size}
        truncated={file.truncated}
      />,
      "Loading notebook…"
    )
  }

  if (!isRendered) return null

  if (file.kind === "html") {
    return (
      <iframe
        title={file.name}
        sandbox="allow-scripts"
        srcDoc={file.content || ""}
        className="h-full w-full border-0 bg-white"
      />
    )
  }

  if (file.kind === "markdown") {
    return (
      <MarkdownFileViewer
        relativePath={file.relativePath}
        content={file.content || ""}
        readOnly={!isEditable}
        onOpenFile={isIndexedFile ? undefined : onOpenFile}
        onUpdateContent={
          isEditable
            ? async (nextContent) => {
                onEditChange(nextContent)
              }
            : undefined
        }
      />
    )
  }

  if (file.kind === "csv") {
    return (
      <TableFileViewer
        key={file.relativePath}
        name={file.name}
        content={file.content || ""}
        delimiter={file.ext === "tsv" ? "\t" : ","}
        truncated={file.truncated}
        editable={isEditable}
        onUpdateContent={isEditable ? onEditChange : undefined}
      />
    )
  }

  if (file.kind === "log") {
    return wrapLazy(
      <LogFileViewer name={file.name} content={file.content || ""} truncated={file.truncated} />,
      "Loading log viewer…"
    )
  }

  if (file.kind === "mermaid") {
    const content = file.content || ""
    if (
      /%%\s*\{|^\s*---|<\/?[A-Za-z]|<[!?]|@\s*\{|\b(?:img|image)\s*:|url\s*\(|@import|(?:https?|data|blob|file):/im.test(
        content
      )
    ) {
      return (
        <ViewerNotice>
          This diagram uses external resources, markup or custom configuration. Switch to source to inspect
          it.
        </ViewerNotice>
      )
    }
    return wrapLazy(
      <div className="flex h-full min-h-0 flex-1 flex-col">
        {file.truncated && <ViewerNotice>This preview contains only part of the file.</ViewerNotice>}
        <MermaidDiagram code={content} title={file.name} />
      </div>,
      "Rendering Mermaid diagram…"
    )
  }

  if (file.kind === "drawio") {
    return wrapLazy(
      <DrawioFileViewer name={file.name} content={file.content || ""} truncated={file.truncated} />,
      "Rendering Draw.io diagram…"
    )
  }

  if (file.kind === "diff") {
    return wrapLazy(
      <DiffFileViewer name={file.name} content={file.content || ""} truncated={file.truncated} />,
      "Parsing diff…"
    )
  }

  return null
}
