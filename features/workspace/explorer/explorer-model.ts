import { useMemo } from "react"
import { detectFilePreviewKind, getToggleablePreviewMode } from "@/shared/files/file-preview-formats"
import { computeWorkspaceMatchIndices } from "@/shared/workspace/workspace-file-search"

export interface TreeEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
  size?: number
  ext?: string
  ignored?: boolean
}

export interface FlattenedRow {
  /** Path key of the node (for flattened chains, the deepest directory path). */
  path: string
  /** All directory paths collapsed into this chain (top-down). */
  chainPaths: string[]
  /** Display name (e.g., "app/api/workspace" for single-child dir chains). */
  label: string
  type: "dir" | "file"
  depth: number
  ignored: boolean
  size?: number
  parentPath: string
}

export interface ContextMenuState {
  x: number
  y: number
  path: string
  type: "dir" | "file"
}

export interface FileBreadcrumb {
  label: string
  path: string
  kind: "project" | "directory" | "file"
}

export interface VisibleRowsOptions {
  childrenByDir: Record<string, TreeEntry[]>
  expandedDirs: Record<string, boolean>
}

export const EXPANDED_STORAGE_KEY = "inflo:file-tree-expanded:v1"
export const MAX_STORED_ROOTS = 20
export const MAX_STORED_PATHS = 100

export function readStoredExpanded(root: string): string[] {
  if (typeof window === "undefined") return []
  try {
    const raw = window.localStorage.getItem(EXPANDED_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Array<{ root: string; paths: string[] }>
    const found = parsed.find((item) => item.root === root)
    return Array.isArray(found?.paths) ? found.paths.slice(0, MAX_STORED_PATHS) : []
  } catch {
    return []
  }
}

export function writeStoredExpanded(root: string, paths: string[]) {
  if (typeof window === "undefined") return
  try {
    const raw = window.localStorage.getItem(EXPANDED_STORAGE_KEY)
    const parsed: Array<{ root: string; paths: string[] }> = raw ? JSON.parse(raw) : []
    const others = parsed.filter((item) => item.root !== root)
    const trimmed = paths
      .slice()
      .sort((a, b) => a.split("/").length - b.split("/").length)
      .slice(0, MAX_STORED_PATHS)
    const next = trimmed.length > 0 ? [{ root, paths: trimmed }, ...others] : others
    window.localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify(next.slice(0, MAX_STORED_ROOTS)))
  } catch {
    // ignore
  }
}

export function flattenVisibleRows({ childrenByDir, expandedDirs }: VisibleRowsOptions) {
  const rows: FlattenedRow[] = []
  const expandableDirPaths: string[] = []

  const walk = (parentDir: string, depth: number) => {
    const entries = childrenByDir[parentDir]
    if (!entries) return

    for (const entry of entries) {
      if (entry.type === "dir") {
        const chainPaths = [entry.relativePath]
        let label = entry.name
        let path = entry.relativePath
        const ignored = Boolean(entry.ignored)
        let childEntries = childrenByDir[path]

        // Flatten single-child directory chains when child listing is already loaded
        let guard = 0
        while (guard++ < 12 && !ignored && childEntries?.length === 1) {
          const only = childEntries[0]
          if (only.type !== "dir" || only.ignored) break
          label = `${label}/${only.name}`
          path = only.relativePath
          chainPaths.push(path)
          childEntries = childrenByDir[path]
        }

        if (!ignored) expandableDirPaths.push(path)

        rows.push({
          path,
          chainPaths,
          label,
          type: "dir",
          depth,
          ignored,
          parentPath: parentDir,
        })

        if (expandedDirs[path]) {
          walk(path, depth + 1)
        }
      } else {
        rows.push({
          path: entry.relativePath,
          chainPaths: [],
          label: entry.name,
          type: "file",
          depth,
          ignored: Boolean(entry.ignored),
          size: entry.size,
          parentPath: parentDir,
        })
      }
    }
  }

  walk("", 0)
  return { rows, expandableDirPaths }
}

/**
 * Returns every directory path that must be expanded to reveal `relativePath` in a
 * single-child-compacted tree: all ancestors of `relativePath`, `relativePath` itself,
 * and any loaded single-child non-ignored descendant directory chain beneath it.
 */
export function expandDirectoryChainPaths(
  relativePath: string,
  childrenByDir: Record<string, TreeEntry[]>
): string[] {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  if (!normalized) return []

  const segs = normalized.split("/").filter(Boolean)
  const paths: string[] = []
  for (let i = 1; i <= segs.length; i++) {
    paths.push(segs.slice(0, i).join("/"))
  }

  const parent = dirnameOfPath(normalized)
  const selfIgnored = Boolean(
    childrenByDir[parent]?.find((e) => e.type === "dir" && e.relativePath === normalized)?.ignored
  )
  if (selfIgnored) return paths

  let current = normalized
  let guard = 0
  let childEntries = childrenByDir[current]
  while (guard++ < 12 && childEntries?.length === 1) {
    const only = childEntries[0]
    if (only.type !== "dir" || only.ignored) break
    current = only.relativePath
    paths.push(current)
    childEntries = childrenByDir[current]
  }

  return paths
}

export function useVisibleRows({ childrenByDir, expandedDirs }: VisibleRowsOptions) {
  return useMemo(() => flattenVisibleRows({ childrenByDir, expandedDirs }), [childrenByDir, expandedDirs])
}

export function basenameOfPath(pathValue: string): string {
  const normalized = pathValue.replace(/\\/g, "/")
  const idx = normalized.lastIndexOf("/")
  return idx === -1 ? normalized : normalized.slice(idx + 1)
}

export function dirnameOfPath(pathValue: string): string {
  const normalized = pathValue.replace(/\\/g, "/").replace(/\/+$/, "")
  const idx = normalized.lastIndexOf("/")
  return idx === -1 ? "" : normalized.slice(0, idx)
}

export function fileBreadcrumbs(projectName: string, relativePath: string): FileBreadcrumb[] {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  const parts = normalized && normalized !== "." ? normalized.split("/").filter(Boolean) : []

  return [
    { label: projectName, path: "", kind: "project" },
    ...parts.map((part, index) => ({
      label: part,
      path: parts.slice(0, index + 1).join("/"),
      kind: (index === parts.length - 1 ? "file" : "directory") as "file" | "directory",
    })),
  ]
}

export function retainedBreadcrumbTrail(trail: string | undefined, path: string): string {
  if (!trail) return path
  const normTrail = trail.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  const normPath = path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  if (!normPath) return normTrail
  if (normTrail === normPath || normTrail.startsWith(`${normPath}/`)) {
    return normTrail
  }
  return normPath
}

export function fileBreadcrumbParent(directoryPath: string): string | null {
  const normalized = directoryPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  if (!normalized) return null
  const idx = normalized.lastIndexOf("/")
  return idx === -1 ? "" : normalized.slice(0, idx)
}

export function joinWorkspacePath(root: string, relativePath: string): string {
  const isWin = /^[A-Za-z]:[\\/]/.test(root) || root.includes("\\")
  const sep = isWin ? "\\" : "/"
  const cleanRoot = root.replace(/[\\/]+$/, "")
  if (!relativePath || relativePath === ".") return cleanRoot
  const cleanRel = relativePath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep)
  return `${cleanRoot}${sep}${cleanRel}`
}

export function formatFileSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return ""
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export function isMarkdownPath(pathValue: string): boolean {
  return /\.(?:md|mdx|markdown|mdown|mkd)$/i.test(pathValue)
}

export function isDelimitedPath(pathValue: string): boolean {
  return /\.(?:csv|tsv)$/i.test(pathValue)
}

export function isHtmlPath(pathValue: string): boolean {
  return /\.(?:html|htm)$/i.test(pathValue)
}

export function isSvgPath(pathValue: string): boolean {
  return /\.svg$/i.test(pathValue)
}

export function isPreviewableTogglePath(pathValue: string): boolean {
  return getToggleablePreviewMode(detectFilePreviewKind(pathValue)) !== null
}

/** Match character indices for highlighting fuzzy, extension, and glob search hits. */
export function computeFuzzyMatchIndices(value: string, query: string): number[] {
  return computeWorkspaceMatchIndices(value, query)
}
