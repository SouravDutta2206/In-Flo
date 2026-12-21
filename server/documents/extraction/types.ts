import type { DocumentOutlineEntry } from "@/shared/contracts/documents"

export type { DocumentOutlineEntry }

export interface ExtractedPage {
  page: number
  kind: "page" | "slide" | "sheet" | "section"
  markdown: string
}

export interface ExtractedDocument {
  pages: ExtractedPage[]
  outline: DocumentOutlineEntry[]
  extractor: string
  needsMarkdownSidecar: boolean
  warnings: string[]
}
