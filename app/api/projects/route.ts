import fs from "node:fs"
import { NextRequest, NextResponse } from "next/server"
import { createProject, listProjects } from "@/server/db"
import { getProjectGitInfo } from "@/server/git"
import { resolveHostDirectoryPath } from "@/server/tools/workspace-guard"

export const runtime = "nodejs"

export async function GET(req: NextRequest) {
  const includeGit = req.nextUrl.searchParams.get("git") !== "0"
  const projects = listProjects()

  if (!includeGit) {
    return NextResponse.json({ projects })
  }

  const enriched = await Promise.all(
    projects.map(async (project) => ({
      ...project,
      git: await getProjectGitInfo(project.rootPath),
    }))
  )

  return NextResponse.json({ projects: enriched })
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const rawPath = typeof body.rootPath === "string" ? body.rootPath.trim() : ""
    const createIfMissing = body.createIfMissing === true
    if (!rawPath) {
      return NextResponse.json({ error: "Project folder path is required" }, { status: 400 })
    }

    const resolved = resolveHostDirectoryPath(rawPath)
    if (!fs.existsSync(resolved)) {
      if (createIfMissing) {
        fs.mkdirSync(resolved, { recursive: true })
      } else {
        return NextResponse.json(
          { error: `Directory does not exist: ${resolved}` },
          { status: 400 }
        )
      }
    }
    if (!fs.statSync(resolved).isDirectory()) {
      return NextResponse.json(
        { error: `Path is not a directory: ${resolved}` },
        { status: 400 }
      )
    }

    const project = createProject({
      rootPath: resolved,
      name: typeof body.name === "string" ? body.name : undefined,
    })
    const git = await getProjectGitInfo(project.rootPath)
    return NextResponse.json({ ...project, git })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to add project" },
      { status: 500 }
    )
  }
}
