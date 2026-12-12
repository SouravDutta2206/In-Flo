import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { toast } from "sonner"
import type { Project } from "@/shared/contracts/projects"

type ProjectActionsOptions = Pick<ChatState, "projects" | "setProjects">

export function useProjectActions({ projects, setProjects }: ProjectActionsOptions) {
  const addProject = useCallback(
    async (
      rootPath: string,
      name?: string,
      options?: { createIfMissing?: boolean }
    ): Promise<Project | null> => {
      try {
        const res = await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rootPath,
            name,
            ...(options?.createIfMissing ? { createIfMissing: true } : {}),
          }),
        })
        if (!res.ok) {
          const err = await res.json().catch(() => ({}))
          toast.error(err.error || "Failed to add project folder")
          return null
        }
        const created = (await res.json()) as Project
        setProjects((prev) => {
          const filtered = prev.filter((p) => p.id !== created.id)
          return [created, ...filtered]
        })
        toast.success(`Added project "${created.name}"`)
        return created
      } catch (err) {
        console.error("Failed to add project:", err)
        return null
      }
    },
    [setProjects]
  )

  const deleteProjectById = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/projects/${id}`, { method: "DELETE" })
        if (!res.ok) return
        setProjects((prev) => prev.filter((p) => p.id !== id))
      } catch (err) {
        console.error("Failed to delete project:", err)
      }
    },
    [setProjects]
  )

  const togglePinProject = useCallback(
    async (id: string) => {
      const target = projects.find((p) => p.id === id)
      if (!target) return
      const nextPinned = !target.pinned
      try {
        const response = await fetch(`/api/projects/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pinned: nextPinned }),
        })
        if (!response.ok) throw new Error("Pin failed")
        setProjects((prev) =>
          prev
            .map((p) => (p.id === id ? { ...p, pinned: nextPinned } : p))
            .sort((a, b) => Number(b.pinned) - Number(a.pinned))
        )
      } catch {
        toast.error("Could not update project pin")
      }
    },
    [projects, setProjects]
  )
  return { addProject, deleteProjectById, togglePinProject }
}
