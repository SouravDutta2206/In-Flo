import type { SourceItem } from "@/shared/contracts/chat/messages"

/**
 * Per-run numbered Citation Registry ([1], [2], ...).
 * Document pages use a stable identity because different files can share a display URL.
 */
export class CitationRegistry {
  private entries = new Map<string, { id: string; selected: boolean }>()
  private sources: Record<string, SourceItem> = {}

  add(item: SourceItem, { key = item.url, selected = false } = {}): string {
    const entry = this.entries.get(key)
    if (!entry) {
      const id = String(this.entries.size + 1)
      this.entries.set(key, { id, selected })
      this.sources[id] = item
      return id
    }

    // Keep the selected passage ahead of longer search snippets and preserve earlier snapshots.
    const previous = this.sources[entry.id]
    const updated = { ...previous }
    const longer = (item.snippet?.length ?? 0) > (previous.snippet?.length ?? 0)
    if (selected || (!entry.selected && longer)) {
      updated.snippet = item.snippet
      if (item.pdf) updated.pdf = item.pdf
    }
    if (item.score !== undefined && (previous.score === undefined || item.score > previous.score)) {
      updated.score = item.score
    }
    if (selected) updated.selected = true
    entry.selected ||= selected
    this.sources[entry.id] = updated
    return entry.id
  }

  getAll(): Record<string, SourceItem> {
    return { ...this.sources }
  }

  hasAny(): boolean {
    return this.entries.size > 0
  }
}
