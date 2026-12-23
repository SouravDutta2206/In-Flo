import type { Model, ModelThinkingLevel } from "./types"
const levels: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
export function getSupportedThinkingLevels(model: Model): ModelThinkingLevel[] {
  if (!model.reasoning) return ["off"]
  return levels.filter((level) => {
    const mapping = model.thinkingLevelMap?.[level]
    return mapping !== null && (mapping !== undefined || (level !== "xhigh" && level !== "max"))
  })
}
export function clampThinkingLevel(model: Model, requested: ModelThinkingLevel) {
  const supported = getSupportedThinkingLevels(model)
  return (
    supported.find((level) => levels.indexOf(level) >= levels.indexOf(requested)) ?? supported.at(-1) ?? "off"
  )
}
