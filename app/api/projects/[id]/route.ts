import { NextRequest, NextResponse } from "next/server"
import { deleteProject, updateProject } from "@/server/db"

export const runtime = "nodejs"

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params
  const body = await req.json().catch(() => ({}))
  const updated = updateProject(id, {
    name: typeof body.name === "string" ? body.name : undefined,
    pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
  })
  if (!updated) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 })
  }
  return NextResponse.json(updated)
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params
  const ok = deleteProject(id)
  if (!ok) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 })
  }
  return NextResponse.json({ status: "deleted" })
}
