import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { Project } from "@/shared/contracts/projects"

type LoadProjectsOptions = Pick<ChatState, "setProjects" | "setProjectsLoaded">

export function useLoadProjects({ setProjects, setProjectsLoaded }: LoadProjectsOptions) {
  const loadProjects = useCallback(async () => {
    try {
      const res = await fetch("/api/projects")
      if (!res.ok) return
      const data = (await res.json()) as { projects: Project[] }
      setProjects(data.projects || [])
    } catch (err) {
      console.error("Failed to load projects:", err)
    } finally {
      setProjectsLoaded(true)
    }
  }, [setProjects, setProjectsLoaded])
  return { loadProjects }
}
