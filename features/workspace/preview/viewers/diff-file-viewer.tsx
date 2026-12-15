"use client"

import { Fragment, useMemo, useRef, useState } from "react"
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, WrapText } from "lucide-react"
import { DiffStatLabel, FileStatusGlyph } from "@/features/workspace/git/diff/diff-labels"
import {
  buildSplitRows,
  parsePatchLines,
  type DiffFileSummary,
  type ParsedDiffLine,
} from "@/features/workspace/git/diff/diff-parser"
import { ViewerEmpty, ViewerNotice, ViewerSubheader } from "@/features/workspace/preview/viewer-chrome"
import { cn } from "@/lib/utils"

interface PatchFile {
  path: string
  oldPath?: string
  status: DiffFileSummary["status"]
  added: number
  removed: number
  binary: boolean
  lines: ParsedDiffLine[]
}

interface PatchSection {
  oldPath?: string
  newPath?: string
  status?: PatchFile["status"]
  hasHeaders?: boolean
  binary?: boolean
  hunks: string[]
}

function patchPath(header: string, prefix: "a/" | "b/", git: boolean) {
  let path = header.split("\t", 1)[0].trimEnd()
  if (path.startsWith('"') && path.endsWith('"')) {
    try {
      path = JSON.parse(path) as string
    } catch {
      path = path.slice(1, -1)
    }
  }
  if (path === "/dev/null") return undefined
  return git && path.startsWith(prefix) ? path.slice(2) : path
}

export function parseMultiFileDiff(content: string): PatchFile[] {
  const files: PatchFile[] = []
  const raw = content.replace(/^\uFEFF/, "").split(/\r?\n/)
  let section: PatchSection | undefined
  let remainingOld = 0
  let remainingNew = 0

  function finish() {
    if (!section) return
    const { oldPath, newPath, hunks, binary = false } = section
    const lines = parsePatchLines(hunks.join("\n"))
    const status =
      section.status ?? (!oldPath && newPath ? "added" : oldPath && !newPath ? "deleted" : "modified")
    files.push({
      path: newPath || oldPath || "Patch",
      oldPath,
      status,
      binary,
      lines,
      added: lines.filter((line) => line.type === "add").length,
      removed: lines.filter((line) => line.type === "del").length,
    })
    section = undefined
    remainingOld = 0
    remainingNew = 0
  }

  for (let index = 0; index < raw.length; index++) {
    const line = raw[index]
    if (line.startsWith("diff --git ")) {
      finish()
      const paths = /^diff --git ("a\/.*?"|a\/.*?) ("b\/.*"|b\/.*)$/.exec(line)
      section = {
        oldPath: (paths && patchPath(paths[1], "a/", true)) || undefined,
        newPath: (paths && patchPath(paths[2], "b/", true)) || undefined,
        hunks: [],
      }
      continue
    }

    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (hunk) {
      section ??= { hunks: [] }
      section.hunks.push(line)
      remainingOld = Number(hunk[1] ?? 1)
      remainingNew = Number(hunk[2] ?? 1)
      continue
    }
    const marker = line[0]
    if (
      section &&
      (remainingOld > 0 || remainingNew > 0) &&
      (marker === "+" || marker === "-" || marker === " ")
    ) {
      section.hunks.push(line)
      if (marker !== "+") remainingOld--
      if (marker !== "-") remainingNew--
      continue
    }
    if (line.startsWith("--- ") && raw[index + 1]?.startsWith("+++ ")) {
      const previous = line.slice(4)
      const next = raw[++index].slice(4)
      if (section?.hasHeaders || section?.hunks.length) finish()
      section ??= { hunks: [] }
      const git =
        Boolean(section.oldPath || section.newPath) || (/^"?a\//.test(previous) && /^"?b\//.test(next))
      section.oldPath = patchPath(previous, "a/", git)
      section.newPath = patchPath(next, "b/", git)
      section.hasHeaders = true
      continue
    }
    if (!section) continue
    if (line.startsWith("new file mode ")) section.status = "added"
    if (line.startsWith("deleted file mode ")) section.status = "deleted"
    if (line.startsWith("rename from ")) {
      section.oldPath = patchPath(line.slice(12), "a/", false)
      section.status = "renamed"
    }
    if (line.startsWith("rename to ")) section.newPath = patchPath(line.slice(10), "b/", false)
    if (line.startsWith("Binary files ") || line === "GIT binary patch") section.binary = true
  }
  finish()
  return files
}

function DiffLine({ line, wrap, side }: { line?: ParsedDiffLine; wrap: boolean; side?: "old" | "new" }) {
  const numberClass = "w-8 shrink-0 select-none pr-2 text-right tabular-nums text-muted-foreground"
  return (
    <div
      className={cn(
        "flex min-w-0 px-2",
        line?.type === "add" && "bg-diff-addition/15",
        line?.type === "del" && "bg-diff-deletion/15"
      )}
    >
      {side !== "new" && <span className={numberClass}>{line?.oldLine}</span>}
      {side !== "old" && <span className={numberClass}>{line?.newLine}</span>}
      <span
        aria-hidden="true"
        className={cn(
          "w-4 shrink-0 select-none",
          line?.type === "add" && "text-diff-addition",
          line?.type === "del" && "text-diff-deletion"
        )}
      >
        {line?.type === "add" ? "+" : line?.type === "del" ? "-" : ""}
      </span>
      <span className={wrap ? "min-w-0 whitespace-pre-wrap break-all" : "whitespace-pre"}>{line?.text}</span>
    </div>
  )
}

function PatchLines({ file, split, wrap }: { file: PatchFile; split: boolean; wrap: boolean }) {
  const rows = useMemo(() => (split ? buildSplitRows(file.lines) : []), [file.lines, split])
  if (!file.lines.length) {
    return (
      <p className="px-3 py-2 text-xs text-muted-foreground">
        {file.binary ? "Binary file changed" : "No textual changes"}
      </p>
    )
  }
  const hunkClass = cn(
    "col-span-full bg-info/10 px-3 py-0.5 text-info",
    wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
  )
  return (
    <div className="overflow-x-auto font-mono text-[11px] leading-5">
      {split ? (
        <div
          className={cn(
            "grid",
            wrap ? "grid-cols-2" : "min-w-max grid-cols-[minmax(max-content,1fr)_minmax(max-content,1fr)]"
          )}
        >
          {rows.map((row, index) =>
            row.hunk ? (
              <div key={index} className={hunkClass}>
                {row.hunk}
              </div>
            ) : (
              <Fragment key={index}>
                <DiffLine side="old" line={row.left} wrap={wrap} />
                <div className="min-w-0 border-l border-border/70">
                  <DiffLine side="new" line={row.right} wrap={wrap} />
                </div>
              </Fragment>
            )
          )}
        </div>
      ) : (
        <div className={cn(!wrap && "min-w-max")}>
          {file.lines.map((line, index) =>
            line.type === "hunk" ? (
              <div key={index} className={hunkClass}>
                {line.text}
              </div>
            ) : (
              <DiffLine key={index} line={line} wrap={wrap} />
            )
          )}
        </div>
      )}
    </div>
  )
}

export function DiffFileViewer({
  name,
  content,
  truncated,
}: {
  name: string
  content: string
  truncated?: boolean
}) {
  const files = useMemo(() => parseMultiFileDiff(content), [content])
  const [split, setSplit] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [expanded, setExpanded] = useState<Record<number, boolean>>({})
  const [selected, setSelected] = useState("")
  const sections = useRef(new Map<number, HTMLElement>())
  const isExpanded = (index: number) => expanded[index] ?? files.length <= 8
  const allCollapsed = files.every((_, index) => !isExpanded(index))
  const totals = useMemo(
    () =>
      files.reduce(
        (total, file) => ({ added: total.added + file.added, removed: total.removed + file.removed }),
        { added: 0, removed: 0 }
      ),
    [files]
  )
  const iconClass =
    "inline-flex h-6 w-6 items-center justify-center rounded hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[#141414]">
      {truncated && <ViewerNotice>This preview contains only part of the file.</ViewerNotice>}
      {files.length === 0 ? (
        <ViewerEmpty title="No changes found in this patch" />
      ) : (
        <>
          <ViewerSubheader
            left={
              <>
                <span className="truncate font-medium text-foreground" title={name}>
                  {name}
                </span>
                <span className="shrink-0">
                  {files.length} {files.length === 1 ? "file" : "files"}
                </span>
                <DiffStatLabel layout="inline" additions={totals.added} deletions={totals.removed} />
              </>
            }
            right={
              <>
                <div
                  role="group"
                  aria-label="Diff layout"
                  className="flex border p-0.5 rounded-[5px] border-[#292929]"
                >
                  {(["Unified", "Split"] as const).map((layout) => (
                    <button
                      key={layout}
                      type="button"
                      aria-pressed={split === (layout === "Split")}
                      className="rounded px-2 py-0.5 hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
                      onClick={() => setSplit(layout === "Split")}
                    >
                      {layout}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  title="Word wrap"
                  aria-label="Word wrap"
                  aria-pressed={wrap}
                  onClick={() => setWrap((value) => !value)}
                  className={iconClass}
                >
                  <WrapText className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title={allCollapsed ? "Expand all files" : "Collapse all files"}
                  aria-label={allCollapsed ? "Expand all files" : "Collapse all files"}
                  onClick={() =>
                    setExpanded(Object.fromEntries(files.map((_, index) => [index, allCollapsed])))
                  }
                  className={iconClass}
                >
                  {allCollapsed ? (
                    <ChevronsUpDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronsDownUp className="h-3.5 w-3.5" />
                  )}
                </button>
              </>
            }
          />
          {files.length > 1 && (
            <div className="shrink-0 border-b px-3 py-1.5 border-[#292929]">
              <select
                aria-label="Jump to file"
                value={selected}
                className="w-full max-w-sm border px-2 py-0.5 text-xs rounded-[5px] border-[#303030] bg-[#1d1d1d]"
                onChange={(event) => {
                  const value = event.target.value
                  setSelected(value)
                  if (!value) return
                  const index = Number(value)
                  setExpanded((previous) => ({ ...previous, [index]: true }))
                  requestAnimationFrame(() => sections.current.get(index)?.scrollIntoView({ block: "start" }))
                }}
              >
                <option value="">Jump to file</option>
                {files.map((file, index) => (
                  <option key={index} value={index}>
                    {file.path}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
            {files.map((file, index) => {
              const open = isExpanded(index)
              const label =
                file.status === "renamed" && file.oldPath ? `${file.oldPath} → ${file.path}` : file.path
              return (
                <section
                  key={index}
                  ref={(element) => {
                    if (element) sections.current.set(index, element)
                    else sections.current.delete(index)
                  }}
                  className="min-w-0 overflow-hidden rounded-md border border-[#292929]"
                >
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs bg-[#191919] hover:bg-[#212121]"
                    aria-expanded={open}
                    onClick={() => setExpanded((previous) => ({ ...previous, [index]: !open }))}
                  >
                    <ChevronRight
                      className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground", open && "rotate-90")}
                    />
                    <FileStatusGlyph status={file.status} />
                    <span className="min-w-0 flex-1 truncate font-medium" title={label}>
                      {label}
                    </span>
                    <DiffStatLabel additions={file.added} deletions={file.removed} className="shrink-0" />
                  </button>
                  {open && <PatchLines file={file} split={split} wrap={wrap} />}
                </section>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

export default DiffFileViewer
