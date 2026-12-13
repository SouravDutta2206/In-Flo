"use client"

import { useMemo } from "react"
import { useChat } from "@/features/chat/use-chat"
import type { Project } from "@/shared/contracts/projects"
import type { Thread } from "@/shared/contracts/threads"

export interface ActiveWorkspaceState {
  activeProject: Project | null
  workspaceRoot: string | null
  projectName: string
  isEphemeral: boolean
}

export function resolveActiveWorkspace(input: {
  activeSpace: "chat" | "code"
  currentThread: Pick<Thread, "projectId" | "workspacePath" | "ephemeral"> | null | undefined
  projects: readonly Project[]
  defaultWorkspace?: string
  includeOutsideCodeSpace?: boolean
}): ActiveWorkspaceState {
  const isEphemeral = Boolean(input.currentThread?.ephemeral)
  if (isEphemeral || (input.includeOutsideCodeSpace !== true && input.activeSpace !== "code")) {
    return { activeProject: null, workspaceRoot: null, projectName: "Workspace", isEphemeral }
  }

  const thread = input.currentThread
  const activeProject =
    (thread?.projectId && input.projects.find((p) => p.id === thread.projectId)) ||
    (thread?.workspacePath &&
      input.projects.find((p) => p.rootPath.toLowerCase() === thread.workspacePath!.toLowerCase())) ||
    (!thread?.workspacePath ? input.projects[0] : null) ||
    null

  const workspaceRoot = thread?.workspacePath || activeProject?.rootPath || input.defaultWorkspace || null
  const projectName =
    activeProject?.name ||
    (workspaceRoot ? workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || workspaceRoot : "Workspace")

  return { activeProject, workspaceRoot, projectName, isEphemeral }
}

export function useActiveWorkspace(options?: { includeOutsideCodeSpace?: boolean }): ActiveWorkspaceState {
  const { activeSpace, hasThread, projectId, workspacePath, ephemeral, projects, defaultWorkspace } = useChat(
    (state) => ({
      activeSpace: state.activeSpace,
      hasThread: state.currentThread != null,
      projectId: state.currentThread?.projectId ?? null,
      workspacePath: state.currentThread?.workspacePath ?? null,
      ephemeral: state.currentThread?.ephemeral,
      projects: state.projects,
      defaultWorkspace: state.settings.defaultWorkspace,
    })
  )
  const includeOutsideCodeSpace = options?.includeOutsideCodeSpace === true
  return useMemo(
    () =>
      resolveActiveWorkspace({
        activeSpace,
        currentThread: hasThread ? { projectId, workspacePath, ephemeral } : null,
        projects,
        defaultWorkspace,
        includeOutsideCodeSpace,
      }),
    [
      activeSpace,
      hasThread,
      projectId,
      workspacePath,
      ephemeral,
      projects,
      defaultWorkspace,
      includeOutsideCodeSpace,
    ]
  )
}
