import type { ExtendedSettings } from "@/features/chat/chat-contract"
import { useMemo } from "react"
import type { AcpConfigOption } from "@/shared/contracts/agents/configuration"
import type { Model, ThinkingLevel } from "@/shared/contracts/models"
import { resolveThinkingEffortGlyph } from "@/features/chat/composer/model-selector/presentation/effort-glyph"
import {
  THINKING_LEVEL_LABELS,
  toThinkingLevel,
} from "@/features/chat/composer/model-selector/selection/thinking-level"

interface EffortOptions {
  settings: ExtendedSettings
  isExternalSelected: boolean
  agentConfigOverrides: Record<string, string>
  selectedModelObj: Model | null
  activeExternalThoughtOpt: AcpConfigOption | null
}

export function useEffort({
  settings,
  isExternalSelected,
  agentConfigOverrides,
  selectedModelObj,
  activeExternalThoughtOpt,
}: EffortOptions) {
  // Unified Thinking Effort controls (works identically for built-in models and ACP agents)
  const effortState = useMemo(() => {
    if (isExternalSelected) {
      if (!activeExternalThoughtOpt || activeExternalThoughtOpt.options.length === 0) {
        return {
          supported: false,
          options: [] as Array<{ value: string; label: string }>,
          activeValue: "",
          activeLabel: "",
          glyph: null as ReturnType<typeof resolveThinkingEffortGlyph> | null,
        }
      }
      const options = activeExternalThoughtOpt.options.map((o) => ({
        value: o.value,
        label: o.name || o.value,
      }))
      const currentVal =
        agentConfigOverrides[activeExternalThoughtOpt.id] ||
        activeExternalThoughtOpt.currentValue ||
        options[0].value
      const activeOpt = options.find((o) => o.value === currentVal) ?? options[0]
      const normalizedLevels = options
        .map((o) => toThinkingLevel(o.value))
        .filter((lvl): lvl is ThinkingLevel => lvl !== null)
      const activeNorm = toThinkingLevel(activeOpt.value)
      const glyph =
        normalizedLevels.length > 0 && activeNorm
          ? resolveThinkingEffortGlyph(normalizedLevels, activeNorm)
          : null
      return {
        supported: true,
        options,
        activeValue: activeOpt.value,
        activeLabel: activeOpt.label,
        glyph,
      }
    }

    const levels: ThinkingLevel[] = !selectedModelObj?.reasoning
      ? ["off"]
      : selectedModelObj.thinkingLevels && selectedModelObj.thinkingLevels.length > 0
        ? selectedModelObj.thinkingLevels
        : ["off", "low", "medium", "high"]

    const supported = Boolean(selectedModelObj?.reasoning && levels.some((l) => l !== "off"))
    if (!supported) {
      return {
        supported: false,
        options: [] as Array<{ value: string; label: string }>,
        activeValue: "off",
        activeLabel: "Off",
        glyph: null as ReturnType<typeof resolveThinkingEffortGlyph> | null,
      }
    }

    const current = settings.thinkingLevel || "medium"
    const active: ThinkingLevel = levels.includes(current)
      ? current
      : levels.includes("medium")
        ? "medium"
        : levels[levels.length - 1] || "low"

    return {
      supported: true,
      options: levels.map((lvl) => ({ value: lvl, label: THINKING_LEVEL_LABELS[lvl] })),
      activeValue: active,
      activeLabel: THINKING_LEVEL_LABELS[active],
      glyph: resolveThinkingEffortGlyph(levels, active),
    }
  }, [
    activeExternalThoughtOpt,
    agentConfigOverrides,
    isExternalSelected,
    selectedModelObj,
    settings.thinkingLevel,
  ])
  return { effortState }
}
