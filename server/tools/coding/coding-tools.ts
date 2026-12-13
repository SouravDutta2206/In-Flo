import fs from "node:fs/promises"
import fsSync from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import fg from "fast-glob"
import { createTwoFilesPatch } from "diff"
import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { killChildProcessTree } from "@/server/agent/acp/processes/process-utils"
import { mapConcurrent } from "@/server/infrastructure/async-lock"
import {
  IGNORED_DIR_GLOBS,
  IGNORED_DIRS,
  ensureValidWorkspace,
  resolveWorkspacePath,
  toRelativePath,
} from "@/server/workspace/access/workspace-guard"
import { clampInt, defineTool, textResult, truncateOutput } from "@/server/tools/shared/helpers"

const MAX_OUTPUT_CHARS = 24_000,
  MAX_GREP_FILES = 1500,
  MAX_GREP_FILE_BYTES = 512 * 1024
const MAX_GREP_HITS = 120,
  GREP_CONCURRENCY = 16,
  STREAM_UPDATE_THROTTLE_MS = 120
const IS_WIN = process.platform === "win32"
const SHELL_BIN = IS_WIN
  ? fsSync.existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
    ? "pwsh"
    : "powershell.exe"
  : "sh"

const makePatch = (rel: string, prev: string, next: string) =>
  createTwoFilesPatch(rel, rel, prev, next, "before", "after", { context: 3 })
const readOptionalUtf8 = (abs: string) => fs.readFile(abs, "utf-8").catch(() => "")

function applyFileEdit(prev: string, oldText: string, newText: string, replaceAll: boolean) {
  if (!oldText) return { ok: false as const, reason: "empty" as const, count: 0 }
  const firstIdx = prev.indexOf(oldText)
  if (firstIdx === -1) return { ok: false as const, reason: "not_found" as const, count: 0 }
  if (replaceAll) {
    const parts = prev.split(oldText)
    return { ok: true as const, next: parts.join(newText), count: parts.length - 1 }
  }
  const secondIdx = prev.indexOf(oldText, firstIdx + oldText.length)
  if (secondIdx !== -1) {
    let count = 2
    for (let i = secondIdx + oldText.length; (i = prev.indexOf(oldText, i)) !== -1; i += oldText.length)
      count++
    return { ok: false as const, reason: "ambiguous" as const, count }
  }
  return {
    ok: true as const,
    next: prev.slice(0, firstIdx) + newText + prev.slice(firstIdx + oldText.length),
    count: 1,
  }
}

export async function computeCodingDiffPreview(
  workspaceRoot: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<string | undefined> {
  try {
    const root = ensureValidWorkspace(workspaceRoot)
    const filePath = typeof args.path === "string" ? args.path : ""
    if (!filePath) return undefined
    const abs = resolveWorkspacePath(root, filePath),
      rel = toRelativePath(root, abs)
    if (toolName === "write_file")
      return makePatch(rel, await readOptionalUtf8(abs), String(args.content ?? ""))
    if (toolName === "edit_file") {
      const prev = await fs.readFile(abs, "utf-8")
      const edited = applyFileEdit(
        prev,
        String(args.old_text ?? ""),
        String(args.new_text ?? ""),
        Boolean(args.replace_all)
      )
      return edited.ok ? makePatch(rel, prev, edited.next) : undefined
    }
  } catch {}
  return undefined
}

export function createCodingTools(workspaceRoot: string): AgentTool[] {
  const root = ensureValidWorkspace(workspaceRoot)

  return [
    defineTool({
      name: "list_dir",
      label: "List Directory",
      description:
        "List files and subdirectories in a workspace directory (ignores node_modules, .git, .next, etc.).",
      parameters: Type.Object({
        path: Type.Optional(
          Type.String({ description: "Relative path inside the workspace (defaults to '.')." })
        ),
        depth: Type.Optional(Type.Number({ description: "Max recursion depth (1-3, default 1)." })),
      }),
      async execute(_id, params) {
        const target = resolveWorkspacePath(root, params.path || ".")
        const maxDepth = clampInt(params.depth, 1, 1, 3),
          MAX_ENTRIES = 300
        const lines: string[] = []
        const walk = async (dir: string, depth: number, indent: string) => {
          const entries = (await fs.readdir(dir, { withFileTypes: true }))
            .filter((e) => !IGNORED_DIRS.has(e.name))
            .sort((a, b) =>
              a.isDirectory() !== b.isDirectory() ? (a.isDirectory() ? -1 : 1) : a.name.localeCompare(b.name)
            )
          const files = entries
            .filter((e) => !e.isDirectory())
            .slice(0, Math.max(0, MAX_ENTRIES - lines.length))
          const sizes = new Map(
            await Promise.all(
              files.map(
                async (e) =>
                  [
                    e.name,
                    await fs.stat(path.join(dir, e.name)).then(
                      (s) => s.size,
                      () => -1
                    ),
                  ] as const
              )
            )
          )
          for (const e of entries) {
            if (e.isDirectory()) {
              lines.push(`${indent}${e.name}/`)
              if (depth < maxDepth && lines.length < MAX_ENTRIES)
                await walk(path.join(dir, e.name), depth + 1, `${indent}  `)
            } else {
              const sz = sizes.get(e.name) ?? -1
              lines.push(
                `${indent}${e.name}${sz < 0 ? "" : sz >= 1024 ? ` (${(sz / 1024).toFixed(1)} KB)` : ` (${sz} B)`}`
              )
            }
            if (lines.length >= MAX_ENTRIES) {
              lines.push(`${indent}...[listing capped at 300 entries]`)
              break
            }
          }
        }
        await walk(target, 1, "")
        return textResult(lines.length > 0 ? lines.join("\n") : "(empty directory)", {
          path: toRelativePath(root, target),
          count: lines.length,
        })
      },
    }),

    defineTool({
      name: "glob_files",
      label: "Find Files",
      description:
        "Find files matching a glob pattern inside the workspace (e.g., '**/*.ts', 'src/**/*.tsx').",
      parameters: Type.Object({
        pattern: Type.String({ description: "Glob pattern relative to workspace root." }),
        limit: Type.Optional(Type.Number({ description: "Max files to return (default 100)." })),
      }),
      async execute(_id, params) {
        const limit = clampInt(params.limit, 100, 1, 300)
        if (
          path.isAbsolute(params.pattern) ||
          /^[a-zA-Z]:/.test(params.pattern) ||
          /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(params.pattern)
        ) {
          throw new Error("Glob pattern must stay within the workspace root.")
        }
        const rawMatches = await fg(params.pattern, {
          cwd: root,
          ignore: IGNORED_DIR_GLOBS,
          dot: false,
          onlyFiles: true,
          followSymbolicLinks: false,
        })
        const matches = rawMatches.filter((m) => {
          try {
            resolveWorkspacePath(root, m)
            return true
          } catch {
            return false
          }
        })
        const sliced = matches.slice(0, limit)
        const text =
          sliced.length > 0
            ? sliced.join("\n") +
              (matches.length > limit ? `\n...(${matches.length - limit} more matches)` : "")
            : "No files matched that pattern."
        return textResult(text, { total: matches.length, shown: sliced.length })
      },
    }),

    defineTool({
      name: "read_file",
      label: "Read File",
      description:
        "Read a text file from the workspace with line numbers. Supports optional start_line and end_line (1-indexed).",
      parameters: Type.Object({
        path: Type.String({ description: "Path to the file relative to the workspace root." }),
        start_line: Type.Optional(Type.Number({ description: "First line to read (1-indexed)." })),
        end_line: Type.Optional(Type.Number({ description: "Last line to read (inclusive)." })),
      }),
      async execute(_id, params) {
        const abs = resolveWorkspacePath(root, params.path),
          stat = await fs.stat(abs)
        if (stat.isDirectory())
          throw new Error(`"${(params as { path: string }).path}" is a directory. Use list_dir instead.`)
        if (stat.size > 2 * 1024 * 1024)
          throw new Error(`File "${params.path}" is larger than 2MB; use grep_search instead.`)
        const allLines = (await fs.readFile(abs, "utf-8")).split(/\r?\n/)
        const start = clampInt(params.start_line, 1, 1, Math.max(1, allLines.length))
        const end = clampInt(params.end_line, start + 399, start, Math.max(start, allLines.length))
        const numbered = allLines
          .slice(start - 1, end)
          .map((line, i) => `${start + i}: ${line}`)
          .join("\n")
        const rel = toRelativePath(root, abs)
        return textResult(
          truncateOutput(
            `File: ${rel} (lines ${start}-${end} of ${allLines.length})\n${numbered}`,
            MAX_OUTPUT_CHARS
          ),
          { path: rel, totalLines: allLines.length, start, end }
        )
      },
    }),

    defineTool({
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
      async execute(_id, params) {
        const searchBase = resolveWorkspacePath(root, params.path || "."),
          flags = params.case_sensitive ? "" : "i"
        let regex: RegExp
        try {
          regex = new RegExp(params.pattern, flags)
        } catch {
          regex = new RegExp(params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags)
        }

        const stat = await fs.stat(searchBase)
        let filePaths: string[]
        if (stat.isFile()) filePaths = stat.size <= MAX_GREP_FILE_BYTES ? [searchBase] : []
        else {
          if (
            params.glob &&
            (path.isAbsolute(params.glob) ||
              /^[a-zA-Z]:/.test(params.glob) ||
              /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(params.glob))
          ) {
            throw new Error("Glob filter must stay within the workspace root.")
          }
          const entries = await fg(params.glob ? `**/${params.glob}` : "**/*", {
            cwd: searchBase,
            ignore: IGNORED_DIR_GLOBS,
            onlyFiles: true,
            absolute: true,
            stats: true,
            followSymbolicLinks: false,
          })
          filePaths = []
          for (const e of entries) {
            if (filePaths.length >= MAX_GREP_FILES) break
            if (!e.stats || e.stats.size <= MAX_GREP_FILE_BYTES) filePaths.push(e.path)
          }
        }

        const hits: string[] = []
        await mapConcurrent(filePaths, GREP_CONCURRENCY, async (file) => {
          if (hits.length >= MAX_GREP_HITS) return
          try {
            const content = await fs.readFile(file, "utf-8")
            if (content.includes("\u0000") || !regex.test(content)) return
            const lines = content.split(/\r?\n/),
              rel = toRelativePath(root, file)
            for (let i = 0; i < lines.length && hits.length < MAX_GREP_HITS; i++) {
              if (regex.test(lines[i])) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`)
            }
          } catch {}
        })

        const text =
          hits.length > 0
            ? hits.join("\n") + (hits.length >= MAX_GREP_HITS ? "\n...[capped at 120 matches]" : "")
            : `No matches found for "${params.pattern}".`
        return textResult(text, { matches: hits.length })
      },
    }),

    defineTool({
      name: "write_file",
      label: "Write File",
      description:
        "Create a new file or completely overwrite an existing file in the workspace. Creates parent directories automatically.",
      executionMode: "sequential",
      parameters: Type.Object({
        path: Type.String({ description: "File path relative to workspace root." }),
        content: Type.String({ description: "Full content to write to the file." }),
      }),
      async execute(_id, params) {
        const abs = resolveWorkspacePath(root, params.path),
          rel = toRelativePath(root, abs)
        const prev = await readOptionalUtf8(abs)
        await fs.mkdir(path.dirname(abs), { recursive: true })
        await fs.writeFile(abs, params.content, "utf-8")
        const lines = params.content.split(/\r?\n/).length
        return textResult(`Wrote ${rel} (${lines} lines).`, {
          path: rel,
          lines,
          diff: makePatch(rel, prev, params.content),
        })
      },
    }),

    defineTool({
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
      async execute(_id, params) {
        const abs = resolveWorkspacePath(root, params.path),
          rel = toRelativePath(root, abs)
        const prev = await fs.readFile(abs, "utf-8")
        const edited = applyFileEdit(
          prev,
          String(params.old_text),
          String(params.new_text),
          Boolean(params.replace_all)
        )
        if (!edited.ok) {
          if (edited.reason === "empty") throw new Error("old_text cannot be empty.")
          if (edited.reason === "not_found")
            throw new Error(
              `Could not find exact old_text in ${rel}. Read the file first and match whitespace exactly.`
            )
          throw new Error(
            `Found ${edited.count} occurrences of old_text in ${rel}. Include more surrounding context or pass replace_all: true.`
          )
        }
        await fs.writeFile(abs, edited.next, "utf-8")
        return textResult(`Updated ${rel} (${edited.count} replacement${edited.count > 1 ? "s" : ""}).`, {
          path: rel,
          diff: makePatch(rel, prev, edited.next),
        })
      },
    }),

    defineTool({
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
      async execute(_id, params, signal, onUpdate) {
        const workDir = resolveWorkspacePath(root, params.cwd || "."),
          relCwd = toRelativePath(root, workDir)
        const timeoutMs = clampInt(params.timeout_seconds, 60, 5, 300) * 1000
        if (signal?.aborted)
          return textResult("Exit code: -1\n[Command aborted by user]", { exitCode: -1, cwd: relCwd }, true)

        const shellArgs = IS_WIN
          ? ["-NoProfile", "-NonInteractive", "-Command", params.command]
          : ["-c", params.command]
        const sanitizedEnv: NodeJS.ProcessEnv = { ...process.env }
        delete sanitizedEnv.INFLO_SECRET_KEY
        delete sanitizedEnv.ELECTRON_RUN_AS_NODE
        return new Promise((resolve) => {
          const child = spawn(SHELL_BIN, shellArgs, {
            cwd: workDir,
            env: sanitizedEnv,
            detached: !IS_WIN,
            windowsHide: true,
          })
          const outDec = new StringDecoder("utf8"),
            errDec = new StringDecoder("utf8")
          let combined = "",
            timedOut = false,
            aborted = false,
            settled = false,
            lastUpdateAt = 0,
            pendingUpdate = false
          let killTimer: ReturnType<typeof setTimeout> | null = null,
            updateTimer: ReturnType<typeof setTimeout> | null = null

          const emitUpdate = () => {
            if (!onUpdate) return
            pendingUpdate = false
            lastUpdateAt = Date.now()
            onUpdate({
              content: [{ type: "text", text: truncateOutput(combined, MAX_OUTPUT_CHARS) }],
              details: { streaming: true },
            })
          }
          const scheduleUpdate = () => {
            if (!onUpdate || settled) return
            const wait = STREAM_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt)
            if (wait <= 0) {
              if (updateTimer) {
                clearTimeout(updateTimer)
                updateTimer = null
              }
              emitUpdate()
            } else {
              pendingUpdate = true
              updateTimer ??= setTimeout(() => {
                updateTimer = null
                if (pendingUpdate && !settled) emitUpdate()
              }, wait)
            }
          }
          const finish = (code: number | null, errMessage?: string) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (killTimer) clearTimeout(killTimer)
            if (updateTimer) clearTimeout(updateTimer)
            signal?.removeEventListener("abort", onAbort)
            if (errMessage)
              return resolve(textResult(`Failed to execute command: ${errMessage}`, { exitCode: -1 }, true))
            const rem = outDec.end() + errDec.end()
            if (rem) {
              combined += rem
              pendingUpdate = true
            }
            if (pendingUpdate && onUpdate) emitUpdate()
            let out = combined.trim() || "(no output)"
            if (timedOut) out += `\n\n[Command timed out after ${timeoutMs / 1000}s]`
            if (aborted) out += "\n\n[Command aborted by user]"
            const exitCode = code ?? -1
            resolve(
              textResult(
                truncateOutput(`Exit code: ${exitCode}\n${out}`, MAX_OUTPUT_CHARS),
                { exitCode, cwd: relCwd },
                exitCode !== 0 || timedOut || aborted
              )
            )
          }
          const terminateTree = () => {
            void killChildProcessTree(child, 1500)
            killTimer ??= setTimeout(() => {
              try {
                child.stdout?.destroy()
                child.stderr?.destroy()
              } catch {}
              finish(-1)
            }, 2500)
          }
          const push = (text: string) => {
            if (settled || !text) return
            combined += text
            if (combined.length > MAX_OUTPUT_CHARS * 2) combined = combined.slice(-MAX_OUTPUT_CHARS)
            scheduleUpdate()
          }

          child.stdout.on("data", (c: Buffer) => push(outDec.write(c)))
          child.stderr.on("data", (c: Buffer) => push(errDec.write(c)))
          const timer = setTimeout(() => {
            timedOut = true
            terminateTree()
          }, timeoutMs)
          const onAbort = () => {
            aborted = true
            terminateTree()
          }
          signal?.addEventListener("abort", onAbort, { once: true })
          child.on("error", (err) => finish(-1, err.message))
          child.on("close", (code) => finish(code))
        })
      },
    }),
  ]
}
