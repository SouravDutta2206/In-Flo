import path from "node:path"
import fs from "node:fs"

const MODEL_ID = "Xenova/all-MiniLM-L6-v2"
const EMBED_DIM = 384
const DATA_DIR = process.env.INFLO_DATA_DIR
  ? path.resolve(process.env.INFLO_DATA_DIR)
  : path.join(process.cwd(), "data")
const CACHE_DIR = path.join(DATA_DIR, "model-cache")

type FeatureExtractor = (
  texts: string | string[],
  options?: { pooling?: string; normalize?: boolean }
) => Promise<{ data: Float32Array | number[]; dims: number[] }>

const globalForEmbed = globalThis as unknown as {
  __infloEmbedderPromise?: Promise<FeatureExtractor | null>
  __infloEmbedderFallbackLogged?: boolean
}

/**
 * Lazily loads a singleton local MiniLM ONNX embedding model via @huggingface/transformers.
 * Falls back gracefully to deterministic hashed n-gram vectors if offline and uncached.
 */
async function getExtractor(): Promise<FeatureExtractor | null> {
  if (!globalForEmbed.__infloEmbedderPromise) {
    globalForEmbed.__infloEmbedderPromise = (async () => {
      try {
        fs.mkdirSync(CACHE_DIR, { recursive: true })
        const transformers = await import("@huggingface/transformers")
        transformers.env.cacheDir = CACHE_DIR
        transformers.env.allowLocalModels = true
        const pipe = await transformers.pipeline("feature-extraction", MODEL_ID, {
          dtype: "q8",
        })
        return pipe as unknown as FeatureExtractor
      } catch (err) {
        if (!globalForEmbed.__infloEmbedderFallbackLogged) {
          globalForEmbed.__infloEmbedderFallbackLogged = true
          console.warn(
            "[In-Flo RAG] Local ONNX embedder unavailable, using deterministic lexical-vector fallback:",
            err instanceof Error ? err.message : String(err)
          )
        }
        return null
      }
    })()
  }
  return globalForEmbed.__infloEmbedderPromise
}

/** Deterministic normalized bag-of-trigrams + word-hash fallback vector (384 dims). */
function fallbackEmbed(text: string): Float32Array {
  const vec = new Float32Array(EMBED_DIM)
  const clean = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ")
  const tokens = clean.split(/\s+/).filter(Boolean)

  const addFeature = (feat: string, weight: number) => {
    let h = 2166136261
    for (let i = 0; i < feat.length; i++) {
      h ^= feat.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    const idx = (h >>> 0) % EMBED_DIM
    const sign = (h & 1) === 0 ? 1 : -1
    vec[idx] += sign * weight
  }

  for (const tok of tokens) {
    addFeature(`w:${tok}`, 1.0)
    if (tok.length >= 3) {
      for (let i = 0; i <= tok.length - 3; i++) {
        addFeature(`g:${tok.slice(i, i + 3)}`, 0.35)
      }
    }
  }

  let norm = 0
  for (let i = 0; i < EMBED_DIM; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < EMBED_DIM; i++) vec[i] /= norm
  return vec
}

/** Embed a batch of texts into normalized 384-dim Float32Arrays. */
export async function embedTexts(texts: string[]): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  const extractor = await getExtractor()
  if (!extractor) {
    return texts.map(fallbackEmbed)
  }

  const results: Float32Array[] = []
  const batchSize = 32
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize)
    try {
      const output = await extractor(batch, { pooling: "mean", normalize: true })
      const data = output.data
      const dim = output.dims[output.dims.length - 1] || EMBED_DIM
      for (let b = 0; b < batch.length; b++) {
        const start = b * dim
        const slice = new Float32Array(dim)
        for (let d = 0; d < dim; d++) {
          slice[d] = Number(data[start + d] || 0)
        }
        results.push(slice)
      }
    } catch {
      for (const t of batch) {
        results.push(fallbackEmbed(t))
      }
    }
  }
  return results
}

export async function embedQuery(query: string): Promise<Float32Array> {
  const [vec] = await embedTexts([query])
  return vec
}

export function serializeEmbedding(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function deserializeEmbedding(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}
