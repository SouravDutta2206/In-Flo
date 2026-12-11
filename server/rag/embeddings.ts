import fs from "node:fs"
import path from "node:path"
import { getDataDir } from "@/server/db"

const MODEL_ID = "Xenova/all-MiniLM-L6-v2"
const EMBED_DIM = 384
const QUERY_CACHE_MAX = 128

type FeatureExtractor = (
  texts: string | string[],
  options?: { pooling?: string; normalize?: boolean }
) => Promise<{ data: Float32Array | number[]; dims: number[] }>

type EmbedDevice = "dml" | "cuda" | "cpu"
type EmbedConfig = { device: EmbedDevice; dtype: "fp32" | "q8"; batchSize: number }
type LoadedEmbedder = EmbedConfig & { pipe: FeatureExtractor }

const globalForEmbed = globalThis as unknown as {
  __infloEmbedderPromise?: Promise<LoadedEmbedder | null>
  __infloEmbedderFallbackLogged?: boolean
  __infloQueryEmbedCache?: Map<string, Float32Array>
}

const getQueryCache = () => (globalForEmbed.__infloQueryEmbedCache ??= new Map())
const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err))

function getCandidateConfigs(): EmbedConfig[] {
  const override = process.env.INFLO_EMBED_DEVICE?.trim().toLowerCase()
  const cpu: EmbedConfig = { device: "cpu", dtype: "q8", batchSize: 32 }
  if (override === "cpu") return [cpu]
  if (override === "dml" || override === "cuda") return [{ device: override, dtype: "fp32", batchSize: 64 }, cpu]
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
  if (!globalForEmbed.__infloEmbedderPromise) {
    globalForEmbed.__infloEmbedderPromise = (async () => {
      try {
        if (process.env.INFLO_EMBED_OFFLINE === "1") return null
        let lastErr: unknown = null
        for (const candidate of getCandidateConfigs()) {
          try {
            return await loadCandidateEmbedder(candidate)
          } catch (err) {
            lastErr = err
            if (candidate.device !== "cpu") {
              console.warn(`[In-Flo RAG] GPU provider "${candidate.device}" unavailable, falling back:`, errMsg(err))
            }
          }
        }
        throw lastErr ?? new Error("Failed to initialize ONNX embedder")
      } catch (err) {
        if (!globalForEmbed.__infloEmbedderFallbackLogged) {
          globalForEmbed.__infloEmbedderFallbackLogged = true
          console.warn("[In-Flo RAG] Local ONNX embedder unavailable, using deterministic lexical-vector fallback:", errMsg(err))
        }
        return null
      }
    })()
  }
  return globalForEmbed.__infloEmbedderPromise
}

async function downgradeToCpuEmbedder(failedDevice: EmbedDevice, err: unknown): Promise<LoadedEmbedder | null> {
  console.warn(`[In-Flo RAG] Batch inference failed on "${failedDevice}", falling back to cpu (q8):`, errMsg(err))
  clearQueryEmbedCache()
  const cpuPromise = loadCandidateEmbedder({ device: "cpu", dtype: "q8", batchSize: 32 }).catch((cpuErr) => {
    console.warn("[In-Flo RAG] CPU fallback initialization failed:", errMsg(cpuErr))
    if (globalForEmbed.__infloEmbedderPromise === cpuPromise) globalForEmbed.__infloEmbedderPromise = undefined
    return null
  })
  globalForEmbed.__infloEmbedderPromise = cpuPromise
  return cpuPromise
}

async function runBatch(pipe: FeatureExtractor, batch: string[]): Promise<Float32Array[]> {
  const { data, dims } = await pipe(batch, { pooling: "mean", normalize: true })
  const dim = dims[dims.length - 1] || EMBED_DIM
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

function fallbackEmbed(text: string): Float32Array {
  const vec = new Float32Array(EMBED_DIM)
  const tokens = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean)
  const addFeature = (feat: string, weight: number) => {
    let h = 2166136261
    for (let i = 0; i < feat.length; i++) h = Math.imul(h ^ feat.charCodeAt(i), 16777619)
    vec[(h >>> 0) % EMBED_DIM] += ((h & 1) === 0 ? 1 : -1) * weight
  }
  for (const tok of tokens) {
    addFeature(`w:${tok}`, 1.0)
    for (let i = 0; i <= tok.length - 3; i++) addFeature(`g:${tok.slice(i, i + 3)}`, 0.35)
  }
  let norm = 0
  for (let i = 0; i < EMBED_DIM; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm) || 1
  for (let i = 0; i < EMBED_DIM; i++) vec[i] /= norm
  return vec
}

export async function embedTexts(texts: string[]): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  let loaded = await getExtractor()
  if (!loaded) return texts.map(fallbackEmbed)

  const results: Float32Array[] = []
  for (let i = 0; i < texts.length; ) {
    const batch = texts.slice(i, i + loaded.batchSize)
    try {
      results.push(...(await runBatch(loaded.pipe, batch)))
      i += batch.length
    } catch (err) {
      if (loaded.device !== "cpu") {
        const cpuLoaded = await downgradeToCpuEmbedder(loaded.device, err)
        if (cpuLoaded) { loaded = cpuLoaded; continue }
      }
      for (const text of batch) {
        try { results.push((await runBatch(loaded.pipe, [text]))[0]) }
        catch { results.push(fallbackEmbed(text)) }
      }
      i += batch.length
    }
  }
  return results
}

export async function embedQuery(query: string): Promise<Float32Array> {
  const key = query.trim().replace(/\s+/g, " ")
  if (!key) return new Float32Array(EMBED_DIM)
  const cache = getQueryCache()
  const cached = cache.get(key)
  if (cached) {
    cache.delete(key)
    cache.set(key, cached)
    return cached
  }
  const [vec] = await embedTexts([key])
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
  let dot = 0
  for (let i = 0; i < len; i++) dot += a[i] * b[i]
  return dot
}
