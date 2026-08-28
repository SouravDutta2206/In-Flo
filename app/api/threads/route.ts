import { NextRequest, NextResponse } from "next/server"
import { createThread, listThreads, updateThread } from "@/server/db"
import { runGitCommand } from "@/server/git"
import type { WorkspaceSpace } from "@/types/agent"

export const runtime = "nodejs"

export async function GET(req: NextRequest) {
  const spaceParam = req.nextUrl.searchParams.get("space")
  const space: WorkspaceSpace | undefined =
    spaceParam === "chat" || spaceParam === "code" ? spaceParam : undefined
  const includeArchived = req.nextUrl.searchParams.get("archived") === "1"
  return NextResponse.json({ threads: listThreads({ space, includeArchived }) })
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const space: WorkspaceSpace = body.space === "code" ? "code" : "chat"
    const thread = createThread({
      title: typeof body.title === "string" ? body.title : undefined,
      space,
      projectId: typeof body.projectId === "string" ? body.projectId : null,
      workspacePath: typeof body.workspacePath === "string" ? body.workspacePath : undefined,
      selectedBankIds: Array.isArray(body.selectedBankIds)
        ? body.selectedBankIds.map(String)
        : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
      provider: typeof body.provider === "string" ? body.provider : undefined,
    })

    if (space === "code" && thread.workspacePath) {
      const branchRes = await runGitCommand(
        thread.workspacePath,
        ["rev-parse", "--abbrev-ref", "HEAD"],
        2500
      )
      const branchName = branchRes.ok ? branchRes.stdout.trim() : ""
      if (branchName) {
        const updated = updateThread(thread.id, { lastEditedBranch: branchName })
        if (updated) return NextResponse.json(updated)
      }
    }

    return NextResponse.json(thread)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create thread" },
      { status: 500 }
    )
  }
}
