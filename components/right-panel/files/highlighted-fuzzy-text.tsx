"use client"

import { useMemo } from "react"
import { computeFuzzyMatchIndices } from "@/components/right-panel/files/file-path"

interface HighlightedFuzzyTextProps {
  value: string
  query: string
  mutedClass?: string
}

export function HighlightedFuzzyText({
  value,
  query,
  mutedClass,
}: HighlightedFuzzyTextProps) {
  const indices = useMemo(() => computeFuzzyMatchIndices(value, query), [value, query])
  if (!query.trim() || indices.length === 0) return <>{value}</>

  const hitSet = new Set(indices)
  const content = Array.from(value).map((ch, i) =>
    hitSet.has(i) ? (
      <strong key={i} className="font-semibold text-foreground">
        {ch}
      </strong>
    ) : (
      <span key={i}>{ch}</span>
    )
  )

  return mutedClass ? <span className={mutedClass}>{content}</span> : <>{content}</>
}
