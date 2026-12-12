const PROVIDER_ALIASES: Record<string, string> = {
  "google gemini": "gemini",
  google: "gemini",
  "hugging face": "huggingface",
  "nvidia nim": "nvidia",
  nim: "nvidia",
}
export const nowIso = (): string => new Date().toISOString()
export const toInt = (v: unknown): number => (v ? 1 : 0)
export const toJson = (v: unknown): string => JSON.stringify(v)
export const toOptJson = (v: unknown): string | null => (v ? JSON.stringify(v) : null)

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function normalizeProviderId(raw: string): string {
  const lower = raw.trim().toLowerCase()
  return PROVIDER_ALIASES[lower] ?? lower
}
