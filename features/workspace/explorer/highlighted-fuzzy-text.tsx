"use client"

import { memo, useMemo } from "react"
import { computeFuzzyMatchIndices } from "@/features/workspace/explorer/file-path"

interface HighlightedFuzzyTextProps {
  value: string
  query: string
  mutedClass?: string
}

export const HighlightedFuzzyText = memo(function HighlightedFuzzyText({
  value,
  query,
  mutedClass,
}: HighlightedFuzzyTextProps) {
  const runs = useMemo(() => {
    if (!query.trim()) return null
    const indices = computeFuzzyMatchIndices(value, query)
    if (indices.length === 0) return null
    const parts: Array<{ text: string; hit: boolean; start: number }> = []
    let cursor = 0
    let i = 0
    while (i < indices.length) {
      const start = indices[i]
      if (start > cursor) parts.push({ text: value.slice(cursor, start), hit: false, start: cursor })
      let end = start + 1
      while (i + 1 < indices.length && indices[i + 1] === end) {
        i++
        end++
      }
      parts.push({ text: value.slice(start, end), hit: true, start })
      cursor = end
      i++
    }
    if (cursor < value.length) parts.push({ text: value.slice(cursor), hit: false, start: cursor })
    return parts
  }, [value, query])

  if (!runs) return <>{value}</>

  const content = runs.map((run) =>
    run.hit ? (
      <strong key={run.start} className="font-semibold text-foreground">
        {run.text}
      </strong>
    ) : (
      <span key={run.start}>{run.text}</span>
    )
  )

  return mutedClass ? <span className={mutedClass}>{content}</span> : <>{content}</>
})
