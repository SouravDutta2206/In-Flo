export type AttachmentState = "staged" | "active" | "released"
export type AttachmentKind = "document" | "image"

export interface DocumentOutlineEntry {
  page: number
  title: string
  chars: number
}

export interface UploadedFileContext {
  id: string
  name: string
  tokens: number
  chunks: number
  status: "uploaded"
  warnings?: string[]
  kind?: AttachmentKind
  attachmentState?: AttachmentState
  storageExt?: string
  pageCount?: number
  outline?: DocumentOutlineEntry[]
  mimeType?: string
  sizeBytes?: number
  width?: number
  height?: number
}

export type AttachmentMetadata = UploadedFileContext

export interface DocumentBankFile {
  id: string
  name: string
  tokens: number
  chunks: number
  uploadedAt: string
}

export interface DocumentBank {
  id: string
  name: string
  files: DocumentBankFile[]
  createdAt: string
  updatedAt: string
}

export interface SelectedDocumentBank {
  id: string
  name: string
}
