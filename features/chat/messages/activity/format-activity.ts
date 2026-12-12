export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ""
  const sec = ms / 1000
  if (sec < 1) return `${Math.round(ms)}ms`
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  const mins = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

export function firstMeaningfulLine(text: string): string {
  for (const rawLine of text.split("\n")) {
    const cleaned = rawLine
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s+/, "")
      .trim()
    if (cleaned) return cleaned
  }
  return ""
}
