import path from "node:path"
import { v4 as uuidv4 } from "uuid"
import type { Project } from "@/shared/contracts/projects"
import { dynamicUpdate, stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { nowIso, toInt } from "@/server/db/core/serialization"

// ── Projects ─────────────────────────────────────────────────────────────────

type ProjectRow = {
  id: string
  name: string
  root_path: string
  pinned: number
  created_at: string
  updated_at: string
}

const mapProject = (r: ProjectRow): Project => ({
  id: r.id,
  name: r.name,
  rootPath: r.root_path,
  pinned: Boolean(r.pinned),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export function listProjects(): Project[] {
  return (
    stmt(
      getDb(),
      "SELECT * FROM projects ORDER BY pinned DESC, updated_at DESC"
    ).all() as unknown as ProjectRow[]
  ).map(mapProject)
}

export function getProject(projectId: string): Project | null {
  const row = stmt(getDb(), "SELECT * FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined
  return row ? mapProject(row) : null
}

export function getProjectByPath(rootPath: string): Project | null {
  const row = stmt(getDb(), "SELECT * FROM projects WHERE root_path = ?").get(path.resolve(rootPath)) as
    ProjectRow | undefined
  return row ? mapProject(row) : null
}

export function createProject(opts: { rootPath: string; name?: string }): Project {
  const resolved = path.resolve(opts.rootPath)
  const existing = getProjectByPath(resolved)
  if (existing) return existing
  const id = uuidv4()
  const now = nowIso()
  const name = opts.name?.trim() || path.basename(resolved) || resolved
  stmt(
    getDb(),
    "INSERT INTO projects (id, name, root_path, pinned, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)"
  ).run(id, name, resolved, now, now)
  return { id, name, rootPath: resolved, pinned: false, createdAt: now, updatedAt: now }
}

export function updateProject(
  projectId: string,
  updates: { name?: string; pinned?: boolean }
): Project | null {
  const row = dynamicUpdate<{ name?: string; pinned?: boolean }, ProjectRow>(
    getDb(),
    "projects",
    "id",
    projectId,
    { name: updates.name?.trim() || undefined, pinned: updates.pinned },
    { name: "name", pinned: ["pinned", toInt] },
    { touchUpdatedAt: true, returning: "*" }
  )
  return row ? mapProject(row) : null
}

export function deleteProject(projectId: string): boolean {
  return Number(stmt(getDb(), "DELETE FROM projects WHERE id = ?").run(projectId).changes) > 0
}
