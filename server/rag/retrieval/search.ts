import { getDb, stmt } from "@/server/db"
import { findComposerCitations, isPdfCitation } from "@/shared/chat/composer-citation"
import { INDEX_VERSION, scheduleIndexRefresh } from "@/server/rag/ingestion/indexing"
import { MODEL_ID, embedQuery } from "@/server/rag/embeddings/embeddings"
import { buildContext, SELECT_PASSAGE, type Passage } from "@/server/rag/retrieval/context"
import { denseSearch } from "@/server/rag/embeddings/vectors"

const POOL = 40
const FTS_TOKEN_RE = /[\p{L}\p{M}\p{N}_]+/gu
const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "did",
  "do",
  "does",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "its",
  "their",
  "these",
  "those",
  "they",
  "them",
  "please",
])

export interface Scope {
  bankIds?: string[]
  fileIds?: string[]
}
interface FileRow {
  id: string
  name: string
  bank_id: string | null
  chunks: number
  index_version: number
  embedding_model: string | null
  has_source: number
}

export function scopedFiles(scope: Scope) {
  return stmt(
    getDb(),
    `SELECT id,name,bank_id,chunks,index_version,embedding_model,
    original_pdf IS NOT NULL OR original_document IS NOT NULL OR source_text IS NOT NULL AS has_source FROM document_files
    WHERE bank_id IN (SELECT value FROM json_each(?))
       OR (bank_id IS NULL AND id IN (SELECT value FROM json_each(?)))`
  ).all(JSON.stringify(scope.bankIds ?? []), JSON.stringify(scope.fileIds ?? [])) as unknown as FileRow[]
}

function termsOf(query: string) {
  const tokens = (query.toLowerCase().match(FTS_TOKEN_RE) ?? []).filter(
    (t) => t.length >= 2 || /^\d$/.test(t)
  )
  const useful = tokens.filter((t) => !STOP_WORDS.has(t))
  const unique = [...new Set(useful.length ? useful : tokens)]
  // Preserve identifiers and numbers even when they occur late in a long prompt.
  if (unique.length <= 24) return unique
  const identifiers = unique.filter((term) => /[\d_]/.test(term))
  return [...new Set([...identifiers, ...unique.slice(-12), ...unique])].slice(0, 24)
}

export function buildFts5Query(query: string) {
  return (
    termsOf(query)
      .map((t) => '"' + t + '"')
      .join(" OR ") || null
  )
}

function exactPhrases(query: string) {
  return [...query.matchAll(/"([^"\n]+)"|\b[\w]+(?:[._-][\w]+)+\b/g)]
    .map((m) => m[1] || m[0])
    .filter((t) => /[\p{L}\p{N}]/u.test(t))
    .slice(0, 6)
}

function phraseQuery(query: string) {
  const phrases = exactPhrases(query)
  if (phrases.length) return phrases.map((t) => '"' + t + '"').join(" OR ")
  const terms = termsOf(query)
  if (terms.length < 2 || terms.length > 6) return null
  return "NEAR(" + terms.map((t) => '"' + t + '"').join(" ") + ", 5)"
}

function lexicalSearch(ids: string, query: string | null) {
  if (!query) return []
  return stmt(
    getDb(),
    `SELECT c.id FROM document_chunks_fts f JOIN document_chunks c ON c.rowid=f.rowid
    WHERE document_chunks_fts MATCH ? AND c.file_id IN (SELECT value FROM json_each(?))
    ORDER BY bm25(document_chunks_fts,1.0,0.25) LIMIT ?`
  ).all(query, ids, POOL) as { id: string }[]
}

function splitPrompt(prompt: string) {
  const references = []
  let question = "",
    offset = 0
  for (const { quote, start, end } of findComposerCitations(prompt)) {
    question += prompt.slice(offset, start) + " "
    offset = end
    references.push(quote)
  }
  return { question: (question + prompt.slice(offset)).trim(), references }
}

export function prepareQuery(prompt: string, previous = "") {
  const { question, references } = splitPrompt(prompt)
  const followUp =
    !references.length &&
    /\b(it|its|they|them|their|this|those|that|these|what about|how about)\b/i.test(question)
  const prior = splitPrompt(followUp ? previous : "")
  const selections = [...references, ...prior.references]
  const anchor = [prior.question, ...selections.map((q) => q.text.slice(0, 500))]
    .filter(Boolean)
    .join(" ")
    .slice(0, 1000)
  const generic =
    !question ||
    /^(?:please\s+)?(?:explain|summari[sz]e|clarify|compare|describe)(?:\s+(?:this|that|these|it|them|and))?[\s?.!]*$/i.test(
      question
    )
  return {
    question,
    primary: generic && anchor ? anchor : question,
    secondary: generic ? "" : anchor,
    selections: selections.filter(isPdfCitation),
    followUp,
  }
}

export function pageRows(fileId: string, start: number, end: number, offset = 0) {
  return stmt(
    getDb(),
    SELECT_PASSAGE +
      ` WHERE c.file_id=? AND c.page BETWEEN ? AND ?
    AND c.chunk_index>=? ORDER BY c.chunk_index LIMIT 64`
  ).all(fileId, start, end, offset) as Passage[]
}

interface Search extends Scope {
  query: string
  previous?: string
  priorFileIds?: string[]
  topK?: number
  tokenBudget?: number
}

function requestedPages(question: string) {
  const pages = new Set<number>()
  for (const [label, from, to] of question.matchAll(
    /\b(?:pages?|p\.)\s*(\d{1,7})(?:\s*(?:[-–]|to|and)\s*(\d{1,7}))?\b/gi
  )) {
    pages.add(Number(from))
    if (to && /and/i.test(label)) pages.add(Number(to))
    else for (let n = Number(from) + 1; n <= Number(to) && pages.size < 10; n++) pages.add(n)
    if (pages.size >= 10) break
  }
  return [...pages].slice(0, 10)
}

// Prefer the longest name at a given mention. Keep a shorter name if it is
// mentioned separately, and keep files from different banks with the same name.
function namedFiles(files: FileRow[], question: string) {
  const names = [...new Set(files.map((file) => file.name.toLowerCase()).filter(Boolean))].sort(
    (a, b) => b.length - a.length
  )
  const matched = new Set<string>()
  let remaining = question
  for (const name of names) {
    if (!remaining.includes(name)) continue
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const replaced = remaining.replace(
      new RegExp("(?<![\\p{L}\\p{N}_.-])" + escaped + "(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])", "gu"),
      "\0"
    )
    if (replaced !== remaining) matched.add(name)
    remaining = replaced
  }
  return files.filter((file) => matched.has(file.name.toLowerCase()))
}

export async function queryDocuments(opts: Search) {
  const budget = opts.tokenBudget ?? 2500
  const limit = opts.topK ?? 20
  if (limit <= 0 || budget <= 0 || (!opts.bankIds?.length && !opts.fileIds?.length)) return []
  const { question, primary, secondary, selections, followUp } = prepareQuery(opts.query, opts.previous)
  const files = scopedFiles(opts)
  if (!files.length) return []
  const lower = question.toLowerCase()
  const named = namedFiles(files, lower)
  const selected = files.filter((f) => selections.some((q) => "documentId" in q && q.documentId === f.id))
  const prior = followUp ? files.filter((f) => opts.priorFileIds?.includes(f.id)) : []
  const targets = named.length ? named : selected.length ? selected : prior.length ? prior : files
  const pages = requestedPages(question)
  if (pages.length && (targets.length === 1 || (named.length && pages.length === 1))) {
    // Share the budget between explicitly requested pages before reading deeper.
    const groups = pages
      .flatMap((page) => targets.slice(0, limit).map((file) => pageRows(file.id, page, page)))
      .filter((rows) => rows.length)
      .slice(0, limit)
    return groups.flatMap((rows) =>
      buildContext(
        rows.map((row) => ({ ...row, score: 1 })),
        budget / groups.length,
        Math.floor(limit / groups.length),
        false
      )
    )
  }

  const searches = [primary, secondary].filter(Boolean)
  const vectors = await Promise.all(searches.map(embedQuery))
  const compatible = files.filter((f) => f.embedding_model === MODEL_ID)
  for (const file of files) {
    if (
      (file.index_version !== INDEX_VERSION && file.has_source) ||
      (vectors[0] && file.chunks && file.embedding_model !== MODEL_ID)
    )
      void scheduleIndexRefresh(file.id)
  }

  // Weighted reciprocal rank fusion. Scores order evidence, they are not probabilities.
  const ids = JSON.stringify(files.map((f) => f.id))
  const scores = new Map<string, number>()
  function fuse(hits: { id: string }[], weight: number) {
    hits.forEach(({ id }, rank) => scores.set(id, (scores.get(id) ?? 0) + (weight * 21) / (21 + rank)))
  }
  searches.forEach((query, i) => {
    const weight = i ? 0.5 : 1
    const exact = /["_]|\d|[a-z]-[a-z]/i.test(query)
    const lexical = lexicalSearch(ids, buildFts5Query(query))
    fuse(lexical, weight * (exact ? 0.7 : 0.45))
    fuse(lexicalSearch(ids, phraseQuery(query)), weight * 0.35)
    const vector = vectors[i]
    if (vector)
      fuse(denseSearch(compatible, vector, POOL, lexical.length ? 0.25 : 0.18), weight * (exact ? 0.3 : 0.55))
  })
  // Resolve selections by file ID only inside the active scope, independently of search recall.
  for (const quote of selections) {
    if (!("documentId" in quote) || !selected.some((f) => f.id === quote.documentId)) continue
    const rows = pageRows(quote.documentId, quote.page, quote.page)
    const needle = quote.text.trim().replace(/\s+/g, " ").slice(0, 80)
    const match = rows.find((row) => row.content.replace(/\s+/g, " ").includes(needle)) ?? rows[0]
    if (match) scores.set(match.id, 2)
  }
  if (!scores.size) return []
  const rows = stmt(getDb(), SELECT_PASSAGE + " WHERE c.id IN (SELECT value FROM json_each(?))").all(
    JSON.stringify([...scores.keys()])
  ) as Passage[]
  const preferred = new Set([...named, ...prior].map((f) => f.id))
  // FTS5 tokenization treats ERR-42 and ERR_42 alike. Check spelling on the bounded pool.
  const literals = exactPhrases(lower)
  const hits = rows
    .map((row) => {
      let score = scores.get(row.id)!
      if (preferred.has(row.file_id)) score *= 1.25
      if (literals.some((value) => row.content.toLowerCase().includes(value))) score += 0.35
      return { ...row, score }
    })
    .sort((a, b) => b.score - a.score)
  if (named.length > 1 || /\b(compare|contrast|versus|vs)\b/i.test(primary)) {
    const covered = new Set<string>()
    const first = hits.filter((hit) => {
      if (covered.has(hit.file_id) || (named.length && !preferred.has(hit.file_id))) return false
      covered.add(hit.file_id)
      return true
    })
    return buildContext([...first, ...hits], budget, limit)
  }
  return buildContext(hits, budget, limit)
}
