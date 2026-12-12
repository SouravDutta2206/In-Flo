import { useMemo } from "react"
import type { TreeEntry, FlattenedRow } from "@/features/workspace/explorer/tree-entry"

interface VisibleRowsOptions {
  childrenByDir: Record<string, TreeEntry[]>
  expandedDirs: Record<string, boolean>
}

export function useVisibleRows({ childrenByDir, expandedDirs }: VisibleRowsOptions) {
  // Build visible flattened rows with Pierre-style single-child directory chain flattening
  const { rows, expandableDirPaths } = useMemo(() => {
    const out: FlattenedRow[] = []
    const dirPaths: string[] = []

    const walk = (parentDir: string, depth: number) => {
      const entries = childrenByDir[parentDir]
      if (!entries) return

      for (const entry of entries) {
        if (entry.type === "dir") {
          const chainPaths = [entry.relativePath]
          let displayLabel = entry.name
          let currentPath = entry.relativePath
          let currentIgnored = Boolean(entry.ignored)

          // Flatten single-child directory chains when child listing is already loaded
          let guard = 0
          while (guard++ < 12) {
            const subEntries = childrenByDir[currentPath]
            if (
              subEntries &&
              subEntries.length === 1 &&
              subEntries[0].type === "dir" &&
              !subEntries[0].ignored &&
              !currentIgnored
            ) {
              const only = subEntries[0]
              displayLabel = `${displayLabel}/${only.name}`
              currentPath = only.relativePath
              chainPaths.push(currentPath)
            } else {
              break
            }
          }

          if (!currentIgnored) dirPaths.push(currentPath)

          out.push({
            path: currentPath,
            chainPaths,
            label: displayLabel,
            type: "dir",
            depth,
            ignored: currentIgnored,
            parentPath: parentDir,
          })

          if (expandedDirs[currentPath]) {
            walk(currentPath, depth + 1)
          }
        } else {
          out.push({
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
    return { rows: out, expandableDirPaths: dirPaths }
  }, [childrenByDir, expandedDirs])
  return { expandableDirPaths, rows }
}
