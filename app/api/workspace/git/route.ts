import { NextRequest, NextResponse } from "next/server"
import {
  getWorkspaceGitStatusLite,
  getWorkspaceGitSummary,
  listWorkspaceBranches,
  runGitCommand,
} from "@/server/workspace/git/git-client"
import { getRunManager } from "@/server/agent/runs/run-manager"
import { jsonError } from "@/server/http/route-helpers"
import {
  ensureValidWorkspaceAsync,
  resolveDefaultWorkspaceRoot,
} from "@/server/workspace/access/workspace-guard"

const MUTATING_ACTIONS = new Set([
  "stage-all",
  "stash",
  "stash-pop",
  "pull",
  "checkout",
  "create-branch",
  "commit",
  "commit-push",
])

async function resolveGitLockKey(root: string): Promise<string> {
  const top = await runGitCommand(root, ["rev-parse", "--show-toplevel"], 5_000)
  return top.ok && top.stdout.trim() ? top.stdout.trim() : root
}

export const runtime = "nodejs"

type ActionResult = { ok: true; message: string } | { ok: false; response: NextResponse }
const pushArgs = (cur: { upstream: string | null; branch: string | null }) =>
  cur.upstream ? ["push"] : ["push", "-u", "origin", cur.branch || "HEAD"]
const badRequest = (error: string) => ({
  ok: false as const,
  response: NextResponse.json({ error }, { status: 400 }),
})

async function runChecked(
  root: string,
  args: string[],
  fallbackError: string,
  formatMsg: string | ((stdout: string) => string),
  opts?: { timeout?: number; includeStdout?: boolean }
): Promise<ActionResult> {
  const res = await runGitCommand(root, args, opts?.timeout)
  if (!res.ok)
    return badRequest(
      opts?.includeStdout ? res.stderr || res.stdout || fallbackError : res.stderr || fallbackError
    )
  return { ok: true, message: typeof formatMsg === "function" ? formatMsg(res.stdout) : formatMsg }
}

const ACTIONS: Record<string, (root: string, body: Record<string, unknown>) => Promise<ActionResult>> = {
  "stage-all": (r) => runChecked(r, ["add", "-A"], "Failed to stage files", "Staged all changes"),
  stash: (r) =>
    runChecked(
      r,
      ["stash", "push", "-u", "-m", "In-Flo quick stash"],
      "Stash failed",
      (s) => s.trim() || "Stashed working tree"
    ),
  "stash-pop": (r) => runChecked(r, ["stash", "pop"], "Stash pop failed", "Restored latest stash"),
  fetch: (r) => runChecked(r, ["fetch", "--prune"], "Fetch failed", "Fetched remotes", { timeout: 25_000 }),
  pull: (r) =>
    runChecked(r, ["pull", "--ff-only"], "Pull failed", (s) => s.trim() || "Pulled latest changes", {
      timeout: 30_000,
      includeStdout: true,
    }),
  refresh: async () => ({ ok: true, message: "" }),
  push: async (r) => {
    const cur = await getWorkspaceGitStatusLite(r)
    return runChecked(r, pushArgs(cur), "Push failed", `Pushed ${cur.branch || "branch"}`, {
      timeout: 30_000,
      includeStdout: true,
    })
  },
  checkout: async (r, body) => {
    const branch = typeof body.branch === "string" ? body.branch.trim() : ""
    if (!branch || branch.startsWith("-")) return badRequest("Valid branch name is required")
    return runChecked(r, ["checkout", branch], "Failed to switch branch", `Switched to ${branch}`, {
      timeout: 15_000,
    })
  },
  "create-branch": async (r, body) => {
    const sanitized = (typeof body.branch === "string" ? body.branch.trim() : "")
      .replace(/\s+/g, "-")
      .replace(/[^a-zA-Z0-9._/-]/g, "")
    if (!sanitized || sanitized.startsWith("-")) return badRequest("Valid branch name is required")
    return runChecked(
      r,
      ["checkout", "-b", sanitized],
      "Failed to create branch",
      `Created & switched to ${sanitized}`,
      { timeout: 15_000 }
    )
  },
  commit: (r, b) => runCommit(r, b, false),
  "commit-push": (r, b) => runCommit(r, b, true),
}

async function runCommit(
  root: string,
  body: Record<string, unknown>,
  andPush: boolean
): Promise<ActionResult> {
  const msg = typeof body.message === "string" ? body.message.trim() : ""
  if (!msg) return badRequest("Commit message is required")
  const cur = await getWorkspaceGitStatusLite(root)
  if (cur.stagedCount === 0 && cur.dirty) await runGitCommand(root, ["add", "-A"])

  const committed = await runChecked(root, ["commit", "-m", msg], "Commit failed", "Committed changes", {
    timeout: 20_000,
    includeStdout: true,
  })
  if (!committed.ok || !andPush) return committed

  const pushRes = await runGitCommand(root, pushArgs(cur), 30_000)
  if (!pushRes.ok) {
    const summary = await getWorkspaceGitSummary(root)
    return {
      ok: false,
      response: NextResponse.json(
        { ...summary, error: `Committed, but push failed: ${pushRes.stderr || pushRes.stdout}` },
        { status: 400 }
      ),
    }
  }
  return { ok: true, message: "Committed & pushed" }
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  try {
    const root = await ensureValidWorkspaceAsync(resolveDefaultWorkspaceRoot(sp.get("root")))
    if (sp.get("branches") === "1") {
      const [summary, branches] = await Promise.all([
        getWorkspaceGitSummary(root),
        listWorkspaceBranches(root),
      ])
      return NextResponse.json({ ...summary, branches })
    }
    return NextResponse.json(await getWorkspaceGitSummary(root))
  } catch (err) {
    return jsonError(err, "Failed to inspect git status", 400)
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const root = await ensureValidWorkspaceAsync(
      resolveDefaultWorkspaceRoot(typeof body.root === "string" ? body.root : null)
    )
    const action = typeof body.action === "string" ? body.action : ""
    if (!Object.hasOwn(ACTIONS, action)) return badRequest(`Unknown git action: ${action}`).response

    const execute = () => ACTIONS[action](root, body)
    const res = MUTATING_ACTIONS.has(action)
      ? await getRunManager().withWorkspaceGitLock(await resolveGitLockKey(root), execute)
      : await execute()
    if (!res.ok) return res.response
    return NextResponse.json({ ...(await getWorkspaceGitSummary(root)), message: res.message })
  } catch (err) {
    return jsonError(err, "Git action failed", 400)
  }
}
