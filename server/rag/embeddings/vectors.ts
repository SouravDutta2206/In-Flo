import { getDb, stmt } from "@/server/db"
import { deserializeEmbedding } from "@/server/rag/embeddings/embeddings"

type PackedVectors = {
  bankId: string | null
  ids: string[]
  data: Float32Array
  dim: number
}

const EMPTY_PACKED: PackedVectors = { bankId: null, ids: [], data: new Float32Array(0), dim: 0 }
const cache = new Map<string, PackedVectors>()
const MAX_CACHED_CHUNKS = 50_000
let totalCachedChunks = 0

function deleteCacheEntry(id: string): void {
  const existing = cache.get(id)
  if (!existing) return
  totalCachedChunks -= existing.ids.length
  cache.delete(id)
}

export function invalidateVectorCache(opts?: {
  bankId?: string
  fileId?: string
  allAttachments?: boolean
  all?: boolean
}) {
  if (!opts || opts.all) {
    cache.clear()
    totalCachedChunks = 0
    return
  }
  if (opts.fileId) {
    deleteCacheEntry(opts.fileId)
    return
  }
  for (const [id, entry] of cache) {
    if (entry.bankId === opts.bankId || (opts.allAttachments && !entry.bankId)) {
      deleteCacheEntry(id)
    }
  }
}

function packRows(bankId: string | null, rows: Array<{ id: string; embedding: Uint8Array }>): PackedVectors {
  if (!rows.length) return { bankId, ids: [], data: new Float32Array(0), dim: 0 }
  let dim = 0
  let count = 0
  for (const row of rows) {
    const len = row.embedding.byteLength
    if (len >= 4 && len % 4 === 0) {
      const d = len >>> 2
      if (dim === 0) dim = d
      if (d === dim) count++
    }
  }
  if (count === 0 || dim === 0) return { bankId, ids: [], data: new Float32Array(0), dim: 0 }
  const ids = new Array<string>(count)
  const data = new Float32Array(count * dim)
  let offset = 0
  let idx = 0
  for (const row of rows) {
    if (row.embedding.byteLength >>> 2 !== dim || row.embedding.byteLength % 4 !== 0) continue
    ids[idx++] = row.id
    data.set(deserializeEmbedding(row.embedding), offset)
    offset += dim
  }
  return { bankId, ids, data, dim }
}

function putCache(id: string, entry: PackedVectors): void {
  if (!entry.ids.length || entry.ids.length > MAX_CACHED_CHUNKS) return
  deleteCacheEntry(id)
  cache.set(id, entry)
  totalCachedChunks += entry.ids.length
  if (totalCachedChunks > MAX_CACHED_CHUNKS) {
    for (const [key, oldest] of cache) {
      if (totalCachedChunks <= MAX_CACHED_CHUNKS) break
      totalCachedChunks -= oldest.ids.length
      cache.delete(key)
    }
  }
}

function loadEntries(files: { id: string; bank_id: string | null }[]): PackedVectors[] {
  const entries = new Array<PackedVectors>(files.length)
  const missingIdx: number[] = []
  const missingIds: string[] = []
  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    const cached = cache.get(file.id)
    if (cached) {
      cache.delete(file.id)
      cache.set(file.id, cached)
      entries[i] = cached
    } else {
      missingIdx.push(i)
      missingIds.push(file.id)
    }
  }
  if (missingIds.length === 0) return entries

  const grouped = new Map<string, Array<{ id: string; embedding: Uint8Array }>>()
  const rows = (missingIds.length === 1
    ? stmt(getDb(), "SELECT file_id, id, embedding FROM document_chunks WHERE file_id = ?").all(missingIds[0])
    : stmt(
        getDb(),
        "SELECT file_id, id, embedding FROM document_chunks WHERE file_id IN (SELECT value FROM json_each(?))"
      ).all(JSON.stringify(missingIds))) as unknown as Array<{
    file_id: string
    id: string
    embedding: Uint8Array
  }>

  for (const row of rows) {
    let bucket = grouped.get(row.file_id)
    if (!bucket) {
      bucket = []
      grouped.set(row.file_id, bucket)
    }
    bucket.push(row)
  }

  for (const idx of missingIdx) {
    const file = files[idx]
    const fileRows = grouped.get(file.id)
    const packed = fileRows ? packRows(file.bank_id, fileRows) : EMPTY_PACKED
    putCache(file.id, packed)
    entries[idx] = packed
  }
  return entries
}

export function denseSearch(
  files: { id: string; bank_id: string | null }[],
  query: Float32Array,
  limit: number,
  minimum: number
) {
  const hits: { id: string; similarity: number }[] = []
  if (!files.length || limit <= 0) return hits
  const qLen = query.length
  const unrolledEnd = qLen - (qLen & 3)
  const entries = loadEntries(files)

  for (let e = 0; e < entries.length; e++) {
    const entry = entries[e]
    if (entry.dim !== qLen || entry.ids.length === 0) continue
    const { ids, data } = entry
    const count = ids.length
    for (let c = 0; c < count; c++) {
      const base = c * qLen
      let s0 = 0,
        s1 = 0,
        s2 = 0,
        s3 = 0
      let k = 0
      for (; k < unrolledEnd; k += 4) {
        s0 += query[k] * data[base + k]
        s1 += query[k + 1] * data[base + k + 1]
        s2 += query[k + 2] * data[base + k + 2]
        s3 += query[k + 3] * data[base + k + 3]
      }
      let similarity = s0 + s1 + s2 + s3
      for (; k < qLen; k++) similarity += query[k] * data[base + k]

      if (similarity < minimum || (hits.length === limit && similarity <= hits[limit - 1].similarity))
        continue
      let i = hits.length
      while (i && hits[i - 1].similarity < similarity) i--
      hits.splice(i, 0, { id: ids[c], similarity })
      if (hits.length > limit) hits.pop()
    }
  }
  return hits
}
