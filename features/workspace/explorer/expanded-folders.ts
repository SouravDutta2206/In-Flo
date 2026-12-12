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
