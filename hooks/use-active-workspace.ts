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
  const allowed =
    !isEphemeral && (input.includeOutsideCodeSpace === true || input.activeSpace === "code")

  if (!allowed) {
    return {
      activeProject: null,
      workspaceRoot: null,
      projectName: "Workspace",
      isEphemeral,
    }
  }

  let activeProject: Project | null = null
  if (input.currentThread?.projectId) {
    activeProject = input.projects.find((p) => p.id === input.currentThread?.projectId) ?? null
  }
  if (!activeProject && input.currentThread?.workspacePath) {
    const lower = input.currentThread.workspacePath.toLowerCase()
    activeProject = input.projects.find((p) => p.rootPath.toLowerCase() === lower) ?? null
  }
  if (!activeProject && !input.currentThread?.workspacePath) {
    activeProject = input.projects[0] ?? null
  }

  const workspaceRoot =
    input.currentThread?.workspacePath ||
    activeProject?.rootPath ||
    input.defaultWorkspace ||
    null

  const projectName =
    activeProject?.name ||
    (workspaceRoot
      ? workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || workspaceRoot
      : "Workspace")

  return {
    activeProject,
    workspaceRoot,
    projectName,
    isEphemeral,
  }
}

export function useActiveWorkspace(options?: {
  includeOutsideCodeSpace?: boolean
}): ActiveWorkspaceState {
  const { activeSpace, currentThread, projects, settings } = useChat()
  const includeOutsideCodeSpace = options?.includeOutsideCodeSpace === true

  return useMemo(
    () =>
      resolveActiveWorkspace({
        activeSpace,
        currentThread,
        projects,
        defaultWorkspace: settings.defaultWorkspace,
        includeOutsideCodeSpace,
      }),
    [
      activeSpace,
      currentThread,
      projects,
      settings.defaultWorkspace,
      includeOutsideCodeSpace,
    ]
  )
}
