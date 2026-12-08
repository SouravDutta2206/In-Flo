"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CornerLeftUp,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
} from "lucide-react"
import { cn } from "@/lib/utils"
import {
  appendBrowsePathSegment,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getAddProjectInitialQuery,
  getBrowseDirectoryPath,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
  getLocalFileManagerName,
  hasTrailingPathSeparator,
  isExplicitRelativePath,
  isMacPlatform,
  resolvePastedPath,
  resolveProjectPathForDispatch,
  type FilesystemBrowseEntry,
  type FilesystemBrowseResult,
} from "@/lib/filesystem-browse"

const BROWSE_CACHE_TTL_MS = 5_000
const EMPTY_ENTRIES: ReadonlyArray<FilesystemBrowseEntry> = []

interface CachedBrowseEntry {
  readonly result: FilesystemBrowseResult | null
  readonly missing: boolean
  readonly error: string | null
  readonly fetchedAt: number
}

const browseCache = new Map<string, CachedBrowseEntry>()

function mapNodePlatform(nodePlatform: string | undefined): string {
  if (nodePlatform === "win32") return "Win32"
  if (nodePlatform === "darwin") return "MacIntel"
  if (nodePlatform === "linux") return "Linux"
  return typeof navigator === "undefined" ? "" : navigator.platform
}

function cacheKey(directoryPath: string, cwd: string | null | undefined): string {
  return `${directoryPath}\0${cwd ?? ""}`
}

async function fetchBrowseDirectory(
  directoryPath: string,
  cwd: string | null | undefined,
  signal?: AbortSignal
): Promise<CachedBrowseEntry> {
  const key = cacheKey(directoryPath, cwd)
  const cached = browseCache.get(key)
  if (cached && Date.now() - cached.fetchedAt < BROWSE_CACHE_TTL_MS) {
    return cached
  }

  const params = new URLSearchParams({ partialPath: directoryPath })
  if (cwd) params.set("cwd", cwd)

  const res = await fetch(`/api/workspace?${params.toString()}`, {
    signal,
    cache: "no-store",
  })

  if (res.status === 404) {
    const entry: CachedBrowseEntry = {
      result: null,
      missing: true,
      error: null,
      fetchedAt: Date.now(),
    }
    browseCache.set(key, entry)
    return entry
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const entry: CachedBrowseEntry = {
      result: null,
      missing: false,
      error: typeof body.error === "string" ? body.error : "Could not read directory.",
      fetchedAt: Date.now(),
    }
    return entry
  }

  const data = (await res.json()) as {
    parentPath?: string
    current?: string
    entries?: FilesystemBrowseEntry[]
    directories?: Array<{ name: string; path: string }>
    platform?: string
  }

  const entries: ReadonlyArray<FilesystemBrowseEntry> = Array.isArray(data.entries)
    ? data.entries
    : (data.directories ?? []).map((d) => ({ name: d.name, fullPath: d.path }))

  const entry: CachedBrowseEntry = {
    result: {
      parentPath: data.parentPath ?? data.current ?? directoryPath,
      entries,
      platform: data.platform,
    },
    missing: false,
    error: null,
    fetchedAt: Date.now(),
  }
  browseCache.set(key, entry)
  return entry
}

type BrowseRow =
  | { readonly kind: "up"; readonly value: "browse:up" }
  | { readonly kind: "dir"; readonly value: string; readonly entry: FilesystemBrowseEntry }

export interface FolderBrowserProps {
  /** Starting folder path (will be normalized with a trailing separator, defaults to `~/`) */
  initialPath?: string | null
  /** Optional current workspace cwd for resolving relative paths (`./`, `../`) */
  currentCwd?: string | null
  /** Allow creating a non-existent folder on submit ("Create & Add") */
  allowCreate?: boolean
  /** Submit button label when folder exists */
  submitLabel?: string
  /** Submit button label when folder will be created */
  createLabel?: string
  /** Input placeholder */
  placeholder?: string
  /** Leading icon when onBack is not provided */
  icon?: "add" | "folder"
  /** Optional Back callback (shows back arrow & enables Backspace on empty input) */
  onBack?: () => void
  /** Optional Escape callback */
  onClose?: () => void
  /** Called when user submits a folder path */
  onSubmit: (
    resolvedPath: string,
    meta: { createIfMissing: boolean }
  ) => Promise<void> | void
  /** Extra classes for the scrollable directory list */
  listClassName?: string
  /** Auto-focus the input on mount (default: true) */
  autoFocus?: boolean
  /** Controlled query override when embedded inside another input (optional) */
  className?: string
}

export function FolderBrowser({
  initialPath,
  currentCwd = null,
  allowCreate = true,
  submitLabel = "Add",
  createLabel = "Create & Add",
  placeholder = "Enter project path (e.g. ~/projects/my-app)",
  icon = "add",
  onBack,
  onClose,
  onSubmit,
  listClassName,
  autoFocus = true,
  className,
}: FolderBrowserProps) {
  const [query, setQuery] = useState(() => getAddProjectInitialQuery(initialPath))
  const [platform, setPlatform] = useState<string>(() =>
    typeof navigator === "undefined" ? "" : navigator.platform
  )
  const [browseResult, setBrowseResult] = useState<FilesystemBrowseResult | null>(null)
  const [browseError, setBrowseError] = useState<string | null>(null)
  const [isBrowsePending, setIsBrowsePending] = useState(false)
  const [highlightedValue, setHighlightedValue] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [isPickingNative, setIsPickingNative] = useState(false)
  const [hasNativePicker, setHasNativePicker] = useState(false)

  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const browseNavigationRef = useRef<ReturnType<typeof createBrowseNavigationCoordinator> | null>(
    null
  )
  if (browseNavigationRef.current === null) {
    browseNavigationRef.current = createBrowseNavigationCoordinator()
  }

  useEffect(() => {
    setHasNativePicker(Boolean(typeof window !== "undefined" && window.infloDesktop?.pickDirectory))
  }, [])

  useEffect(() => {
    const coordinator = browseNavigationRef.current
    return () => {
      coordinator?.invalidate()
    }
  }, [])

  useEffect(() => {
    if (autoFocus) {
      requestAnimationFrame(() => {
        const input = inputRef.current
        if (!input) return
        input.focus()
        const len = input.value.length
        input.setSelectionRange(len, len)
      })
    }
  }, [autoFocus])

  const browsePath = useMemo(
    () => getFilesystemBrowsePath(query, platform, true),
    [query, platform]
  )

  const relativePathNeedsCwd =
    isExplicitRelativePath(query.trim()) && (!currentCwd || currentCwd.trim().length === 0)

  const hasBrowseTarget =
    browsePath.isBrowsing && browsePath.directoryPath.length > 0 && !relativePathNeedsCwd

  // Live-fetch directory entries whenever browsePath.directoryPath changes
  useEffect(() => {
    if (!hasBrowseTarget) {
      setBrowseResult(null)
      setBrowseError(null)
      setIsBrowsePending(false)
      return
    }

    const dirPath = browsePath.directoryPath
    const cached = browseCache.get(cacheKey(dirPath, currentCwd))
    if (cached && Date.now() - cached.fetchedAt < BROWSE_CACHE_TTL_MS) {
      setBrowseResult(cached.result)
      setBrowseError(cached.error)
      setIsBrowsePending(false)
      if (cached.result?.platform) {
        setPlatform(mapNodePlatform(cached.result.platform))
      }
      return
    }

    const controller = new AbortController()
    setIsBrowsePending(true)
    setBrowseError(null)

    void fetchBrowseDirectory(dirPath, currentCwd, controller.signal)
      .then((entry) => {
        if (controller.signal.aborted) return
        setBrowseResult(entry.result)
        setBrowseError(entry.error)
        setIsBrowsePending(false)
        if (entry.result?.platform) {
          setPlatform(mapNodePlatform(entry.result.platform))
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setBrowseResult(null)
        setBrowseError(err instanceof Error ? err.message : "Could not read directory.")
        setIsBrowsePending(false)
      })

    return () => {
      controller.abort()
    }
  }, [hasBrowseTarget, browsePath.directoryPath, currentCwd])

  const browseEntries = browseResult?.entries ?? EMPTY_ENTRIES

  const { visibleEntries, exactEntry } = useMemo(
    () => filterFilesystemBrowseEntries(browseEntries, browsePath.filterQuery),
    [browseEntries, browsePath.filterQuery]
  )

  const canBrowseUp = !relativePathNeedsCwd && browsePath.canBrowseUp

  const visibleRows = useMemo<BrowseRow[]>(() => {
    if (!browsePath.isBrowsing || relativePathNeedsCwd) return []
    const rows: BrowseRow[] = []
    if (canBrowseUp) {
      rows.push({ kind: "up", value: "browse:up" })
    }
    for (const entry of visibleEntries) {
      rows.push({ kind: "dir", value: `browse:${entry.fullPath}`, entry })
    }
    return rows
  }, [browsePath.isBrowsing, relativePathNeedsCwd, canBrowseUp, visibleEntries])

  // Clear stale highlight if the highlighted item is no longer visible
  useEffect(() => {
    if (highlightedValue !== null && !visibleRows.some((r) => r.value === highlightedValue)) {
      setHighlightedValue(null)
    }
  }, [highlightedValue, visibleRows])

  const prefetchDirectory = useCallback(
    async (partialPath: string) => {
      if (!partialPath) return
      try {
        await fetchBrowseDirectory(partialPath, currentCwd)
      } catch {
        // ignore prefetch errors; live effect handles display
      }
    },
    [currentCwd]
  )

  const browseTo = useCallback(
    async (name: string) => {
      const nextQuery = appendBrowsePathSegment(browsePath.directoryPath, name)
      const nextDir = getBrowseDirectoryPath(nextQuery)
      await browseNavigationRef.current?.run(
        () => prefetchDirectory(nextDir),
        () => {
          setHighlightedValue(null)
          setQuery(nextQuery)
          requestAnimationFrame(() => {
            const input = inputRef.current
            if (!input) return
            input.focus()
            const len = nextQuery.length
            input.setSelectionRange(len, len)
          })
        }
      )
    },
    [browsePath.directoryPath, prefetchDirectory]
  )

  const browseUp = useCallback(async () => {
    const parentPath = browsePath.parentPath
    if (parentPath === null) return
    await browseNavigationRef.current?.run(
      () => prefetchDirectory(parentPath),
      () => {
        setHighlightedValue(null)
        setQuery(parentPath)
        requestAnimationFrame(() => {
          const input = inputRef.current
          if (!input) return
          input.focus()
          const len = parentPath.length
          input.setSelectionRange(len, len)
        })
      }
    )
  }, [browsePath.parentPath, prefetchDirectory])

  const hasHighlightedBrowseItem =
    highlightedValue !== null && visibleRows.some((r) => r.value === highlightedValue)

  const isDirectoryListingQuery =
    hasTrailingPathSeparator(query) || /^[a-zA-Z]:$/.test(query.trim())

  const resolvedSubmitPath = isDirectoryListingQuery
    ? (browseResult?.parentPath ?? query.trim())
    : (exactEntry?.fullPath ?? query.trim())

  const canSubmitBrowsePath =
    browsePath.isBrowsing &&
    !relativePathNeedsCwd &&
    query.trim().length > 0 &&
    !submitting &&
    (allowCreate ||
      (isDirectoryListingQuery ? Boolean(browseResult) : Boolean(exactEntry) || !isBrowsePending))

  const willCreateProjectPath =
    allowCreate &&
    canSubmitBrowsePath &&
    !isBrowsePending &&
    browseError === null &&
    query.trim().length > 0 &&
    !hasHighlightedBrowseItem &&
    (isDirectoryListingQuery ? !browseResult : exactEntry === null)

  const useMetaForMod =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform)
  const submitModifierLabel = useMetaForMod ? "\u2318" : "Ctrl"
  const activeSubmitLabel = willCreateProjectPath ? createLabel : submitLabel
  const submitShortcutLabel = hasHighlightedBrowseItem
    ? `${submitModifierLabel} Enter`
    : "Enter"

  const handleSubmitPath = useCallback(
    async (rawPath: string, createIfMissing: boolean) => {
      const trimmed = rawPath.trim()
      if (!trimmed || submitting) return
      const resolved = resolveProjectPathForDispatch(trimmed, currentCwd, platform)
      if (!resolved) return
      setSubmitting(true)
      try {
        // Invalidate cache if we may create a folder so subsequent opens see it
        if (createIfMissing) {
          browseCache.clear()
        }
        await onSubmit(resolved, { createIfMissing })
      } finally {
        setSubmitting(false)
      }
    },
    [currentCwd, onSubmit, platform, submitting]
  )

  const handleOpenInFileManager = async () => {
    if (!hasNativePicker || isPickingNative || submitting) return
    const pickDirectory = window.infloDesktop?.pickDirectory
    if (!pickDirectory) return

    const trimmedQuery = query.trim()
    let initialNativePath: string | undefined
    if (trimmedQuery.length > 0) {
      const candidate = hasTrailingPathSeparator(query)
        ? (browseResult?.parentPath ?? trimmedQuery)
        : browsePath.directoryPath || trimmedQuery
      const resolved = resolveProjectPathForDispatch(candidate, currentCwd, platform)
      if (resolved && !resolved.startsWith("~/")) {
        initialNativePath = resolved
      }
    }

    setIsPickingNative(true)
    try {
      const picked = await pickDirectory(initialNativePath)
      if (picked) {
        await handleSubmitPath(picked, false)
      }
    } finally {
      setIsPickingNative(false)
    }
  }

  const scrollRowIntoView = (value: string) => {
    const el = rowRefs.current.get(value)
    if (el) {
      el.scrollIntoView({ block: "nearest" })
    }
  }

  const handleQueryChange = (nextValue: string) => {
    browseNavigationRef.current?.invalidate()
    setHighlightedValue(null)
    const resolved = resolvePastedPath(query, nextValue)
    setQuery(resolved)
  }

  const isPrimaryModifierPressed = (e: React.KeyboardEvent<HTMLInputElement>): boolean =>
    useMetaForMod ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }

    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      onClose?.()
      return
    }

    // Enter / Ctrl+Enter (Cmd+Enter on macOS)
    if (e.key === "Enter") {
      const shouldSubmit =
        canSubmitBrowsePath && (!hasHighlightedBrowseItem || isPrimaryModifierPressed(e))

      if (shouldSubmit) {
        e.preventDefault()
        e.stopPropagation()
        void handleSubmitPath(resolvedSubmitPath, willCreateProjectPath)
        return
      }

      if (hasHighlightedBrowseItem) {
        e.preventDefault()
        e.stopPropagation()
        if (highlightedValue === "browse:up") {
          void browseUp()
        } else {
          const row = visibleRows.find((r) => r.value === highlightedValue)
          if (row && row.kind === "dir") {
            void browseTo(row.entry.name)
          }
        }
        return
      }
      return
    }

    if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return

    // Backspace on empty input pops back when embedded in a submenu
    if (e.key === "Backspace" && query === "" && onBack && !e.repeat) {
      e.preventDefault()
      onBack()
      return
    }

    // Shell-style Tab completion (exact T3 Code behavior)
    if (e.key === "Tab" && browsePath.isBrowsing && !relativePathNeedsCwd) {
      if (highlightedValue === "browse:up") {
        e.preventDefault()
        void browseUp()
        return
      }
      const highlightedDir = visibleRows.find(
        (r): r is Extract<BrowseRow, { kind: "dir" }> =>
          r.kind === "dir" && r.value === highlightedValue
      )
      const completion = highlightedDir
        ? { name: highlightedDir.entry.name, isComplete: true }
        : getFilesystemBrowseTabCompletion(visibleEntries, browsePath.filterQuery)

      if (completion?.isComplete) {
        e.preventDefault()
        void browseTo(completion.name)
      } else if (completion) {
        e.preventDefault()
        setHighlightedValue(null)
        const completed = `${browsePath.directoryPath}${completion.name}`
        setQuery(completed)
      } else if (isBrowsePending) {
        e.preventDefault()
      }
      return
    }

    // ArrowDown / ArrowUp directory navigation
    if (e.key === "ArrowDown" && visibleRows.length > 0) {
      e.preventDefault()
      const currentIdx = highlightedValue
        ? visibleRows.findIndex((r) => r.value === highlightedValue)
        : -1
      const nextIdx = currentIdx < visibleRows.length - 1 ? currentIdx + 1 : 0
      const nextRow = visibleRows[nextIdx]
      if (nextRow) {
        setHighlightedValue(nextRow.value)
        scrollRowIntoView(nextRow.value)
      }
      return
    }

    if (e.key === "ArrowUp" && visibleRows.length > 0) {
      e.preventDefault()
      if (highlightedValue === null) {
        const lastRow = visibleRows[visibleRows.length - 1]
        if (lastRow) {
          setHighlightedValue(lastRow.value)
          scrollRowIntoView(lastRow.value)
        }
        return
      }
      const currentIdx = visibleRows.findIndex((r) => r.value === highlightedValue)
      if (currentIdx <= 0) {
        setHighlightedValue(null)
        return
      }
      const prevRow = visibleRows[currentIdx - 1]
      if (prevRow) {
        setHighlightedValue(prevRow.value)
        scrollRowIntoView(prevRow.value)
      }
    }
  }

  const fileManagerName = getLocalFileManagerName(
    typeof navigator === "undefined" ? platform : navigator.platform
  )

  // Dynamic input end padding so typed paths never overlap the inline submit button
  const inputEndPaddingClass = willCreateProjectPath
    ? "pr-36"
    : hasHighlightedBrowseItem
      ? "pr-32"
      : "pr-24"

  return (
    <div className={cn("flex flex-col bg-popover text-popover-foreground", className)}>
      {/* Top path input bar with inline trailing submit button (T3 Code CommandPalette style) */}
      <div className="relative flex items-center border-b border-border/80">
        <div className="flex items-center pl-2.5 text-muted-foreground shrink-0">
          {onBack ? (
            <button
              type="button"
              onClick={onBack}
              aria-label="Back"
              title="Back (Backspace on empty)"
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
          ) : icon === "add" ? (
            <FolderPlus className="h-4 w-4 ml-0.5" />
          ) : (
            <Folder className="h-4 w-4 ml-0.5" />
          )}
        </div>

        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => handleQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label="Project folder path"
          spellCheck={false}
          autoComplete="off"
          className={cn(
            "h-10 w-full min-w-0 bg-transparent pl-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:outline-none",
            inputEndPaddingClass
          )}
        />

        <button
          type="button"
          disabled={!canSubmitBrowsePath}
          onMouseDown={(e) => {
            // Keep focus in the path input when clicking the inline submit button
            e.preventDefault()
          }}
          onClick={() => void handleSubmitPath(resolvedSubmitPath, willCreateProjectPath)}
          title={`${activeSubmitLabel} (${submitShortcutLabel})`}
          aria-label={`${activeSubmitLabel} (${submitShortcutLabel})`}
          className={cn(
            "absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-6 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-2xs font-medium text-foreground shadow-xs transition-colors",
            "hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-45"
          )}
        >
          {submitting ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <>
              <span>{activeSubmitLabel}</span>
              <kbd className="pointer-events-none inline-flex items-center rounded bg-muted px-1 py-px font-mono text-[10px] font-normal text-muted-foreground">
                {submitShortcutLabel}
              </kbd>
            </>
          )}
        </button>
      </div>

      {/* Live directory listing */}
      <div
        ref={listRef}
        onMouseLeave={() => setHighlightedValue(null)}
        className={cn("max-h-64 min-h-[11rem] overflow-y-auto p-1.5", listClassName)}
      >
        {browseError ? (
          <div role="alert" className="px-3 py-6 text-center text-xs text-destructive">
            {browseError}
          </div>
        ) : relativePathNeedsCwd ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            Relative paths require an active project.
          </div>
        ) : !browsePath.isBrowsing ? (
          <div className="px-3 py-6 text-center text-xs text-muted-foreground">
            Enter an absolute path (e.g. <span className="font-mono">D:\Projects\</span> or{" "}
            <span className="font-mono">~/</span>) to browse folders.
          </div>
        ) : isBrowsePending && browseResult === null ? (
          <div
            role="status"
            className="flex items-center justify-center gap-2 px-3 py-8 text-xs text-muted-foreground"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Loading folders...</span>
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-muted-foreground">
            {willCreateProjectPath
              ? "Press Enter to create this folder and add it as a project."
              : browsePath.filterQuery
                ? "No matching folders."
                : "No subdirectories."}
          </div>
        ) : (
          <div role="listbox" aria-label="Directories" className="space-y-0.5">
            <div className="flex items-center justify-between px-2 py-1 text-3xs font-medium text-muted-foreground">
              <span>Directories</span>
              {isBrowsePending && (
                <Loader2 className="h-3 w-3 animate-spin text-muted-foreground/70" />
              )}
            </div>

            {visibleRows.map((row) => {
              const isHighlighted = highlightedValue === row.value
              if (row.kind === "up") {
                return (
                  <button
                    key={row.value}
                    ref={(el) => {
                      if (el) rowRefs.current.set(row.value, el)
                      else rowRefs.current.delete(row.value)
                    }}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    onMouseMove={() => {
                      if (highlightedValue !== row.value) setHighlightedValue(row.value)
                    }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void browseUp()}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                      isHighlighted
                        ? "bg-accent text-accent-foreground"
                        : "text-foreground/90 hover:bg-accent/60"
                    )}
                  >
                    <CornerLeftUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate font-mono">..</span>
                  </button>
                )
              }

              return (
                <button
                  key={row.value}
                  ref={(el) => {
                    if (el) rowRefs.current.set(row.value, el)
                    else rowRefs.current.delete(row.value)
                  }}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  onMouseMove={() => {
                    if (highlightedValue !== row.value) setHighlightedValue(row.value)
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void browseTo(row.entry.name)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                    isHighlighted
                      ? "bg-accent text-accent-foreground"
                      : "text-foreground/90 hover:bg-accent/60"
                  )}
                >
                  <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{row.entry.name}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Footer keyboard hints + native file manager action (T3 Code CommandFooter style) */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/30 px-2.5 py-1.5 text-3xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="inline-flex items-center gap-1">
            <kbd className="inline-flex h-4 items-center rounded border border-border/70 bg-background px-1 font-mono text-[10px]">
              <ArrowUp className="h-2.5 w-2.5" />
            </kbd>
            <kbd className="inline-flex h-4 items-center rounded border border-border/70 bg-background px-1 font-mono text-[10px]">
              <ArrowDown className="h-2.5 w-2.5" />
            </kbd>
            <span>Navigate</span>
          </span>

          <span className="inline-flex items-center gap-1">
            <kbd className="inline-flex h-4 items-center rounded border border-border/70 bg-background px-1 font-mono text-[10px]">
              Tab
            </kbd>
            <span>Complete</span>
          </span>

          {hasHighlightedBrowseItem && (
            <span className="inline-flex items-center gap-1">
              <kbd className="inline-flex h-4 items-center rounded border border-border/70 bg-background px-1 font-mono text-[10px]">
                Enter
              </kbd>
              <span>Open</span>
            </span>
          )}
        </div>

        {hasNativePicker && (
          <button
            type="button"
            disabled={isPickingNative || submitting}
            onClick={() => void handleOpenInFileManager()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-3xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-colors disabled:opacity-50"
          >
            <FolderOpen className="h-3 w-3 shrink-0" />
            <span>Open in {fileManagerName}</span>
          </button>
        )}
      </div>
    </div>
  )
}
