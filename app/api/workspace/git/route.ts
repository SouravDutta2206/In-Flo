import { NextRequest, NextResponse } from "next/server"
import { ensureValidWorkspace } from "@/server/tools/workspace-guard"
import {
  getWorkspaceGitSummary,
  listWorkspaceBranches,
  runGitCommand,
} from "@/server/git"

export const runtime = "nodejs"

export async function GET(req: NextRequest) {
  const rawRoot = req.nextUrl.searchParams.get("root") || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()
  const includeBranches = req.nextUrl.searchParams.get("branches") === "1"

  try {
    const root = ensureValidWorkspace(rawRoot)
    if (includeBranches) {
      const [summary, branches] = await Promise.all([
        getWorkspaceGitSummary(root),
        listWorkspaceBranches(root),
      ])
      return NextResponse.json({ ...summary, branches })
    }
    const summary = await getWorkspaceGitSummary(root)
    return NextResponse.json(summary)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to inspect git status" },
      { status: 400 }
    )
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const rawRoot = typeof body.root === "string" ? body.root : (process.env.INFLO_DEFAULT_WORKSPACE || process.cwd())
    const action = typeof body.action === "string" ? body.action : ""
    const root = ensureValidWorkspace(rawRoot)

    let output = ""

    if (action === "stage-all") {
      const res = await runGitCommand(root, ["add", "-A"])
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || "Failed to stage files" }, { status: 400 })
      }
      output = "Staged all changes"
    } else if (action === "commit" || action === "commit-push") {
      const msg = typeof body.message === "string" ? body.message.trim() : ""
      if (!msg) {
        return NextResponse.json({ error: "Commit message is required" }, { status: 400 })
      }
      const cur = await getWorkspaceGitSummary(root)
      if (cur.stagedCount === 0 && cur.dirty) {
        await runGitCommand(root, ["add", "-A"])
      }
      const commitRes = await runGitCommand(root, ["commit", "-m", msg], 20_000)
      if (!commitRes.ok) {
        return NextResponse.json(
          { error: commitRes.stderr || commitRes.stdout || "Commit failed" },
          { status: 400 }
        )
      }
      output = "Committed changes"

      if (action === "commit-push") {
        const pushArgs = cur.upstream
          ? ["push"]
          : ["push", "-u", "origin", cur.branch || "HEAD"]
        const pushRes = await runGitCommand(root, pushArgs, 30_000)
        if (!pushRes.ok) {
          const summary = await getWorkspaceGitSummary(root)
          return NextResponse.json(
            {
              ...summary,
              error: `Committed, but push failed: ${pushRes.stderr || pushRes.stdout}`,
            },
            { status: 400 }
          )
        }
        output = "Committed & pushed"
      }
    } else if (action === "push") {
      const cur = await getWorkspaceGitSummary(root)
      const pushArgs = cur.upstream
        ? ["push"]
        : ["push", "-u", "origin", cur.branch || "HEAD"]
      const res = await runGitCommand(root, pushArgs, 30_000)
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || res.stdout || "Push failed" }, { status: 400 })
      }
      output = `Pushed ${cur.branch || "branch"}`
    } else if (action === "pull") {
      const res = await runGitCommand(root, ["pull", "--ff-only"], 30_000)
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || res.stdout || "Pull failed" }, { status: 400 })
      }
      output = res.stdout.trim() || "Pulled latest changes"
    } else if (action === "fetch") {
      const res = await runGitCommand(root, ["fetch", "--prune"], 25_000)
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || "Fetch failed" }, { status: 400 })
      }
      output = "Fetched remotes"
    } else if (action === "stash") {
      const res = await runGitCommand(root, ["stash", "push", "-u", "-m", "In-Flo quick stash"])
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || "Stash failed" }, { status: 400 })
      }
      output = res.stdout.trim() || "Stashed working tree"
    } else if (action === "stash-pop") {
      const res = await runGitCommand(root, ["stash", "pop"])
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || "Stash pop failed" }, { status: 400 })
      }
      output = "Restored latest stash"
    } else if (action === "checkout") {
      const branch = typeof body.branch === "string" ? body.branch.trim() : ""
      if (!branch) {
        return NextResponse.json({ error: "Branch name is required" }, { status: 400 })
      }
      const res = await runGitCommand(root, ["checkout", branch], 15_000)
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || "Failed to switch branch" }, { status: 400 })
      }
      output = `Switched to ${branch}`
    } else if (action === "create-branch") {
      const rawName = typeof body.branch === "string" ? body.branch.trim() : ""
      const sanitized = rawName.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9._/-]/g, "")
      if (!sanitized) {
        return NextResponse.json({ error: "Valid branch name is required" }, { status: 400 })
      }
      const res = await runGitCommand(root, ["checkout", "-b", sanitized], 15_000)
      if (!res.ok) {
        return NextResponse.json({ error: res.stderr || "Failed to create branch" }, { status: 400 })
      }
      output = `Created & switched to ${sanitized}`
    } else if (action !== "refresh") {
      return NextResponse.json({ error: `Unknown git action: ${action}` }, { status: 400 })
    }

    const summary = await getWorkspaceGitSummary(root)
    return NextResponse.json({ ...summary, message: output })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Git action failed" },
      { status: 400 }
    )
  }
}
