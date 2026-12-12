import { memo } from "react"
import { Plus, Minus, ArrowRight } from "lucide-react"
import { cn } from "@/lib/utils"
import { type DiffFileSummary } from "@/features/workspace/git/diff/diff-summary"
/** Mirrors T3 Code's DiffStatLabel compact count formatting (+21k -16k). */
export function formatCompactDiffCount(value: number): string {
  if (value < 1000) return String(value)
  if (value < 999_500) {
    const k = value / 1000
    return `${k < 10 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`
  }
  if (value < 999_500_000) {
    const m = value / 1_000_000
    return `${m < 10 ? m.toFixed(1).replace(/\.0$/, "") : Math.round(m)}m`
  }
  const b = value / 1_000_000_000
  return `${b < 10 ? b.toFixed(1).replace(/\.0$/, "") : Math.round(b)}b`
}

export const DiffStatLabel = memo(function DiffStatLabel({
  additions,
  deletions,
  layout = "aligned",
  className,
}: {
  additions: number
  deletions: number
  layout?: "aligned" | "inline"
  className?: string
}) {
  return (
    <span
      aria-label={`${additions} additions, ${deletions} deletions`}
      className={cn(
        layout === "inline"
          ? "inline-flex items-center gap-1 tabular-nums align-middle"
          : "inline-grid grid-cols-[4.5ch_4.5ch] gap-2 text-right tabular-nums align-middle",
        className
      )}
    >
      <span aria-hidden="true" className="font-mono text-diff-addition">
        +{formatCompactDiffCount(additions)}
      </span>
      <span aria-hidden="true" className="font-mono text-diff-deletion">
        -{formatCompactDiffCount(deletions)}
      </span>
    </span>
  )
})

/** T3 Code / Pierre-style rounded-square status icon per file row. */
export function FileStatusGlyph({ status }: { status: DiffFileSummary["status"] }) {
  if (status === "added" || status === "untracked") {
    return (
      <span
        title={status === "untracked" ? "Untracked" : "Added"}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-diff-addition/70 text-diff-addition"
      >
        <Plus className="h-2.5 w-2.5 stroke-[2.5]" />
      </span>
    )
  }
  if (status === "deleted") {
    return (
      <span
        title="Deleted"
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-diff-deletion/70 text-diff-deletion"
      >
        <Minus className="h-2.5 w-2.5 stroke-[2.5]" />
      </span>
    )
  }
  if (status === "renamed") {
    return (
      <span
        title="Renamed"
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-info/70 text-info"
      >
        <ArrowRight className="h-2.5 w-2.5 stroke-[2.5]" />
      </span>
    )
  }
  return (
    <span
      title="Modified"
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-info/70 text-info"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-info" />
    </span>
  )
}
