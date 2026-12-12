import type { ContextMenuState, FlattenedRow } from "@/features/workspace/explorer/tree-entry"
import { useCallback, useEffect, type KeyboardEvent, type MouseEvent } from "react"

interface TreeNavigationOptions {
  expandedDirs: Record<string, boolean>
  debouncedQuery: string
  setFocusedPath: React.Dispatch<React.SetStateAction<string | null>>
  rowRefs: React.RefObject<Map<string, HTMLButtonElement>>
  contextMenu: ContextMenuState | null
  setContextMenu: React.Dispatch<React.SetStateAction<ContextMenuState | null>>
  searchInputRef: React.RefObject<HTMLInputElement | null>
  rows: FlattenedRow[]
  focusedPath: string | null
  toggleDirectory: (chainPaths: string[]) => void
  onOpenFile: (relativePath: string) => void
}

export function useTreeNavigation({
  expandedDirs,
  debouncedQuery,
  setFocusedPath,
  rowRefs,
  contextMenu,
  setContextMenu,
  searchInputRef,
  rows,
  focusedPath,
  toggleDirectory,
  onOpenFile,
}: TreeNavigationOptions) {
  // Dismiss context menu on outside pointerdown / Escape
  useEffect(() => {
    if (!contextMenu) return
    const dismiss = () => setContextMenu(null)
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null)
    }
    window.addEventListener("pointerdown", dismiss)
    window.addEventListener("keydown", onKey)
    window.addEventListener("blur", dismiss)
    return () => {
      window.removeEventListener("pointerdown", dismiss)
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("blur", dismiss)
    }
  }, [contextMenu, setContextMenu])

  const openContextMenu = useCallback(
    (e: MouseEvent, path: string, type: "dir" | "file") => {
      e.preventDefault()
      e.stopPropagation()
      const menuW = 212
      const menuH = type === "file" ? 270 : 180
      const x = Math.min(e.clientX, window.innerWidth - menuW - 8)
      const y = Math.min(e.clientY, window.innerHeight - menuH - 8)
      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), path, type })
    },
    [setContextMenu]
  )

  const handleTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mod = e.ctrlKey || e.metaKey
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
      return
    }
    if (debouncedQuery) return
    if (rows.length === 0) return

    const curIdx = rows.findIndex((r) => r.path === focusedPath)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      const next = rows[Math.min(rows.length - 1, curIdx + 1)]
      if (next) {
        setFocusedPath(next.path)
        rowRefs.current.get(next.path)?.focus()
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      const prev = rows[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)]
      if (prev) {
        setFocusedPath(prev.path)
        rowRefs.current.get(prev.path)?.focus()
      }
    } else if (e.key === "ArrowRight" && curIdx >= 0) {
      const row = rows[curIdx]
      if (row.type === "dir") {
        e.preventDefault()
        if (!expandedDirs[row.path]) {
          toggleDirectory(row.chainPaths)
        } else if (rows[curIdx + 1] && rows[curIdx + 1].depth > row.depth) {
          setFocusedPath(rows[curIdx + 1].path)
          rowRefs.current.get(rows[curIdx + 1].path)?.focus()
        }
      }
    } else if (e.key === "ArrowLeft" && curIdx >= 0) {
      const row = rows[curIdx]
      e.preventDefault()
      if (row.type === "dir" && expandedDirs[row.path]) {
        toggleDirectory(row.chainPaths)
      } else if (row.parentPath) {
        // Jump to parent directory row
        const parentRow = rows.find(
          (r) => r.type === "dir" && (r.path === row.parentPath || r.chainPaths.includes(row.parentPath))
        )
        if (parentRow) {
          setFocusedPath(parentRow.path)
          rowRefs.current.get(parentRow.path)?.focus()
        }
      }
    } else if (e.key === "Enter" && curIdx >= 0) {
      const row = rows[curIdx]
      e.preventDefault()
      if (row.type === "dir") toggleDirectory(row.chainPaths)
      else onOpenFile(row.path)
    }
  }
  return { handleTreeKeyDown, openContextMenu }
}
