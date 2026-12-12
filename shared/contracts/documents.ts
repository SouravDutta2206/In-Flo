export interface UploadedFileContext {
  id: string
  name: string
  tokens: number
  chunks: number
  status: "uploaded"
}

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
