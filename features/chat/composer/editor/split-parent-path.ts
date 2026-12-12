export function splitParentPath(relativePath: string): { basename: string; dir: string } {
  const normalized = relativePath.replace(/\\/g, "/")
  const idx = normalized.lastIndexOf("/")
  if (idx < 0) return { basename: normalized, dir: "" }
  return { basename: normalized.slice(idx + 1), dir: normalized.slice(0, idx) }
}
