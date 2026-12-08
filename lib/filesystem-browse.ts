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

export function isWindowsPlatform(platform: string): boolean {
  return /^win(dows)?/i.test(platform)
}

export function isMacPlatform(platform: string): boolean {
  return /mac|darwin|iphone|ipad|ipod/i.test(platform)
}

export function getLocalFileManagerName(platform: string): string {
  if (isMacPlatform(platform)) return "Finder"
  if (isWindowsPlatform(platform)) return "Explorer"
  return "Files"
}

export function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:([/\\]|$)/.test(value)
}

export function isUncPath(value: string): boolean {
  return value.startsWith("\\\\")
}

export function isWindowsAbsolutePath(value: string): boolean {
  return isUncPath(value) || isWindowsDrivePath(value)
}

export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsAbsolutePath(value)
}

export function isExplicitRelativePath(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\")
  )
}

export function isHostPath(value: string): boolean {
  return isAbsolutePath(value) || value.startsWith("~/") || value.startsWith("~\\")
}

export function collapsePosixRoot(value: string, platform: string): string {
  return isWindowsPlatform(platform) ? value : value.replace(/^\/{2,}/, "/")
}

function isRootPath(value: string): boolean {
  // Bare C: means the current directory on C, not its root; require the drive separator.
  return value === "/" || value === "\\" || /^[a-zA-Z]:[/\\]$/.test(value)
}

function trimTrailingPathSeparators(value: string): string {
  if (value.length === 0 || isRootPath(value)) {
    return value
  }
  const trimmed = value.startsWith("/")
    ? value.replace(/\/+$/g, "")
    : value.replace(/[\\/]+$/g, "")
  if (trimmed.length === 0) {
    return value
  }
  return /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed
}

export function normalizeProjectPathForDispatch(value: string): string {
  return trimTrailingPathSeparators(value.trim())
}

function getAbsolutePathKind(value: string): "unix" | "windows" | null {
  if (isWindowsDrivePath(value) || isUncPath(value)) {
    return "windows"
  }
  if (value.startsWith("/")) {
    return "unix"
  }
  return null
}

export function preferredPathSeparator(value: string): "/" | "\\" {
  const absolutePathKind = getAbsolutePathKind(value)
  if (absolutePathKind === "windows") return "\\"
  if (absolutePathKind === "unix") return "/"
  return value.includes("\\") ? "\\" : "/"
}

export function hasTrailingPathSeparator(value: string): boolean {
  return (getAbsolutePathKind(value) === "unix" ? /\/$/ : /[\\/]$/).test(value)
}

function splitPathSegments(value: string, separator: "/" | "\\"): string[] {
  return value.split(separator === "/" ? /\/+/ : /[\\/]+/).filter(Boolean)
}

function getLastPathSeparatorIndex(value: string): number {
  if (getAbsolutePathKind(value) === "unix") {
    return value.lastIndexOf("/")
  }
  return Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"))
}

function splitAbsolutePath(value: string): {
  root: string
  separator: "/" | "\\"
  segments: string[]
} | null {
  if (isWindowsDrivePath(value)) {
    const root = `${value.slice(0, 2)}\\`
    const segments = splitPathSegments(value.slice(root.length), "\\")
    return { root, separator: "\\", segments }
  }
  if (isUncPath(value) || /^\/\/(?!\/)/.test(value)) {
    const separator = isUncPath(value) ? "\\" : "/"
    const [server, share, ...segments] = splitPathSegments(value, separator)
    if (!server || !share) return null
    return {
      root: `${separator}${separator}${server}${separator}${share}${separator}`,
      separator,
      segments,
    }
  }
  if (value.startsWith("/")) {
    return {
      root: "/",
      separator: "/",
      segments: splitPathSegments(value.slice(1), "/"),
    }
  }
  return null
}

export function isFilesystemBrowseQuery(value: string, platform = ""): boolean {
  const allowWindowsPaths = isWindowsPlatform(platform)
  return (
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\") ||
    value.startsWith("/") ||
    value.startsWith("~/") ||
    (allowWindowsPaths && isWindowsAbsolutePath(value))
  )
}

export function resolveProjectPathForDispatch(
  value: string,
  cwd: string | null | undefined,
  platform: string
): string {
  const trimmedValue = collapsePosixRoot(value.trim(), platform)
  const relativeTo = isExplicitRelativePath(trimmedValue) ? cwd : null
  const base =
    !relativeTo && trimmedValue.startsWith("~/")
      ? {
          root: "~/",
          separator: "/" as const,
          segments: splitPathSegments(trimmedValue.slice(2), "/"),
        }
      : splitAbsolutePath(normalizeProjectPathForDispatch(relativeTo || trimmedValue))
  if (!base) {
    return normalizeProjectPathForDispatch(trimmedValue)
  }
  const segments = relativeTo
    ? [...base.segments, ...splitPathSegments(trimmedValue, base.separator)]
    : base.segments
  if (!relativeTo && !segments.some((segment) => segment === "." || segment === "..")) {
    return normalizeProjectPathForDispatch(trimmedValue)
  }

  const nextSegments: string[] = []
  for (const segment of segments) {
    if (segment === ".") continue
    if (segment === "..") {
      const last = nextSegments.at(-1)
      if (base.root === "~/" && (last === undefined || last === "..")) nextSegments.push(segment)
      else nextSegments.pop()
      continue
    }
    nextSegments.push(segment)
  }

  return normalizeProjectPathForDispatch(`${base.root}${nextSegments.join(base.separator)}`)
}

export function getBrowseLeafPathSegment(currentPath: string): string {
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath)
  return currentPath.slice(lastSeparatorIndex + 1)
}

export function getBrowseDirectoryPath(currentPath: string): string {
  if (hasTrailingPathSeparator(currentPath)) {
    return currentPath
  }
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath)
  return lastSeparatorIndex < 0 ? currentPath : currentPath.slice(0, lastSeparatorIndex + 1)
}

export function ensureBrowseDirectoryPath(currentPath: string): string {
  const trimmed = currentPath.trim()
  if (trimmed.length === 0 || hasTrailingPathSeparator(trimmed)) {
    return trimmed
  }
  return `${trimmed}${preferredPathSeparator(trimmed)}`
}

export function appendBrowsePathSegment(currentPath: string, segment: string): string {
  const separator = preferredPathSeparator(currentPath)
  return `${getBrowseDirectoryPath(currentPath)}${segment}${separator}`
}

export function getBrowseParentPath(currentPath: string): string | null {
  const trimmed = normalizeProjectPathForDispatch(currentPath)
  const absolutePath = splitAbsolutePath(trimmed)
  if (absolutePath) {
    if (absolutePath.segments.length === 0) return null
    if (absolutePath.segments.length === 1) return absolutePath.root
    const parentSegments = absolutePath.segments.slice(0, -1).join(absolutePath.separator)
    return `${absolutePath.root}${parentSegments}${absolutePath.separator}`
  }

  const separator = preferredPathSeparator(currentPath)
  const lastSeparatorIndex = getLastPathSeparatorIndex(trimmed)
  if (lastSeparatorIndex < 0) return null
  if (lastSeparatorIndex === 2 && /^[a-zA-Z]:/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}${separator}`
  }
  return trimmed.slice(0, lastSeparatorIndex + 1)
}

export function canNavigateUp(currentPath: string): boolean {
  return hasTrailingPathSeparator(currentPath) && getBrowseParentPath(currentPath) !== null
}

export function getAddProjectInitialQuery(baseDirectory: string | null | undefined): string {
  const trimmed = baseDirectory?.trim() ?? ""
  if (trimmed.length === 0) return "~/"
  const isAnchored =
    trimmed === "~" ||
    isAbsolutePath(trimmed) ||
    trimmed.startsWith("~/") ||
    isExplicitRelativePath(trimmed)
  return ensureBrowseDirectoryPath(isAnchored ? trimmed : `~/${trimmed}`)
}

// Finder and Explorer copy a path ready for a shell: `'/a b'`, `/a\'s\ b`, or `"C:\a b"`.
const QUOTED_PATH_AT_END =
  /(?:'((?:[^']|'\\'')+)'|"([a-zA-Z]:[^"]*|\\\\[^"]*)"|"((?:[^"\\]|\\[\s\S])+)")\s*$/
const SHELL_ESCAPE = /\\([\s'"\\()[\]{}<>|&;$`!*?#~^=])/g
const DOUBLE_QUOTED_ESCAPE = /\\(["\\$`])/g

function isPastedFolderPath(value: string): boolean {
  return isAbsolutePath(value) || value.startsWith("~/")
}

/**
 * What a folder box holds after a change. A full path pasted into it replaces the box, even after
 * the text already there, because `~/'/a b'` would create that nested folder.
 */
export function resolvePastedPath(previous: string, next: string): string {
  const isTyping = next.startsWith(previous)
    ? next.length === previous.length + 1
    : previous.startsWith(next)
  if (isTyping) return next

  const match = QUOTED_PATH_AT_END.exec(next)
  if (match && previous.startsWith(next.slice(0, match.index).trimEnd())) {
    const quoted =
      match[1]?.replaceAll("'\\''", "'") ??
      match[2] ??
      match[3]?.replace(DOUBLE_QUOTED_ESCAPE, "$1") ??
      ""
    if (isPastedFolderPath(quoted)) return quoted
  }

  const afterFolder = /[/\\]$/.test(previous) && next.startsWith(previous)
  const candidate = afterFolder ? next.slice(previous.length) : next
  if (!isPastedFolderPath(candidate)) return next
  return isWindowsAbsolutePath(candidate) ? candidate : candidate.replace(SHELL_ESCAPE, "$1")
}

export function getFilesystemBrowsePath(
  query: string,
  platform = "",
  enabled = true
): FilesystemBrowsePathState {
  const isBrowsing = enabled && isFilesystemBrowseQuery(query, platform)
  // A bare drive has no separator, so it would otherwise filter its own listing by "D:".
  const browseQuery = /^[a-zA-Z]:$/.test(query) ? `${query}\\` : collapsePosixRoot(query, platform)
  const directoryPath = isBrowsing ? getBrowseDirectoryPath(browseQuery) : ""
  const filterQuery =
    isBrowsing && !hasTrailingPathSeparator(browseQuery)
      ? getBrowseLeafPathSegment(browseQuery)
      : ""
  const parentPath = isBrowsing ? getBrowseParentPath(directoryPath) : null

  return {
    isBrowsing,
    directoryPath,
    filterQuery,
    parentPath,
    canBrowseUp: isBrowsing && canNavigateUp(directoryPath),
  }
}

export function scoreSubsequenceMatch(value: string, query: string): number | null {
  if (!query) return 0

  let queryIndex = 0
  let queryCodePoint = query.codePointAt(0)
  let firstMatchIndex = -1
  let previousMatchIndex = -1
  let gapPenalty = 0

  for (let valueIndex = 0, valueStep = 1; valueIndex < value.length; valueIndex += valueStep) {
    const valueCodePoint = value.codePointAt(valueIndex)!
    valueStep = valueCodePoint > 0xffff ? 2 : 1
    if (valueCodePoint !== queryCodePoint) {
      continue
    }

    if (firstMatchIndex === -1) {
      firstMatchIndex = valueIndex
    }
    if (previousMatchIndex !== -1) {
      gapPenalty += valueIndex - previousMatchIndex - 1
    }

    previousMatchIndex = valueIndex + valueStep - 1
    queryIndex += valueStep
    if (queryIndex === query.length) {
      const spanPenalty = previousMatchIndex - firstMatchIndex + 1 - query.length
      const lengthPenalty = Math.min(64, value.length - query.length)
      return firstMatchIndex * 2 + gapPenalty * 3 + spanPenalty + lengthPenalty
    }
    queryCodePoint = query.codePointAt(queryIndex)
  }

  return null
}

function findBoundaryMatchIndex(
  value: string,
  query: string,
  boundaryMarkers: readonly string[]
): number | null {
  let bestIndex: number | null = null

  for (const marker of boundaryMarkers) {
    const index = value.indexOf(`${marker}${query}`)
    if (index === -1) continue
    const matchIndex = index + marker.length
    if (bestIndex === null || matchIndex < bestIndex) {
      bestIndex = matchIndex
    }
  }

  return bestIndex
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

  if (value === query) {
    return input.exactBase
  }
  if (value.startsWith(query)) {
    return input.prefixBase + penalty
  }

  const boundaryIndex = findBoundaryMatchIndex(
    value,
    query,
    input.boundaryMarkers ?? [" ", "-", "_", ".", "/"]
  )
  if (boundaryIndex !== null) {
    return input.boundaryBase + boundaryIndex * 2 + penalty
  }

  const includesIndex = value.indexOf(query)
  if (includesIndex !== -1) {
    return input.includesBase + includesIndex * 2 + penalty
  }

  const fuzzyScore = scoreSubsequenceMatch(value, query)
  if (fuzzyScore !== null) {
    return input.fuzzyBase + fuzzyScore
  }

  return null
}

export function filterFilesystemBrowseEntries(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  query: string
): {
  visibleEntries: FilesystemBrowseEntry[]
  exactEntry: FilesystemBrowseEntry | null
} {
  const normalizedQuery = query.normalize("NFC")
  const lowerQuery = query.toLowerCase()
  const lowerNormalizedQuery = normalizedQuery.toLowerCase()
  const showHidden = query.startsWith(".")
  const candidates = entries.filter((entry) => showHidden || !entry.name.startsWith("."))

  const visibleEntries =
    lowerQuery.length === 0
      ? [...candidates]
      : candidates
          .map((entry) => {
            const options = {
              query: lowerNormalizedQuery,
              exactBase: 0,
              prefixBase: 1000,
              boundaryBase: 2000,
              includesBase: 3000,
              fuzzyBase: 4000,
              boundaryMarkers: [" ", "-", "_", "."],
            }
            const rawScore = scoreQueryMatch({
              ...options,
              value: entry.name.toLowerCase(),
              query: lowerQuery,
            })
            const normalizedScore = scoreQueryMatch({
              ...options,
              value: entry.name.normalize("NFC").toLowerCase(),
            })
            const score =
              rawScore === null
                ? normalizedScore
                : normalizedScore === null
                  ? rawScore
                  : Math.min(rawScore, normalizedScore)
            return { entry, score }
          })
          .filter((match): match is { entry: FilesystemBrowseEntry; score: number } => {
            return match.score !== null
          })
          .sort((left, right) => left.score - right.score)
          .map((match) => match.entry)

  const normalizedMatches = visibleEntries.filter(
    (entry) => entry.name.normalize("NFC") === normalizedQuery
  )
  const exactEntry =
    query.length > 0
      ? (visibleEntries.find((entry) => entry.name === query) ??
        (normalizedMatches.length === 1 ? normalizedMatches[0] : null))
      : null

  return { visibleEntries, exactEntry }
}

function sharedNamePrefix(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  lowerQuery: string,
  spell: (name: string) => string
): string | null {
  const [first, ...rest] = entries
  if (first === undefined) return null
  let prefix = Array.from(spell(first.name))
  for (const entry of rest) {
    const characters = Array.from(spell(entry.name))
    let length = 0
    while (
      length < prefix.length &&
      prefix[length]?.toLowerCase() === characters[length]?.toLowerCase()
    ) {
      length += 1
    }
    prefix = prefix.slice(0, length)
    if (prefix.length === 0) return null
  }
  const name = prefix.join("")
  const lowerName = name.toLowerCase()
  return lowerName.length > lowerQuery.length &&
    entries.every((entry) => spell(entry.name).toLowerCase().startsWith(lowerName))
    ? name
    : null
}

/** Shell-style Tab: a single match enters the directory, several extend to their common prefix. */
export function getFilesystemBrowseTabCompletion(
  visibleEntries: ReadonlyArray<FilesystemBrowseEntry>,
  filterQuery: string
): { readonly name: string; readonly isComplete: boolean } | null {
  const lowerQuery = filterQuery.toLowerCase()
  const lowerNormalizedQuery = filterQuery.normalize("NFC").toLowerCase()
  const prefixEntries = visibleEntries.filter(
    (entry) =>
      entry.name.toLowerCase().startsWith(lowerQuery) ||
      entry.name.normalize("NFC").toLowerCase().startsWith(lowerNormalizedQuery)
  )
  const [first, ...rest] = prefixEntries
  if (first === undefined) return null
  if (rest.length === 0) return { name: first.name, isComplete: true }
  const rawName = sharedNamePrefix(prefixEntries, lowerQuery, (entryName) => entryName)
  if (rawName !== null) return { name: rawName, isComplete: false }
  const composedName = sharedNamePrefix(prefixEntries, lowerNormalizedQuery, (entryName) =>
    entryName.normalize("NFC")
  )
  return composedName?.toLowerCase().startsWith(lowerNormalizedQuery)
    ? { name: composedName, isComplete: false }
    : null
}

export function createBrowseNavigationCoordinator() {
  let generation = 0

  return {
    invalidate: () => {
      generation += 1
    },
    run: async (load: () => Promise<void>, commit: () => void) => {
      const navigationGeneration = ++generation
      await load()
      if (navigationGeneration !== generation) {
        return false
      }
      commit()
      return true
    },
  }
}
