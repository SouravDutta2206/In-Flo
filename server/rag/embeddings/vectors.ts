import { getDb, stmt } from "@/server/db"
import { deserializeEmbedding, dotProduct } from "@/server/rag/embeddings/embeddings"

type Vector = { id: string; vec: Float32Array }
const cache = new Map<string, { bankId: string | null; vectors: Vector[] }>()
const MAX_CACHED_CHUNKS = 50_000

export function invalidateVectorCache(opts?: {
  bankId?: string
  fileId?: string
  allAttachments?: boolean
  all?: boolean
}) {
  if (!opts || opts.all) return cache.clear()
  if (opts.fileId) return cache.delete(opts.fileId)
  for (const [id, entry] of cache) {
    if (entry.bankId === opts.bankId || (opts.allAttachments && !entry.bankId)) cache.delete(id)
  }
}

function loadVectors(id: string, bankId: string | null) {
  const cached = cache.get(id)
  if (cached) {
    cache.delete(id)
    cache.set(id, cached)
    return cached.vectors
  }
  const rows = stmt(getDb(), "SELECT id,embedding FROM document_chunks WHERE file_id=?").all(
    id
  ) as unknown as { id: string; embedding: Uint8Array }[]
  const vectors = rows.map((row) => ({ id: row.id, vec: deserializeEmbedding(row.embedding) }))
  if (vectors.length && vectors.length <= MAX_CACHED_CHUNKS) {
    cache.set(id, { bankId, vectors })
    let count = 0
    for (const entry of cache.values()) count += entry.vectors.length
    for (const [key, entry] of cache) {
      if (count <= MAX_CACHED_CHUNKS) break
      count -= entry.vectors.length
      cache.delete(key)
    }
  }
  return vectors
}

export function denseSearch(
  files: { id: string; bank_id: string | null }[],
  query: Float32Array,
  limit: number,
  minimum: number
) {
  const hits: { id: string; similarity: number }[] = []
  for (const file of files) {
    for (const { id, vec } of loadVectors(file.id, file.bank_id)) {
      if (vec.length !== query.length) continue
      const similarity = dotProduct(query, vec)
      if (similarity < minimum || (hits.length === limit && similarity <= hits[limit - 1].similarity))
        continue
      let i = hits.length
      while (i && hits[i - 1].similarity < similarity) i--
      hits.splice(i, 0, { id, similarity })
      if (hits.length > limit) hits.pop()
    }
  }
  return hits
}
