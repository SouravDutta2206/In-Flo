import fs from "node:fs"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"
import { IGNORED_DIRS } from "@/server/tools/workspace-guard"

export const runtime = "nodejs"

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const rawPath = searchParams.get("path") || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()
  const resolved = path.resolve(rawPath)

  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 })
    }

    const parent = path.dirname(resolved)
    const entries = fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !IGNORED_DIRS.has(e.name))
      .map((e) => ({
        name: e.name,
        path: path.join(resolved, e.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 100)

    return NextResponse.json({
      current: resolved,
      parent: parent !== resolved ? parent : null,
      directories: entries,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to inspect directory" },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const rawPath = typeof body.path === "string" ? body.path.trim() : ""
  if (!rawPath) {
    return NextResponse.json({ error: "Workspace path is required" }, { status: 400 })
  }
  const resolved = path.resolve(rawPath)
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return NextResponse.json(
      { error: `Directory does not exist: ${resolved}` },
      { status: 400 }
    )
  }
  return NextResponse.json({ path: resolved, valid: true })
}
