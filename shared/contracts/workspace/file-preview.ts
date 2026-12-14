export type BinaryPreviewKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "sqlite"
  | "font"
  | "binary"

export type TextPreviewKind =
  "code" | "markdown" | "csv" | "html" | "svg" | "log" | "ipynb" | "mermaid" | "drawio" | "diff"

export type FilePreviewKind = BinaryPreviewKind | TextPreviewKind

export type ToggleablePreviewMode =
  "markdown" | "table" | "html" | "svg" | "log" | "mermaid" | "drawio" | "diff"

export interface FilePreviewPayload {
  kind: FilePreviewKind
  name: string
  relativePath: string
  documentId?: string
  size?: number
  byteLength?: number
  mtimeMs?: number
  ext?: string
  mimeType?: string
  language?: string
  content?: string
  truncated?: boolean
  canLoadFull?: boolean
  rawUrl?: string
  downloadUrl?: string
  reason?: string
  notice?: string
}

export interface FileFormatDescriptor {
  kind: FilePreviewKind
  label: string
  category: "code" | "document" | "office" | "data" | "diagram" | "database" | "font" | "media" | "binary"
  isBinary: boolean
  editableSource: boolean
  toggleableMode: ToggleablePreviewMode | null
  defaultRendered: boolean
  renderLabel?: string
  sourceLabel?: string
}
