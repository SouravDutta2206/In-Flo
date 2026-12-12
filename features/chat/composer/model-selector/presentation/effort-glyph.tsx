"use client"

import type { ThinkingLevel } from "@/shared/contracts/models"

const GLYPH_HEIGHT_SM = 14
const BASELINE_INSET = 2
const MAX_BARS = 6

const NAMED_LEVELS = new Set<ThinkingLevel>(["max"])

export function resolveThinkingEffortGlyph(
  levels: ReadonlyArray<ThinkingLevel>,
  current: ThinkingLevel
): { count: number; filled: number; special: string | null } | null {
  const nonOff = levels.filter((lvl) => lvl !== "off")
  if (nonOff.length === 0) return null

  const barLevels = nonOff.filter((lvl) => !NAMED_LEVELS.has(lvl))
  const count = Math.min(Math.max(barLevels.length, 1), MAX_BARS)

  if (current === "off") {
    return { count, filled: 0, special: null }
  }
  if (NAMED_LEVELS.has(current)) {
    return { count, filled: count, special: "Max" }
  }
  const idx = barLevels.indexOf(current)
  if (idx < 0) return { count, filled: count, special: null }
  return { count, filled: idx + 1, special: null }
}

function effortBarHeights(count: number, maxBar: number): number[] {
  const step = Math.max(1, Math.round(maxBar / 2 / Math.max(count - 1, 1)))
  return Array.from({ length: count }, (_, index) => maxBar - (count - 1 - index) * step)
}

/**
 * T3 Code EffortGlyph:
 * Rising bars aligned on whole pixels so they stay crisp on 1x displays.
 */
export function EffortGlyph({ count, filled }: { count: number; filled: number }) {
  const height = GLYPH_HEIGHT_SM
  const step = 4
  const width = step * count - 2
  const maxBar = height - BASELINE_INSET

  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ width, height }}
      className="shrink-0 text-current"
      data-composer-effort-glyph=""
    >
      {effortBarHeights(count, maxBar).map((barHeight, index) => {
        const x = index * step
        return (
          <rect
            key={x}
            x={x}
            y={maxBar - barHeight}
            width={2}
            height={barHeight}
            fill="currentColor"
            opacity={index < filled ? 1 : 0.35}
          />
        )
      })}
    </svg>
  )
}
