import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Type } from "typebox"
import type { AgentTool } from "@earendil-works/pi-agent-core"
import { ensureValidWorkspace } from "@/server/tools/workspace-guard"

const execFileAsync = promisify(execFile)

async function runGitRead(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    })
    return (stdout || stderr || "").trim()
  } catch (err) {
    const e = err as { stderr?: string; message?: string }
    return `Git error: ${e.stderr || e.message || "command failed"}`
  }
}

export function createGitReadTools(workspaceRoot: string): AgentTool<any>[] {
  const root = ensureValidWorkspace(workspaceRoot)

  const gitStatusTool: AgentTool<any> = {
    name: "git_status",
    label: "Git Status",
    description: "Inspect the current Git branch and working-tree status (read-only).",
    parameters: Type.Object({}),
    async execute() {
      const out = await runGitRead(root, ["status", "-sb"])
      return {
        content: [{ type: "text", text: out || "Working tree clean." }],
        details: {},
      }
    },
  }

  const gitDiffTool: AgentTool<any> = {
    name: "git_diff",
    label: "Git Diff",
    description: "Inspect uncommitted Git diff for the workspace or a specific file (read-only).",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Optional relative file path." })),
      staged: Type.Optional(Type.Boolean({ description: "If true, inspect staged diff (--cached)." })),
    }),
    async execute(_toolCallId, params) {
      const args = ["diff", "--no-color"]
      if (params.staged) args.push("--cached")
      if (typeof params.path === "string" && params.path.trim()) {
        args.push("--", params.path.trim())
      }
      const raw = await runGitRead(root, args)
      const clipped = raw.length > 16000 ? `${raw.slice(0, 16000)}\n... [truncated]` : raw
      return {
        content: [{ type: "text", text: clipped || "No diff." }],
        details: {},
      }
    },
  }

  const gitLogTool: AgentTool<any> = {
    name: "git_log",
    label: "Git Log",
    description: "Inspect recent Git commit history (read-only).",
    parameters: Type.Object({
      limit: Type.Optional(Type.Number({ description: "Number of commits (default 15)." })),
    }),
    async execute(_toolCallId, params) {
      const limit = typeof params.limit === "number" ? Math.min(Math.max(params.limit, 1), 50) : 15
      const out = await runGitRead(root, ["log", "--oneline", `-n`, String(limit)])
      return {
        content: [{ type: "text", text: out || "No commits found." }],
        details: {},
      }
    },
  }

  return [gitStatusTool, gitDiffTool, gitLogTool]
}