import { type FilesystemBrowseEntry, type FilesystemBrowseResult } from "@/shared/workspace/filesystem-browse"

export const BROWSE_CACHE_TTL_MS = 5_000
export const EMPTY_ENTRIES: ReadonlyArray<FilesystemBrowseEntry> = []

export interface CachedBrowseEntry {
  readonly result: FilesystemBrowseResult | null
  readonly missing: boolean
  readonly error: string | null
  readonly fetchedAt: number
}

export const browseCache = new Map<string, CachedBrowseEntry>()

export function mapNodePlatform(nodePlatform: string | undefined): string {
  if (nodePlatform === "win32") return "Win32"
  if (nodePlatform === "darwin") return "MacIntel"
  if (nodePlatform === "linux") return "Linux"
  return typeof navigator === "undefined" ? "" : navigator.platform
}

export function cacheKey(directoryPath: string, cwd: string | null | undefined): string {
  return `${directoryPath}\0${cwd ?? ""}`
}

export async function fetchBrowseDirectory(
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
