import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { runGitCommand } from "@/server/workspace/git/git-client"
import {
  ensureValidWorkspace,
  resolveWorkspacePath,
  toRelativePath,
} from "@/server/workspace/access/workspace-guard"
import { clampInt, defineTool, textResult, truncateOutput } from "@/server/tools/shared/helpers"

const GIT_READ_OPTS = { timeout: 5000, maxBuffer: 2 * 1024 * 1024 } as const

async function execGitRead(cwd: string, args: string[], emptyFallback: string, maxChars?: number) {
  const res = await runGitCommand(cwd, args, GIT_READ_OPTS)
  if (!res.ok)
    return textResult(`Git error: ${(res.stderr || res.stdout || "command failed").trim()}`, {}, true)
  const out = (res.stdout || res.stderr || "").trim()
  return textResult(
    (maxChars !== undefined ? truncateOutput(out, maxChars, "\n... [truncated]") : out) || emptyFallback
  )
}

export function createGitReadTools(workspaceRoot: string): AgentTool<any>[] {
  const root = ensureValidWorkspace(workspaceRoot)
  return [
    defineTool({
      name: "git_status",
      label: "Git Status",
      description: "Inspect the current Git branch and working-tree status (read-only).",
      parameters: Type.Object({}),
      execute: () => execGitRead(root, ["status", "-sb"], "Working tree clean."),
    }),
    defineTool({
      name: "git_diff",
      label: "Git Diff",
      description: "Inspect uncommitted Git diff for the workspace or a specific file (read-only).",
      parameters: Type.Object({
        path: Type.Optional(Type.String({ description: "Optional relative file path." })),
        staged: Type.Optional(Type.Boolean({ description: "If true, inspect staged diff (--cached)." })),
      }),
      execute: (_id, params) => {
        const args = ["diff", "--no-color", ...(params.staged ? ["--cached"] : [])]
        if (typeof params.path === "string" && params.path.trim()) {
          args.push("--", toRelativePath(root, resolveWorkspacePath(root, params.path.trim())))
        }
        return execGitRead(root, args, "No diff.", 16_000)
      },
    }),
    defineTool({
      name: "git_log",
      label: "Git Log",
      description: "Inspect recent Git commit history (read-only).",
      parameters: Type.Object({
        limit: Type.Optional(Type.Number({ description: "Number of commits (default 15)." })),
      }),
      execute: (_id, params) =>
        execGitRead(
          root,
          ["log", "--oneline", "-n", String(clampInt(params.limit, 15, 1, 50))],
          "No commits found."
        ),
    }),
  ]
}
