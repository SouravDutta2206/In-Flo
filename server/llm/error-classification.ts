import type { Usage } from "./types"

type Failure = {
  errorMessage?: string
  message?: string
  stopReason?: string
  name?: string
  status?: number
  statusCode?: number
  code?: string
  usage?: Usage
  headers?: Headers | Record<string, string>
  retryAfterMs?: number
}

function failure(value: unknown): Failure {
  return value && typeof value === "object" ? (value as Failure) : { message: String(value) }
}

function description(e: Failure) {
  return [e.code, e.errorMessage, e.message].filter(Boolean).join(" ")
}
const throttlingExclusion =
  /\b(rate[_ -]?limit|too many requests|requests? per (?:minute|second|hour|day)|tokens? per (?:minute|second|hour|day)|rpm|tpm|itpm|otpm|quota exceeded)\b/i

const overflowPatterns = [
  /request (body |size )?too large|input is too long|input length exceeds|prompt exceeds max length|context length limit|context window is full|payload too large|greater than the context length|configured context size|exceeds? (the )?(maximum )?number of tokens/i,
  /context[_ -](length|window|limit|size|overflow).{0,80}(exceed|limit|too (small|long)|maximum|full|overflow)/i,
  /(maximum|max|exceed\w*|larger than|over).{0,60}context (length|window|size|limit)/i,
  /(prompt|input|request|messages?|sequence)(.{0,40})(too (long|large)|exceeds?.{0,50}(tokens?|limit|context|length)|longer than)/i,
  /too many (input |prompt )?tokens|token (count|limit).{0,80}(exceed|maximum|limit)|context[_ -]overflow|reduce the length of the messages|truncating input prompt|n_ctx exceeded/i,
]

export function isContextOverflow(value: unknown, contextWindow?: number) {
  const e = failure(value)
  if (e.stopReason === "aborted") return false
  const text = description(e)
  const isThrottled = throttlingExclusion.test(text)
  if (!isThrottled && overflowPatterns.some((pattern) => pattern.test(text))) return true
  if (!contextWindow || !e.usage || e.stopReason === "error") return false
  const totalInput = e.usage.input + (e.usage.cacheRead ?? 0) + (e.usage.cacheWrite ?? 0)
  if (totalInput > contextWindow) return true
  // Recoverable length stop with zero output near the context ceiling.
  if (
    e.stopReason === "length" &&
    (e.usage.output ?? 0) === 0 &&
    totalInput >= Math.floor(contextWindow * 0.9)
  ) {
    return true
  }
  return false
}

export function isRetryableAssistantError(value: unknown) {
  const e = failure(value)
  const text = description(e)
  if (
    (e.stopReason && e.stopReason !== "error") ||
    e.name === "AbortError" ||
    isContextOverflow(value) ||
    /\babort(ed)?\b/i.test(text)
  )
    return false
  const status = e.status ?? e.statusCode ?? Number(text.match(/\b([45]\d\d)\b/)?.[1])
  if (status) return [408, 429, 500, 502, 503, 504, 529].includes(status)
  return /overload(?:ed)?|overloaded_error|rate[_ -]?limit|too many requests|resource_exhausted|temporar(?:il)?y unavailable|service unavailable|bad gateway|internal server error|api_error|server_error|high demand|try again later|timed? ?out|timeout|fetch failed|network (?:error|failure)|networkerror|connection terminated|socket hang up|connection (?:reset|closed)|other side closed|premature close|stream ended|broken pipe|EPIPE|ETIMEDOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)/i.test(
    text
  )
}

export function retryDelayMs(attempt: number, value?: unknown) {
  const e = failure(value)
  const headerMs =
    e.headers instanceof Headers
      ? e.headers.get("retry-after-ms")
      : (e.headers?.["retry-after-ms"] ?? e.headers?.["Retry-After-Ms"])
  const header =
    e.headers instanceof Headers
      ? e.headers.get("retry-after")
      : (e.headers?.["retry-after"] ?? e.headers?.["Retry-After"])
  const match = description(e).match(/retry[- ](?:after|in)["'\s:=]+([\d.]+)\s*(ms)?/i)
  let hint = e.retryAfterMs
  if (hint === undefined && headerMs && Number.isFinite(Number(headerMs))) hint = Number(headerMs)
  if (hint === undefined && header)
    hint = Number.isFinite(Number(header)) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  if (hint === undefined && match) hint = Number(match[1]) * (match[2] ? 1 : 1000)
  const backoff = 500 * 2 ** Math.min(6, Math.max(0, attempt)) * (1 + Math.random() * 0.25)
  return Math.min(60000, Math.ceil(Math.max(backoff, hint || 0)))
}
