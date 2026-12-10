import path from "node:path"
import fs from "node:fs"

const MODEL_ID = "Xenova/all-MiniLM-L6-v2"
const EMBED_DIM = 384
const QUERY_CACHE_MAX = 128
const DATA_DIR = process.env.INFLO_DATA_DIR
  ? path.resolve(process.env.INFLO_DATA_DIR)
  : path.join(process.cwd(), "data")
const CACHE_DIR = path.join(DATA_DIR, "model-cache")

type FeatureExtractor = (
  texts: string | string[],
  options?: { pooling?: string; normalize?: boolean }
) => Promise<{ data: Float32Array | number[]; dims: number[] }>

type EmbedDevice = "dml" | "cuda" | "cpu"
type EmbedDtype = "fp32" | "q8"

interface LoadedEmbedder {
  pipe: FeatureExtractor
  device: EmbedDevice
  dtype: EmbedDtype
  batchSize: number
}

const globalForEmbed = globalThis as unknown as {
  __infloEmbedderPromise?: Promise<LoadedEmbedder | null>
  __infloEmbedderFallbackLogged?: boolean
  __infloQueryEmbedCache?: Map<string, Float32Array>
}

function getQueryCache(): Map<string, Float32Array> {
  if (!globalForEmbed.__infloQueryEmbedCache) {
    globalForEmbed.__infloQueryEmbedCache = new Map<string, Float32Array>()
  }
  return globalForEmbed.__infloQueryEmbedCache
}

function getCandidateConfigs(): Array<{ device: EmbedDevice; dtype: EmbedDtype; batchSize: number }> {
  const override = process.env.INFLO_EMBED_DEVICE?.trim().toLowerCase()
  if (override === "cpu") {
    return [{ device: "cpu", dtype: "q8", batchSize: 32 }]
  }
  if (override === "dml" || override === "cuda") {
    return [
      { device: override, dtype: "fp32", batchSize: 64 },
      { device: "cpu", dtype: "q8", batchSize: 32 },
    ]
  }

  const candidates: Array<{ device: EmbedDevice; dtype: EmbedDtype; batchSize: number }> = []
  if (process.platform === "win32") {
    candidates.push({ device: "dml", dtype: "fp32", batchSize: 64 })
  } else if (process.platform === "linux") {
    candidates.push({ device: "cuda", dtype: "fp32", batchSize: 64 })
  }
  candidates.push({ device: "cpu", dtype: "q8", batchSize: 32 })
  return candidates
}

async function loadCandidateEmbedder(candidate: {
  device: EmbedDevice
  dtype: EmbedDtype
  batchSize: number
}): Promise<LoadedEmbedder> {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  const transformers = await import("@huggingface/transformers")
  transformers.env.cacheDir = CACHE_DIR
  transformers.env.allowLocalModels = true

  const pipe = (await transformers.pipeline("feature-extraction", MODEL_ID, {
    device: candidate.device,
    dtype: candidate.dtype,
  })) as unknown as FeatureExtractor

  // Warm up with a single short string so execution-provider kernel errors
  // surface immediately and trigger CPU fallback instead of failing per-batch.
  await pipe("warmup", { pooling: "mean", normalize: true })

  console.info(
    `[In-Flo RAG] Loaded ${MODEL_ID} on ${candidate.device} (${candidate.dtype})`
  )
  return {
    pipe,
    device: candidate.device,
    dtype: candidate.dtype,
    batchSize: candidate.batchSize,
  }
}

/**
 * Lazily loads a singleton local MiniLM ONNX embedding model via @huggingface/transformers.
 * Attempts hardware GPU acceleration (DirectML on Windows, CoreML on macOS, CUDA on Linux,
 * or an explicit INFLO_EMBED_DEVICE override) with automatic fallback to quantized CPU,
 * and falls back gracefully to deterministic hashed n-gram vectors if offline and uncached.
 */
async function getExtractor(): Promise<LoadedEmbedder | null> {
  if (!globalForEmbed.__infloEmbedderPromise) {
    globalForEmbed.__infloEmbedderPromise = (async () => {
      try {
        if (process.env.INFLO_EMBED_OFFLINE === "1") {
          return null
        }

        const candidates = getCandidateConfigs()
        let lastErr: unknown = null

        for (const candidate of candidates) {
          try {
            return await loadCandidateEmbedder(candidate)
          } catch (err) {
            lastErr = err
            if (candidate.device !== "cpu") {
              console.warn(
                `[In-Flo RAG] GPU provider "${candidate.device}" unavailable, falling back:`,
                err instanceof Error ? err.message : String(err)
              )
            }
          }
        }

        throw lastErr ?? new Error("Failed to initialize ONNX embedder")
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

async function downgradeToCpuEmbedder(failedDevice: EmbedDevice, err: unknown): Promise<LoadedEmbedder | null> {
  console.warn(
    `[In-Flo RAG] Batch inference failed on "${failedDevice}", falling back to cpu (q8):`,
    err instanceof Error ? err.message : String(err)
  )
  clearQueryEmbedCache()
  const cpuPromise = loadCandidateEmbedder({ device: "cpu", dtype: "q8", batchSize: 32 }).catch(
    (cpuErr) => {
      console.warn(
        "[In-Flo RAG] CPU fallback initialization failed:",
        cpuErr instanceof Error ? cpuErr.message : String(cpuErr)
      )
      if (globalForEmbed.__infloEmbedderPromise === cpuPromise) {
        globalForEmbed.__infloEmbedderPromise = undefined
      }
      return null
    }
  )
  globalForEmbed.__infloEmbedderPromise = cpuPromise
  return cpuPromise
}

async function runBatch(pipe: FeatureExtractor, batch: string[]): Promise<Float32Array[]> {
  const output = await pipe(batch, { pooling: "mean", normalize: true })
  const data = output.data
  const dim = output.dims[output.dims.length - 1] || EMBED_DIM
  const vectors: Float32Array[] = []
  for (let b = 0; b < batch.length; b++) {
    const start = b * dim
    const slice = new Float32Array(dim)
    for (let d = 0; d < dim; d++) {
      slice[d] = Number(data[start + d] || 0)
    }
    vectors.push(slice)
  }
  return vectors
}

/** Deterministic normalized bag-of-trigrams + word-hash fallback vector (384 dims). */
function fallbackEmbed(text: string): Float32Array {
  const vec = new Float32Array(EMBED_DIM)
  const clean = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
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
  let loaded = await getExtractor()
  if (!loaded) {
    return texts.map(fallbackEmbed)
  }

  const results: Float32Array[] = []
  let i = 0
  while (i < texts.length) {
    const batch = texts.slice(i, i + loaded.batchSize)
    try {
      const vectors = await runBatch(loaded.pipe, batch)
      results.push(...vectors)
      i += batch.length
    } catch (err) {
      // If a GPU batch fails at runtime (e.g., VRAM pressure or DirectML kernel error),
      // downgrade to CPU MiniLM instead of mixing hash vectors with MiniLM vectors.
      if (loaded.device !== "cpu") {
        const cpuLoaded = await downgradeToCpuEmbedder(loaded.device, err)
        if (cpuLoaded) {
          loaded = cpuLoaded
          continue
        }
      }

      // Already on CPU (or CPU unavailable): retry items individually so one bad input
      // does not degrade the entire batch.
      for (const text of batch) {
        try {
          const [single] = await runBatch(loaded.pipe, [text])
          results.push(single)
        } catch {
          results.push(fallbackEmbed(text))
        }
      }
      i += batch.length
    }
  }
  return results
}

export async function embedQuery(query: string): Promise<Float32Array> {
  const key = query.trim().replace(/\s+/g, " ")
  if (!key) {
    return new Float32Array(EMBED_DIM)
  }
  const cache = getQueryCache()
  const cached = cache.get(key)
  if (cached) {
    // Refresh LRU recency
    cache.delete(key)
    cache.set(key, cached)
    return cached
  }

  const [vec] = await embedTexts([key])
  cache.set(key, vec)
  if (cache.size > QUERY_CACHE_MAX) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) {
      cache.delete(oldestKey)
    }
  }
  return vec
}

export function clearQueryEmbedCache(): void {
  globalForEmbed.__infloQueryEmbedCache?.clear()
}

export function serializeEmbedding(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function deserializeEmbedding(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

/** Fast dot product for already L2-normalized embedding vectors. */
export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let dot = 0
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]
  }
  return dot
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
