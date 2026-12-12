export type WorkspaceSpace = "chat" | "code"

export interface ProjectGitInfo {
  branch: string | null
  dirty: boolean
  added: number
  removed: number
}

export interface Project {
  id: string
  name: string
  rootPath: string
  pinned: boolean
  createdAt: string
  updatedAt: string
  git?: ProjectGitInfo
}
