"use client"

import { useCallback, useEffect, useState } from "react"
import { ArrowLeft, Check, ChevronRight, Loader2, RefreshCw } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"
import {
  fileBreadcrumbParent,
  fileBreadcrumbs,
  type FileBreadcrumb,
} from "@/components/right-panel/files/file-path"
import { cn } from "@/lib/utils"

interface BreadcrumbEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
  ignored?: boolean
}

interface FileBreadcrumbsProps {
  workspaceRoot: string
  projectName: string
  /** Current path ("" for workspace root). */
  relativePath: string
  /** Deepest visible path, including descendants retained after navigating up. */
  trail: string
  onNavigateFolder: (relativePath: string) => void
  onOpenFile: (relativePath: string) => void
}

function pathSegmentLabel(path: string, projectName: string): string {
  if (!path) return projectName
  const idx = path.lastIndexOf("/")
  return idx === -1 ? path : path.slice(idx + 1)
}

function FolderContentsMenu({
  workspaceRoot,
  projectName,
  currentFilePath,
  crumb,
  onOpenFile,
}: {
  workspaceRoot: string
  projectName: string
  currentFilePath: string
  crumb: FileBreadcrumb
  onOpenFile: (relativePath: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [directoryPath, setDirectoryPath] = useState(crumb.path)
  const [entries, setEntries] = useState<BreadcrumbEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadDirectory = useCallback(
    async (targetDir: string) => {
      setLoading(true)
      setError(null)
      try {
        const params = new URLSearchParams({
          root: workspaceRoot,
          path: targetDir || ".",
        })
        const res = await fetch(`/api/workspace/tree?${params.toString()}`)
        const data = await res.json()
        if (!res.ok) {
          setError(data.error || "Failed to load folder")
          setEntries([])
        } else {
          setEntries((data.entries || []) as BreadcrumbEntry[])
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load folder")
        setEntries([])
      } finally {
        setLoading(false)
      }
    },
    [workspaceRoot]
  )

  useEffect(() => {
    if (!open) return
    void loadDirectory(directoryPath)
  }, [open, directoryPath, loadDirectory])

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (nextOpen) {
      setDirectoryPath(crumb.path)
    }
  }

  const parentPath = fileBreadcrumbParent(directoryPath)
  const canGoBack =
    directoryPath !== crumb.path &&
    parentPath !== null &&
    (crumb.path === "" ||
      parentPath === crumb.path ||
      parentPath.startsWith(`${crumb.path}/`))

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Browse ${crumb.label}`}
          className="mx-0.5 flex h-5 w-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/60 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-foreground transition-colors"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        className="w-60 max-h-80 overflow-y-auto bg-popover border-border p-1"
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" && canGoBack && parentPath !== null) {
            e.preventDefault()
            e.stopPropagation()
            setDirectoryPath(parentPath)
          }
        }}
      >
        {canGoBack && parentPath !== null && (
          <>
            <DropdownMenuItem
              onSelect={(e) => {
                e.preventDefault()
                setDirectoryPath(parentPath)
              }}
              className="text-xs gap-2 cursor-pointer text-muted-foreground"
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                Back to {pathSegmentLabel(parentPath, projectName)}
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}

        {loading && entries.length === 0 ? (
          <div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Loading folder…</span>
          </div>
        ) : error ? (
          <DropdownMenuItem
            onSelect={(e) => {
              e.preventDefault()
              void loadDirectory(directoryPath)
            }}
            className="text-xs gap-2 cursor-pointer text-destructive"
          >
            <RefreshCw className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">Retry loading folder</span>
          </DropdownMenuItem>
        ) : entries.length === 0 ? (
          <div className="px-2 py-3 text-xs text-muted-foreground text-center">
            This folder is empty.
          </div>
        ) : (
          entries.map((entry) => {
            const isCurrent = entry.type === "file" && entry.relativePath === currentFilePath
            if (entry.type === "dir") {
              return (
                <DropdownMenuItem
                  key={entry.relativePath}
                  onSelect={(e) => {
                    e.preventDefault()
                    setDirectoryPath(entry.relativePath)
                  }}
                  title={entry.relativePath}
                  className={cn(
                    "text-xs gap-2 cursor-pointer justify-between",
                    entry.ignored && "opacity-60"
                  )}
                >
                  <span className="flex items-center gap-2 min-w-0 flex-1">
                    <FileEntryIcon
                      pathValue={entry.relativePath}
                      kind="dir"
                      ignored={entry.ignored}
                    />
                    <span className="truncate">{entry.name}</span>
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0" />
                </DropdownMenuItem>
              )
            }
            return (
              <DropdownMenuItem
                key={entry.relativePath}
                onSelect={() => {
                  setOpen(false)
                  onOpenFile(entry.relativePath)
                }}
                title={entry.relativePath}
                className={cn(
                  "text-xs gap-2 cursor-pointer justify-between",
                  isCurrent && "bg-accent/70 font-medium",
                  entry.ignored && "opacity-60"
                )}
              >
                <span className="flex items-center gap-2 min-w-0 flex-1">
                  <FileEntryIcon
                    pathValue={entry.relativePath}
                    kind="file"
                    ignored={entry.ignored}
                  />
                  <span className="truncate">{entry.name}</span>
                </span>
                {isCurrent && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
              </DropdownMenuItem>
            )
          })
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function FileBreadcrumbs({
  workspaceRoot,
  projectName,
  relativePath,
  trail,
  onNavigateFolder,
  onOpenFile,
}: FileBreadcrumbsProps) {
  const breadcrumbs = fileBreadcrumbs(projectName, trail)
  const normalizedCurrent = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
  const currentIndex = breadcrumbs.findIndex((c) => c.path === normalizedCurrent)

  return (
    <nav aria-label="File path" className="flex h-full items-center">
      <ol className="flex items-center text-xs">
        {breadcrumbs.map((crumb, index) => {
          const isCurrent = index === currentIndex
          const isLast = index === breadcrumbs.length - 1
          const isDescendant = currentIndex !== -1 && index > currentIndex

          return (
            <li
              key={crumb.path || "__project__"}
              data-file-crumb
              data-current-file-crumb={isCurrent ? "true" : "false"}
              className="flex min-w-0 shrink-0 items-center"
            >
              {isCurrent ? (
                <span
                  aria-current="page"
                  title={crumb.path || projectName}
                  className="block max-w-44 truncate rounded-sm px-1 font-medium text-foreground"
                >
                  {crumb.label}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onNavigateFolder(crumb.path)}
                  title={crumb.path || projectName}
                  className={cn(
                    "block max-w-40 cursor-pointer truncate rounded-sm px-1 text-left transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    isDescendant ? "text-muted-foreground/60" : "text-muted-foreground"
                  )}
                >
                  {crumb.label}
                </button>
              )}

              {!isLast && (
                <FolderContentsMenu
                  workspaceRoot={workspaceRoot}
                  projectName={projectName}
                  currentFilePath={normalizedCurrent}
                  crumb={crumb}
                  onOpenFile={onOpenFile}
                />
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
