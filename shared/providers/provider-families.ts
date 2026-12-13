export interface HybridProviderFamily {
  readonly familyId: "gemini" | "openai" | "anthropic"
  readonly displayName: string
  readonly apiProvider: "gemini" | "openai" | "anthropic"
  readonly apiKeyEnvVar: "GEMINI_API_KEY" | "OPENAI_API_KEY" | "ANTHROPIC_API_KEY"
  readonly stripEnvVarsInAccountMode: readonly string[]
  readonly agentId: "acp:antigravity" | "acp:codex" | "acp:claude"
  readonly authDrivers: readonly string[]
  readonly apiKeyAuthMethodId: string
  readonly defaultAccountAuthMethodId: string
  readonly acpSubheading: string
  readonly apiSubheading: string
}

export const HYBRID_PROVIDER_FAMILIES: readonly HybridProviderFamily[] = [
  {
    familyId: "gemini",
    displayName: "Google Gemini",
    apiProvider: "gemini",
    apiKeyEnvVar: "GEMINI_API_KEY",
    stripEnvVarsInAccountMode: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    agentId: "acp:antigravity",
    authDrivers: ["antigravity"],
    apiKeyAuthMethodId: "gemini-api-key",
    defaultAccountAuthMethodId: "oauth-personal",
    acpSubheading: "Antigravity — ACP",
    apiSubheading: "Gemini API",
  },
  {
    familyId: "openai",
    displayName: "OpenAI",
    apiProvider: "openai",
    apiKeyEnvVar: "OPENAI_API_KEY",
    stripEnvVarsInAccountMode: ["OPENAI_API_KEY"],
    agentId: "acp:codex",
    authDrivers: ["codex_chatgpt", "codex_cli"],
    apiKeyAuthMethodId: "apiKey",
    defaultAccountAuthMethodId: "chatgpt",
    acpSubheading: "Codex — ACP",
    apiSubheading: "OpenAI API",
  },
  {
    familyId: "anthropic",
    displayName: "Anthropic",
    apiProvider: "anthropic",
    apiKeyEnvVar: "ANTHROPIC_API_KEY",
    stripEnvVarsInAccountMode: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    agentId: "acp:claude",
    authDrivers: ["claude"],
    apiKeyAuthMethodId: "api_key",
    defaultAccountAuthMethodId: "claudeai",
    acpSubheading: "Claude Code — ACP",
    apiSubheading: "Claude API",
  },
] as const

export const OPENCODE_SHARED_API_KEY_MAP: ReadonlyArray<{
  readonly apiProvider: string
  readonly envVar: string
}> = [
  { apiProvider: "openai", envVar: "OPENAI_API_KEY" },
  { apiProvider: "anthropic", envVar: "ANTHROPIC_API_KEY" },
  { apiProvider: "gemini", envVar: "GEMINI_API_KEY" },
  { apiProvider: "openrouter", envVar: "OPENROUTER_API_KEY" },
  { apiProvider: "groq", envVar: "GROQ_API_KEY" },
]

export const OPENCODE_SHARED_KEYS_METHOD_ID = "opencode-shared-api-keys"

const HYBRID_FAMILY_BY_ID = new Map<string, HybridProviderFamily>(
  HYBRID_PROVIDER_FAMILIES.map((f) => [f.familyId, f])
)

export const getHybridFamilyById = (familyId: string): HybridProviderFamily | null =>
  HYBRID_FAMILY_BY_ID.get(familyId.trim().toLowerCase()) ?? null

export const getHybridFamilyForApiProvider = (apiProvider: string): HybridProviderFamily | null =>
  getHybridFamilyById(apiProvider)

export function getHybridFamilyForAgent(
  agentIdOrDriver: string,
  authDriver?: string
): HybridProviderFamily | null {
  const lowerId = agentIdOrDriver.trim().toLowerCase()
  const lowerDriver = authDriver?.trim().toLowerCase()
  return (
    HYBRID_PROVIDER_FAMILIES.find(
      (f) =>
        f.agentId === lowerId ||
        f.authDrivers.includes(lowerId) ||
        Boolean(lowerDriver && f.authDrivers.includes(lowerDriver))
    ) ?? null
  )
}

export function getFamilyIdForProvider(providerOrAgentId: string, authDriver?: string): string {
  const family =
    getHybridFamilyForApiProvider(providerOrAgentId) ?? getHybridFamilyForAgent(providerOrAgentId, authDriver)
  if (family) return family.familyId
  return providerOrAgentId.startsWith("acp:") ? providerOrAgentId : providerOrAgentId.trim().toLowerCase()
}

export const isHybridApiKeyMethod = (family: HybridProviderFamily, authMethodId?: string | null): boolean =>
  Boolean(authMethodId && authMethodId === family.apiKeyAuthMethodId)

export function getApiSubheading(providerId: string, fallbackDisplayName?: string): string {
  return (
    getHybridFamilyForApiProvider(providerId)?.apiSubheading ?? `${fallbackDisplayName || providerId} Models`
  )
}

export function getAcpSubheading(agentId: string, agentName: string, authDriver?: string): string {
  return getHybridFamilyForAgent(agentId, authDriver)?.acpSubheading ?? `${agentName} — ACP`
}

export function formatAcpModelDisplayName(
  rawName: string | undefined,
  modelId: string,
  agentIdOrDriver?: string,
  authDriver?: string
): string {
  const trimmed = (rawName || "").trim()
  const lowerAgent = agentIdOrDriver?.trim().toLowerCase()
  const isOpenCode =
    authDriver?.trim().toLowerCase() === "opencode" ||
    lowerAgent === "opencode" ||
    lowerAgent === "acp:opencode"
  if (isOpenCode && trimmed) {
    const idx = trimmed.indexOf(" / ")
    if (idx !== -1) {
      const bare = trimmed.slice(idx + 3).trim()
      if (bare) return bare
    }
  }
  return trimmed || modelId
}

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  ollama: "Ollama",
  gemini: "Google Gemini",
  groq: "Groq",
  nvidia: "NVIDIA NIM",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI",
  huggingface: "HuggingFace",
  "acp:antigravity": "Antigravity",
  "acp:codex": "Codex",
  "acp:claude": "Claude Code",
  "acp:opencode": "OpenCode",
}

export function getProviderDisplayName(
  provider: string,
  customLabels?: Readonly<Record<string, string>>
): string {
  if (customLabels && customLabels[provider]) return customLabels[provider]
  const lower = provider.toLowerCase()
  if (Object.hasOwn(PROVIDER_DISPLAY_NAMES, lower)) return PROVIDER_DISPLAY_NAMES[lower]
  const bare = lower.startsWith("acp:") ? provider.slice(4) : provider
  return bare.charAt(0).toUpperCase() + bare.slice(1)
}
