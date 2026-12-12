import type { UploadedFileContext } from "@/shared/contracts/documents"

export interface QueuedTurn {
  id: string
  threadId: string
  content: string
  files: UploadedFileContext[]
  targetAgentId?: string | null
  targetProvider?: string | null
  targetModel?: string | null
  deepResearch?: boolean
  webSearch?: boolean
  configOverrides?: Record<string, string>
  position: number
  createdAt: string
}

export interface QueuedSteerMessage {
  id: string
  content: string
  createdAt: string
}
