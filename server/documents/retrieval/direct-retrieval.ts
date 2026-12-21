import { citationsForPreview } from "@/shared/chat/composer-citation"
import { readAttachmentPages } from "@/server/attachments/attachment-sidecar"
import { buildDocumentOutline } from "@/server/documents/extraction/document-pages"
import type { ExtractedPage } from "@/server/documents/extraction/types"
import type { CitationRegistry } from "@/server/agent/turns/citation-registry"
import { buildPiModel, piCompleteText } from "@/server/llm/adapters/pi-adapter"
import type { UploadedFileContext } from "@/shared/contracts/documents"

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "how",
  "i",
  "in",
  "is",
  "it",
  "its",
  "me",
  "my",
  "of",
  "on",
  "or",
  "our",
  "please",
  "tell",
  "that",
  "the",
  "their",
  "this",
  "to",
  "was",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
  "you",
  "your",
])

const MAX_PICKER_OUTLINE_CHARS = 7_000
const PICKER_TIMEOUT_MS = 10_000
const BM25_MIN_SCORE_THRESHOLD = 1.5
const GLOBAL_SUMMARY_RE =
  /\b(?:summarize|summarise|summary|overview|tl;?dr|main\s+points|key\s+takeaways|what\s+is\s+this\s+(?:doc|document|file|pdf|paper)\s+about)\b/i

interface LoadedDoc {
  doc: UploadedFileContext
  pages: ExtractedPage[]
}

interface SectionChunk {
  fileId: string
  docName: string
  page: number
  chunkIdxOnPage: number
  totalChunksOnPage: number
  startOffset: number
  heading: string
  text: string
  tokens: string[]
  headingTokens: string[]
}

function stemToken(token: string): string {
  if (token.length <= 4) return token
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3)
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2)
  if (token.endsWith("es") && token.length > 4) return token.slice(0, -2)
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1)
  return token
}

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9_]+/g) ?? []
  const out: string[] = []
  for (const w of raw) {
    if (w.length < 2 || STOPWORDS.has(w)) continue
    out.push(stemToken(w))
  }
  return out
}

function extractQueryPhrases(query: string): string[] {
  const words = (query.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter(
    (w) => w.length >= 2 && !STOPWORDS.has(w)
  )
  const phrases: string[] = []
  for (let i = 0; i + 1 < words.length; i++) {
    phrases.push(`${words[i]} ${words[i + 1]}`)
  }
  return phrases
}

function splitPageIntoChunks(doc: UploadedFileContext, page: ExtractedPage): SectionChunk[] {
  const paragraphs = page.markdown
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)

  const rawChunks: Array<{ heading: string; text: string; startOffset: number }> = []
  let activeHeading = ""
  let buffer = ""
  let cursor = 0
  let startOffset = 0

  for (const para of paragraphs) {
    // Track the original positions before joining trimmed paragraphs with normalized whitespace.
    const offset = page.markdown.indexOf(para, cursor)
    cursor = offset + para.length
    const firstLine = para.slice(0, 1_200).split("\n", 1)[0].trim()
    const isHeading = /^#{1,6}\s+\S/.test(firstLine)
    if (buffer && (isHeading || buffer.length + para.length + 2 > 1_200)) {
      rawChunks.push({ heading: activeHeading, text: buffer, startOffset })
      buffer = ""
    }
    if (isHeading) activeHeading = firstLine.replace(/^#{1,6}\s+/, "").trim()
    if (para.length > 1_200) {
      for (let start = 0; start < para.length;) {
        let end = Math.min(start + 1_200, para.length)
        if (end < para.length) {
          const newline = para.slice(start, end).lastIndexOf("\n")
          if (newline >= 0) end = start + newline + 1
        }
        rawChunks.push({ heading: activeHeading, text: para.slice(start, end), startOffset: offset + start })
        start = end
      }
      continue
    }
    if (!buffer) startOffset = offset
    buffer = buffer ? `${buffer}\n\n${para}` : para
  }
  if (buffer) rawChunks.push({ heading: activeHeading, text: buffer, startOffset })

  return rawChunks.map((chunk, idx) => ({
    fileId: doc.id,
    docName: doc.name,
    page: page.page,
    chunkIdxOnPage: idx,
    totalChunksOnPage: rawChunks.length,
    startOffset: chunk.startOffset,
    heading: chunk.heading,
    text: chunk.text,
    tokens: tokenize(chunk.text),
    headingTokens: tokenize(chunk.heading),
  }))
}

function findExplicitReferences(loaded: LoadedDoc[], query: string): Map<string, number> {
  const selected = new Map<string, number>() // `${fileId}:${page}` -> priority score
  const lowerQuery = query.toLowerCase()
  const mentionedDocs = loaded.filter((l) => lowerQuery.includes(l.doc.name.toLowerCase()))
  const scope = mentionedDocs.length > 0 ? mentionedDocs : loaded

  // Explicit page references: page 4, p. 4-6, pages 2–5, pp. 10
  const pageRe = /\b(?:page|pages|p\.?|pp\.?)\s*(\d+)(?:\s*[-–]\s*(\d+))?/gi
  for (const match of query.matchAll(pageRe)) {
    const start = Number(match[1])
    const end = match[2] ? Math.min(Number(match[2]), start + 8) : start
    if (!Number.isFinite(start) || start < 1) continue
    for (const item of scope) {
      for (const page of item.pages) {
        if (page.page >= start && page.page <= end) {
          const key = `${item.doc.id}:${page.page}`
          selected.set(key, Math.max(selected.get(key) ?? 0, 100))
        }
      }
    }
  }

  // Section / Figure / Table references: section 3.2, fig. 4, table 1
  const structRe = /\b(?:section|sec\.?|figure|fig\.?|table)\s*([0-9]+(?:\.[0-9]+)*)/gi
  for (const match of query.matchAll(structRe)) {
    const refNum = match[1]!
    const escaped = refNum.replace(/\./g, "\\.")
    const exactHeadingRe = new RegExp(
      `(?:^|\\s|#)(?:section|sec\\.?|figure|fig\\.?|table)?\\s*${escaped}\\b`,
      "i"
    )
    for (const item of scope) {
      for (const page of item.pages) {
        if (exactHeadingRe.test(page.markdown)) {
          const key = `${item.doc.id}:${page.page}`
          selected.set(key, Math.max(selected.get(key) ?? 0, 90))
        }
      }
    }
  }

  return selected
}

function scoreChunksBm25(
  chunks: SectionChunk[],
  query: string,
  previousQuery?: string
): { scores: Map<string, number>; topScore: number; bestChunkOffsets: Map<string, number> } {
  const bestChunkOffsets = new Map<string, number>()

  const queryTerms = tokenize(query)
  const prevTerms = previousQuery ? tokenize(previousQuery) : []
  const phrases = extractQueryPhrases(query)

  const termWeights = new Map<string, number>()
  for (const t of queryTerms) termWeights.set(t, (termWeights.get(t) ?? 0) + 1.0)
  for (const t of prevTerms) {
    if (!termWeights.has(t)) termWeights.set(t, 0.3)
  }

  if (!chunks.length || !termWeights.size) return { scores: new Map(), topScore: 0, bestChunkOffsets }

  // Document frequency across chunks
  const df = new Map<string, number>()
  let totalLen = 0
  for (const chunk of chunks) {
    totalLen += chunk.tokens.length
    const unique = new Set(chunk.tokens)
    for (const t of unique) {
      if (termWeights.has(t)) df.set(t, (df.get(t) ?? 0) + 1)
    }
  }

  const N = chunks.length
  const avgdl = Math.max(1, totalLen / N)
  const k1 = 1.2
  const b = 0.75

  const pageScores = new Map<string, number>()
  const scoredChunks: Array<{ chunk: SectionChunk; score: number }> = []

  for (const chunk of chunks) {
    const tf = new Map<string, number>()
    for (const t of chunk.tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
    const headingSet = new Set(chunk.headingTokens)

    let score = 0
    for (const [term, qWeight] of termWeights.entries()) {
      const freq = tf.get(term) ?? 0
      if (freq === 0) continue
      const docFreq = df.get(term) ?? 0
      const idf = Math.max(0.6, Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5)))
      const denom = freq + k1 * (1 - b + (b * chunk.tokens.length) / avgdl)
      let contrib = idf * ((freq * (k1 + 1)) / denom) * qWeight
      if (headingSet.has(term)) contrib *= 3.0
      score += contrib
    }

    if (score > 0 && phrases.length > 0) {
      const lowerText = chunk.text.toLowerCase()
      for (const phrase of phrases) {
        if (lowerText.includes(phrase)) {
          score *= 2.0
          break
        }
      }
    }

    if (score > 0) {
      scoredChunks.push({ chunk, score })
      const pageKey = `${chunk.fileId}:${chunk.page}`
      if (score > (pageScores.get(pageKey) ?? 0)) {
        pageScores.set(pageKey, score)
        bestChunkOffsets.set(pageKey, chunk.startOffset + Math.floor(chunk.text.length / 2))
      }
    }
  }

  scoredChunks.sort((a, b) => b.score - a.score)
  const topScore = scoredChunks[0]?.score ?? 0

  // Boundary expansion: if top-scoring chunks sit at start/end of a page, pull adjacent page.
  for (const { chunk, score } of scoredChunks.slice(0, 3)) {
    if (score < BM25_MIN_SCORE_THRESHOLD) break
    if (chunk.chunkIdxOnPage === 0 && chunk.page > 1) {
      const prevKey = `${chunk.fileId}:${chunk.page - 1}`
      pageScores.set(prevKey, Math.max(pageScores.get(prevKey) ?? 0, score * 0.45))
    }
    if (chunk.chunkIdxOnPage === chunk.totalChunksOnPage - 1) {
      const nextKey = `${chunk.fileId}:${chunk.page + 1}`
      pageScores.set(nextKey, Math.max(pageScores.get(nextKey) ?? 0, score * 0.45))
    }
  }

  return { scores: pageScores, topScore, bestChunkOffsets }
}

export function buildCappedOutlinePrompt(loaded: LoadedDoc[]): string {
  const perFileBudget = Math.max(400, Math.floor(MAX_PICKER_OUTLINE_CHARS / Math.max(1, loaded.length)))
  const blocks: string[] = []

  for (let i = 0; i < loaded.length; i++) {
    const item = loaded[i]!
    const fileLabel = `F${i + 1}`
    const outline =
      item.doc.outline && item.doc.outline.length > 0 ? item.doc.outline : buildDocumentOutline(item.pages)
    const header = `[${fileLabel}] ${item.doc.name} (${item.pages.length} pages)`
    const entryLines = outline.map((e) => `  ${fileLabel}:p${e.page}: ${e.title.slice(0, 80)}`)

    let joined = `${header}\n${entryLines.join("\n")}`
    if (joined.length > perFileBudget && entryLines.length > 6) {
      // Evenly sample entries across the document so beginning, middle, and end stay visible.
      const maxEntries = Math.max(4, Math.floor((perFileBudget - header.length - 40) / 55))
      const sampled: string[] = []
      const step = (entryLines.length - 1) / Math.max(1, maxEntries - 1)
      const pickedIndices = new Set<number>()
      for (let k = 0; k < maxEntries; k++) {
        pickedIndices.add(Math.min(entryLines.length - 1, Math.round(k * step)))
      }
      for (const idx of Array.from(pickedIndices).sort((a, b) => a - b)) {
        sampled.push(entryLines[idx]!)
      }
      joined = `${header}\n${sampled.join("\n")}`
    }
    if (joined.length > perFileBudget) {
      joined = `${joined.slice(0, perFileBudget - 3)}...`
    }
    blocks.push(joined)
  }

  return blocks.join("\n\n").slice(0, MAX_PICKER_OUTLINE_CHARS)
}

function parseOutlinePickerResponse(
  raw: string,
  loaded: LoadedDoc[]
): Array<{ fileId: string; page: number }> {
  const picks: Array<{ fileId: string; page: number }> = []
  const seen = new Set<string>()
  const addPick = (fileIdx: number, page: number) => {
    const item = loaded[fileIdx]
    if (!item) return
    if (!item.pages.some((p) => p.page === page)) return
    const key = `${item.doc.id}:${page}`
    if (seen.has(key)) return
    seen.add(key)
    picks.push({ fileId: item.doc.id, page })
  }

  // Multi-file format: F1:p2, F2:p1
  for (const m of raw.matchAll(/\bF(\d+)\s*:\s*p?(\d+)\b/gi)) {
    addPick(Number(m[1]) - 1, Number(m[2]))
    if (picks.length >= 4) return picks
  }

  // Single-file fallback: comma-separated page numbers
  if (picks.length === 0 && loaded.length === 1) {
    for (const m of raw.matchAll(/\b(\d+)\b/g)) {
      addPick(0, Number(m[1]))
      if (picks.length >= 4) return picks
    }
  }

  return picks
}

function fallbackOpeningPages(loaded: LoadedDoc[]): Array<{ fileId: string; page: number }> {
  const picks: Array<{ fileId: string; page: number }> = []
  const target = 3
  let pageOffset = 0
  while (picks.length < target) {
    let addedAny = false
    for (const item of loaded) {
      const page = item.pages[pageOffset]
      if (page) {
        picks.push({ fileId: item.doc.id, page: page.page })
        addedAny = true
        if (picks.length >= target) break
      }
    }
    if (!addedAny) break
    pageOffset += 1
  }
  return picks
}

export async function retrieveDirectAttachmentContext(opts: {
  docs: UploadedFileContext[]
  query: string
  previousQuery?: string
  model: ReturnType<typeof buildPiModel>["model"]
  apiKey: string
  citations: CitationRegistry
  signal?: AbortSignal
  completePickerFn?: (params: {
    systemPrompt: string
    userPrompt: string
    signal: AbortSignal
  }) => Promise<string>
}): Promise<{ text: string; selectedPages: Array<{ fileId: string; page: number }> }> {
  const loaded: LoadedDoc[] = []
  for (const doc of opts.docs) {
    if (doc.storageExt === undefined) continue
    const pages = readAttachmentPages(doc.id, doc.name, doc.storageExt)
    if (pages && pages.length > 0) {
      loaded.push({ doc, pages })
    }
  }
  if (!loaded.length) {
    return { text: "", selectedPages: [] }
  }

  const cleanQuery = citationsForPreview(opts.query)
  const cleanPrev = opts.previousQuery ? citationsForPreview(opts.previousQuery) : undefined
  const explicitRefs = findExplicitReferences(loaded, cleanQuery)
  const pageScores = new Map(explicitRefs)
  const chunks = loaded.flatMap(({ doc, pages }) => pages.flatMap((p) => splitPageIntoChunks(doc, p)))
  const bm25 = scoreChunksBm25(chunks, cleanQuery, cleanPrev)
  for (const [key, score] of bm25.scores.entries()) {
    pageScores.set(key, Math.max(pageScores.get(key) ?? 0, score))
  }

  const needsOutlinePicker =
    explicitRefs.size === 0 &&
    (pageScores.size === 0 || bm25.topScore < BM25_MIN_SCORE_THRESHOLD || GLOBAL_SUMMARY_RE.test(cleanQuery))

  const usedOutlinePicker = needsOutlinePicker && !opts.signal?.aborted
  if (usedOutlinePicker) {
    const outlineText = buildCappedOutlinePrompt(loaded)
    const instruction =
      loaded.length === 1
        ? "Which 1-4 page numbers are most relevant? Reply ONLY with comma-separated page numbers (e.g. 1, 4, 5)."
        : "Which 1-4 file:page pairs are most relevant? Reply ONLY with comma-separated F<file>:p<page> pairs (e.g. F1:p2, F2:p1)."
    const userPrompt = `${outlineText}\n\nQuestion: ${cleanQuery}\n\n${instruction}`

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), PICKER_TIMEOUT_MS)
    const onParentAbort = () => timeoutController.abort()
    opts.signal?.addEventListener("abort", onParentAbort, { once: true })

    let picked: Array<{ fileId: string; page: number }> = []
    try {
      const rawReply = opts.completePickerFn
        ? await opts.completePickerFn({
            systemPrompt: "You select relevant document page indices.",
            userPrompt,
            signal: timeoutController.signal,
          })
        : await piCompleteText({
            model: opts.model,
            apiKey: opts.apiKey,
            systemPrompt: "You select relevant document page indices.",
            userPrompt,
            thinkingLevel: "off",
            maxTokens: 32,
            temperature: 0,
            signal: timeoutController.signal,
          })
      picked = parseOutlinePickerResponse(rawReply, loaded)
    } catch {
      picked = []
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onParentAbort)
    }

    const finalPicked = picked.length > 0 ? picked : fallbackOpeningPages(loaded)
    finalPicked.forEach((p, idx) => {
      const key = `${p.fileId}:${p.page}`
      pageScores.set(key, Math.max(pageScores.get(key) ?? 0, 50 - idx))
    })
  }

  // Fallback if everything still yielded nothing
  if (pageScores.size === 0) {
    for (const p of fallbackOpeningPages(loaded)) {
      pageScores.set(`${p.fileId}:${p.page}`, 10)
    }
  }

  const pageMap = new Map<string, { doc: UploadedFileContext; page: ExtractedPage; docOrder: number }>()
  loaded.forEach(({ doc, pages }, docOrder) => {
    for (const page of pages) {
      pageMap.set(`${doc.id}:${page.page}`, { doc, page, docOrder })
    }
  })

  const ranked = Array.from(pageScores.entries())
    .map(([key, score]) => ({ entry: pageMap.get(key), score }))
    .filter(
      (
        item
      ): item is {
        entry: { doc: UploadedFileContext; page: ExtractedPage; docOrder: number }
        score: number
      } => Boolean(item.entry)
    )
    .sort((a, b) => b.score - a.score)

  const tokenBudget = Math.min(6_000, Math.floor((opts.model.contextWindow || 32_768) * 0.25))
  const charBudget = Math.max(2_000, tokenBudget * 4)

  const chosen: Array<{ doc: UploadedFileContext; page: ExtractedPage; docOrder: number }> = []
  let usedChars = 0
  for (const { entry } of ranked) {
    const len = entry.page.markdown.length
    if (chosen.length > 0 && usedChars + len > charBudget) continue
    chosen.push(entry)
    usedChars += Math.min(len, charBudget)
    if (usedChars >= charBudget) break
  }

  // Preserve reading order within each file.
  chosen.sort((a, b) => (a.docOrder !== b.docOrder ? a.docOrder - b.docOrder : a.page.page - b.page.page))

  const blocks: string[] = []
  const selectedPages: Array<{ fileId: string; page: number }> = []
  for (const item of chosen) {
    const { markdown } = item.page
    let content = markdown
    if (markdown.length > charBudget) {
      const offset = bm25.bestChunkOffsets.get(`${item.doc.id}:${item.page.page}`) ?? 0
      const start = Math.max(0, Math.min(offset - Math.floor(charBudget / 2), markdown.length - charBudget))
      const end = start + charBudget
      content =
        (start > 0 ? "...[truncated]\n" : "") +
        markdown.slice(start, end).trimEnd() +
        (end < markdown.length ? "\n...[truncated]" : "")
    }
    const cid = opts.citations.add(
      {
        fileId: item.doc.id,
        title: `${item.doc.name} (Page ${item.page.page})`,
        url: `${item.doc.name}#page=${item.page.page}`,
        snippet: content.replace(/\s+/g, " ").slice(0, 180),
      },
      { key: `file:${item.doc.id}:${item.page.page}` }
    )
    blocks.push(`[${cid}] Source: ${item.doc.name} (Page ${item.page.page})\n${content}`)
    selectedPages.push({ fileId: item.doc.id, page: item.page.page })
  }

  return {
    text: blocks.join("\n\n---\n\n"),
    selectedPages,
  }
}
