export interface FilesystemBrowseEntry {
  readonly name: string
  readonly fullPath: string
}
export interface FilesystemBrowseResult {
  readonly parentPath: string
  readonly entries: ReadonlyArray<FilesystemBrowseEntry>
  readonly platform?: string
}
export interface FilesystemBrowsePathState {
  readonly isBrowsing: boolean
  readonly directoryPath: string
  readonly filterQuery: string
  readonly parentPath: string | null
  readonly canBrowseUp: boolean
}

const isWindowsPlatform = (p: string) => /^win(dows)?/i.test(p)
export const isMacPlatform = (p: string) => /mac|darwin|iphone|ipad|ipod/i.test(p)
export const getLocalFileManagerName = (p: string) =>
  isMacPlatform(p) ? "Finder" : isWindowsPlatform(p) ? "Explorer" : "Files"

const isWindowsDrivePath = (v: string) => /^[a-zA-Z]:([/\\]|$)/.test(v)
const isUncPath = (v: string) => v.startsWith("\\\\")
const isWindowsAbsolutePath = (v: string) => isUncPath(v) || isWindowsDrivePath(v)
const isAbsolutePath = (v: string) => v.startsWith("/") || isWindowsAbsolutePath(v)
export const isExplicitRelativePath = (v: string) =>
  v === "." ||
  v === ".." ||
  v.startsWith("./") ||
  v.startsWith("../") ||
  v.startsWith(".\\") ||
  v.startsWith("..\\")

const collapsePosixRoot = (v: string, platform: string) =>
  isWindowsPlatform(platform) ? v : v.replace(/^\/{2,}/, "/")
const isRootPath = (v: string) => v === "/" || v === "\\" || /^[a-zA-Z]:[/\\]$/.test(v)

function trimTrailingPathSeparators(value: string): string {
  if (!value || isRootPath(value)) return value
  const trimmed = value.startsWith("/") ? value.replace(/\/+$/g, "") : value.replace(/[\\/]+$/g, "")
  if (!trimmed) return value
  return /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed
}

const normalizeProjectPathForDispatch = (v: string) => trimTrailingPathSeparators(v.trim())
const getAbsolutePathKind = (v: string): "unix" | "windows" | null =>
  isWindowsDrivePath(v) || isUncPath(v) ? "windows" : v.startsWith("/") ? "unix" : null
const preferredPathSeparator = (v: string): "/" | "\\" => {
  const kind = getAbsolutePathKind(v)
  return kind === "windows" ? "\\" : kind === "unix" ? "/" : v.includes("\\") ? "\\" : "/"
}
export const hasTrailingPathSeparator = (v: string) =>
  (getAbsolutePathKind(v) === "unix" ? /\/$/ : /[\\/]$/).test(v)
const splitPathSegments = (v: string, sep: "/" | "\\") =>
  v.split(sep === "/" ? /\/+/ : /[\\/]+/).filter(Boolean)
const getLastPathSeparatorIndex = (v: string) =>
  getAbsolutePathKind(v) === "unix" ? v.lastIndexOf("/") : Math.max(v.lastIndexOf("/"), v.lastIndexOf("\\"))

function splitAbsolutePath(
  value: string
): { root: string; separator: "/" | "\\"; segments: string[] } | null {
  if (isWindowsDrivePath(value)) {
    const root = `${value.slice(0, 2)}\\`
    return { root, separator: "\\", segments: splitPathSegments(value.slice(root.length), "\\") }
  }
  if (isUncPath(value) || /^\/\/(?!\/)/.test(value)) {
    const separator = isUncPath(value) ? "\\" : "/"
    const [server, share, ...segments] = splitPathSegments(value, separator)
    return server && share
      ? { root: `${separator}${separator}${server}${separator}${share}${separator}`, separator, segments }
      : null
  }
  if (value.startsWith("/"))
    return { root: "/", separator: "/", segments: splitPathSegments(value.slice(1), "/") }
  return null
}

const isFilesystemBrowseQuery = (v: string, platform = "") =>
  v.startsWith("./") ||
  v.startsWith("../") ||
  v.startsWith(".\\") ||
  v.startsWith("..\\") ||
  v.startsWith("/") ||
  v.startsWith("~/") ||
  (isWindowsPlatform(platform) && isWindowsAbsolutePath(v))

export function resolveProjectPathForDispatch(
  value: string,
  cwd: string | null | undefined,
  platform: string
): string {
  const trimmed = collapsePosixRoot(value.trim(), platform)
  const relativeTo = isExplicitRelativePath(trimmed) ? cwd : null
  const base =
    !relativeTo && trimmed.startsWith("~/")
      ? { root: "~/", separator: "/" as const, segments: splitPathSegments(trimmed.slice(2), "/") }
      : splitAbsolutePath(normalizeProjectPathForDispatch(relativeTo || trimmed))
  if (!base) return normalizeProjectPathForDispatch(trimmed)

  const segments = relativeTo
    ? [...base.segments, ...splitPathSegments(trimmed, base.separator)]
    : base.segments
  if (!relativeTo && !segments.some((s) => s === "." || s === ".."))
    return normalizeProjectPathForDispatch(trimmed)

  const nextSegments: string[] = []
  for (const segment of segments) {
    if (segment === ".") continue
    if (segment === "..") {
      const last = nextSegments.at(-1)
      if (base.root === "~/" && (last === undefined || last === "..")) nextSegments.push(segment)
      else nextSegments.pop()
    } else {
      nextSegments.push(segment)
    }
  }
  return normalizeProjectPathForDispatch(`${base.root}${nextSegments.join(base.separator)}`)
}

export function getBrowseDirectoryPath(currentPath: string): string {
  if (hasTrailingPathSeparator(currentPath)) return currentPath
  const idx = getLastPathSeparatorIndex(currentPath)
  return idx < 0 ? currentPath : currentPath.slice(0, idx + 1)
}

export function appendBrowsePathSegment(currentPath: string, segment: string): string {
  return `${getBrowseDirectoryPath(currentPath)}${segment}${preferredPathSeparator(currentPath)}`
}

function getBrowseParentPath(currentPath: string): string | null {
  const trimmed = normalizeProjectPathForDispatch(currentPath)
  const abs = splitAbsolutePath(trimmed)
  if (abs) {
    if (abs.segments.length === 0) return null
    if (abs.segments.length === 1) return abs.root
    return `${abs.root}${abs.segments.slice(0, -1).join(abs.separator)}${abs.separator}`
  }
  const idx = getLastPathSeparatorIndex(trimmed)
  if (idx < 0) return null
  if (idx === 2 && /^[a-zA-Z]:/.test(trimmed))
    return `${trimmed.slice(0, 2)}${preferredPathSeparator(currentPath)}`
  return trimmed.slice(0, idx + 1)
}

export function getAddProjectInitialQuery(baseDirectory: string | null | undefined): string {
  const trimmed = baseDirectory?.trim() ?? ""
  if (!trimmed) return "~/"
  const anchored =
    trimmed === "~" || isAbsolutePath(trimmed) || trimmed.startsWith("~/") || isExplicitRelativePath(trimmed)
  const value = anchored ? trimmed : `~/${trimmed}`
  return hasTrailingPathSeparator(value) ? value : `${value}${preferredPathSeparator(value)}`
}

const QUOTED_PATH_AT_END = /(?:'((?:[^']|'\\'')+)'|"([a-zA-Z]:[^"]*|\\\\[^"]*)"|"((?:[^"\\]|\\[\s\S])+)")\s*$/
const SHELL_ESCAPE = /\\([\s'"\\()[\]{}<>|&;$`!*?#~^=])/g
const DOUBLE_QUOTED_ESCAPE = /\\(["\\$`])/g
const isPastedFolderPath = (v: string) => isAbsolutePath(v) || v.startsWith("~/")

export function resolvePastedPath(previous: string, next: string): string {
  const isTyping = next.startsWith(previous) ? next.length === previous.length + 1 : previous.startsWith(next)
  if (isTyping) return next

  const match = QUOTED_PATH_AT_END.exec(next)
  if (match && previous.startsWith(next.slice(0, match.index).trimEnd())) {
    const quoted =
      match[1]?.replaceAll("'\\''", "'") ?? match[2] ?? match[3]?.replace(DOUBLE_QUOTED_ESCAPE, "$1") ?? ""
    if (isPastedFolderPath(quoted)) return quoted
  }

  const candidate = /[/\\]$/.test(previous) && next.startsWith(previous) ? next.slice(previous.length) : next
  if (!isPastedFolderPath(candidate)) return next
  return isWindowsAbsolutePath(candidate) ? candidate : candidate.replace(SHELL_ESCAPE, "$1")
}

export function getFilesystemBrowsePath(
  query: string,
  platform = "",
  enabled = true
): FilesystemBrowsePathState {
  const isBrowsing = enabled && isFilesystemBrowseQuery(query, platform)
  const browseQuery = /^[a-zA-Z]:$/.test(query) ? `${query}\\` : collapsePosixRoot(query, platform)
  const directoryPath = isBrowsing ? getBrowseDirectoryPath(browseQuery) : ""
  const filterQuery =
    isBrowsing && !hasTrailingPathSeparator(browseQuery)
      ? browseQuery.slice(getLastPathSeparatorIndex(browseQuery) + 1)
      : ""
  const parentPath = isBrowsing ? getBrowseParentPath(directoryPath) : null
  return {
    isBrowsing,
    directoryPath,
    filterQuery,
    parentPath,
    canBrowseUp: isBrowsing && hasTrailingPathSeparator(directoryPath) && parentPath !== null,
  }
}

const NON_ASCII_RE = /[^\x00-\x7f]/
const DEFAULT_BOUNDARY_MARKERS: readonly string[] = [" ", "-", "_", ".", "/"]
const ENTRY_BOUNDARY_MARKERS: readonly string[] = [" ", "-", "_", "."]
const normalizeNfcFast = (v: string) => (NON_ASCII_RE.test(v) ? v.normalize("NFC") : v)

function scoreSubsequenceMatch(value: string, query: string): number | null {
  if (!query) return 0
  let queryIndex = 0
  let queryCodePoint = query.codePointAt(0)
  let firstMatch = -1
  let prevMatch = -1
  let gapPenalty = 0

  for (let i = 0, step = 1; i < value.length; i += step) {
    const cp = value.codePointAt(i)!
    step = cp > 0xffff ? 2 : 1
    if (cp !== queryCodePoint) continue
    if (firstMatch === -1) firstMatch = i
    if (prevMatch !== -1) gapPenalty += i - prevMatch - 1
    prevMatch = i + step - 1
    queryIndex += step
    if (queryIndex === query.length) {
      return (
        firstMatch * 2 +
        gapPenalty * 3 +
        (prevMatch - firstMatch + 1 - query.length) +
        Math.min(64, value.length - query.length)
      )
    }
    queryCodePoint = query.codePointAt(queryIndex)
  }
  return null
}

function findBoundaryMatchIndex(value: string, query: string, markers: readonly string[]): number | null {
  for (let idx = value.indexOf(query, 1); idx !== -1; idx = value.indexOf(query, idx + 1)) {
    for (const m of markers) {
      const start = idx - m.length
      if (start >= 0 && value.startsWith(m, start)) return idx
    }
  }
  return null
}

export function scoreQueryMatch(input: {
  value: string
  query: string
  exactBase: number
  prefixBase: number
  boundaryBase: number
  includesBase: number
  fuzzyBase: number
  boundaryMarkers?: readonly string[]
}): number | null {
  const { value, query } = input
  if (!value || !query) return null
  const penalty = Math.min(64, Math.max(0, value.length - query.length))
  if (value === query) return input.exactBase
  if (value.startsWith(query)) return input.prefixBase + penalty
  const boundaryIdx = findBoundaryMatchIndex(value, query, input.boundaryMarkers ?? DEFAULT_BOUNDARY_MARKERS)
  if (boundaryIdx !== null) return input.boundaryBase + boundaryIdx * 2 + penalty
  const includesIdx = value.indexOf(query)
  if (includesIdx !== -1) return input.includesBase + includesIdx * 2 + penalty
  const fuzzy = scoreSubsequenceMatch(value, query)
  return fuzzy !== null ? input.fuzzyBase + fuzzy : null
}

export function filterFilesystemBrowseEntries(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  query: string
): { visibleEntries: FilesystemBrowseEntry[]; exactEntry: FilesystemBrowseEntry | null } {
  const normalizedQuery = normalizeNfcFast(query)
  const lowerQuery = query.toLowerCase()
  const lowerNormalizedQuery = normalizedQuery === query ? lowerQuery : normalizedQuery.toLowerCase()
  const showHidden = query.startsWith(".")
  const scoreEntry = (value: string, q: string) =>
    scoreQueryMatch({
      value,
      query: q,
      exactBase: 0,
      prefixBase: 1000,
      boundaryBase: 2000,
      includesBase: 3000,
      fuzzyBase: 4000,
      boundaryMarkers: ENTRY_BOUNDARY_MARKERS,
    })

  let visibleEntries: FilesystemBrowseEntry[]
  if (!lowerQuery) {
    visibleEntries = entries.filter((e) => showHidden || !e.name.startsWith("."))
  } else {
    const scored: Array<{ entry: FilesystemBrowseEntry; score: number }> = []
    for (const entry of entries) {
      if (!showHidden && entry.name.startsWith(".")) continue
      let score = scoreEntry(entry.name.toLowerCase(), lowerQuery)
      const normName = normalizeNfcFast(entry.name)
      if (normName !== entry.name || lowerNormalizedQuery !== lowerQuery) {
        const normScore = scoreEntry(normName.toLowerCase(), lowerNormalizedQuery)
        score = score === null ? normScore : normScore === null ? score : Math.min(score, normScore)
      }
      if (score !== null) scored.push({ entry, score })
    }
    scored.sort((a, b) => a.score - b.score)
    visibleEntries = scored.map((m) => m.entry)
  }

  let exactEntry: FilesystemBrowseEntry | null = null
  if (query.length > 0) {
    exactEntry = visibleEntries.find((e) => e.name === query) ?? null
    if (!exactEntry) {
      let normMatch: FilesystemBrowseEntry | null = null
      let count = 0
      for (const e of visibleEntries) {
        if (normalizeNfcFast(e.name) === normalizedQuery) {
          normMatch = e
          if (++count > 1) break
        }
      }
      if (count === 1) exactEntry = normMatch
    }
  }
  return { visibleEntries, exactEntry }
}

function sharedNamePrefix(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  lowerQuery: string,
  spell: (name: string) => string
): string | null {
  const first = entries[0]
  if (!first) return null
  const prefixChars = Array.from(spell(first.name))
  const prefixLower = prefixChars.map((ch) => ch.toLowerCase())
  let prefixLen = prefixChars.length
  for (let i = 1; i < entries.length; i++) {
    const chars = Array.from(spell(entries[i].name))
    const maxLen = Math.min(prefixLen, chars.length)
    let len = 0
    while (len < maxLen && prefixLower[len] === chars[len].toLowerCase()) len++
    prefixLen = len
    if (prefixLen === 0) return null
  }
  const name = prefixChars.slice(0, prefixLen).join("")
  const lower = name.toLowerCase()
  return lower.length > lowerQuery.length &&
    entries.every((e) => spell(e.name).toLowerCase().startsWith(lower))
    ? name
    : null
}

export function getFilesystemBrowseTabCompletion(
  visibleEntries: ReadonlyArray<FilesystemBrowseEntry>,
  filterQuery: string
): { readonly name: string; readonly isComplete: boolean } | null {
  const lowerQuery = filterQuery.toLowerCase()
  const lowerNormQuery = normalizeNfcFast(filterQuery).toLowerCase()
  const queryMatchesNorm = lowerNormQuery === lowerQuery
  const prefixEntries = visibleEntries.filter((e) => {
    if (e.name.toLowerCase().startsWith(lowerQuery)) return true
    if (queryMatchesNorm) {
      const norm = normalizeNfcFast(e.name)
      return norm !== e.name && norm.toLowerCase().startsWith(lowerNormQuery)
    }
    return normalizeNfcFast(e.name).toLowerCase().startsWith(lowerNormQuery)
  })
  const [first, ...rest] = prefixEntries
  if (!first) return null
  if (rest.length === 0) return { name: first.name, isComplete: true }
  const rawName = sharedNamePrefix(prefixEntries, lowerQuery, (n) => n)
  if (rawName !== null) return { name: rawName, isComplete: false }
  const composed = sharedNamePrefix(prefixEntries, lowerNormQuery, normalizeNfcFast)
  return composed?.toLowerCase().startsWith(lowerNormQuery) ? { name: composed, isComplete: false } : null
}

export function createBrowseNavigationCoordinator() {
  let generation = 0
  return {
    invalidate: () => {
      generation += 1
    },
    run: async (load: () => Promise<void>, commit: () => void) => {
      const gen = ++generation
      await load()
      if (gen !== generation) return false
      commit()
      return true
    },
  }
}
