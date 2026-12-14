import type {
  BinaryPreviewKind,
  FileFormatDescriptor,
  FilePreviewKind,
  TextPreviewKind,
  ToggleablePreviewMode,
} from "@/shared/contracts/workspace/file-preview"

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  bmp: "image/bmp",
  avif: "image/avif",
}

export const VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  ogv: "video/ogg",
}

export const AUDIO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
}

export const OFFICE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
}

export const FONT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
}

export const SQLITE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  db: "application/vnd.sqlite3",
  sqlite: "application/vnd.sqlite3",
  sqlite3: "application/vnd.sqlite3",
}

export const RAW_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ...IMAGE_MIME_BY_EXT,
  ...VIDEO_MIME_BY_EXT,
  ...AUDIO_MIME_BY_EXT,
  ...OFFICE_MIME_BY_EXT,
  ...FONT_MIME_BY_EXT,
  ...SQLITE_MIME_BY_EXT,
  svg: "image/svg+xml",
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  ipynb: "application/x-ipynb+json; charset=utf-8",
  yaml: "application/yaml; charset=utf-8",
  yml: "application/yaml; charset=utf-8",
  toml: "application/toml; charset=utf-8",
  mmd: "text/vnd.mermaid; charset=utf-8",
  mermaid: "text/vnd.mermaid; charset=utf-8",
  drawio: "application/xml; charset=utf-8",
  diff: "text/x-diff; charset=utf-8",
  patch: "text/x-diff; charset=utf-8",
  log: "text/plain; charset=utf-8",
  ini: "text/plain; charset=utf-8",
}

const FORMAT_DESCRIPTORS: Readonly<Record<FilePreviewKind, FileFormatDescriptor>> = {
  code: {
    kind: "code",
    label: "Code",
    category: "code",
    isBinary: false,
    editableSource: true,
    toggleableMode: null,
    defaultRendered: false,
  },
  markdown: {
    kind: "markdown",
    label: "Markdown",
    category: "document",
    isBinary: false,
    editableSource: true,
    toggleableMode: "markdown",
    defaultRendered: false,
    renderLabel: "Show rendered markdown",
    sourceLabel: "Show markdown source",
  },
  csv: {
    kind: "csv",
    label: "Table",
    category: "data",
    isBinary: false,
    editableSource: true,
    toggleableMode: "table",
    defaultRendered: true,
    renderLabel: "Show table",
    sourceLabel: "Show raw source",
  },
  html: {
    kind: "html",
    label: "HTML",
    category: "document",
    isBinary: false,
    editableSource: true,
    toggleableMode: "html",
    defaultRendered: true,
    renderLabel: "Show rendered page",
    sourceLabel: "Show HTML source",
  },
  svg: {
    kind: "svg",
    label: "SVG",
    category: "media",
    isBinary: false,
    editableSource: true,
    toggleableMode: "svg",
    defaultRendered: true,
    renderLabel: "Show rendered SVG",
    sourceLabel: "Show SVG source",
  },
  log: {
    kind: "log",
    label: "Log",
    category: "data",
    isBinary: false,
    editableSource: true,
    toggleableMode: "log",
    defaultRendered: true,
    renderLabel: "Show log viewer",
    sourceLabel: "Show raw log",
  },
  ipynb: {
    kind: "ipynb",
    label: "Jupyter Notebook",
    category: "document",
    isBinary: false,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  mermaid: {
    kind: "mermaid",
    label: "Mermaid Diagram",
    category: "diagram",
    isBinary: false,
    editableSource: true,
    toggleableMode: "mermaid",
    defaultRendered: true,
    renderLabel: "Show rendered diagram",
    sourceLabel: "Show Mermaid source",
  },
  drawio: {
    kind: "drawio",
    label: "Draw.io Diagram",
    category: "diagram",
    isBinary: false,
    editableSource: true,
    toggleableMode: "drawio",
    defaultRendered: true,
    renderLabel: "Show rendered diagram",
    sourceLabel: "Show Draw.io XML",
  },
  diff: {
    kind: "diff",
    label: "Diff / Patch",
    category: "code",
    isBinary: false,
    editableSource: true,
    toggleableMode: "diff",
    defaultRendered: true,
    renderLabel: "Show rendered diff",
    sourceLabel: "Show raw patch",
  },
  image: {
    kind: "image",
    label: "Image",
    category: "media",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  video: {
    kind: "video",
    label: "Video",
    category: "media",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  audio: {
    kind: "audio",
    label: "Audio",
    category: "media",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  pdf: {
    kind: "pdf",
    label: "PDF",
    category: "document",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  docx: {
    kind: "docx",
    label: "Word Document",
    category: "office",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  xlsx: {
    kind: "xlsx",
    label: "Excel Spreadsheet",
    category: "office",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  pptx: {
    kind: "pptx",
    label: "PowerPoint Presentation",
    category: "office",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  odt: {
    kind: "odt",
    label: "OpenDocument Text",
    category: "office",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  ods: {
    kind: "ods",
    label: "OpenDocument Spreadsheet",
    category: "office",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  odp: {
    kind: "odp",
    label: "OpenDocument Presentation",
    category: "office",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  sqlite: {
    kind: "sqlite",
    label: "SQLite Database",
    category: "database",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  font: {
    kind: "font",
    label: "Font",
    category: "font",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: true,
  },
  binary: {
    kind: "binary",
    label: "Binary File",
    category: "binary",
    isBinary: true,
    editableSource: false,
    toggleableMode: null,
    defaultRendered: false,
  },
}

export function extractNormalizedExt(nameOrPath: string, explicitExt?: string): string {
  if (explicitExt !== undefined) return explicitExt.toLowerCase().replace(/^\./, "")
  const base = nameOrPath.split(/[\\/]/).at(-1)?.toLowerCase() ?? ""
  const dot = base.lastIndexOf(".")
  return dot > 0 ? base.slice(dot + 1) : ""
}

export function detectBinaryPreviewMeta(
  nameOrPath: string,
  explicitExt?: string
): { kind: Exclude<BinaryPreviewKind, "binary">; mimeType: string } | null {
  const ext = extractNormalizedExt(nameOrPath, explicitExt)
  if (IMAGE_MIME_BY_EXT[ext]) return { kind: "image", mimeType: IMAGE_MIME_BY_EXT[ext]! }
  if (VIDEO_MIME_BY_EXT[ext]) return { kind: "video", mimeType: VIDEO_MIME_BY_EXT[ext]! }
  if (AUDIO_MIME_BY_EXT[ext]) return { kind: "audio", mimeType: AUDIO_MIME_BY_EXT[ext]! }
  if (ext === "pdf") return { kind: "pdf", mimeType: "application/pdf" }
  if (ext === "docx") return { kind: "docx", mimeType: OFFICE_MIME_BY_EXT.docx! }
  if (ext === "xlsx") return { kind: "xlsx", mimeType: OFFICE_MIME_BY_EXT.xlsx! }
  if (ext === "pptx") return { kind: "pptx", mimeType: OFFICE_MIME_BY_EXT.pptx! }
  if (ext === "odt") return { kind: "odt", mimeType: OFFICE_MIME_BY_EXT.odt! }
  if (ext === "ods") return { kind: "ods", mimeType: OFFICE_MIME_BY_EXT.ods! }
  if (ext === "odp") return { kind: "odp", mimeType: OFFICE_MIME_BY_EXT.odp! }
  if (SQLITE_MIME_BY_EXT[ext]) return { kind: "sqlite", mimeType: SQLITE_MIME_BY_EXT[ext]! }
  if (FONT_MIME_BY_EXT[ext]) return { kind: "font", mimeType: FONT_MIME_BY_EXT[ext]! }
  return null
}

export function detectTextPreviewKind(nameOrPath: string, explicitExt?: string): TextPreviewKind {
  const base = nameOrPath.split(/[\\/]/).at(-1)?.toLowerCase() ?? ""
  if (base.endsWith(".drawio.xml") || base.endsWith(".drawio")) return "drawio"

  const ext = extractNormalizedExt(nameOrPath, explicitExt)
  if (ext === "md" || ext === "mdx" || ext === "markdown" || ext === "mdown" || ext === "mkd")
    return "markdown"
  if (ext === "csv" || ext === "tsv") return "csv"
  if (ext === "html" || ext === "htm") return "html"
  if (ext === "svg") return "svg"
  if (ext === "log") return "log"
  if (ext === "ipynb") return "ipynb"
  if (ext === "mmd" || ext === "mermaid") return "mermaid"
  if (ext === "diff" || ext === "patch") return "diff"
  return "code"
}

export function detectFilePreviewKind(nameOrPath: string, explicitExt?: string): FilePreviewKind {
  const binary = detectBinaryPreviewMeta(nameOrPath, explicitExt)
  if (binary) return binary.kind
  return detectTextPreviewKind(nameOrPath, explicitExt)
}

export function getRawMimeType(nameOrPath: string, explicitExt?: string): string {
  const base = nameOrPath.split(/[\\/]/).at(-1)?.toLowerCase() ?? ""
  if (base.endsWith(".drawio.xml")) return "application/xml; charset=utf-8"
  const ext = extractNormalizedExt(nameOrPath, explicitExt)
  return RAW_MIME_BY_EXT[ext] || "application/octet-stream"
}

export function getFileFormatDescriptor(kind: FilePreviewKind): FileFormatDescriptor {
  return FORMAT_DESCRIPTORS[kind]
}

export function isBinaryPreviewKind(kind: FilePreviewKind): kind is BinaryPreviewKind {
  return FORMAT_DESCRIPTORS[kind].isBinary
}

export function isEditablePreviewKind(kind: FilePreviewKind): boolean {
  return FORMAT_DESCRIPTORS[kind].editableSource
}

export function getToggleablePreviewMode(kind: FilePreviewKind): ToggleablePreviewMode | null {
  return FORMAT_DESCRIPTORS[kind].toggleableMode
}

export function getDefaultRenderedPreference(mode: ToggleablePreviewMode): boolean {
  return FORMAT_DESCRIPTORS[mode === "table" ? "csv" : mode].defaultRendered
}

export const RENDER_PREF_STORAGE_KEYS: Readonly<Record<ToggleablePreviewMode, string>> = {
  markdown: "inflo:render-markdown",
  table: "inflo:render-table",
  html: "inflo:render-html",
  svg: "inflo:render-svg",
  log: "inflo:render-log",
  mermaid: "inflo:render-mermaid",
  drawio: "inflo:render-drawio",
  diff: "inflo:render-diff",
}
