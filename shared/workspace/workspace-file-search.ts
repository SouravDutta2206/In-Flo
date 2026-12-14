import { scoreQueryMatch } from "@/shared/workspace/filesystem-browse"

export interface WorkspaceSearchCandidate {
  lowerName: string
  lowerPath: string
  type: "dir" | "file"
  ext?: string
}

const PATH_QUERY_PREFIX_RE = /^(?:[@/]|\.{1,2}(?=\/))+/
const MAX_BRACE_ALTERNATIVES = 16

function normalizeTerm(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(PATH_QUERY_PREFIX_RE, "").toLowerCase()
}

function lengthPenalty(value: string, queryLen: number): number {
  return Math.min(64, Math.max(0, value.length - queryLen))
}

function expandSimpleBraces(pattern: string): string[] {
  const open = pattern.indexOf("{")
  if (open === -1) return [pattern]
  const close = pattern.indexOf("}", open + 1)
  if (close === -1) return [pattern]
  const body = pattern.slice(open + 1, close)
  if (!body || body.includes("{") || body.includes("}")) return [pattern]
  const parts = body.split(",").filter(Boolean)
  if (parts.length === 0 || parts.length > MAX_BRACE_ALTERNATIVES) return [pattern]
  const prefix = pattern.slice(0, open)
  const suffix = pattern.slice(close + 1)
  return parts.map((part) => `${prefix}${part}${suffix}`)
}

/** O(N*M) iterative wildcard matcher for a single segment (`*` and `?`), immune to ReDoS. */
function matchWildcardSegment(pattern: string, value: string): boolean {
  let p = 0
  let v = 0
  let starP = -1
  let starV = 0

  while (v < value.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === value[v])) {
      p++
      v++
    } else if (p < pattern.length && pattern[p] === "*") {
      while (p < pattern.length && pattern[p] === "*") p++
      starP = p - 1
      starV = v
    } else if (starP !== -1) {
      p = starP + 1
      starV++
      v = starV
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++
  return p === pattern.length
}

/** Segment-level glob matcher supporting `**`, `*`, and `?` across `/` without regex backtracking. */
function matchPathGlob(pattern: string, value: string): boolean {
  const patSegs = pattern.split("/").filter((seg, i, arr) => seg.length > 0 || i === arr.length - 1)
  const valSegs = value.split("/")
  const dp = new Uint8Array((patSegs.length + 1) * (valSegs.length + 1))
  const stride = valSegs.length + 1
  dp[0] = 1

  for (let i = 1; i <= patSegs.length; i++) {
    const seg = patSegs[i - 1]
    if (seg === "**") {
      dp[i * stride] = dp[(i - 1) * stride]
      for (let j = 1; j <= valSegs.length; j++) {
        dp[i * stride + j] = dp[(i - 1) * stride + j] || dp[i * stride + j - 1] ? 1 : 0
      }
    } else {
      for (let j = 1; j <= valSegs.length; j++) {
        if (dp[(i - 1) * stride + j - 1] && matchWildcardSegment(seg, valSegs[j - 1])) {
          dp[i * stride + j] = 1
        }
      }
    }
  }
  return dp[patSegs.length * stride + valSegs.length] === 1
}

function scoreGlobTerm(candidate: WorkspaceSearchCandidate, term: string): number | null {
  const hasSlash = term.includes("/")
  const alternatives = expandSimpleBraces(term)
  for (const alt of alternatives) {
    if (!hasSlash) {
      if (alt.startsWith("*.") && candidate.type !== "file") continue
      if (matchWildcardSegment(alt, candidate.lowerName)) {
        const literalLen = alt.replaceAll("*", "").replaceAll("?", "").length
        return 300 + lengthPenalty(candidate.lowerName, literalLen)
      }
    } else if (matchPathGlob(alt, candidate.lowerPath)) {
      const literalLen = alt.replaceAll("*", "").replaceAll("?", "").length
      return 600 + lengthPenalty(candidate.lowerPath, literalLen)
    }
  }
  return null
}

function scoreExtFilterTerm(candidate: WorkspaceSearchCandidate, rawExt: string): number | null {
  if (candidate.type !== "file") return null
  const ext = rawExt.replace(/^\.+/, "")
  if (!ext) {
    return candidate.ext ? 200 + lengthPenalty(candidate.lowerName, 0) : null
  }
  const suffix = `.${ext}`
  if (candidate.lowerName.endsWith(suffix) && candidate.lowerName.length > suffix.length) {
    return 100 + lengthPenalty(candidate.lowerName, suffix.length)
  }
  return null
}

function scoreDotPrefixedTerm(candidate: WorkspaceSearchCandidate, term: string): number | null {
  const { lowerName, type } = candidate
  const penalty = lengthPenalty(lowerName, term.length)

  if (term === ".") {
    if (lowerName.startsWith(".")) return 100 + penalty
    if (type === "file" && lowerName.lastIndexOf(".") > 0) return 200 + penalty
    return null
  }

  // Exact dotfile name match (e.g. ".env", ".gitignore")
  if (lowerName === term) return 0

  // Exact file extension match (e.g. ".ts", ".spec.ts", ".drawio.xml")
  if (type === "file" && lowerName.endsWith(term) && lowerName.length > term.length) {
    return 200 + penalty
  }

  // Dotfile prefix match (e.g. ".env" -> ".env.local", ".git" -> ".gitignore")
  if (lowerName.startsWith(term)) {
    return 500 + penalty
  }

  // Final extension prefix match while typing (e.g. ".t" / ".ts" -> ".tsx", ".jso" -> ".json")
  if (type === "file") {
    const lastDot = lowerName.lastIndexOf(".")
    if (lastDot > 0 && lowerName.slice(lastDot).startsWith(term)) {
      return 1200 + penalty
    }
  }

  // Inner dot-segment match (e.g. ".drawio" -> "sample.drawio.xml", ".spec" -> "foo.spec.ts")
  const innerIdx = lowerName.indexOf(term, 1)
  if (innerIdx !== -1) {
    return 1500 + innerIdx * 2 + penalty
  }

  return null
}

function scoreSingleTerm(candidate: WorkspaceSearchCandidate, rawTerm: string): number | null {
  const term = normalizeTerm(rawTerm)
  if (!term) return null

  if (term.startsWith("ext:")) {
    return scoreExtFilterTerm(candidate, term.slice(4))
  }

  if (term.includes("*") || term.includes("?")) {
    return scoreGlobTerm(candidate, term)
  }

  if (term.startsWith(".") && !term.includes("/")) {
    return scoreDotPrefixedTerm(candidate, term)
  }

  const nameScore = scoreQueryMatch({
    value: candidate.lowerName,
    query: term,
    exactBase: 0,
    prefixBase: 1000,
    boundaryBase: 2000,
    includesBase: 3000,
    fuzzyBase: 4000,
    boundaryMarkers: [" ", "-", "_", "."],
  })

  const pathScore = scoreQueryMatch({
    value: candidate.lowerPath,
    query: term,
    exactBase: 500,
    prefixBase: 1500,
    boundaryBase: 2500,
    includesBase: 3500,
    fuzzyBase: 4500,
    boundaryMarkers: ["/", " ", "-", "_", "."],
  })

  let extScore: number | null = null
  if (candidate.type === "file" && !term.includes("/")) {
    const suffix = `.${term}`
    if (
      candidate.ext === term ||
      (term.includes(".") &&
        candidate.lowerName.endsWith(suffix) &&
        candidate.lowerName.length > suffix.length)
    ) {
      extScore = 1200 + lengthPenalty(candidate.lowerName, suffix.length)
    }
  }

  let best: number | null = nameScore
  if (pathScore !== null && (best === null || pathScore < best)) best = pathScore
  if (extScore !== null && (best === null || extScore < best)) best = extScore
  return best
}

export function scoreWorkspaceEntryMatch(
  candidate: WorkspaceSearchCandidate,
  rawQuery: string
): number | null {
  const trimmed = rawQuery.trim()
  if (!trimmed) return null

  const terms = trimmed.split(/\s+/).filter(Boolean)
  if (terms.length === 1) {
    return scoreSingleTerm(candidate, terms[0])
  }

  let literalBest: number | null = null
  const normalizedFull = normalizeTerm(trimmed)
  if (
    normalizedFull &&
    !normalizedFull.includes("*") &&
    !normalizedFull.includes("?") &&
    !normalizedFull.startsWith("ext:")
  ) {
    const nameDirect = candidate.lowerName.indexOf(normalizedFull)
    if (nameDirect !== -1) {
      literalBest =
        (candidate.lowerName === normalizedFull ? 0 : nameDirect === 0 ? 1000 : 2500 + nameDirect * 2) +
        lengthPenalty(candidate.lowerName, normalizedFull.length)
    } else {
      const pathDirect = candidate.lowerPath.indexOf(normalizedFull)
      if (pathDirect !== -1) {
        literalBest = 3000 + pathDirect * 2 + lengthPenalty(candidate.lowerPath, normalizedFull.length)
      }
    }
  }

  let combined = 0
  let allMatched = true
  for (const term of terms) {
    const s = scoreSingleTerm(candidate, term)
    if (s === null) {
      allMatched = false
      break
    }
    combined += s
  }

  if (!allMatched) return literalBest
  return literalBest === null ? combined : Math.min(literalBest, combined)
}

function collectTermHighlightIndices(lowerValue: string, rawTerm: string, out: Set<number>): void {
  const term = normalizeTerm(rawTerm)
  if (!term) return

  if (term.startsWith("ext:")) {
    const ext = term.slice(4).replace(/^\.+/, "")
    if (!ext) return
    const suffix = `.${ext}`
    if (lowerValue.endsWith(suffix) && lowerValue.length > suffix.length) {
      const start = lowerValue.length - suffix.length
      for (let i = start; i < lowerValue.length; i++) out.add(i)
    }
    return
  }

  if (term.includes("*") || term.includes("?")) {
    const hasSlash = term.includes("/")
    const alternatives = expandSimpleBraces(term)
    for (const alt of alternatives) {
      const matched = hasSlash ? matchPathGlob(alt, lowerValue) : matchWildcardSegment(alt, lowerValue)
      if (!matched) continue
      const literals = alt.split(/[*?]+/).filter(Boolean)
      let cursor = 0
      for (let li = 0; li < literals.length; li++) {
        const part = literals[li]
        const isLastAnchor = li === literals.length - 1 && !alt.endsWith("*") && !alt.endsWith("?")
        const idx = isLastAnchor ? lowerValue.lastIndexOf(part) : lowerValue.indexOf(part, cursor)
        if (idx !== -1 && idx >= cursor) {
          for (let i = idx; i < idx + part.length; i++) out.add(i)
          cursor = idx + part.length
        }
      }
      return
    }
    return
  }

  if (term.startsWith(".") && !term.includes("/")) {
    if (lowerValue.endsWith(term) && lowerValue.length > term.length) {
      const start = lowerValue.length - term.length
      for (let i = start; i < lowerValue.length; i++) out.add(i)
      return
    }
    const idx = lowerValue.indexOf(term)
    if (idx !== -1) {
      for (let i = idx; i < idx + term.length; i++) out.add(i)
    }
    return
  }

  // Prefer exact extension highlight when the bare term matches the file extension directly
  const extSuffix = `.${term}`
  if (!term.includes("/") && lowerValue.endsWith(extSuffix) && lowerValue.length > extSuffix.length) {
    const direct = lowerValue.indexOf(term)
    const start =
      direct !== -1 && direct < lowerValue.length - term.length ? direct : lowerValue.length - term.length
    for (let i = start; i < start + term.length; i++) out.add(i)
    return
  }

  const direct = lowerValue.indexOf(term)
  if (direct !== -1) {
    for (let i = direct; i < direct + term.length; i++) out.add(i)
    return
  }

  const fuzzy: number[] = []
  let qi = 0
  for (let i = 0; i < lowerValue.length && qi < term.length; i++) {
    if (lowerValue[i] === term[qi]) {
      fuzzy.push(i)
      qi++
    }
  }
  if (qi === term.length) {
    for (const i of fuzzy) out.add(i)
  }
}

/** Match character indices for highlighting workspace search hits (names, paths, globs, extensions). */
export function computeWorkspaceMatchIndices(value: string, rawQuery: string): number[] {
  const trimmed = rawQuery.trim()
  if (!trimmed || !value) return []
  const lower = value.toLowerCase()
  const out = new Set<number>()
  for (const term of trimmed.split(/\s+/).filter(Boolean)) {
    collectTermHighlightIndices(lower, term, out)
  }
  return Array.from(out).sort((a, b) => a - b)
}
