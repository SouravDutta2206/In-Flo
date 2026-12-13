import fs from "node:fs"
import path from "node:path"
import { getDataDir } from "@/server/db"

export const MODEL_ID = "Xenova/all-MiniLM-L6-v2"
const EMBED_DIM = 384
const QUERY_CACHE_MAX = 128

type FeatureExtractor = {
  tokenizer: import("@huggingface/transformers").PreTrainedTokenizer
  (
    texts: string | string[],
    options?: { pooling?: string; normalize?: boolean }
  ): Promise<{ data: Float32Array | number[]; dims: number[] }>
}

type EmbedDevice = "dml" | "cuda" | "cpu"
type EmbedConfig = { device: EmbedDevice; dtype: "fp32" | "q8"; batchSize: number }
type LoadedEmbedder = EmbedConfig & { pipe: FeatureExtractor }

const globalForEmbed = globalThis as unknown as {
  __infloEmbedderPromise?: Promise<LoadedEmbedder | null>
  __infloEmbedderFallbackLogged?: boolean
  __infloRetryAt?: number
  __infloQueryEmbedCache?: Map<string, Float32Array>
}

const getQueryCache = () => (globalForEmbed.__infloQueryEmbedCache ??= new Map())
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err))

function getCandidateConfigs(): EmbedConfig[] {
  const override = process.env.INFLO_EMBED_DEVICE?.trim().toLowerCase()
  const cpu: EmbedConfig = { device: "cpu", dtype: "q8", batchSize: 32 }
  if (override === "cpu") return [cpu]
  if (override === "dml" || override === "cuda")
    return [{ device: override, dtype: "fp32", batchSize: 64 }, cpu]
  if (process.platform === "win32") return [{ device: "dml", dtype: "fp32", batchSize: 64 }, cpu]
  if (process.platform === "linux") return [{ device: "cuda", dtype: "fp32", batchSize: 64 }, cpu]
  return [cpu]
}

async function loadCandidateEmbedder(cfg: EmbedConfig): Promise<LoadedEmbedder> {
  const cacheDir = path.join(getDataDir(), "model-cache")
  fs.mkdirSync(cacheDir, { recursive: true })
  const transformers = await import("@huggingface/transformers")
  transformers.env.cacheDir = cacheDir
  transformers.env.allowLocalModels = true

  const pipe = (await transformers.pipeline("feature-extraction", MODEL_ID, {
    device: cfg.device,
    dtype: cfg.dtype,
  })) as unknown as FeatureExtractor

  await pipe("warmup", { pooling: "mean", normalize: true })
  console.info(`[In-Flo RAG] Loaded ${MODEL_ID} on ${cfg.device} (${cfg.dtype})`)
  return { ...cfg, pipe }
}

async function getExtractor(): Promise<LoadedEmbedder | null> {
  if (process.env.INFLO_EMBED_OFFLINE === "1" || Date.now() < (globalForEmbed.__infloRetryAt ?? 0))
    return null
  if (!globalForEmbed.__infloEmbedderPromise) {
    globalForEmbed.__infloEmbedderPromise = (async () => {
      try {
        let lastErr: unknown = null
        for (const candidate of getCandidateConfigs()) {
          try {
            return await loadCandidateEmbedder(candidate)
          } catch (err) {
            lastErr = err
            if (candidate.device !== "cpu") {
              console.warn(
                `[In-Flo RAG] GPU provider "${candidate.device}" unavailable, falling back:`,
                errMsg(err)
              )
            }
          }
        }
        throw lastErr ?? new Error("Failed to initialize ONNX embedder")
      } catch (err) {
        globalForEmbed.__infloRetryAt = Date.now() + 60_000
        globalForEmbed.__infloEmbedderPromise = undefined
        if (!globalForEmbed.__infloEmbedderFallbackLogged) {
          globalForEmbed.__infloEmbedderFallbackLogged = true
          console.warn("[In-Flo RAG] Local ONNX embedder unavailable, using BM25 only:", errMsg(err))
        }
        return null
      }
    })()
  }
  return globalForEmbed.__infloEmbedderPromise
}

async function downgradeToCpuEmbedder(
  failedDevice: EmbedDevice,
  err: unknown
): Promise<LoadedEmbedder | null> {
  console.warn(
    `[In-Flo RAG] Batch inference failed on "${failedDevice}", falling back to cpu (q8):`,
    errMsg(err)
  )
  clearQueryEmbedCache()
  const cpuPromise = loadCandidateEmbedder({ device: "cpu", dtype: "q8", batchSize: 32 }).catch((cpuErr) => {
    console.warn("[In-Flo RAG] CPU fallback initialization failed:", errMsg(cpuErr))
    if (globalForEmbed.__infloEmbedderPromise === cpuPromise)
      globalForEmbed.__infloEmbedderPromise = undefined
    return null
  })
  globalForEmbed.__infloEmbedderPromise = cpuPromise
  return cpuPromise
}

async function runBatch(pipe: FeatureExtractor, batch: string[]): Promise<Float32Array[]> {
  // Long identifiers and non-Latin text can exceed the token limit even in short chunks.
  // Keep both ends so the filename and the tail of the passage survive truncation.
  const { tokenizer } = pipe
  const max = Number(tokenizer.model_max_length) - 2
  const inputs = batch.map((text) => {
    if (text.length <= max) return text
    const ids = tokenizer.encode(text, { add_special_tokens: false })
    if (ids.length <= max) return text
    const half = Math.floor(max / 2)
    return tokenizer.decode([...ids.slice(0, half), ...ids.slice(-half)])
  })
  const { data, dims } = await pipe(inputs, { pooling: "mean", normalize: true })
  const dim = dims[dims.length - 1] || EMBED_DIM
  if (dim !== EMBED_DIM || data.length !== dim * batch.length) throw new Error("Unexpected embedding shape")
  const isFloat32 = data instanceof Float32Array
  const vectors = new Array<Float32Array>(batch.length)
  for (let b = 0; b < batch.length; b++) {
    const start = b * dim
    if (isFloat32) {
      vectors[b] = data.slice(start, start + dim)
    } else {
      const slice = new Float32Array(dim)
      for (let d = 0; d < dim; d++) slice[d] = Number(data[start + d] || 0)
      vectors[b] = slice
    }
  }
  return vectors
}

export async function embedTexts(texts: string[]): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  let loaded = await getExtractor()
  if (!loaded) return []

  const results: Float32Array[] = []
  for (let i = 0; i < texts.length;) {
    const batch = texts.slice(i, i + loaded.batchSize)
    try {
      results.push(...(await runBatch(loaded.pipe, batch)))
      i += batch.length
    } catch (err) {
      if (loaded.device !== "cpu") {
        const cpuLoaded = await downgradeToCpuEmbedder(loaded.device, err)
        if (cpuLoaded) {
          loaded = cpuLoaded
          continue
        }
      }
      console.warn("[In-Flo RAG] Skipping incomplete embedding batch", errMsg(err))
      return []
    }
  }
  return results
}

export async function embedQuery(query: string): Promise<Float32Array | undefined> {
  const key = query.trim().replace(/\s+/g, " ")
  if (!key) return undefined
  const cache = getQueryCache()
  const cached = cache.get(key)
  if (cached) {
    cache.delete(key)
    cache.set(key, cached)
    return cached
  }
  const [vec] = await embedTexts([key])
  if (!vec) return undefined
  cache.set(key, vec)
  if (cache.size > QUERY_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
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
  if (blob.byteOffset % 4 === 0 && blob.byteLength % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)
  }
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  const end = len - (len & 3)
  let s0 = 0,
    s1 = 0,
    s2 = 0,
    s3 = 0
  let i = 0
  for (; i < end; i += 4) {
    s0 += a[i] * b[i]
    s1 += a[i + 1] * b[i + 1]
    s2 += a[i + 2] * b[i + 2]
    s3 += a[i + 3] * b[i + 3]
  }
  let dot = s0 + s1 + s2 + s3
  for (; i < len; i++) dot += a[i] * b[i]
  return dot
}
