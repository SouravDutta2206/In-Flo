"use client"

import { useMemo } from "react"
import { useChat } from "@/context/chat-context"
import type { Project, Thread } from "@/types/agent"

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
    (thread?.workspacePath && input.projects.find((p) => p.rootPath.toLowerCase() === thread.workspacePath!.toLowerCase())) ||
    (!thread?.workspacePath ? input.projects[0] : null) ||
    null

  const workspaceRoot = thread?.workspacePath || activeProject?.rootPath || input.defaultWorkspace || null
  const projectName =
    activeProject?.name || (workspaceRoot ? workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || workspaceRoot : "Workspace")

  return { activeProject, workspaceRoot, projectName, isEphemeral }
}

export function useActiveWorkspace(options?: { includeOutsideCodeSpace?: boolean }): ActiveWorkspaceState {
  const { activeSpace, currentThread, projects, settings } = useChat()
  const includeOutsideCodeSpace = options?.includeOutsideCodeSpace === true
  const hasThread = currentThread != null
  const projectId = currentThread?.projectId ?? null
  const workspacePath = currentThread?.workspacePath ?? null
  const ephemeral = currentThread?.ephemeral

  return useMemo(
    () =>
      resolveActiveWorkspace({
        activeSpace,
        currentThread: hasThread ? { projectId, workspacePath, ephemeral } : null,
        projects,
        defaultWorkspace: settings.defaultWorkspace,
        includeOutsideCodeSpace,
      }),
    [activeSpace, hasThread, projectId, workspacePath, ephemeral, projects, settings.defaultWorkspace, includeOutsideCodeSpace]
  )
}
