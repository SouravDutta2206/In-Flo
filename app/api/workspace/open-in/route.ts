import { NextRequest, NextResponse } from "next/server"
import { jsonError } from "@/server/http/route-helpers"
import { discoverEditors } from "@/server/workspace/editors/editor-discovery"
import { EditorError, openTarget } from "@/server/workspace/editors/open-target"
export const runtime = "nodejs"
export async function GET(req: NextRequest) {
  return NextResponse.json({
    editors: (await discoverEditors(req.nextUrl.searchParams.get("refresh") === "1")).editors,
  })
}

export async function POST(req: NextRequest) {
  try {
    const body: unknown = await req.json().catch(() => null)
    if (!body || typeof body !== "object" || Array.isArray(body))
      return NextResponse.json({ error: "Expected an editor request" }, { status: 400 })
    const request = body as Record<string, unknown>
    const scratch = request.scratch === true
    const rawRoot = typeof request.root === "string" ? request.root : ""
    const relPath = typeof request.path === "string" ? request.path.trim() : ""
    const editorId = typeof request.editor === "string" ? request.editor : "explorer"
    const reveal = request.reveal === true
    const line =
      typeof request.line === "number" && Number.isFinite(request.line) && request.line > 0
        ? Math.trunc(request.line)
        : null
    return NextResponse.json(await openTarget({ scratch, rawRoot, relPath, editorId, reveal, line }))
  } catch (err) {
    if (err instanceof EditorError) return NextResponse.json({ error: err.message }, { status: err.status })
    return jsonError(err, "Failed to open in editor", 500)
  }
}
