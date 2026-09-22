import fs from "node:fs/promises"
import fsSync from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import fg from "fast-glob"
import { createTwoFilesPatch } from "diff"
import { Type } from "typebox"
import type { AgentTool } from "@earendil-works/pi-agent-core"
import { killChildProcessTree } from "@/server/agent/acp/process-utils"
import {
  IGNORED_DIRS,
  ensureValidWorkspace,
  resolveWorkspacePath,
  toRelativePath,
} from "@/server/tools/workspace-guard"

const MAX_OUTPUT_CHARS = 24_000

function truncateOutput(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n\n...[truncated ${text.length - limit} chars]`
}

/** Generate a unified diff preview for write_file or edit_file before approval. */
export async function computeCodingDiffPreview(
  workspaceRoot: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<string | undefined> {
  try {
    const root = ensureValidWorkspace(workspaceRoot)
    const filePath = typeof args.path === "string" ? args.path : ""
    if (!filePath) return undefined
    const abs = resolveWorkspacePath(root, filePath)
    const rel = toRelativePath(root, abs)

    if (toolName === "write_file") {
      const nextContent = String(args.content ?? "")
      let prevContent = ""
      try {
        prevContent = await fs.readFile(abs, "utf-8")
      } catch {
        prevContent = ""
      }
      return createTwoFilesPatch(rel, rel, prevContent, nextContent, "before", "after", {
        context: 3,
      })
    }

    if (toolName === "edit_file") {
      const oldText = String(args.old_text ?? "")
      const newText = String(args.new_text ?? "")
      const prevContent = await fs.readFile(abs, "utf-8")
      if (!prevContent.includes(oldText)) return undefined
      const nextContent = prevContent.replace(oldText, newText)
      return createTwoFilesPatch(rel, rel, prevContent, nextContent, "before", "after", {
        context: 3,
      })
    }
  } catch {
    return undefined
  }
  return undefined
}

export function createCodingTools(workspaceRoot: string): AgentTool<any>[] {
  const root = ensureValidWorkspace(workspaceRoot)

  const listDirTool: AgentTool<any> = {
    name: "list_dir",
    label: "List Directory",
    description:
      "List files and subdirectories in a workspace directory (ignores node_modules, .git, .next, etc.).",
    parameters: Type.Object({
      path: Type.Optional(
        Type.String({ description: "Relative path inside the workspace (defaults to '.')." })
      ),
      depth: Type.Optional(
        Type.Number({ description: "Max recursion depth (1-3, default 1)." })
      ),
    }),
    async execute(_toolCallId, params) {
      const target = resolveWorkspacePath(root, params.path || ".")
      const maxDepth = Math.min(Math.max(Number(params.depth || 1), 1), 3)
      const lines: string[] = []

      const walk = async (dir: string, currentDepth: number, indent: string) => {
        const entries = await fs.readdir(dir, { withFileTypes: true })
        entries.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        for (const entry of entries) {
          if (IGNORED_DIRS.has(entry.name)) continue
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            lines.push(`${indent}${entry.name}/`)
            if (currentDepth < maxDepth && lines.length < 300) {
              await walk(full, currentDepth + 1, `${indent}  `)
            }
          } else {
            let sizeStr = ""
            try {
              const stat = await fs.stat(full)
              sizeStr =
                stat.size >= 1024 ? ` (${(stat.size / 1024).toFixed(1)} KB)` : ` (${stat.size} B)`
            } catch {
              // ignore
            }
            lines.push(`${indent}${entry.name}${sizeStr}`)
          }
          if (lines.length >= 300) {
            lines.push(`${indent}...[listing capped at 300 entries]`)
            break
          }
        }
      }

      await walk(target, 1, "")
      const text = lines.length > 0 ? lines.join("\n") : "(empty directory)"
      return {
        content: [{ type: "text", text }],
        details: { path: toRelativePath(root, target), count: lines.length },
      }
    },
  }

  const globFilesTool: AgentTool<any> = {
    name: "glob_files",
    label: "Find Files",
    description:
      "Find files matching a glob pattern inside the workspace (e.g., '**/*.ts', 'src/**/*.tsx').",
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob pattern relative to workspace root." }),
      limit: Type.Optional(Type.Number({ description: "Max files to return (default 100)." })),
    }),
    async execute(_toolCallId, params) {
      const limit = Math.min(Math.max(Number(params.limit || 100), 1), 300)
      const matches = await fg(params.pattern, {
        cwd: root,
        ignore: Array.from(IGNORED_DIRS).map((d) => `**/${d}/**`),
        dot: false,
        onlyFiles: true,
      })
      const sliced = matches.slice(0, limit)
      const text =
        sliced.length > 0
          ? sliced.join("\n") +
            (matches.length > limit ? `\n...(${matches.length - limit} more matches)` : "")
          : "No files matched that pattern."
      return {
        content: [{ type: "text", text }],
        details: { total: matches.length, shown: sliced.length },
      }
    },
  }

  const readFileTool: AgentTool<any> = {
    name: "read_file",
    label: "Read File",
    description:
      "Read a text file from the workspace with line numbers. Supports optional start_line and end_line (1-indexed).",
    parameters: Type.Object({
      path: Type.String({ description: "Path to the file relative to the workspace root." }),
      start_line: Type.Optional(Type.Number({ description: "First line to read (1-indexed)." })),
      end_line: Type.Optional(Type.Number({ description: "Last line to read (inclusive)." })),
    }),
    async execute(_toolCallId, params) {
      const abs = resolveWorkspacePath(root, params.path)
      const stat = await fs.stat(abs)
      if (stat.isDirectory()) {
        throw new Error(`"${params.path}" is a directory. Use list_dir instead.`)
      }
      if (stat.size > 2 * 1024 * 1024) {
        throw new Error(`File "${params.path}" is larger than 2MB; use grep_search instead.`)
      }
      const raw = await fs.readFile(abs, "utf-8")
      const allLines = raw.split(/\r?\n/)
      const start = Math.max(1, Number(params.start_line || 1))
      const end = Math.min(allLines.length, Number(params.end_line || start + 399))
      const slice = allLines.slice(start - 1, end)
      const numbered = slice.map((line, i) => `${start + i}: ${line}`).join("\n")
      const header = `File: ${toRelativePath(root, abs)} (lines ${start}-${end} of ${allLines.length})\n`
      return {
        content: [{ type: "text", text: truncateOutput(header + numbered) }],
        details: { path: toRelativePath(root, abs), totalLines: allLines.length, start, end },
      }
    },
  }

  const grepSearchTool: AgentTool<any> = {
    name: "grep_search",
    label: "Search Code",
    description:
      "Search for a text or regex pattern across files in the workspace. Returns matching file paths, line numbers, and lines.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Substring or regular expression to search for." }),
      path: Type.Optional(
        Type.String({ description: "Optional relative subdirectory or file to scope search." })
      ),
      glob: Type.Optional(
        Type.String({ description: "Optional file glob filter, e.g. '*.ts' or '*.py'." })
      ),
      case_sensitive: Type.Optional(Type.Boolean({ description: "Default false." })),
    }),
    async execute(_toolCallId, params) {
      const searchBase = resolveWorkspacePath(root, params.path || ".")
      const flags = params.case_sensitive ? "g" : "gi"
      let regex: RegExp
      try {
        regex = new RegExp(params.pattern, flags)
      } catch {
        const escaped = params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        regex = new RegExp(escaped, flags)
      }

      const stat = await fs.stat(searchBase)
      const filePaths: string[] = stat.isFile()
        ? [searchBase]
        : (
            await fg(params.glob ? `**/${params.glob}` : "**/*", {
              cwd: searchBase,
              ignore: Array.from(IGNORED_DIRS).map((d) => `**/${d}/**`),
              onlyFiles: true,
              absolute: true,
            })
          ).slice(0, 1500)

      const hits: string[] = []
      const maxHits = 120

      for (const file of filePaths) {
        if (hits.length >= maxHits) break
        try {
          const st = await fs.stat(file)
          if (st.size > 512 * 1024) continue
          const content = await fs.readFile(file, "utf-8")
          if (content.includes("\u0000")) continue // skip binary files
          const lines = content.split(/\r?\n/)
          const rel = toRelativePath(root, file)
          for (let i = 0; i < lines.length; i++) {
            regex.lastIndex = 0
            if (regex.test(lines[i])) {
              hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`)
              if (hits.length >= maxHits) break
            }
          }
        } catch {
          // skip unreadable files
        }
      }

      const text =
        hits.length > 0
          ? hits.join("\n") + (hits.length >= maxHits ? "\n...[capped at 120 matches]" : "")
          : `No matches found for "${params.pattern}".`
      return {
        content: [{ type: "text", text }],
        details: { matches: hits.length },
      }
    },
  }

  const writeFileTool: AgentTool<any> = {
    name: "write_file",
    label: "Write File",
    description:
      "Create a new file or completely overwrite an existing file in the workspace. Creates parent directories automatically.",
    executionMode: "sequential",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to workspace root." }),
      content: Type.String({ description: "Full content to write to the file." }),
    }),
    async execute(_toolCallId, params) {
      const abs = resolveWorkspacePath(root, params.path)
      const rel = toRelativePath(root, abs)
      let prevContent = ""
      try {
        prevContent = await fs.readFile(abs, "utf-8")
      } catch {
        prevContent = ""
      }
      await fs.mkdir(path.dirname(abs), { recursive: true })
      await fs.writeFile(abs, params.content, "utf-8")
      const diff = createTwoFilesPatch(rel, rel, prevContent, params.content, "before", "after", {
        context: 3,
      })
      const lineCount = params.content.split(/\r?\n/).length
      return {
        content: [{ type: "text", text: `Wrote ${rel} (${lineCount} lines).` }],
        details: { path: rel, lines: lineCount, diff },
      }
    },
  }

  const editFileTool: AgentTool<any> = {
    name: "edit_file",
    label: "Edit File",
    description:
      "Replace an exact substring in an existing workspace file. Provide enough surrounding context in old_text so it matches uniquely.",
    executionMode: "sequential",
    parameters: Type.Object({
      path: Type.String({ description: "File path relative to workspace root." }),
      old_text: Type.String({ description: "Exact existing text to replace." }),
      new_text: Type.String({ description: "Replacement text." }),
      replace_all: Type.Optional(
        Type.Boolean({ description: "Replace all occurrences instead of requiring a unique match." })
      ),
    }),
    async execute(_toolCallId, params) {
      const abs = resolveWorkspacePath(root, params.path)
      const rel = toRelativePath(root, abs)
      const prevContent = await fs.readFile(abs, "utf-8")
      const oldText = String(params.old_text)
      const newText = String(params.new_text)

      if (!oldText) {
        throw new Error("old_text cannot be empty.")
      }

      const occurrences = prevContent.split(oldText).length - 1
      if (occurrences === 0) {
        throw new Error(`Could not find exact old_text in ${rel}. Read the file first and match whitespace exactly.`)
      }
      if (occurrences > 1 && !params.replace_all) {
        throw new Error(
          `Found ${occurrences} occurrences of old_text in ${rel}. Include more surrounding context or pass replace_all: true.`
        )
      }

      const nextContent = params.replace_all
        ? prevContent.split(oldText).join(newText)
        : prevContent.replace(oldText, newText)

      await fs.writeFile(abs, nextContent, "utf-8")
      const diff = createTwoFilesPatch(rel, rel, prevContent, nextContent, "before", "after", {
        context: 3,
      })
      return {
        content: [
          {
            type: "text",
            text: `Updated ${rel} (${params.replace_all ? occurrences : 1} replacement${occurrences > 1 && params.replace_all ? "s" : ""}).`,
          },
        ],
        details: { path: rel, diff },
      }
    },
  }

  const runCommandTool: AgentTool<any> = {
    name: "run_command",
    label: "Run Command",
    description:
      "Run a shell command inside the active workspace directory (PowerShell on Windows, sh on Unix). Streams output and enforces a timeout.",
    executionMode: "sequential",
    parameters: Type.Object({
      command: Type.String({ description: "The command string to execute." }),
      cwd: Type.Optional(
        Type.String({ description: "Optional relative subdirectory inside the workspace." })
      ),
      timeout_seconds: Type.Optional(
        Type.Number({ description: "Timeout in seconds (default 60, max 300)." })
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      const workDir = resolveWorkspacePath(root, params.cwd || ".")
      const timeoutMs = Math.min(Math.max(Number(params.timeout_seconds || 60), 5), 300) * 1000

      const isWin = process.platform === "win32"
      const shellBin = isWin
        ? fsSync.existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
          ? "pwsh"
          : "powershell.exe"
        : "sh"
      const shellArgs = isWin
        ? ["-NoProfile", "-NonInteractive", "-Command", params.command]
        : ["-c", params.command]

      if (signal?.aborted) {
        return {
          content: [{ type: "text", text: "Exit code: -1\n[Command aborted by user]" }],
          details: { exitCode: -1, cwd: toRelativePath(root, workDir) },
          isError: true,
        }
      }

      return await new Promise((resolve) => {
        const child = spawn(shellBin, shellArgs, {
          cwd: workDir,
          env: process.env,
          windowsHide: true,
        })

        let combined = ""
        let timedOut = false
        let aborted = false
        let settled = false
        let killFallbackTimer: ReturnType<typeof setTimeout> | null = null

        const finish = (code: number | null, errMessage?: string) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (killFallbackTimer) clearTimeout(killFallbackTimer)
          signal?.removeEventListener("abort", onAbort)

          if (errMessage) {
            resolve({
              content: [{ type: "text", text: `Failed to execute command: ${errMessage}` }],
              details: { exitCode: -1 },
              isError: true,
            })
            return
          }

          let finalOut = combined.trim() || "(no output)"
          if (timedOut) finalOut += `\n\n[Command timed out after ${timeoutMs / 1000}s]`
          if (aborted) finalOut += "\n\n[Command aborted by user]"
          const exitCode = code ?? -1
          const header = `Exit code: ${exitCode}\n`
          resolve({
            content: [{ type: "text", text: truncateOutput(header + finalOut) }],
            details: { exitCode, cwd: toRelativePath(root, workDir) },
            isError: exitCode !== 0 || timedOut || aborted,
          })
        }

        const terminateTree = () => {
          void killChildProcessTree(child, 1500)
          // Hard safety net: if an orphaned handle still prevents `close` from firing on Windows,
          // settle the tool call anyway so the agent loop can never hang forever.
          if (!killFallbackTimer) {
            killFallbackTimer = setTimeout(() => {
              try {
                child.stdout?.destroy()
                child.stderr?.destroy()
              } catch {
                // ignore
              }
              finish(-1)
            }, 2500)
          }
        }

        const pushChunk = (chunk: Buffer) => {
          if (settled) return
          combined += chunk.toString("utf-8")
          if (combined.length > MAX_OUTPUT_CHARS * 2) {
            combined = combined.slice(-MAX_OUTPUT_CHARS)
          }
          onUpdate?.({
            content: [{ type: "text", text: truncateOutput(combined) }],
            details: { streaming: true },
          })
        }

        child.stdout.on("data", pushChunk)
        child.stderr.on("data", pushChunk)

        const timer = setTimeout(() => {
          timedOut = true
          terminateTree()
        }, timeoutMs)

        const onAbort = () => {
          aborted = true
          terminateTree()
        }
        signal?.addEventListener("abort", onAbort, { once: true })

        child.on("error", (err) => {
          finish(-1, err.message)
        })

        child.on("close", (code) => {
          finish(code)
        })
      })
    },
  }

  return [
    listDirTool,
    globFilesTool,
    readFileTool,
    grepSearchTool,
    writeFileTool,
    editFileTool,
    runCommandTool,
  ]
}
