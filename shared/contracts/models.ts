export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

/** Capability modalities for a model. */
export interface ModelCapabilities {
  input: string[]
  output: string[]
}

/** Rich model descriptor sourced from Pi's model catalogs + local Ollama discovery. */
export interface Model {
  name: string
  model_id: string
  provider: string
  capabilities: ModelCapabilities
  reasoning?: boolean
  thinkingLevels?: ThinkingLevel[]
  contextWindow?: number
  maxTokens?: number
  isFree?: boolean
}

/** Aggregate response from GET /api/models. */
export interface ModelsResponse {
  data: Model[]
}

/** Map of provider name to models list. */
export interface GroupedModels {
  [provider: string]: Model[]
}

/** Mapping from a name substring to a public logo path. */
export interface LogoProvider {
  name: string
  path: string
}
