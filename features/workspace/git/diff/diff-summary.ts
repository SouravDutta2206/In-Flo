import { type DiffTreeFile } from "@/features/workspace/git/diff/diff-file-tree"
export interface DiffFileSummary extends DiffTreeFile {
  added: number
  removed: number
  binary?: boolean
}

export interface DiffSummaryResponse {
  isGitRepo: boolean
  branch: string | null
  files: DiffFileSummary[]
  totalAdded: number
  totalRemoved: number
}
