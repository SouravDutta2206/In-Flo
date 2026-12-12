export function formatCleanError(raw: string): string {
  let msg = raw
  for (let depth = 0; depth < 3; depth++) {
    try {
      const parsed = JSON.parse(msg) as {
        error?: { code?: number; message?: string } | string
        message?: string
      }
      if (parsed?.error && typeof parsed.error === "object") {
        const inner = parsed.error.message || ""
        if (inner.trim().startsWith("{")) {
          msg = inner
          continue
        }
        return inner
          ? `${parsed.error.code ? `Error ${parsed.error.code}` : "Provider error"}: ${inner}`
          : raw
      }
      if (typeof parsed?.error === "string") {
        msg = parsed.error
        continue
      }
      if (typeof parsed?.message === "string") {
        msg = parsed.message
        continue
      }
      break
    } catch {
      break
    }
  }
  return msg
}
