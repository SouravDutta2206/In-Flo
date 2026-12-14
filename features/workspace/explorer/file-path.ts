import { detectFilePreviewKind, getToggleablePreviewMode } from "@/shared/files/file-preview-formats"

export interface FileBreadcrumb {
  label: string
  path: string
  kind: "project" | "directory" | "file"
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

/** Match character indices for highlighting fuzzy search hits (like T3 Code ProjectFilePicker.logic.ts). */
export function computeFuzzyMatchIndices(value: string, query: string): number[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const lower = value.toLowerCase()
  const direct = lower.indexOf(q)
  if (direct !== -1) {
    return Array.from({ length: q.length }, (_, i) => direct + i)
  }
  const indices: number[] = []
  let qi = 0
  for (let i = 0; i < lower.length && qi < q.length; i++) {
    if (lower[i] === q[qi]) {
      indices.push(i)
      qi++
    }
  }
  return qi === q.length ? indices : []
}
