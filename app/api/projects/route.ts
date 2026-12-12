import { NextRequest, NextResponse } from "next/server"
import { createProject, listProjects } from "@/server/db"
import { getProjectGitInfo } from "@/server/workspace/git/git-client"
import { jsonError } from "@/server/http/route-helpers"
import { mapConcurrent } from "@/server/infrastructure/async-lock"
import { ensureOrCreateHostDirectory } from "@/server/workspace/access/workspace-guard"

export const runtime = "nodejs"

const GIT_INFO_CONCURRENCY = 4

export async function GET(req: NextRequest) {
  const projects = listProjects()
  if (req.nextUrl.searchParams.get("git") === "0") return NextResponse.json({ projects })
  const enriched = await mapConcurrent(projects, GIT_INFO_CONCURRENCY, async (project) => ({
    ...project,
    git: await getProjectGitInfo(project.rootPath),
  }))
  return NextResponse.json({ projects: enriched })
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const rawPath = typeof body.rootPath === "string" ? body.rootPath.trim() : ""
    if (!rawPath) return NextResponse.json({ error: "Project folder path is required" }, { status: 400 })

    let resolved: string
    try {
      resolved = await ensureOrCreateHostDirectory(rawPath, body.createIfMissing === true)
    } catch (err) {
      return jsonError(err, `Failed to access directory: ${rawPath}`, 400)
    }

    const project = createProject({
      rootPath: resolved,
      name: typeof body.name === "string" ? body.name : undefined,
    })
    return NextResponse.json({ ...project, git: await getProjectGitInfo(project.rootPath) })
  } catch (err) {
    return jsonError(err, "Failed to add project", 500)
  }
}
