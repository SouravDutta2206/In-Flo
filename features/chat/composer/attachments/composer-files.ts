import type { UploadedFileContext } from "@/shared/contracts/documents"

export interface ComposerFiles {
  files: UploadedFileContext[]
  uploadingNames: string[]
}

export const EMPTY_FILES: ComposerFiles = { files: [], uploadingNames: [] }
