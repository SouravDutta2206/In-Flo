import type { CitationRegistry } from "@/server/agent/turns/citation-registry"
import type { SourceItem } from "@/shared/contracts/chat/messages"

export function syncSources(
  citations: CitationRegistry,
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
) {
  const sources = citations.getAll()
  onSourcesUpdated?.(sources)
  return sources
}
