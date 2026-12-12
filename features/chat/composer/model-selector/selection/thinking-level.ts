import type { AcpConfigOption } from "@/shared/contracts/agents/configuration"
import type { ThinkingLevel } from "@/shared/contracts/models"

export const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
}

export const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])

export function toThinkingLevel(raw: string): ThinkingLevel | null {
  const norm = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "")
  if (norm === "none" || norm === "disabled" || norm === "off") return "off"
  if (norm === "minimal" || norm === "min") return "minimal"
  if (norm === "low") return "low"
  if (norm === "medium" || norm === "med" || norm === "normal") return "medium"
  if (norm === "high") return "high"
  if (norm === "xhigh" || norm === "extra" || norm === "extrahigh") return "xhigh"
  if (norm === "max" || norm === "maximum") return "max"
  if (VALID_THINKING_LEVELS.has(norm as ThinkingLevel)) return norm as ThinkingLevel
  return null
}

export function findAcpModelOption(options: AcpConfigOption[] | undefined): AcpConfigOption | null {
  if (!options?.length) return null
  return options.find((o) => o.category === "model" || o.id === "model") ?? null
}

export function findAcpThoughtOption(options: AcpConfigOption[] | undefined): AcpConfigOption | null {
  if (!options?.length) return null
  return (
    options.find(
      (o) =>
        o.category === "thought_level" || o.category === "reasoning" || /thought|effort|reason/i.test(o.id)
    ) ?? null
  )
}
