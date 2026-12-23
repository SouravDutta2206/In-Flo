import type { RequestUsageRecord } from "@/server/db"

function totals() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalCostUsd: 0,
    requestCount: 0,
  }
}
export function computeCacheWaste(
  usageRecords: readonly RequestUsageRecord[],
  compactionTimestamps: readonly string[] = []
) {
  const total = totals()
  const byPurpose = { main: totals(), research: totals(), compaction: totals(), retrieval: totals() }
  const boundaries = compactionTimestamps.toSorted()
  let boundary = 0,
    previousPrompt = 0,
    missedTokens = 0,
    missedCostUsd = 0,
    missCount = 0
  const reportedCache = new Set<string>()
  let previousModelKey = ""
  for (const row of usageRecords.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    for (const group of [total, byPurpose[row.purpose]]) {
      group.requestCount++
      group.inputTokens += row.inputTokens
      group.outputTokens += row.outputTokens
      group.cacheReadTokens += row.cacheReadTokens
      group.cacheWriteTokens += row.cacheWriteTokens
      group.totalCostUsd += row.costUsd
    }
    while (boundary < boundaries.length && boundaries[boundary] <= row.createdAt) {
      previousPrompt = 0
      boundary++
    }
    if (
      row.purpose === "compaction" &&
      row.stopReason !== "error" &&
      row.stopReason !== "aborted" &&
      row.stopReason !== "length"
    )
      previousPrompt = 0
    if (row.purpose !== "main") continue
    const prompt = row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens
    if (!prompt) continue
    const modelKey = `${row.provider}/${row.servedModel || row.requestedModel}`
    if (row.cacheReadTokens || row.cacheWriteTokens) reportedCache.add(modelKey)
    const missed = Math.min(previousPrompt, prompt) - row.cacheReadTokens
    if (previousModelKey === modelKey && reportedCache.has(modelKey) && missed > 1024) {
      missCount++
      missedTokens += missed
      if (row.costUsd > 0) missedCostUsd += missed * (row.cacheMissRateUsd ?? 0)
    }
    previousModelKey = modelKey
    previousPrompt = prompt
  }
  const prompt = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens
  return {
    ...total,
    byPurpose,
    missCount,
    missedTokens,
    missedCostUsd,
    cacheHitRatio: prompt ? total.cacheReadTokens / prompt : 0,
  }
}
